const { z } = require('zod');
const { transaction, store } = require('./db');
function fail(status, message, details) {
  throw Object.assign(new Error(message), { status, details });
}
const id = z.number().int().positive().max(2147483647);
const pathId = (value) => id.parse(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null);
const label = z.string().trim().min(1).max(160);
const description = z.string().trim().max(5000);
const time = z.iso
  .datetime({ offset: true })
  .transform((v) => new Date(v))
  .refine((v) => Number.isFinite(v.getTime()));
const body = (req, shape) => z.strictObject(shape).parse(req.body ?? {});
const routeId = (req) => pathId(req.params.id);
function endpoint(role, handler, status = 200) {
  return async (req, res) => {
    if (role && !req.user) fail(401, 'Log in to continue');
    if (role && role !== 'any' && role !== req.user.role) fail(403, 'Role cannot perform this action');
    const read = ['GET', 'HEAD'].includes(req.method);
    const data = read ? await handler(store, req) : await transaction((db) => handler(db, req));
    res.status(status).json(data);
  };
}
async function manages(db, req, club) {
  if (!(await db.find('clubs', { _id: club, coordinators: req.user.id }, { _id: 1 })))
    fail(403, 'Coordinator assignment required for this club');
}
async function ownedEvent(db, req) {
  const e = await db.get('events', routeId(req));
  await manages(db, req, e.club_id);
  return e;
}
function upcoming(e) {
  if (e.starts_at <= new Date()) fail(409, 'Event has already started');
}
function approved(e) {
  if (e.status !== 'approved') fail(409, 'Event requires approval');
}
module.exports = {
  z,
  id,
  pathId,
  routeId,
  label,
  description,
  time,
  body,
  fail,
  endpoint,
  manages,
  ownedEvent,
  upcoming,
  approved,
};
