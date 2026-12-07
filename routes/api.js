const express = require('express');
const router = express.Router();
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET || 'Viajeros_secreto_super_seguro_2026';

// Middleware para verificar token JWT en rutas privadas
function autenticarToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Acceso denegado. Inicia sesión.' });

  jwt.verify(token, JWT_SECRET, (err, usuario) => {
    if (err) return res.status(403).json({ error: 'Sesión expirada o token inválido.' });
    req.usuario = usuario; // { id, empresa_id, rol, nombre_completo }
    next();
  });
}

function generarCodigoRastreo() {
  const num = Math.floor(10000 + Math.random() * 90000);
  return `VJ-${num}`;
}

// 1. Obtener salidas activas con datos completos de Vehículo, Conductor y Pasajeros (con GPS)
router.get('/salidas', async (req, res) => {
  const pool = req.app.get('pool');
  const { origen, destino } = req.query;

  try {
    let query = `
      SELECT 
        s.id, s.estado, s.asientos_totales, s.asientos_ocupados,
        s.comision_llenador_cobrada, s.derecho_salida_cobrado, s.liquidacion_pagada,
        s.lat_actual, s.lng_actual, s.ultima_actualizacion_gps,
        s.hora_salida_estimada, s.creado_en,
        e.id AS empresa_id, e.nombre AS empresa_nombre, e.slug AS empresa_slug, 
        e.logo_url, e.yape_numero, e.telefono_central,
        e.pais, e.region, e.provincia, e.ciudad_base, e.direccion_paradero, e.lat_base, e.lng_base,
        e.permite_pago_conductor, e.permite_pago_ventanilla,
        e.cobra_comision_llenador, e.tipo_comision_llenador, e.monto_comision_llenador,
        e.cobra_derecho_salida, e.monto_derecho_salida,
        r.origen, r.destino, r.precio_asiento, r.duracion_estimada,
        v.placa, v.modelo, v.tipo_carroceria, v.foto_url AS vehiculo_foto,
        u.nombre_completo AS conductor_nombre, u.foto_url AS conductor_foto,
        u.licencia_conducir AS conductor_licencia, u.telefono AS conductor_telefono,
        COALESCE(
          (SELECT json_agg(json_build_object(
            'id', res.id,
            'codigo_rastreo', res.codigo_rastreo,
            'numero_asiento', res.numero_asiento,
            'nombre_pasajero', res.nombre_pasajero,
            'telefono_pasajero', res.telefono_pasajero,
            'origen_venta', res.origen_venta,
            'receptor_pago', res.receptor_pago,
            'metodo_pago', res.metodo_pago,
            'estado_pago', res.estado_pago,
            'lat_recojo', res.lat_recojo,
            'lng_recojo', res.lng_recojo,
            'referencia_recojo', res.referencia_recojo,
            'monto', res.monto
          ) ORDER BY res.numero_asiento)
          FROM reservas res WHERE res.salida_id = s.id), '[]'::json
        ) AS asientos_detalle
      FROM salidas s
      JOIN empresas e ON s.empresa_id = e.id
      JOIN rutas r ON s.ruta_id = r.id
      JOIN vehiculos v ON s.vehiculo_id = v.id
      LEFT JOIN usuarios u ON v.conductor_id = u.id
      WHERE s.estado IN ('llenando', 'en_ruta')
    `;

    const params = [];
    if (origen) {
      params.push(`%${origen}%`);
      query += ` AND r.origen ILIKE $${params.length}`;
    }
    if (destino) {
      params.push(`%${destino}%`);
      query += ` AND r.destino ILIKE $${params.length}`;
    }

    query += ` ORDER BY (s.estado = 'llenando') DESC, (s.asientos_totales - s.asientos_ocupados) ASC, s.id DESC`;

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error('Error listando salidas:', error);
    res.status(500).json({ error: 'Error al obtener salidas en vivo' });
  }
});

