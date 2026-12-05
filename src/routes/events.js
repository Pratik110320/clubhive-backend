const {
  z,
  id,
  routeId,
  pathId,
  label,
  description,
  time,
  body,
  endpoint,
  manages,
  ownedEvent,
  upcoming,
  fail,
} = require('../http');
const fields = {
  title: label,
  description: description.default(''),
  venue_id: id,
  starts_at: time,
  ends_at: time,
  capacity: id,
  reserved_seats: z.number().int().nonnegative().default(0),
};
function validate(e) {
  if (e.ends_at <= e.starts_at) fail(400, 'End must follow start');
  if (e.reserved_seats > e.capacity) fail(400, 'Reserved seats exceed capacity');
  upcoming(e);
}
async function createEvent(db, club, input, status = 'draft') {
  const venue = await db.get('venues', input.venue_id);
  return db.insert('events', {
    ...input,
    club_id: club.id,
    club_name: club.name,
    venue_name: venue.name,
    status,
    review_reason: null,
    confirmed: 0,
    waitlisted: 0,
    newcomers: 0,
    co_hosts: [],
  });
}
async function draft(db, clubId, input) {
  validate(input);
  return createEvent(db, await db.get('clubs', clubId), input);
}
function eventView(e) {
  const { newcomers, ...fields } = e;
  const seats_left = e.capacity - e.confirmed;
  const reserved_remaining =
    e.starts_at - Date.now() > 86400000 ? Math.min(seats_left, Math.max(0, e.reserved_seats - newcomers)) : 0;
  return { ...fields, seats_left, reserved_remaining };
}
const summary = { title: 1, venue_id: 1, starts_at: 1, ends_at: 1 };
const overlaps = (e) => ({ starts_at: { $lt: e.ends_at }, ends_at: { $gt: e.starts_at } });
const conflicts = (db, e) =>
  db.list(
    'events',
    { _id: { $ne: e.id }, venue_id: e.venue_id, status: 'approved', ...overlaps(e) },
    { starts_at: 1 },
    summary,
  );
async function releaseLoans(db, e, status) {
  if (await db.find('loans', { event_id: e.id, status: 'picked_up' }))
    fail(409, 'Return checked-out equipment first');
  await db
    .c('loans')
    .updateMany(
      { event_id: e.id, status: { $in: ['approved', 'requested'] } },
      { $set: { status } },
      db.options,
    );
}
function eventRoutes(router) {
  router.get(
    '/events',
    endpoint(null, async (db, req) => {
      const filter = { status: 'approved', ends_at: { $gt: new Date() } };
      if (req.query.club_id !== undefined) filter.club_id = pathId(req.query.club_id);
      return (await db.list('events', filter, { starts_at: 1, _id: 1 })).map(eventView);
    }),
  );
  router.get(
    '/manage/events',
    endpoint('any', async (db, req) => {
      if (req.user.role === 'student') fail(403, 'Staff access required');
      const filter = {};
      if (req.query.status !== undefined)
        filter.status = z
          .enum(['draft', 'pending', 'returned', 'approved', 'cancelled'])
          .parse(req.query.status);
      if (req.user.role === 'coordinator')
        filter.club_id = {
          $in: (await db.list('clubs', { coordinators: req.user.id }, {}, { _id: 1 })).map((c) => c.id),
        };
      return (await db.list('events', filter, { starts_at: 1, _id: 1 })).map(eventView);
    }),
  );
  router.get(
    '/events/:id',
    endpoint(null, async (db, req) => {
      const e = await db.get('events', routeId(req));
      if (e.status !== 'approved' && req.user?.role !== 'admin') {
        if (req.user?.role !== 'coordinator') fail(404, 'Event not found');
        await manages(db, req, e.club_id);
      }
      return eventView(e);
    }),
  );
  router.post(
    '/events',
    endpoint(
      'coordinator',
      async (db, req) => {
        const input = body(req, { club_id: id, ...fields });
        await manages(db, req, input.club_id);
        return draft(db, input.club_id, input);
      },
      201,
    ),
  );
  router.patch(
    '/events/:id',
    endpoint('coordinator', async (db, req) => {
      const e = await ownedEvent(db, req);
      const parsed = z.strictObject(fields).partial().parse(req.body);
      const patch = Object.fromEntries(Object.keys(req.body).map((k) => [k, parsed[k]]));
      if (!Object.keys(patch).length) fail(400, 'Provide event fields to edit');
      if (e.status === 'cancelled') fail(409, 'Cancelled event');
      if (e.status === 'approved') upcoming(e);
      const edited = { ...e, ...patch };
      validate(edited);
      if (e.confirmed > edited.capacity) fail(409, 'Capacity is below existing registrations');
      if (patch.starts_at || patch.ends_at) {
        const shifts = await db.list(
          'shifts',
          {
            event_id: e.id,
            cancelled: false,
            $or: [{ starts_at: { $lt: edited.starts_at } }, { ends_at: { $gt: edited.ends_at } }],
          },
          {},
          { _id: 1 },
        );
        if (shifts.length) fail(409, 'Cancel shifts outside the new event times first', { shifts });
      }
      if (patch.venue_id) patch.venue_name = (await db.get('venues', patch.venue_id)).name;
      if (e.status === 'approved') await releaseLoans(db, e, 'requested');
      return db.set('events', e.id, { ...patch, status: 'draft', review_reason: null });
    }),
  );
  router.post(
    '/events/:id/submit',
    endpoint('coordinator', async (db, req) => {
      const e = await ownedEvent(db, req);
      if (!['draft', 'returned'].includes(e.status)) fail(409, 'Submit a draft or returned event');
      upcoming(e);
      return db.set('events', e.id, { status: 'pending', review_reason: null });
    }),
  );
  router.get(
    '/events/:id/conflicts',
    endpoint('any', async (db, req) => {
      const e = await db.get('events', routeId(req));
      if (req.user.role !== 'admin') await manages(db, req, e.club_id);
      return conflicts(db, e);
    }),
  );
  router.post(
    '/events/:id/review',
    endpoint('admin', async (db, req) => {
      const { decision, reason } = body(req, {
        decision: z.enum(['approve', 'return']),
        reason: description.optional(),
      });
      const e = await db.get('events', routeId(req));
      if (e.status !== 'pending') fail(409, 'Only pending events can be reviewed');
      if (decision === 'return') {
        if (!reason) fail(400, 'Provide a reason for revision');
        return db.set('events', e.id, { status: 'returned', review_reason: reason });
      }
      upcoming(e);
      // Two approvals for the same venue must write the same document to prevent snapshot write skew.
      await db.touch('venues', e.venue_id);
      const bookings = await conflicts(db, e);
      if (bookings.length) fail(409, 'Venue already booked', { conflicts: bookings });
      return db.set('events', e.id, { status: 'approved' });
    }),
  );
  router.post(
    '/events/:id/cancel',
    endpoint('any', async (db, req) => {
      const e = await db.get('events', routeId(req));
      if (req.user.role !== 'admin') await manages(db, req, e.club_id);
      upcoming(e);
      await releaseLoans(db, e, 'cancelled');
      await db
        .c('registrations')
        .updateMany({ event_id: e.id }, { $set: { status: 'cancelled' } }, db.options);
      await db.c('shifts').updateMany({ event_id: e.id }, { $set: { cancelled: true } }, db.options);
      return db.set('events', e.id, { status: 'cancelled', confirmed: 0, newcomers: 0, waitlisted: 0 });
    }),
  );
}
module.exports = { eventRoutes, fields, draft, createEvent, overlaps, summary };
