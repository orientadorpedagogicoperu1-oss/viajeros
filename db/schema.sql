-- ==========================================================
-- ESQUEMA MULTI-EMPRESA (MULTI-TENANT) - Viajeros SAAS
-- ==========================================================

CREATE TABLE IF NOT EXISTS empresas (
    id SERIAL PRIMARY KEY,
    nombre VARCHAR(120) NOT NULL,
    slug VARCHAR(120) UNIQUE NOT NULL,
    ruc VARCHAR(15),
    pais VARCHAR(60) DEFAULT 'Perú',
    region VARCHAR(80),
    provincia VARCHAR(80),
    ciudad_base VARCHAR(100) NOT NULL,
    direccion_paradero TEXT,
    lat_base DOUBLE PRECISION,
    lng_base DOUBLE PRECISION,
    telefono_central VARCHAR(25),
    logo_url TEXT,
    yape_numero VARCHAR(20),
    yape_qr_url TEXT,
    permite_pago_conductor BOOLEAN DEFAULT TRUE,
    permite_pago_ventanilla BOOLEAN DEFAULT TRUE,
    cobra_comision_llenador BOOLEAN DEFAULT TRUE,
    tipo_comision_llenador VARCHAR(20) DEFAULT 'fijo' CHECK (tipo_comision_llenador IN ('fijo', 'por_pasajero')),
    monto_comision_llenador NUMERIC(10,2) DEFAULT 5.00,
    cobra_derecho_salida BOOLEAN DEFAULT TRUE,
    monto_derecho_salida NUMERIC(10,2) DEFAULT 10.00,
    activa BOOLEAN DEFAULT TRUE,
    creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE empresas ADD COLUMN IF NOT EXISTS pais VARCHAR(60) DEFAULT 'Perú';
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS region VARCHAR(80);
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS provincia VARCHAR(80);
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS direccion_paradero TEXT;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS lat_base DOUBLE PRECISION;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS lng_base DOUBLE PRECISION;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS permite_pago_conductor BOOLEAN DEFAULT TRUE;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS permite_pago_ventanilla BOOLEAN DEFAULT TRUE;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS cobra_comision_llenador BOOLEAN DEFAULT TRUE;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS tipo_comision_llenador VARCHAR(20) DEFAULT 'fijo';
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS monto_comision_llenador NUMERIC(10,2) DEFAULT 5.00;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS cobra_derecho_salida BOOLEAN DEFAULT TRUE;
ALTER TABLE empresas ADD COLUMN IF NOT EXISTS monto_derecho_salida NUMERIC(10,2) DEFAULT 10.00;

CREATE TABLE IF NOT EXISTS usuarios (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER REFERENCES empresas(id) ON DELETE CASCADE,
    nombre_completo VARCHAR(120) NOT NULL,
    dni VARCHAR(15),
    telefono VARCHAR(25) UNIQUE NOT NULL,
    foto_url TEXT,
    licencia_conducir VARCHAR(30),
    password_hash TEXT NOT NULL,
    rol VARCHAR(30) NOT NULL CHECK (rol IN ('superadmin', 'admin_empresa', 'llenador', 'conductor', 'pasajero')),
    activo BOOLEAN DEFAULT TRUE,
    creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS foto_url TEXT;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS licencia_conducir VARCHAR(30);

CREATE TABLE IF NOT EXISTS rutas (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    origen VARCHAR(100) NOT NULL,
    destino VARCHAR(100) NOT NULL,
    precio_asiento NUMERIC(10,2) NOT NULL,
    duracion_estimada VARCHAR(40),
    activa BOOLEAN DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS vehiculos (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    conductor_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    placa VARCHAR(15) NOT NULL,
    modelo VARCHAR(80) NOT NULL,
    tipo_carroceria VARCHAR(30) DEFAULT 'sedan',
    capacidad_asientos INTEGER NOT NULL DEFAULT 4,
    foto_url TEXT,
    activo BOOLEAN DEFAULT TRUE
);

ALTER TABLE vehiculos ADD COLUMN IF NOT EXISTS tipo_carroceria VARCHAR(30) DEFAULT 'sedan';

CREATE TABLE IF NOT EXISTS salidas (
    id SERIAL PRIMARY KEY,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    ruta_id INTEGER NOT NULL REFERENCES rutas(id) ON DELETE CASCADE,
    vehiculo_id INTEGER NOT NULL REFERENCES vehiculos(id) ON DELETE CASCADE,
    llenador_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    estado VARCHAR(30) NOT NULL DEFAULT 'llenando' CHECK (estado IN ('llenando', 'en_ruta', 'finalizado', 'cancelado')),
    asientos_totales INTEGER NOT NULL,
    asientos_ocupados INTEGER NOT NULL DEFAULT 0,
    comision_llenador_cobrada NUMERIC(10,2) DEFAULT 0,
    derecho_salida_cobrado NUMERIC(10,2) DEFAULT 0,
    liquidacion_pagada BOOLEAN DEFAULT FALSE,
    lat_actual DOUBLE PRECISION,
    lng_actual DOUBLE PRECISION,
    ultima_actualizacion_gps TIMESTAMP,
    hora_salida_estimada TIMESTAMP,
    hora_despacho_real TIMESTAMP,
    creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE salidas ADD COLUMN IF NOT EXISTS lat_actual DOUBLE PRECISION;
ALTER TABLE salidas ADD COLUMN IF NOT EXISTS lng_actual DOUBLE PRECISION;
ALTER TABLE salidas ADD COLUMN IF NOT EXISTS ultima_actualizacion_gps TIMESTAMP;

CREATE TABLE IF NOT EXISTS reservas (
    id SERIAL PRIMARY KEY,
    codigo_rastreo VARCHAR(20) UNIQUE,
    salida_id INTEGER NOT NULL REFERENCES salidas(id) ON DELETE CASCADE,
    empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    pasajero_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    nombre_pasajero VARCHAR(120) NOT NULL,
    dni_pasajero VARCHAR(15),
    telefono_pasajero VARCHAR(25),
    numero_asiento INTEGER NOT NULL,
    origen_venta VARCHAR(20) NOT NULL DEFAULT 'app' CHECK (origen_venta IN ('app', 'paradero')),
    receptor_pago VARCHAR(25) NOT NULL DEFAULT 'secretaria' CHECK (receptor_pago IN ('secretaria', 'conductor')),
    metodo_pago VARCHAR(20) NOT NULL DEFAULT 'efectivo' CHECK (metodo_pago IN ('efectivo', 'yape', 'plin')),
    comprobante_url TEXT,
    estado_pago VARCHAR(20) NOT NULL DEFAULT 'pendiente' CHECK (estado_pago IN ('pendiente', 'confirmado', 'rechazado')),
    monto NUMERIC(10,2) NOT NULL,
    lat_recojo DOUBLE PRECISION,
    lng_recojo DOUBLE PRECISION,
    referencia_recojo TEXT,
    creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(salida_id, numero_asiento)
);

ALTER TABLE reservas ADD COLUMN IF NOT EXISTS codigo_rastreo VARCHAR(20) UNIQUE;
ALTER TABLE reservas ADD COLUMN IF NOT EXISTS lat_recojo DOUBLE PRECISION;
ALTER TABLE reservas ADD COLUMN IF NOT EXISTS lng_recojo DOUBLE PRECISION;
ALTER TABLE reservas ADD COLUMN IF NOT EXISTS referencia_recojo TEXT;

CREATE INDEX IF NOT EXISTS idx_salidas_estado ON salidas(estado);
CREATE INDEX IF NOT EXISTS idx_reservas_codigo ON reservas(codigo_rastreo);