// 2. Reservar uno o varios asientos (Reserva Individual o Familiar) con GPS y código de rastreo
router.post('/reservas', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const {
    salida_id,
    nombre_pasajero,
    dni_pasajero,
    telefono_pasajero,
    numero_asiento,
    asientos, // Opcional: array [{ numero_asiento: 1, nombre_pasajero: '...' }, ...]
    origen_venta = 'app',
    receptor_pago = 'secretaria',
    metodo_pago = 'yape',
    lat_recojo = null,
    lng_recojo = null,
    referencia_recojo = null
  } = req.body;

  // Normalizar lista de asientos solicitados (soporta 1 asiento o varios juntos)
  const listaAsientos = Array.isArray(asientos) && asientos.length > 0
    ? asientos.map((a, idx) => ({
        numero_asiento: Number(a.numero_asiento || a),
        nombre_pasajero: (a.nombre_pasajero && String(a.nombre_pasajero).trim())
          ? String(a.nombre_pasajero).trim()
          : (idx === 0 ? String(nombre_pasajero || '').trim() : `${String(nombre_pasajero || '').trim()} (Acomp. #${idx + 1})`)
      }))
    : (numero_asiento ? [{ numero_asiento: Number(numero_asiento), nombre_pasajero: String(nombre_pasajero || '').trim() }] : []);

  if (!salida_id || !nombre_pasajero || listaAsientos.length === 0) {
    return res.status(400).json({ error: 'Faltan datos obligatorios (salida, pasajero o asiento(s)).' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const salidaRes = await client.query(
      `SELECT s.*, r.precio_asiento, r.origen, r.destino,
              e.nombre AS empresa_nombre, e.permite_pago_conductor, e.permite_pago_ventanilla,
              v.placa, v.modelo, v.foto_url AS vehiculo_foto,
              u.nombre_completo AS conductor_nombre, u.foto_url AS conductor_foto, u.telefono AS conductor_telefono
       FROM salidas s
       JOIN rutas r ON s.ruta_id = r.id
       JOIN empresas e ON s.empresa_id = e.id
       JOIN vehiculos v ON s.vehiculo_id = v.id
       LEFT JOIN usuarios u ON v.conductor_id = u.id
       WHERE s.id = $1 FOR UPDATE OF s`,
      [salida_id]
    );

    if (salidaRes.rows.length === 0) throw new Error('La salida no existe.');
    const salida = salidaRes.rows[0];

    if (salida.estado !== 'llenando') {
      throw new Error('Este vehículo ya partió y no acepta más pasajeros.');
    }
    if (receptor_pago === 'conductor' && !salida.permite_pago_conductor) {
      throw new Error('Esta empresa requiere pago en ventanilla / secretaría antes de abordar.');
    }
    if (receptor_pago === 'secretaria' && !salida.permite_pago_ventanilla) {
      throw new Error('Esta empresa solo acepta pago directo al conductor.');
    }

    // Validar que todos los asientos estén dentro del rango y libres
    const numerosUnicos = [...new Set(listaAsientos.map(a => a.numero_asiento))];
    if (numerosUnicos.length !== listaAsientos.length) {
      throw new Error('Has seleccionado asientos duplicados.');
    }

    for (const num of numerosUnicos) {
      if (num < 1 || num > salida.asientos_totales) {
        throw new Error(`El asiento #${num} no existe en este vehículo.`);
      }
      const asientoCheck = await client.query(
        'SELECT id FROM reservas WHERE salida_id = $1 AND numero_asiento = $2',
        [salida_id, num]
      );
      if (asientoCheck.rows.length > 0) {
        throw new Error(`El asiento #${num} acaba de ser ocupado por otro pasajero.`);
      }
    }

    const comprobanteUrl = req.body.comprobante_url || null;
    const estadoPago = (origen_venta === 'paradero' && receptor_pago === 'secretaria') ? 'confirmado' : 'pendiente';
    const codigoBase = generarCodigoRastreo();
    const reservasCreadas = [];

    for (let i = 0; i < listaAsientos.length; i++) {
      const item = listaAsientos[i];
      const codigoFila = i === 0 ? codigoBase : `${codigoBase}-${item.numero_asiento}`;

      const ins = await client.query(
        `INSERT INTO reservas (
          codigo_rastreo, salida_id, empresa_id, nombre_pasajero, dni_pasajero, telefono_pasajero,
          numero_asiento, origen_venta, receptor_pago, metodo_pago, estado_pago, monto,
          lat_recojo, lng_recojo, referencia_recojo, comprobante_url
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *`,
        [
          codigoFila, salida_id, salida.empresa_id, item.nombre_pasajero,
          dni_pasajero || null, telefono_pasajero || null,
          item.numero_asiento, origen_venta, receptor_pago, metodo_pago,
          estadoPago, salida.precio_asiento,
          lat_recojo, lng_recojo, referencia_recojo, comprobanteUrl
        ]
      );
    }

    const cantidad = reservasCreadas.length;
    const nuevosOcupados = Number(salida.asientos_ocupados) + cantidad;
    const nuevosDisponibles = Math.max(0, Number(salida.asientos_totales) - nuevosOcupados);

    await client.query(
      'UPDATE salidas SET asientos_ocupados = $1 WHERE id = $2',
      [nuevosOcupados, salida_id]
    );

    await client.query('COMMIT');

    if (io) {
      io.emit('actualizacion_salidas', { salida_id, asientos_ocupados: nuevosOcupados });
    }

    const reservaPrincipal = {
      ...reservasCreadas[0],
      asientos_lista: numerosUnicos,
      cantidad_asientos: cantidad,
      monto_total: Number(salida.precio_asiento) * cantidad
    };

    res.status(201).json({
      ok: true,
      reserva: reservaPrincipal,
      reservas: reservasCreadas,
      viaje: {
        empresa_nombre: salida.empresa_nombre,
        origen: salida.origen,
        destino: salida.destino,
        placa: salida.placa,
        modelo: salida.modelo,
        conductor_nombre: salida.conductor_nombre,
        conductor_telefono: salida.conductor_telefono
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: error.message });
  } finally {
    client.release();
  }
});

// 3. Endpoint Público de Rastreo Familiar (Enlace compartido por WhatsApp)
router.get('/rastreo/:codigo', async (req, res) => {
  const pool = req.app.get('pool');
  const { codigo } = req.params;

  try {
    const result = await pool.query(
      `SELECT 
        res.codigo_rastreo, res.nombre_pasajero, res.numero_asiento, res.creado_en AS hora_reserva,
        res.lat_recojo, res.lng_recojo, res.referencia_recojo,
        s.id AS salida_id, s.estado AS estado_viaje, s.hora_despacho_real,
        s.lat_actual, s.lng_actual, s.ultima_actualizacion_gps,
        e.nombre AS empresa_nombre, e.telefono_central,
        r.origen, r.destino, r.duracion_estimada,
        v.placa, v.modelo, v.foto_url AS vehiculo_foto,
        u.nombre_completo AS conductor_nombre, u.foto_url AS conductor_foto,
        u.licencia_conducir AS conductor_licencia, u.telefono AS conductor_telefono
       FROM reservas res
       JOIN salidas s ON res.salida_id = s.id
       JOIN empresas e ON res.empresa_id = e.id
       JOIN rutas r ON s.ruta_id = r.id
       JOIN vehiculos v ON s.vehiculo_id = v.id
       LEFT JOIN usuarios u ON v.conductor_id = u.id
       WHERE UPPER(res.codigo_rastreo) = UPPER($1)`,
      [codigo]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Código de viaje no encontrado.' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error consultando el seguimiento del viaje' });
  }
});

// 4. Actualizar GPS en tiempo real del vehículo (Conductor en ruta)
router.post('/salidas/:id/gps', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { id } = req.params;
  const { lat, lng } = req.body;

  if (!lat || !lng) return res.status(400).json({ error: 'Coordenadas requeridas' });

  try {
    await pool.query(
      `UPDATE salidas SET lat_actual = $1, lng_actual = $2, ultima_actualizacion_gps = CURRENT_TIMESTAMP WHERE id = $3`,
      [lat, lng, id]
    );
    io.emit(`gps_salida_${id}`, { salida_id: Number(id), lat, lng, timestamp: new Date() });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Error actualizando GPS' });
  }
});

