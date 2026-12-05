const {
  z,
  id,
  routeId,
  pathId,
  label,
  time,
  body,
  endpoint,
  manages,
  ownedEvent,
  approved,
  upcoming,
  fail,
} = require('../http');
const { roster } = require('./clubs');
const { managedIds } = require('./community');
const { overlaps } = require('./events');
function openShift(s) {
  if (s.cancelled || s.starts_at <= new Date()) fail(409, 'Shift is closed');
}
function volunteers(router) {
  router.post(
    '/events/:id/shifts',
    endpoint(
      'coordinator',
      async (db, req) => {
        const e = await db.touch('events', routeId(req));
        await manages(db, req, e.club_id);
        upcoming(e);
        if (e.status === 'cancelled') fail(409, 'Cancelled event');
        const s = body(req, { title: label, location: label, starts_at: time, ends_at: time, slots: id });
        if (s.starts_at < e.starts_at || s.ends_at > e.ends_at || s.ends_at <= s.starts_at)
          fail(400, 'Shift must fit inside the event');
        return db.insert('shifts', { ...s, event_id: e.id, accepted: 0, cancelled: false });
      },
      201,
    ),
  );
  router.get(
    '/shifts',
    endpoint(null, async (db, req) => {
      const filter = { cancelled: false, starts_at: { $gt: new Date() } };
      if (req.query.event_id !== undefined) filter.event_id = pathId(req.query.event_id);
      const shifts = await db.list('shifts', filter, { starts_at: 1, _id: 1 });
      const events = await db.byIds(
        'events',
        shifts.map((s) => s.event_id),
        { title: 1, status: 1 },
      );
      return shifts
        .filter((s) => events.get(s.event_id).status === 'approved')
        .map((s) => ({ ...s, event_title: events.get(s.event_id).title, slots_left: s.slots - s.accepted }));
    }),
  );
  router.get(
    '/events/:id/shifts',
    endpoint('coordinator', async (db, req) => {
      const e = await ownedEvent(db, req);
      return db.list('shifts', { event_id: e.id }, { starts_at: 1, _id: 1 });
    }),
  );
  router.delete(
    '/shifts/:id',
    endpoint('coordinator', async (db, req) => {
      const s = await db.get('shifts', routeId(req)),
        e = await db.get('events', s.event_id);
      await manages(db, req, e.club_id);
      openShift(s);
      return db.set('shifts', s.id, { cancelled: true });
    }),
  );
  router.post(
    '/shifts/:id/applications',
    endpoint(
      'student',
      async (db, req) => {
        const s = await db.touch('shifts', routeId(req)),
          e = await db.get('events', s.event_id);
        approved(e);
        openShift(s);
        return db.insert('applications', { shift_id: s.id, student_id: req.user.id, status: 'pending' });
      },
      201,
    ),
  );
  router.get(
    '/shifts/:id/applications',
    endpoint('coordinator', async (db, req) => {
      const s = await db.get('shifts', routeId(req)),
        e = await db.get('events', s.event_id);
      await manages(db, req, e.club_id);
      return roster(db, 'applications', { shift_id: s.id }, { _id: 1 });
    }),
  );
  router.patch(
    '/applications/:id',
    endpoint('coordinator', async (db, req) => {
      const { status } = body(req, { status: z.enum(['accepted', 'rejected']) });
      const a = await db.get('applications', routeId(req)),
        s = await db.touch('shifts', a.shift_id),
        e = await db.get('events', s.event_id);
      await manages(db, req, e.club_id);
      approved(e);
      openShift(s);
      if (a.status !== 'pending') fail(409, 'Application already reviewed');
      if (status === 'accepted') {
        if (s.accepted >= s.slots) fail(409, 'Shift is full');
        await db.change('shifts', { _id: s.id }, { $inc: { accepted: 1 } });
      }
      return db.set('applications', a.id, { status });
    }),
  );
  router.get(
    '/me/shifts',
    endpoint('student', async (db, req) => {
      const apps = await db.list('applications', { student_id: req.user.id });
      const shifts = await db.byIds(
        'shifts',
        apps.map((a) => a.shift_id),
      );
      const events = await db.byIds(
        'events',
        [...shifts.values()].map((s) => s.event_id),
        { title: 1, status: 1 },
      );
      return apps
        .map((a) => {
          const s = shifts.get(a.shift_id),
            e = events.get(s.event_id);
          return {
            ...s,
            event_title: e.title,
            event_status: e.status,
            application_id: a.id,
            application_status: a.status,
          };
        })
        .sort((a, b) => a.starts_at - b.starts_at);
    }),
  );
}
function resources(router) {
  router.post(
    '/resources',
    endpoint(
      'coordinator',
      async (db, req) => {
        const r = body(req, { owner_club_id: id, name: label });
        await manages(db, req, r.owner_club_id);
        return db.insert('resources', { ...r, owner_name: (await db.get('clubs', r.owner_club_id)).name });
      },
      201,
    ),
  );
  router.get(
    '/resources',
    endpoint('coordinator', (db) => db.list('resources', {}, { name: 1 })),
  );
  router.post(
    '/events/:id/loans',
    endpoint(
      'coordinator',
      async (db, req) => {
        const e = await db.touch('events', routeId(req));
        await manages(db, req, e.club_id);
        upcoming(e);
        if (e.status === 'cancelled') fail(409, 'Cancelled event');
        const { resource_id } = body(req, { resource_id: id }),
          r = await db.get('resources', resource_id);
        return db.insert('loans', {
          event_id: e.id,
          resource_id,
          club_id: e.club_id,
          owner_club_id: r.owner_club_id,
          resource_name: r.name,
          status: 'requested',
          picked_up_at: null,
          returned_at: null,
        });
      },
      201,
    ),
  );
  router.get(
    '/loans',
    endpoint('coordinator', async (db, req) => {
      const mine = { $in: await managedIds(db, req) };
      const loans = await db.list('loans', { $or: [{ club_id: mine }, { owner_club_id: mine }] });
      const events = await db.byIds(
        'events',
        loans.map((l) => l.event_id),
        { title: 1, starts_at: 1, ends_at: 1 },
      );
      return loans
        .map((l) => {
          const e = events.get(l.event_id);
          return { ...l, title: e.title, starts_at: e.starts_at, ends_at: e.ends_at };
        })
        .sort((a, b) => a.starts_at - b.starts_at || a.id - b.id);
    }),
  );
  router.patch(
    '/loans/:id',
    endpoint('coordinator', async (db, req) => {
      const { status } = body(req, {
        status: z.enum(['approved', 'rejected', 'picked_up', 'returned', 'cancelled']),
      });
      const loan = await db.get('loans', routeId(req));
      const e = await db.touch('events', loan.event_id);
      await manages(db, req, status === 'cancelled' ? e.club_id : loan.owner_club_id);
      const from = {
        approved: ['requested'],
        rejected: ['requested'],
        picked_up: ['approved'],
        returned: ['picked_up'],
        cancelled: ['requested', 'approved'],
      };
      if (!from[status].includes(loan.status)) fail(409, 'Invalid loan transition');
      const patch = { status };
      if (status === 'approved' || status === 'picked_up') {
        approved(e);
        if (e.ends_at <= new Date()) fail(409, 'Event has ended');
        await db.touch('resources', loan.resource_id);
        const blocked = [overlaps(e)];
        if (status === 'picked_up') blocked.push({ status: 'picked_up' });
        const bookings = await db.list('loans', {
          _id: { $ne: loan.id },
          resource_id: loan.resource_id,
          status: { $in: ['approved', 'picked_up'] },
          $or: blocked,
        });
        if (bookings.length)
          fail(409, 'Equipment already booked or in use', {
            conflicts: bookings.map((l) => ({
              id: l.event_id,
              title: l.title,
              starts_at: l.starts_at,
              ends_at: l.ends_at,
            })),
          });
        Object.assign(patch, { title: e.title, starts_at: e.starts_at, ends_at: e.ends_at });
      }
      if (status === 'picked_up') patch.picked_up_at = new Date();
      if (status === 'returned') patch.returned_at = new Date();
      return db.set('loans', loan.id, patch);
    }),
  );
}
module.exports = { volunteers, resources };
