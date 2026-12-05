const { account, createAccount } = require('../auth');
const { z, id, routeId, pathId, label, description, body, endpoint, manages, fail } = require('../http');
const publicClub = { name: 1, category: 1, description: 1 };
const person = { name: 1, email: 1 };
async function roster(db, collection, filter, sort) {
  const records = await db.list(collection, filter, sort);
  const users = await db.byIds(
    'users',
    records.map((r) => r.student_id),
    person,
  );
  return records.map((r) => ({
    ...r,
    name: users.get(r.student_id).name,
    email: users.get(r.student_id).email,
  }));
}
function clubs(router) {
  router.get(
    '/venues',
    endpoint(null, (db) => db.list('venues', {}, { name: 1 })),
  );
  router.get(
    '/clubs',
    endpoint(null, (db, req) => {
      const category = label.optional().parse(req.query.category);
      return db.list(
        'clubs',
        category ? { category_key: category.toLowerCase() } : {},
        { name: 1 },
        publicClub,
      );
    }),
  );
  router.get(
    '/clubs/:id',
    endpoint(null, async (db, req) => {
      const { id, name, category, description } = await db.get('clubs', routeId(req));
      return { id, name, category, description };
    }),
  );
  router.post(
    '/clubs',
    endpoint(
      'admin',
      async (db, req) => {
        const input = body(req, { name: label, category: label, description });
        const club = await db.insert('clubs', {
          ...input,
          category_key: input.category.toLowerCase(),
          coordinators: [],
        });
        return { id: club.id, ...input };
      },
      201,
    ),
  );
  router.post(
    '/coordinators',
    endpoint('admin', (db, req) => createAccount(db, body(req, account), 'coordinator'), 201),
  );
  router.get(
    '/coordinators',
    endpoint('admin', (db) => db.list('users', { role: 'coordinator' }, { name: 1 }, person)),
  );
  router.get(
    '/clubs/:id/coordinators',
    endpoint('admin', async (db, req) => {
      const club = await db.get('clubs', routeId(req));
      return db.list('users', { _id: { $in: club.coordinators } }, { name: 1 }, person);
    }),
  );
  router.post(
    '/clubs/:id/coordinators',
    endpoint(
      'admin',
      async (db, req) => {
        const { user_id } = body(req, { user_id: id });
        const club = await db.get('clubs', routeId(req));
        if (!(await db.find('users', { _id: user_id, role: 'coordinator' })))
          fail(404, 'Coordinator not found');
        if (club.coordinators.includes(user_id)) fail(409, 'Already assigned');
        await db.change('clubs', { _id: club.id }, { $addToSet: { coordinators: user_id } });
        return { club_id: club.id, user_id };
      },
      201,
    ),
  );
  router.delete(
    '/clubs/:id/coordinators/:user',
    endpoint('admin', async (db, req) => {
      const club_id = routeId(req),
        user_id = pathId(req.params.user);
      await db.change('clubs', { _id: club_id, coordinators: user_id }, { $pull: { coordinators: user_id } });
      return { club_id, user_id };
    }),
  );
  router.get(
    '/me/clubs',
    endpoint('coordinator', (db, req) =>
      db.list('clubs', { coordinators: req.user.id }, { name: 1 }, publicClub),
    ),
  );
  router.post(
    '/clubs/:id/memberships',
    endpoint(
      'student',
      async (db, req) => {
        const club = await db.get('clubs', routeId(req));
        return db.insert('memberships', {
          club_id: club.id,
          club_name: club.name,
          student_id: req.user.id,
          status: 'pending',
        });
      },
      201,
    ),
  );
  router.get(
    '/me/memberships',
    endpoint('student', (db, req) => db.list('memberships', { student_id: req.user.id }, { _id: -1 })),
  );
  router.get(
    '/clubs/:id/memberships',
    endpoint('coordinator', async (db, req) => {
      const club_id = routeId(req);
      await manages(db, req, club_id);
      const status = z.enum(['pending', 'approved', 'rejected']).optional().parse(req.query.status);
      return roster(db, 'memberships', status ? { club_id, status } : { club_id }, { _id: 1 });
    }),
  );
  router.patch(
    '/memberships/:id',
    endpoint('coordinator', async (db, req) => {
      const m = await db.get('memberships', routeId(req));
      await manages(db, req, m.club_id);
      if (m.status !== 'pending') fail(409, 'Request already reviewed');
      return db.set('memberships', m.id, body(req, { status: z.enum(['approved', 'rejected']) }));
    }),
  );
  router.get(
    '/clubs/:id/handover',
    endpoint('coordinator', async (db, req) => {
      const club_id = routeId(req);
      await manages(db, req, club_id);
      return db.list('handover', { club_id }, { _id: -1 });
    }),
  );
  router.post(
    '/clubs/:id/handover',
    endpoint(
      'coordinator',
      async (db, req) => {
        const club_id = routeId(req);
        await manages(db, req, club_id);
        const entry = body(req, {
          kind: z.enum(['task', 'note', 'contact']),
          body: description.min(1),
          event_id: id.optional(),
        });
        if (entry.event_id && !(await db.find('events', { _id: entry.event_id, club_id })))
          fail(404, 'Event not found');
        return db.insert('handover', {
          ...entry,
          club_id,
          author_id: req.user.id,
          author: req.user.name,
          created_at: new Date(),
          done: false,
        });
      },
      201,
    ),
  );
  router.patch(
    '/handover/:id',
    endpoint('coordinator', async (db, req) => {
      const entry = await db.get('handover', routeId(req));
      await manages(db, req, entry.club_id);
      const patch = body(req, { body: description.min(1).optional(), done: z.boolean().optional() });
      if (patch.done !== undefined && entry.kind !== 'task')
        fail(400, 'Only checklist tasks can be marked done');
      return db.set('handover', entry.id, patch);
    }),
  );
}
module.exports = clubs;
module.exports.roster = roster;