// 5. Despachar vehículo registrando liquidación
router.patch('/salidas/:id/estado', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { id } = req.params;
  const { estado, comision_llenador_cobrada = 0, derecho_salida_cobrado = 0, liquidacion_pagada = false } = req.body;

  if (!['llenando', 'en_ruta', 'finalizado', 'cancelado'].includes(estado)) {
    return res.status(400).json({ error: 'Estado no válido' });
  }

  try {
    let result;
    if (estado === 'en_ruta') {
      result = await pool.query(
        `UPDATE salidas 
         SET estado = $1, hora_despacho_real = CURRENT_TIMESTAMP,
             comision_llenador_cobrada = $2, derecho_salida_cobrado = $3, liquidacion_pagada = $4
         WHERE id = $5 RETURNING *`,
        [estado, comision_llenador_cobrada, derecho_salida_cobrado, liquidacion_pagada, id]
      );
    } else {
      result = await pool.query(
        `UPDATE salidas SET estado = $1 WHERE id = $2 RETURNING *`,
        [estado, id]
      );
    }

    io.emit('actualizacion_salidas', { tipo: 'cambio_estado', salida_id: Number(id), estado });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error al actualizar estado de la salida' });
  }
});

// 6. Abrir nuevo turno de salida
router.post('/salidas', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { empresa_id, ruta_id, vehiculo_id, hora_salida_estimada } = req.body;

  try {
    const vehiculoRes = await pool.query('SELECT capacidad_asientos FROM vehiculos WHERE id = $1', [vehiculo_id]);
    if (vehiculoRes.rows.length === 0) return res.status(404).json({ error: 'Vehículo no encontrado' });

    const capacidad = vehiculoRes.rows[0].capacidad_asientos;
    const insertRes = await pool.query(
      `INSERT INTO salidas (empresa_id, ruta_id, vehiculo_id, asientos_totales, hora_salida_estimada)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [empresa_id, ruta_id, vehiculo_id, capacidad, hora_salida_estimada || null]
    );

    io.emit('actualizacion_salidas', { tipo: 'nueva_salida', salida: insertRes.rows[0] });
    res.status(201).json(insertRes.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error al crear nuevo turno de salida' });
  }
});

// 7. Configurar políticas de cobro y derechos de salida de una Empresa
router.patch('/empresas/:id/configuracion', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { id } = req.params;
  const {
    permite_pago_conductor,
    permite_pago_ventanilla,
    cobra_comision_llenador,
    tipo_comision_llenador,
    monto_comision_llenador,
    cobra_derecho_salida,
    monto_derecho_salida
  } = req.body;

  try {
    const result = await pool.query(
      `UPDATE empresas SET
        permite_pago_conductor = $1,
        permite_pago_ventanilla = $2,
        cobra_comision_llenador = $3,
        tipo_comision_llenador = $4,
        monto_comision_llenador = $5,
        cobra_derecho_salida = $6,
        monto_derecho_salida = $7
       WHERE id = $8 RETURNING *`,
      [
        permite_pago_conductor,
        permite_pago_ventanilla,
        cobra_comision_llenador,
        tipo_comision_llenador,
        monto_comision_llenador,
        cobra_derecho_salida,
        monto_derecho_salida,
        id
      ]
    );
    io.emit('actualizacion_salidas', { tipo: 'config_empresa', empresa_id: Number(id) });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error actualizando configuración de empresa: ' + error.message });
  }
});

// 8. Catálogo de empresas, rutas, vehículos y conductores
router.get('/catalogo', async (req, res) => {
  const pool = req.app.get('pool');
  try {
    const [empresas, rutas, vehiculos, conductores] = await Promise.all([
      pool.query('SELECT * FROM empresas WHERE activa = TRUE ORDER BY id'),
      pool.query('SELECT * FROM rutas WHERE activa = TRUE ORDER BY id'),
      pool.query(`SELECT v.*, u.nombre_completo AS conductor_nombre 
                  FROM vehiculos v LEFT JOIN usuarios u ON v.conductor_id = u.id 
                  WHERE v.activo = TRUE ORDER BY v.id`),
      pool.query(`SELECT id, empresa_id, nombre_completo, telefono, licencia_conducir, foto_url 
                  FROM usuarios WHERE rol = 'conductor' AND activo = TRUE ORDER BY id`)
    ]);
    res.json({
      empresas: empresas.rows,
      rutas: rutas.rows,
      vehiculos: vehiculos.rows,
      conductores: conductores.rows
    });
  } catch (error) {
    res.status(500).json({ error: 'Error cargando catálogo' });
  }
});

// 9. Datos de demostración con fotos de autos y conductores
router.post('/seed-demo', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');

  try {
    const check = await pool.query('SELECT COUNT(*) FROM empresas');
    if (Number(check.rows[0].count) > 0) {
      return res.json({ mensaje: 'Ya existen empresas registradas.' });
    }

    const emp1 = await pool.query(
      `INSERT INTO empresas (
        nombre, slug, ruc, ciudad_base, telefono_central, yape_numero,
        permite_pago_conductor, permite_pago_ventanilla,
        cobra_comision_llenador, tipo_comision_llenador, monto_comision_llenador,
        cobra_derecho_salida, monto_derecho_salida
       ) VALUES (
        'Turismo Express Huallaga', 'express-huallaga', '20601234561', 'Tocache', '942111222', '942111222',
        TRUE, TRUE, TRUE, 'fijo', 5.00, TRUE, 10.00
       ) RETURNING id`
    );

    const emp2 = await pool.query(
      `INSERT INTO empresas (
        nombre, slug, ruc, ciudad_base, telefono_central, yape_numero,
        permite_pago_conductor, permite_pago_ventanilla,
        cobra_comision_llenador, tipo_comision_llenador, monto_comision_llenador,
        cobra_derecho_salida, monto_derecho_salida
       ) VALUES (
        'Selva Azul Autos & Vans', 'selva-azul', '20609876542', 'Tarapoto', '942333444', '942333444',
        FALSE, TRUE, TRUE, 'por_pasajero', 1.50, TRUE, 8.00
       ) RETURNING id`
    );

    const e1 = emp1.rows[0].id;
    const e2 = emp2.rows[0].id;

    // Conductores con foto de perfil
    const c1 = await pool.query(
      `INSERT INTO usuarios (empresa_id, nombre_completo, dni, telefono, foto_url, licencia_conducir, password_hash, rol)
       VALUES ($1, 'Jorge Luis Ramírez', '41829301', '942555111',
       'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=200&h=200&fit=crop&crop=face',
       'Q41829301', 'demo123', 'conductor') RETURNING id`, [e1]
    );
    const c2 = await pool.query(
      `INSERT INTO usuarios (empresa_id, nombre_completo, dni, telefono, foto_url, licencia_conducir, password_hash, rol)
       VALUES ($1, 'Marco Antonio Vela', '43910284', '942555222',
       'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=200&h=200&fit=crop&crop=face',
       'Q43910284', 'demo123', 'conductor') RETURNING id`, [e2]
    );

    const r1 = await pool.query(`INSERT INTO rutas (empresa_id, origen, destino, precio_asiento, duracion_estimada) VALUES ($1, 'Tocache', 'Tarapoto', 45.00, '4h 30m') RETURNING id`, [e1]);
    const r2 = await pool.query(`INSERT INTO rutas (empresa_id, origen, destino, precio_asiento, duracion_estimada) VALUES ($1, 'Tocache', 'Tingo María', 35.00, '3h 00m') RETURNING id`, [e1]);
    const r3 = await pool.query(`INSERT INTO rutas (empresa_id, origen, destino, precio_asiento, duracion_estimada) VALUES ($1, 'Tocache', 'Juanjuí', 25.00, '2h 15m') RETURNING id`, [e2]);

    // Vehículos con foto real
    const v1 = await pool.query(
      `INSERT INTO vehiculos (empresa_id, conductor_id, placa, modelo, tipo_carroceria, capacidad_asientos, foto_url)
       VALUES ($1, $2, 'T4B-892', 'Toyota Yaris Sedán Blanco', 'sedan', 4,
       'https://images.unsplash.com/photo-1549317661-bd32c8ce0db2?w=600&q=80') RETURNING id`, [e1, c1.rows[0].id]
    );
    const v2 = await pool.query(
      `INSERT INTO vehiculos (empresa_id, conductor_id, placa, modelo, tipo_carroceria, capacidad_asientos, foto_url)
       VALUES ($1, $2, 'M2K-410', 'Hyundai H1 Minivan Plata', 'minivan', 7,
       'https://images.unsplash.com/photo-1559416523-140ddc3d238c?w=600&q=80') RETURNING id`, [e1, c1.rows[0].id]
    );
    const v3 = await pool.query(
      `INSERT INTO vehiculos (empresa_id, conductor_id, placa, modelo, tipo_carroceria, capacidad_asientos, foto_url)
       VALUES ($1, $2, 'S1A-774', 'Toyota Avanza Gris', 'minivan', 6,
       'https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?w=600&q=80') RETURNING id`, [e2, c2.rows[0].id]
    );

    const s1 = await pool.query(
      `INSERT INTO salidas (empresa_id, ruta_id, vehiculo_id, asientos_totales, asientos_ocupados, lat_actual, lng_actual)
       VALUES ($1, $2, $3, 4, 2, -8.1886, -76.5125) RETURNING id`, [e1, r1.rows[0].id, v1.rows[0].id]
    );
    await pool.query(
      `INSERT INTO reservas (codigo_rastreo, salida_id, empresa_id, nombre_pasajero, numero_asiento, origen_venta, receptor_pago, metodo_pago, estado_pago, monto, lat_recojo, lng_recojo, referencia_recojo)
       VALUES 
       ('VJ-10201', $1, $2, 'Carlos Mendoza', 1, 'paradero', 'secretaria', 'efectivo', 'confirmado', 45.00, NULL, NULL, 'En paradero central'),
       ('VJ-10202', $1, $2, 'Lucía Paredes', 2, 'app', 'conductor', 'efectivo', 'pendiente', 45.00, -8.1852, -76.5148, 'Frente a Plaza de Armas Tocache')`,
      [s1.rows[0].id, e1]
    );

    await pool.query(`INSERT INTO salidas (empresa_id, ruta_id, vehiculo_id, asientos_totales, asientos_ocupados, lat_actual, lng_actual) VALUES ($1, $2, $3, 6, 0, -8.1890, -76.5110)`, [e2, r3.rows[0].id, v3.rows[0].id]);
    await pool.query(`INSERT INTO salidas (empresa_id, ruta_id, vehiculo_id, asientos_totales, asientos_ocupados, lat_actual, lng_actual) VALUES ($1, $2, $3, 7, 0, -8.1886, -76.5125)`, [e1, r2.rows[0].id, v2.rows[0].id]);

    io.emit('actualizacion_salidas', { tipo: 'seed' });
    res.json({ mensaje: '✅ Datos demo cargados con fotos de vehículos, conductores y ubicaciones GPS' });
  } catch (error) {
    res.status(500).json({ error: 'Error cargando datos demo: ' + error.message });
  }
});

// ==========================================================
// GESTIÓN B2B: CLOUDINARY + ALTA DE EMPRESAS, RUTAS, FLOTA
// ==========================================================

// 10. Subir foto real (Vehículo, Conductor o Logo) a Cloudinary
router.post('/upload', upload.single('imagen'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen.' });

    const b64 = Buffer.from(req.file.buffer).toString('base64');
    const dataURI = `data:${req.file.mimetype};base64,${b64}`;

    const result = await cloudinary.uploader.upload(dataURI, {
      folder: 'Viajeros',
      transformation: [{ width: 800, crop: 'limit', quality: 'auto' }]
    });

    res.json({ url: result.secure_url });
  } catch (error) {
    console.error('Error subiendo a Cloudinary:', error);
    res.status(500).json({ error: 'Error al subir imagen a Cloudinary: ' + error.message });
  }
});

// 11. Registrar una nueva Empresa de Transporte con ubicación geográfica exacta
router.post('/empresas', async (req, res) => {
  const pool = req.app.get('pool');
  const {
    nombre,
    ruc,
    pais = 'Perú',
    region,
    provincia,
    ciudad_base,
    direccion_paradero,
    lat_base,
    lng_base,
    telefono_central,
    yape_numero
  } = req.body;

  if (!nombre || !ciudad_base) {
    return res.status(400).json({ error: 'Nombre de empresa y distrito/ciudad base son obligatorios.' });
  }

  const slug = nombre
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') + '-' + Math.floor(100 + Math.random() * 900);

  try {
    const result = await pool.query(
      `INSERT INTO empresas (
        nombre, slug, ruc, pais, region, provincia, ciudad_base,
        direccion_paradero, lat_base, lng_base, telefono_central, yape_numero
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [
        nombre.trim(),
        slug,
        ruc || null,
        pais,
        region || null,
        provincia || null,
        ciudad_base.trim(),
        direccion_paradero || null,
        lat_base || null,
        lng_base || null,
        telefono_central || null,
        yape_numero || telefono_central || null
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error registrando empresa: ' + error.message });
  }
});

// 11B. Auto-registro público de una nueva Empresa + creación automática de su Admin
router.post('/auth/registro-empresa', async (req, res) => {
  const pool = req.app.get('pool');
  const {
    nombre_empresa, ruc, ciudad_base, direccion_paradero,
    nombre_admin, telefono, password
  } = req.body;

  if (!nombre_empresa || !ciudad_base || !nombre_admin || !telefono || !password) {
    return res.status(400).json({ error: 'Completa todos los campos obligatorios.' });
  }

  const slug = nombre_empresa
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') + '-' + Math.floor(100 + Math.random() * 900);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verificar si el celular ya existe
    const existeUser = await client.query('SELECT id FROM usuarios WHERE telefono = $1', [telefono.trim()]);
    if (existeUser.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Ese número de celular ya está registrado en Viajeros.' });
    }

    // 1. Crear la empresa
    const empRes = await client.query(
      `INSERT INTO empresas (nombre, slug, ruc, pais, ciudad_base, direccion_paradero, telefono_central, yape_numero)
       VALUES ($1, $2, $3, 'Perú', $4, $5, $6, $6)
       RETURNING id, nombre`,
      [nombre_empresa.trim(), slug, ruc || null, ciudad_base.trim(), direccion_paradero || null, telefono.trim()]
    );
    const nuevaEmpresa = empRes.rows[0];

    // 2. Crear su usuario Administrador vinculado exclusivamente a esa empresa
    const hash = await bcrypt.hash(password, 10);
    const userRes = await client.query(
      `INSERT INTO usuarios (empresa_id, nombre_completo, telefono, password_hash, rol, activo)
       VALUES ($1, $2, $3, $4, 'admin_empresa', TRUE)
       RETURNING id, empresa_id, nombre_completo, rol`,
      [nuevaEmpresa.id, nombre_admin.trim(), telefono.trim(), hash]
    );

    await client.query('COMMIT');

    const payloadToken = {
      id: userRes.rows[0].id,
      empresa_id: nuevaEmpresa.id,
      rol: 'admin_empresa',
      nombre_completo: userRes.rows[0].nombre_completo,
      empresa_nombre: nuevaEmpresa.nombre
    };
    const token = jwt.sign(payloadToken, JWT_SECRET, { expiresIn: '7d' });

    res.json({ ok: true, token, usuario: payloadToken });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Error registrando empresa: ' + error.message });
  } finally {
    client.release();
  }
});

// 11C. Editar datos propios de una empresa (Ubicación geográfica completa + GPS + Datos comerciales)
router.put('/empresas/:id', autenticarToken, async (req, res) => {
  const pool = req.app.get('pool');
  const { id } = req.params;
  const {
    nombre, ruc, pais, region, provincia, ciudad_base,
    direccion_paradero, telefono_central, yape_numero, lat_base, lng_base
  } = req.body;

  if (req.usuario.rol !== 'superadmin' && Number(req.usuario.empresa_id) !== Number(id)) {
    return res.status(403).json({ error: 'No tienes permiso para modificar otra empresa.' });
  }

  try {
    const result = await pool.query(
      `UPDATE empresas SET
        nombre = COALESCE($1, nombre),
        ruc = COALESCE($2, ruc),
        pais = COALESCE($3, pais),
        region = COALESCE($4, region),
        provincia = COALESCE($5, provincia),
        ciudad_base = COALESCE($6, ciudad_base),
        direccion_paradero = COALESCE($7, direccion_paradero),
        telefono_central = COALESCE($8, telefono_central),
        yape_numero = COALESCE($9, yape_numero),
        lat_base = COALESCE($10, lat_base),
        lng_base = COALESCE($11, lng_base)
       WHERE id = $12
       RETURNING *`,
      [nombre, ruc, pais, region, provincia, ciudad_base, direccion_paradero, telefono_central, yape_numero, lat_base, lng_base, id]
    );
    res.json({ ok: true, empresa: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Error actualizando empresa: ' + error.message });
  }
});

// 12. Crear nueva Ruta para una Empresa
router.post('/rutas', async (req, res) => {
  const pool = req.app.get('pool');
  const { empresa_id, origen, destino, precio_asiento, duracion_estimada } = req.body;

  if (!empresa_id || !origen || !destino || !precio_asiento) {
    return res.status(400).json({ error: 'Completa empresa, origen, destino y precio.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO rutas (empresa_id, origen, destino, precio_asiento, duracion_estimada)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [empresa_id, origen.trim(), destino.trim(), Number(precio_asiento), duracion_estimada || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error creando ruta: ' + error.message });
  }
});

// 13. Registrar Conductor o Llenador con foto en Cloudinary
router.post('/personal', async (req, res) => {
  const pool = req.app.get('pool');
  const { empresa_id, nombre_completo, dni, telefono, licencia_conducir, foto_url, rol = 'conductor' } = req.body;

  if (!empresa_id || !nombre_completo || !telefono) {
    return res.status(400).json({ error: 'Empresa, nombre completo y teléfono son obligatorios.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO usuarios (empresa_id, nombre_completo, dni, telefono, licencia_conducir, foto_url, password_hash, rol)
       VALUES ($1, $2, $3, $4, $5, $6, 'Viajeros2026', $7)
       ON CONFLICT (telefono) DO UPDATE SET
         empresa_id = EXCLUDED.empresa_id,
         nombre_completo = EXCLUDED.nombre_completo,
         dni = COALESCE(EXCLUDED.dni, usuarios.dni),
         licencia_conducir = EXCLUDED.licencia_conducir,
         foto_url = COALESCE(EXCLUDED.foto_url, usuarios.foto_url)
       RETURNING *`,
      [empresa_id, nombre_completo.trim(), dni || null, telefono.trim(), licencia_conducir || null, foto_url || null, rol || 'conductor']
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error registrando personal (verifica que el teléfono no esté repetido): ' + error.message });
  }
});

// 14. Registrar Vehículo con foto real en Cloudinary y conductor asignado
router.post('/vehiculos', async (req, res) => {
  const pool = req.app.get('pool');
  const { empresa_id, conductor_id, placa, modelo, tipo_carroceria = 'sedan', capacidad_asientos = 4, foto_url } = req.body;

  if (!empresa_id || !placa || !modelo) {
    return res.status(400).json({ error: 'Empresa, placa y modelo del vehículo son obligatorios.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO vehiculos (empresa_id, conductor_id, placa, modelo, tipo_carroceria, capacidad_asientos, foto_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        empresa_id,
        conductor_id || null,
        placa.trim().toUpperCase(),
        modelo.trim(),
        tipo_carroceria,
        Number(capacidad_asientos),
        foto_url || null
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error registrando vehículo: ' + error.message });
  }
});

// 15. Asignar o cambiar conductor de un vehículo existente
router.patch('/vehiculos/:id/conductor', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { id } = req.params;
  const { conductor_id } = req.body;

  try {
    const result = await pool.query(
      'UPDATE vehiculos SET conductor_id = $1 WHERE id = $2 RETURNING *',
      [conductor_id || null, id]
    );
    io.emit('actualizacion_salidas', { tipo: 'cambio_conductor', vehiculo_id: Number(id) });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: 'Error asignando conductor: ' + error.message });
  }
});

// 16. Eliminar vehículo de la flota (si no tiene salidas activas)
router.delete('/vehiculos/:id', async (req, res) => {
  const pool = req.app.get('pool');
  const { id } = req.params;

  try {
    const enUso = await pool.query(
      "SELECT id FROM salidas WHERE vehiculo_id = $1 AND estado IN ('abierta', 'en_ruta') LIMIT 1",
      [id]
    );
    if (enUso.rows.length > 0) {
      return res.status(400).json({ error: 'No puedes eliminar este vehículo porque tiene una salida activa en cola o en ruta.' });
    }

    await pool.query('DELETE FROM salidas WHERE vehiculo_id = $1', [id]);
    await pool.query('DELETE FROM vehiculos WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Error eliminando vehículo: ' + error.message });
  }
});

// 17. Eliminar conductor de la empresa
router.delete('/conductores/:id', async (req, res) => {
  const pool = req.app.get('pool');
  const { id } = req.params;
  try {
    await pool.query('UPDATE vehiculos SET conductor_id = NULL WHERE conductor_id = $1', [id]);
    await pool.query('DELETE FROM usuarios WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Error eliminando conductor: ' + error.message });
  }
});

// 18. Confirmar ubicación GPS de recojo desde enlace enviado por WhatsApp al pasajero
router.patch('/reservas/recojo/:token', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { token } = req.params;
  const { lat_recojo, lng_recojo, referencia_recojo } = req.body;

  if (!lat_recojo || !lng_recojo) {
    return res.status(400).json({ error: 'Coordenadas GPS requeridas.' });
  }

  try {
    const result = await pool.query(
      `UPDATE reservas
       SET lat_recojo = $1,
           lng_recojo = $2,
           referencia_recojo = COALESCE(NULLIF($3, ''), referencia_recojo, 'Ubicación enviada por WhatsApp')
       WHERE codigo_rastreo = $4
       RETURNING *`,
      [lat_recojo, lng_recojo, referencia_recojo || '', token]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Enlace de reserva no válido o expirado.' });
    }

    const reserva = result.rows[0];
    io.emit('actualizacion_salidas', { tipo: 'gps_recojo_confirmado', salida_id: reserva.salida_id });
    res.json({ ok: true, reserva });
  } catch (error) {
    res.status(500).json({ error: 'Error guardando ubicación de recojo: ' + error.message });
  }
});

// 19. Iniciar Sesión por Rol (Superadmin, Admin Empresa, Llenador, Conductor)
router.post('/auth/login', async (req, res) => {
  const pool = req.app.get('pool');
  const { telefono, password } = req.body;

  if (!telefono || !password) {
    return res.status(400).json({ error: 'Ingresa tu número de celular y contraseña.' });
  }

  try {
    const result = await pool.query(
      `SELECT u.id, u.empresa_id, u.nombre_completo, u.telefono, u.rol, u.password_hash, u.activo,
              e.nombre AS empresa_nombre
       FROM usuarios u
       LEFT JOIN empresas e ON u.empresa_id = e.id
       WHERE u.telefono = $1`,
      [telefono.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Celular no registrado en Viajeros.' });
    }

    const user = result.rows[0];
    if (!user.activo) {
      return res.status(403).json({ error: 'Tu usuario está desactivado. Contacta al administrador.' });
    }

    // Validar contraseña con bcrypt (o coincidencia directa si fue creada sin hash en pruebas)
    const passwordValida = user.password_hash.startsWith('$2')
      ? await bcrypt.compare(password, user.password_hash)
      : password === user.password_hash;

    if (!passwordValida) {
      return res.status(401).json({ error: 'Contraseña incorrecta.' });
    }

    const payloadToken = {
      id: user.id,
      empresa_id: user.empresa_id,
      rol: user.rol,
      nombre_completo: user.nombre_completo,
      empresa_nombre: user.empresa_nombre || 'Viajeros Central'
    };

    const token = jwt.sign(payloadToken, JWT_SECRET, { expiresIn: '7d' });
    res.json({ ok: true, token, usuario: payloadToken });
  } catch (error) {
    res.status(500).json({ error: 'Error al iniciar sesión: ' + error.message });
  }
});

// 20. Crear o actualizar acceso (contraseña y rol) para un usuario de la empresa
router.post('/auth/crear-usuario', async (req, res) => {
  const pool = req.app.get('pool');
  const { empresa_id, nombre_completo, telefono, password, rol, licencia_conducir } = req.body;

  if (!nombre_completo || !telefono || !password || !rol) {
    return res.status(400).json({ error: 'Completa nombre, celular, contraseña y rol.' });
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO usuarios (empresa_id, nombre_completo, telefono, password_hash, rol, licencia_conducir, activo)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       ON CONFLICT (telefono) DO UPDATE SET
         empresa_id = EXCLUDED.empresa_id,
         nombre_completo = EXCLUDED.nombre_completo,
         password_hash = EXCLUDED.password_hash,
         rol = EXCLUDED.rol,
         licencia_conducir = COALESCE(EXCLUDED.licencia_conducir, usuarios.licencia_conducir),
         activo = TRUE
       RETURNING id, empresa_id, nombre_completo, telefono, rol`,
      [empresa_id || null, nombre_completo.trim(), telefono.trim(), hash, rol, licencia_conducir || null]
    );

    res.json({ ok: true, usuario: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Error guardando usuario: ' + error.message });
  }
});

// Subir comprobante Yape/Plin (pasajero) o validar pago (llenador/secretaría)
router.patch('/reservas/:id/pago', async (req, res) => {
  const pool = req.app.get('pool');
  const io = req.app.get('io');
  const { id } = req.params;
  const { estado_pago, comprobante_url } = req.body;

  try {
    const resActual = await pool.query('SELECT * FROM reservas WHERE id = $1', [id]);
    if (resActual.rows.length === 0) return res.status(404).json({ error: 'Reserva no encontrada' });
    const reserva = resActual.rows[0];

    const nuevoEstado = ['pendiente', 'confirmado', 'rechazado'].includes(estado_pago)
      ? estado_pago
      : reserva.estado_pago;
    const nuevoComprobante = comprobante_url !== undefined ? comprobante_url : reserva.comprobante_url;

    // Actualizar toda la reserva familiar vinculada por el mismo código base
    const codigoBase = (reserva.codigo_rastreo || '').split('-').slice(0, 2).join('-');
    const updated = await pool.query(
      `UPDATE reservas
       SET estado_pago = $1, comprobante_url = COALESCE($2, comprobante_url)
       WHERE id = $3 OR (codigo_rastreo LIKE $4 AND salida_id = $5)
       RETURNING *`,
      [nuevoEstado, nuevoComprobante, id, `${codigoBase}%`, reserva.salida_id]
    );

    if (io) io.emit('actualizacion_salidas', { salida_id: reserva.salida_id });
    res.json({ ok: true, reservas: updated.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// Reporte de Caja Diaria y Liquidaciones por Empresa y Fecha
router.get('/empresas/:id/caja-diaria', async (req, res) => {
  const pool = req.app.get('pool');
  const { id } = req.params;
  const fecha = req.query.fecha || new Date().toISOString().slice(0, 10);

  try {
    const resumenReservas = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE estado_pago != 'rechazado') AS total_pasajes,
         COALESCE(SUM(monto) FILTER (WHERE estado_pago != 'rechazado'), 0) AS total_vendido,
         COALESCE(SUM(monto) FILTER (WHERE receptor_pago = 'secretaria' AND estado_pago = 'confirmado'), 0) AS recaudado_ventanilla,
         COALESCE(SUM(monto) FILTER (WHERE receptor_pago = 'secretaria' AND estado_pago = 'pendiente'), 0) AS pendiente_yape,
         COALESCE(SUM(monto) FILTER (WHERE receptor_pago = 'conductor' AND estado_pago != 'rechazado'), 0) AS cobro_conductor,
         COALESCE(SUM(monto) FILTER (WHERE metodo_pago IN ('yape', 'plin') AND estado_pago != 'rechazado'), 0) AS total_digital
       FROM reservas
       WHERE empresa_id = $1 AND DATE(creado_en AT TIME ZONE 'America/Lima') = $2`,
      [id, fecha]
    );

    const resumenSalidas = await pool.query(
      `SELECT
         COUNT(*) AS total_salidas,
         COALESCE(SUM(comision_llenador_cobrada), 0) AS total_comision_llenador,
         COALESCE(SUM(derecho_salida_cobrado), 0) AS total_derecho_salida
       FROM salidas
       WHERE empresa_id = $1 AND DATE(creado_en AT TIME ZONE 'America/Lima') = $2`,
      [id, fecha]
    );

    const detalleMovimientos = await pool.query(
      `SELECT r.id, r.codigo_rastreo, r.nombre_pasajero, r.numero_asiento, r.monto,
              r.receptor_pago, r.metodo_pago, r.estado_pago, r.comprobante_url,
              TO_CHAR(r.creado_en AT TIME ZONE 'America/Lima', 'HH24:MI') AS hora,
              ru.origen, ru.destino, v.placa
       FROM reservas r
       JOIN salidas s ON s.id = r.salida_id
       JOIN rutas ru ON ru.id = s.ruta_id
       JOIN vehiculos v ON v.id = s.vehiculo_id
       WHERE r.empresa_id = $1 AND DATE(r.creado_en AT TIME ZONE 'America/Lima') = $2
       ORDER BY r.creado_en DESC`,
      [id, fecha]
    );

    res.json({
      fecha,
      resumen: resumenReservas.rows[0],
      salidas: resumenSalidas.rows[0],
      movimientos: detalleMovimientos.rows
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;