const { account, createAccount, hashPassword, email: emailField, password: passwordField } = require('../auth');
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
  router.post(
    '/venues',
    endpoint('admin', (db, req) => db.insert('venues', body(req, { name: label })), 201),
  );
  router.patch(
    '/venues/:id',
    endpoint('admin', async (db, req) => {
      const v = await db.get('venues', routeId(req));
      const { name } = body(req, { name: label });
      const updated = await db.set('venues', v.id, { name });
      await db.c('events').updateMany({ venue_id: v.id }, { $set: { venue_name: updated.name } }, db.options);
      return updated;
    }),
  );
  router.delete(
    '/venues/:id',
    endpoint(
      'admin',
      async (db, req) => {
        const v = await db.get('venues', routeId(req));
        if (await db.find('events', { venue_id: v.id })) fail(409, 'Venue is used by existing events');
        await db.c('venues').deleteOne({ _id: v.id }, db.options);
      },
      204,
    ),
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
    endpoint('admin', async (db) => {
      const [people, clubs] = await Promise.all([
        db.list('users', { role: 'coordinator' }, { name: 1 }, person),
        db.list('clubs', {}, { name: 1 }, { name: 1, coordinators: 1 }),
      ]);
      return people.map((p) => ({
        ...p,
        clubs: clubs.filter((c) => c.coordinators.includes(p.id)).map((c) => ({ id: c.id, name: c.name })),
      }));
    }),
  );
  // Faculty can correct a coordinator's name or email, and set a new password for them.
  router.patch(
    '/coordinators/:id',
    endpoint('admin', async (db, req) => {
      const user = await db.get('users', routeId(req));
      if (user.role !== 'coordinator') fail(404, 'Coordinator not found');
      const input = body(req, {
        name: label.optional(),
        email: emailField.optional(),
        password: passwordField.optional(),
      });
      const { password, ...fields } = input;
      if (password !== undefined) fields.password_hash = await hashPassword(password);
      if (Object.keys(fields).length === 0) fail(400, 'Nothing to update');
      const updated = await db.set('users', user.id, fields);
      // A new password signs the coordinator out of every device.
      if (password !== undefined) await db.c('sessions').deleteMany({ user_id: user.id }, db.options);
      const { password_hash, ...safe } = updated;
      return safe;
    }),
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
      const { status } = body(req, { status: z.enum(['approved', 'rejected', 'pending']) });
      // A pending request can be approved or declined. A declined one can be reversed back to pending.
      const allowed = m.status === 'pending' ? ['approved', 'rejected'] : m.status === 'rejected' ? ['pending'] : [];
      if (!allowed.includes(status)) fail(409, 'Request already reviewed');
      return db.set('memberships', m.id, { status });
    }),
  );
}
module.exports = clubs;
module.exports.roster = roster;
