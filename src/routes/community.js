const {
  z,
  id,
  routeId,
  body,
  label,
  description,
  fail,
  endpoint,
  manages,
  ownedEvent,
  upcoming,
} = require('../http');
const { fields, draft } = require('./events');
const skill = label.transform((s) => s.toLowerCase().replace(/\s+/g, ' '));
function editable(e) {
  upcoming(e);
  if (e.status === 'cancelled') fail(409, 'Cancelled event');
}
async function managedIds(db, req) {
  return (await db.list('clubs', { coordinators: req.user.id }, {}, { _id: 1 })).map((c) => c.id);
}
async function matches(db, req) {
  const clubs = await managedIds(db, req);
  const skills = await db.c('offers').distinct('skill', { club_id: { $in: clubs } }, db.options);
  return db
    .c('needs')
    .aggregate(
      [
        { $match: { $or: [{ club_id: { $in: clubs } }, { skill: { $in: skills } }] } },
        {
          $lookup: {
            from: 'events',
            localField: 'event_id',
            foreignField: '_id',
            as: 'event',
            pipeline: [
              { $match: { starts_at: { $gt: new Date() }, status: { $ne: 'cancelled' } } },
              { $project: { title: 1, starts_at: 1, club_name: 1 } },
            ],
          },
        },
        { $unwind: '$event' },
        { $lookup: { from: 'offers', localField: 'skill', foreignField: 'skill', as: 'offer' } },
        { $unwind: '$offer' },
        {
          $match: {
            $expr: { $ne: ['$club_id', '$offer.club_id'] },
            $or: [{ club_id: { $in: clubs } }, { 'offer.club_id': { $in: clubs } }],
          },
        },
        {
          $lookup: {
            from: 'collaborations',
            localField: '_id',
            foreignField: 'need_id',
            let: { partner: '$offer.club_id' },
            as: 'accepted',
            pipeline: [{ $match: { $expr: { $eq: ['$partner_id', '$$partner'] } } }],
          },
        },
        { $sort: { 'event.starts_at': 1, _id: 1, 'offer.club_name': 1 } },
        {
          $project: {
            _id: 0,
            need_id: '$_id',
            skill: 1,
            event_id: 1,
            title: '$event.title',
            host_id: '$club_id',
            host_name: '$event.club_name',
            partner_id: '$offer.club_id',
            partner_name: '$offer.club_name',
            host_accepted: { $ifNull: [{ $first: '$accepted.host_accepted' }, false] },
            partner_accepted: { $ifNull: [{ $first: '$accepted.partner_accepted' }, false] },
          },
        },
      ],
      db.options,
    )
    .toArray();
}
function community(router) {
  router.post(
    '/clubs/:id/offers',
    endpoint(
      'coordinator',
      async (db, req) => {
        const club_id = routeId(req);
        await manages(db, req, club_id);
        return db.insert('offers', {
          club_id,
          club_name: (await db.get('clubs', club_id)).name,
          ...body(req, { skill }),
        });
      },
      201,
    ),
  );
  router.get(
    '/clubs/:id/offers',
    endpoint(null, (db, req) => db.list('offers', { club_id: routeId(req) }, { skill: 1 })),
  );
  router.post(
    '/events/:id/needs',
    endpoint(
      'coordinator',
      async (db, req) => {
        const e = await ownedEvent(db, req);
        editable(e);
        return db.insert('needs', { event_id: e.id, club_id: e.club_id, ...body(req, { skill }) });
      },
      201,
    ),
  );
  router.get('/collaborations/matches', endpoint('coordinator', matches));
  router.post(
    '/collaborations/accept',
    endpoint('coordinator', async (db, req) => {
      const { need_id, partner_id, side } = body(req, {
        need_id: id,
        partner_id: id,
        side: z.enum(['host', 'partner']),
      });
      const need = await db.get('needs', need_id);
      const e = await db.touch('events', need.event_id);
      editable(e);
      const offer = await db.find('offers', { club_id: partner_id, skill: need.skill });
      if (!offer || e.club_id === partner_id) fail(404, 'Match not found');
      await manages(db, req, side === 'host' ? e.club_id : partner_id);
      const old = await db.find('collaborations', { need_id, partner_id });
      const acceptance = {
        host_accepted: side === 'host' || !!old?.host_accepted,
        partner_accepted: side === 'partner' || !!old?.partner_accepted,
      };
      const result = old
        ? await db.set('collaborations', old.id, acceptance)
        : await db.insert('collaborations', { need_id, partner_id, ...acceptance });
      if (result.host_accepted && result.partner_accepted)
        await db.change(
          'events',
          { _id: e.id },
          { $addToSet: { co_hosts: { id: partner_id, name: offer.club_name } } },
        );
      return result;
    }),
  );
  router.post(
    '/demands',
    endpoint(
      'student',
      async (db, req) => {
        const student_id = req.user.id;
        const d = await db.insert('demands', {
          ...body(req, { title: label, description: description.default('') }),
          student_id,
          club_id: null,
          event_id: null,
          votes: 1,
          created_at: new Date(),
        });
        await db
          .c('votes')
          .insertOne({ _id: d.id + ':' + student_id, demand_id: d.id, student_id }, db.options);
        return d;
      },
      201,
    ),
  );
  router.get(
    '/demands',
    endpoint('any', async (db, req) => {
      const demands = await db.list('demands', {}, { votes: -1, _id: 1 });
      const voted = new Set(
        await db.c('votes').distinct('demand_id', { student_id: req.user.id }, db.options),
      );
      const events = await db.byIds(
        'events',
        demands.map((d) => d.event_id),
        { status: 1, starts_at: 1 },
      );
      return demands.map(({ event_id, student_id, ...d }) => {
        const e = events.get(event_id),
          scheduled = e?.status === 'approved';
        let status = d.club_id ? 'claimed' : 'open';
        if (e) status = scheduled ? 'scheduled' : e.status === 'cancelled' ? 'cancelled' : 'in_review';
        return {
          ...d,
          voted: voted.has(d.id),
          status,
          scheduled_event_id: scheduled ? event_id : null,
          starts_at: scheduled ? e.starts_at : null,
        };
      });
    }),
  );
  router.post(
    '/demands/:id/votes',
    endpoint('student', async (db, req) => {
      const demand_id = routeId(req),
        student_id = req.user.id;
      await db.touch('demands', demand_id);
      const result = await db
        .c('votes')
        .updateOne(
          { _id: demand_id + ':' + student_id },
          { $setOnInsert: { demand_id, student_id } },
          { ...db.options, upsert: true },
        );
      if (result.upsertedCount) await db.change('demands', { _id: demand_id }, { $inc: { votes: 1 } });
      return { voted: true };
    }),
  );
  router.delete(
    '/demands/:id/votes',
    endpoint('student', async (db, req) => {
      const demand_id = routeId(req);
      const filter = { _id: demand_id + ':' + req.user.id };
      if (!(await db.find('votes', filter))) return { voted: false };
      await db.touch('demands', demand_id);
      const result = await db.c('votes').deleteOne(filter, db.options);
      if (result.deletedCount) await db.change('demands', { _id: demand_id }, { $inc: { votes: -1 } });
      return { voted: false };
    }),
  );
  router.post(
    '/demands/:id/claim',
    endpoint('coordinator', async (db, req) => {
      const { club_id } = body(req, { club_id: id });
      await manages(db, req, club_id);
      const d = await db.get('demands', routeId(req));
      if (d.club_id && d.club_id !== club_id) fail(409, 'Demand already claimed');
      return db.set('demands', d.id, { club_id, claimed_by: (await db.get('clubs', club_id)).name });
    }),
  );
  router.post(
    '/demands/:id/event',
    endpoint(
      'coordinator',
      async (db, req) => {
        const d = await db.get('demands', routeId(req));
        if (!d.club_id || d.event_id) fail(409, 'A claimed demand can be converted once');
        await manages(db, req, d.club_id);
        const e = await draft(
          db,
          d.club_id,
          body(req, {
            ...fields,
            title: label.default(d.title),
            description: description.default(d.description),
          }),
        );
        await db.set('demands', d.id, { event_id: e.id });
        return e;
      },
      201,
    ),
  );
}
module.exports = { community, managedIds };
