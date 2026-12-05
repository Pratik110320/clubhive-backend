const express = require('express');
const { ZodError } = require('zod');
const { ready } = require('./db');
const { identify, authRoutes } = require('./auth');
const { fail } = require('./http');
const clubs = require('./routes/clubs');
const { eventRoutes } = require('./routes/events');
const { participation, campusTimezone } = require('./routes/participation');
const { community } = require('./routes/community');
const { volunteers, resources } = require('./routes/operations');

const app = express();
app.disable('x-powered-by');
app.get('/', (req, res) => res.json({ message: 'ClubHive backend is running' }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const origin = req.get('Origin');
  if (origin) {
    const allowed = (process.env.CLIENT_ORIGINS || '').split(',').map((s) => s.trim());
    const sameOrigin = origin === req.protocol + '://' + req.get('Host');
    if (!sameOrigin && !allowed.includes(origin)) fail(403, 'Client origin is not allowed');
    res
      .vary('Origin')
      .set('Access-Control-Allow-Origin', origin)
      .set('Access-Control-Allow-Credentials', 'true');
  }
  if (req.method === 'OPTIONS') {
    res
      .set('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS')
      .set('Access-Control-Allow-Headers', 'Content-Type')
      .sendStatus(204);
    return;
  }
  next();
});
app.get('/api/config', (req, res) => res.json({ campus_time_zone: campusTimezone() }));
app.use('/api', (req, res, next) => {
  if (!process.env.MONGODB_URI) fail(503, 'Set MONGODB_URI and run npm run migrate');
  next();
});
app.get('/api/ready', async (req, res) => {
  await ready();
  res.json({ ready: true });
});
const api = express.Router();
api.use(express.json({ limit: '32kb' }), identify);
for (const register of [authRoutes, clubs, eventRoutes, participation, community, volunteers, resources])
  register(api);
app.use('/api', api);
app.use((req, res) => res.status(404).json({ error: 'Route not found' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof ZodError)
    return res.status(400).json({
      error: 'Invalid input',
      details: err.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.code === 11000) return res.status(409).json({ error: 'Record already exists' });
  if (err.code === 121) return res.status(400).json({ error: 'Invalid record' });
  if (err.name === 'MongoServerSelectionError' || err.name === 'MongoNetworkError' || err.code === 18)
    return res.status(503).json({ error: 'Database unavailable' });
  if (err.status) return res.status(err.status).json({ error: err.message, details: err.details });
  console.error('Request failed', err.code || err.name);
  return res.status(500).json({ error: 'Internal server error' });
});
module.exports = app;
