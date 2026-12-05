const { DateTime } = require('luxon');
const { store, transaction } = require('../db');
const { z, routeId, body, fail, endpoint, ownedEvent, upcoming, approved, manages } = require('../http');
const { roster } = require('./clubs');
const { overlaps, summary } = require('./events');

async function clashes(db, e, student_id) {
  const pipeline = [
    { $match: { student_id, status: 'confirmed', event_id: { $ne: e.id } } },
    {
      $lookup: {
        from: 'events',
        localField: 'event_id',
        foreignField: '_id',
        pipeline: [{ $match: { status: 'approved', ...overlaps(e) } }, { $project: summary }],
        as: 'event',
      },
    },
    { $unwind: '$event' },
    { $replaceWith: '$event' },
    { $sort: { starts_at: 1 } },
  ];
  return db
    .c('registrations')
    .aggregate(pipeline, db.options)
    .map(({ _id, ...event }) => ({ id: _id, ...event }))
    .toArray();
}
async function firstTimer(db, e, student_id) {
  return !(await db.find(
    'registrations',
    { student_id, club_id: e.club_id, attended_at: { $type: 'date' } },
    { _id: 1 },
  ));
}
// Promotions update the event totals and touch each student in the same transaction.
// Those writes also detect concurrent changes to seats or that student’s schedule.
async function promote(db, e) {
  if (e.status !== 'approved' || e.starts_at <= new Date() || !e.waitlisted || e.confirmed >= e.capacity)
    return;
  const held = Date.now() < e.starts_at.getTime() - 86400000 ? e.reserved_seats : 0;
  const filter = { event_id: e.id, status: 'waitlisted' };
  if (e.capacity - e.confirmed <= held - e.newcomers) filter.first_timer = true;
  const queue = db.c('registrations').find(filter, { ...db.options, sort: { queued_at: 1, _id: 1 } });
  let promoted = 0,
    newcomers = 0;
  try {
    for await (const r of queue) {
      const eligible = await firstTimer(db, e, r.student_id);
      if (!eligible && e.capacity - e.confirmed - promoted <= held - e.newcomers - newcomers) continue;
      if (!r.allow_clash && (await clashes(db, e, r.student_id)).length) continue;
      await db.touch('users', r.student_id);
      await db.set('registrations', r._id, { status: 'confirmed', first_timer: eligible });
      promoted++;
      if (eligible) newcomers++;
      if (e.confirmed + promoted === e.capacity) break;
    }
  } finally {
    await queue.close();
  }
  if (promoted)
    await db.change(
      'events',
      { _id: e.id },
      { $inc: { confirmed: promoted, newcomers, waitlisted: -promoted } },
    );
}
async function maintainWaitlists() {
  const cursor = store
    .c('events')
    .find(
      {
        status: 'approved',
        waitlisted: { $gt: 0 },
        starts_at: { $gt: new Date() },
        $expr: { $lt: ['$confirmed', '$capacity'] },
      },
      { projection: { _id: 1 } },
    );
  try {
    for await (const e of cursor) await transaction(async (db) => promote(db, await db.get('events', e._id)));
  } finally {
    await cursor.close();
  }
}
function campusTimezone() {
  return process.env.CAMPUS_TIME_ZONE || 'Asia/Kolkata';
}
async function history(db, student_id, range) {
  // The attendance snapshot is immutable once the event has started.
  const query = { student_id, attended_at: { $type: 'date' } };
  if (range) query['attendance.starts_at'] = range;
  const rows = await db.list(
    'registrations',
    query,
    { 'attendance.starts_at': range ? 1 : -1 },
    { attended_at: 1, attendance: 1 },
  );
  return rows.map((r) => ({ ...r.attendance, attended_at: r.attended_at }));
}
async function passport(db, req) {
  const zone = campusTimezone(),
    now = DateTime.now().setZone(zone);
  const year = z.coerce.number().int().min(2000).max(9998).default(now.year).parse(req.query.year);
  const half = Number(
    z
      .enum(['1', '2'])
      .default(now.month <= 6 ? '1' : '2')
      .parse(req.query.half),
  );
  const start = DateTime.fromObject({ year, month: half === 1 ? 1 : 7, day: 1 }, { zone });
  const events = await history(db, req.user.id, {
    $gte: start.toJSDate(),
    $lt: start.plus({ months: 6 }).toJSDate(),
  });
  const counts = new Map();
  for (const e of events) {
    const club = counts.get(e.club_id) || { club_id: e.club_id, club_name: e.club_name, count: 0 };
    club.count++;
    counts.set(e.club_id, club);
  }
  return {
    student: req.user.name,
    year,
    half,
    campus_time_zone: zone,
    total: events.length,
    clubs: [...counts.values()],
    events,
  };
}
function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
function participation(router) {
  router.post(
    '/events/:id/registrations',
    endpoint(
      'student',
      async (db, req) => {
        const { allow_clash } = body(req, { allow_clash: z.boolean().default(false) });
        let e = await db.touch('events', routeId(req));
        approved(e);
        upcoming(e);
        const student_id = req.user.id;
        await db.touch('users', student_id);
        const old = await db.find('registrations', { event_id: e.id, student_id });
        if (old?.status === 'confirmed') fail(409, 'Already registered', { registration: old });
        if (!allow_clash) {
          const conflicts = await clashes(db, e, student_id);
          if (conflicts.length) fail(409, 'Personal schedule clash. Confirm to continue.', { conflicts });
        }
        if (old?.status === 'waitlisted' && (!allow_clash || old.allow_clash))
          fail(409, 'Already waitlisted', { registration: old });
        const fields = {
          event_id: e.id,
          club_id: e.club_id,
          student_id,
          status: 'waitlisted',
          first_timer: await firstTimer(db, e, student_id),
          allow_clash,
          attended_at: null,
          queued_at: old?.status === 'waitlisted' ? old.queued_at : new Date(),
        };
        const r = old
          ? await db.set('registrations', old.id, fields)
          : await db.insert('registrations', fields);
        if (old?.status !== 'waitlisted')
          e = await db.change('events', { _id: e.id }, { $inc: { waitlisted: 1 } });
        await promote(db, e);
        return db.get('registrations', r.id);
      },
      201,
    ),
  );
  router.delete(
    '/events/:id/registrations/me',
    endpoint('student', async (db, req) => {
      let e = await db.touch('events', routeId(req));
      upcoming(e);
      const r = await db.find('registrations', {
        event_id: e.id,
        student_id: req.user.id,
        status: { $in: ['waitlisted', 'confirmed'] },
      });
      if (!r) fail(404, 'Registration not found');
      const change =
        r.status === 'waitlisted' ? { waitlisted: -1 } : { confirmed: -1, newcomers: r.first_timer ? -1 : 0 };
      e = await db.change('events', { _id: e.id }, { $inc: change });
      const cancelled = await db.set('registrations', r.id, { status: 'cancelled' });
      await promote(db, e);
      return cancelled;
    }),
  );
  router.get(
    '/me/registrations',
    endpoint('student', async (db, req) => {
      const regs = await db.list('registrations', { student_id: req.user.id });
      const events = await db.byIds(
        'events',
        regs.map((r) => r.event_id),
        { title: 1, status: 1, starts_at: 1, ends_at: 1, venue_name: 1 },
      );
      return regs
        .map((r) => {
          const e = events.get(r.event_id);
          return {
            ...r,
            title: e.title,
            event_status: e.status,
            starts_at: e.starts_at,
            ends_at: e.ends_at,
            venue_name: e.venue_name,
          };
        })
        .sort((a, b) => b.starts_at - a.starts_at);
    }),
  );
  router.get(
    '/events/:id/registrations',
    endpoint('coordinator', async (db, req) => {
      const e = await ownedEvent(db, req);
      return roster(db, 'registrations', { event_id: e.id }, { queued_at: 1, _id: 1 });
    }),
  );
  router.patch(
    '/registrations/:id/attendance',
    endpoint('coordinator', async (db, req) => {
      const r = await db.get('registrations', routeId(req)),
        e = await db.touch('events', r.event_id);
      await manages(db, req, e.club_id);
      approved(e);
      if (e.starts_at > new Date()) fail(409, 'Attendance opens when the event starts');
      if (r.status !== 'confirmed' || r.attended_at)
        fail(409, 'Attendance requires an unchecked confirmed registration');
      await db.touch('users', r.student_id);
      const { id, title, starts_at, club_id, club_name, venue_name } = e;
      return db.set('registrations', r.id, {
        attended_at: new Date(),
        attendance: { id, title, starts_at, club_id, club_name, venue_name },
      });
    }),
  );
  router.get(
    '/me/history',
    endpoint('student', (db, req) => history(db, req.user.id)),
  );
  router.get('/me/passport', endpoint('student', passport));
  router.get('/me/passport/print', async (req, res) => {
    if (!req.user) fail(401, 'Log in to continue');
    if (req.user.role !== 'student') fail(403, 'Student account required');
    const p = await passport(store, req);
    const fmt = new Intl.DateTimeFormat('en-IN', {
      timeZone: p.campus_time_zone,
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    res.type('html')
      .send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Participation passport</title>
      <main><h1>Participation passport</h1><p>${escapeHtml(p.student)} · ${p.year} · ${p.half === 1 ? 'January–June' : 'July–December'}</p>
      <p>${p.total} events attended</p><ul>${p.clubs.map((c) => '<li>' + escapeHtml(c.club_name) + ' (' + c.count + ')</li>').join('')}</ul>
      <table><caption>Attendance in ${escapeHtml(p.campus_time_zone)}</caption><thead><tr><th>Event</th><th>Club</th><th>Start</th></tr></thead><tbody>
      ${p.events.map((e) => '<tr><td>' + escapeHtml(e.title) + '</td><td>' + escapeHtml(e.club_name) + '</td><td>' + fmt.format(e.starts_at) + '</td></tr>').join('')}</tbody></table></main></html>`);
  });
}

module.exports = { participation, maintainWaitlists, campusTimezone };
