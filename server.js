require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const cloudinary = require('cloudinary').v2;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Configuración PostgreSQL (Railway)
const pool = new Pool({
  connectionString: process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Configuración Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Inicializar tablas automáticamente al arrancar
async function inicializarBaseDatos() {
  try {
    const schemaPath = path.join(__dirname, 'db', 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    await pool.query(schemaSql);
    console.log('✅ Base de datos PostgreSQL conectada y tablas de Viajeros verificadas.');
  } catch (error) {
    console.error('❌ Error al inicializar la base de datos:', error.message);
  }
}

// Endpoint de salud y verificación del sistema
app.get('/api/health', async (req, res) => {
  try {
    const dbCheck = await pool.query('SELECT NOW() AS hora_servidor');
    res.json({
      sistema: 'Viajeros SaaS',
      estado: 'operativo',
      base_datos: 'conectada',
      hora_db: dbCheck.rows[0].hora_servidor,
      cloudinary: process.env.CLOUDINARY_CLOUD_NAME ? 'configurado' : 'pendiente'
    });
  } catch (error) {
    res.status(500).json({ estado: 'error', detalle: error.message });
  }
});

// Socket.io para actualización en vivo de asientos y turnos
io.on('connection', (socket) => {
  console.log('Cliente conectado en tiempo real:', socket.id);

  socket.on('unirse_ruta', (rutaKey) => {
    socket.join(rutaKey);
  });

  socket.on('disconnect', () => {
    console.log('Cliente desconectado:', socket.id);
  });
});

// Hacer accesible pool e io en las rutas
app.set('pool', pool);
app.set('io', io);

// Hacer accesible pool e io en las rutas
app.set('pool', pool);
app.set('io', io);

// Rutas de la API Viajeros
const apiRoutes = require('./routes/api');
app.use('/api', apiRoutes);

// Ruta amigable para compartir seguimiento de viaje por WhatsApp
app.get('/rastreo/:codigo', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`🚀 Servidor Viajeros ejecutándose en el puerto ${PORT}`);
  await inicializarBaseDatos();
});