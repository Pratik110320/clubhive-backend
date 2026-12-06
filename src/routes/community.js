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
} = require('../http');
const { fields, draft } = require('./events');
async function managedIds(db, req) {
  return (await db.list('clubs', { coordinators: req.user.id }, {}, { _id: 1 })).map((c) => c.id);
}
function community(router) {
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
