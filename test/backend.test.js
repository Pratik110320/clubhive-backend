const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { testDatabase } = require('../test-support/database');

test('ClubHive HTTP workflows against MongoDB', async (t) => {
  const database = await testDatabase();
  process.env.MONGODB_URI = database.uri;
  process.env.MONGODB_DB = database.name;
  process.env.DEMO_PASSWORD = 'test-password-for-clubhive';
  const { store, close, migrate, transaction } = require('../src/db');
  const { seed } = require('../scripts/seed');
  const { maintainWaitlists } = require('../src/routes/participation');
  const app = require('../src/app');
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await close();
    await database.close();
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  function request(cookie, method, path, input) {
    return fetch(base + path, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
  }
  async function call(cookie, method, path, input, status = 200) {
    const response = await request(cookie, method, path, input);
    const raw = await response.text();
    assert.equal(response.status, status, method + ' ' + path + ' ' + raw);
    const data =
      raw && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : raw;
    return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const get = async (cookie, path) => (await call(cookie, 'GET', path)).data;
  const post = async (cookie, path, data = {}, status = 200) =>
    (await call(cookie, 'POST', path, data, status)).data;
  const patch = async (cookie, path, data, status = 200) =>
    (await call(cookie, 'PATCH', path, data, status)).data;
  await migrate();
  await migrate();
  await transaction(seed);
  await transaction(seed);
  const login = async (alias) =>
    (
      await call('', 'POST', '/auth/login', {
        email: alias + '@clubhive.test',
        password: process.env.DEMO_PASSWORD,
      })
    ).cookie;
  const [admin, coding, photo, student] = await Promise.all(
    ['faculty', 'coding', 'photo', 'student'].map(login),
  );
  const signup = async (name) =>
    (
      await call(
        '',
        'POST',
        '/auth/signup',
        { name, email: name + '@college.test', password: 'another-good-password' },
        201,
      )
    ).cookie;
  const [alice, bob] = await Promise.all(['Alice', 'Bob'].map(signup));
  const [codeClub] = await get(coding, '/me/clubs');
  const [photoClub] = await get(photo, '/me/clubs');
  const [venue1, venue2] = await get('', '/venues');
  const start = Date.now() + 4 * 86400000;
  const at = (minutes) => new Date(start + minutes * 60000).toISOString();
  const input = {
    title: 'Workshop',
    club_id: codeClub.id,
    venue_id: venue1.id,
    starts_at: at(0),
    ends_at: at(60),
    capacity: 1,
  };
  async function pending(who, overrides = {}) {
    const e = await post(who, '/events', { ...input, ...overrides }, 201);
    await post(who, '/events/' + e.id + '/submit');
    return e;
  }
  const review = (e, status = 200) =>
    post(admin, '/events/' + e.id + '/review', { decision: 'approve' }, status);
  let workshop, parallel;
  await t.test(
    'sessions, role isolation, directory, membership decisions and coordinator assignment',
    async () => {
      await call('', 'GET', '/auth/me', undefined, 401);
      await post(
        '',
        '/auth/signup',
        { name: 'admin', email: 'a@b.test', password: 'another-good-password', role: 'admin' },
        400,
      );
      await post('', '/auth/login', { email: 'student@clubhive.test', password: 'wrong' }, 401);
      const temp = await signup('Temp');
      await call(temp, 'POST', '/auth/logout', {}, 204);
      await call(temp, 'GET', '/auth/me', undefined, 401);
      assert.equal((await get('', '/clubs?category=arts'))[0].id, photoClub.id);
      const club = await post(
        admin,
        '/clubs',
        { name: 'Debate', description: 'Public speaking', category: 'Arts' },
        201,
      );
      const coordinator = await post(
        admin,
        '/coordinators',
        { name: 'Debate lead', email: 'debate@test.edu', password: 'another-good-password' },
        201,
      );
      await post(admin, '/clubs/' + club.id + '/coordinators', { user_id: coordinator.id }, 201);
      await post(student, '/clubs', { name: 'Wrong' }, 403);
      const m = await post(student, '/clubs/' + codeClub.id + '/memberships', {}, 201);
      await post(student, '/clubs/' + codeClub.id + '/memberships', {}, 409);
      await patch(photo, '/memberships/' + m.id, { status: 'approved' }, 403);
      await patch(coding, '/memberships/' + m.id, { status: 'approved' });
      assert.equal((await get(student, '/me/memberships'))[0].status, 'approved');
    },
  );
  await t.test(
    'concurrent approval, revision, adjacent times, cancellation and renewed approval',
    async () => {
      const a = await pending(coding),
        b = await pending(photo, { club_id: photoClub.id, title: 'Photo workshop' });
      await post(student, '/events/' + a.id + '/review', { decision: 'approve' }, 403);
      await patch(photo, '/events/' + a.id, { title: 'Other' }, 403);
      const attempts = await Promise.all(
        [a, b].map((e) => request(admin, 'POST', '/events/' + e.id + '/review', { decision: 'approve' })),
      );
      assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
      const won = attempts[0].ok ? a : b,
        other = won.id === a.id ? b : a;
      const manager = other.id === a.id ? coding : photo;
      const conflict = await attempts.find((r) => !r.ok).json();
      assert.equal(conflict.details.conflicts[0].id, won.id);
      assert.equal((await get(admin, '/events/' + other.id + '/conflicts'))[0].id, won.id);
      await post(admin, '/events/' + other.id + '/review', {
        decision: 'return',
        reason: 'Move after the workshop',
      });
      await patch(manager, '/events/' + other.id, { starts_at: at(60), ends_at: at(120) });
      await post(manager, '/events/' + other.id + '/submit');
      await review(other);
      await post(admin, '/events/' + won.id + '/cancel');
      workshop = await pending(coding);
      await review(workshop);
      await patch(coding, '/events/' + workshop.id, { title: 'Updated workshop' });
      await call('', 'GET', '/events/' + workshop.id, undefined, 404);
      await post(coding, '/events/' + workshop.id + '/submit');
      await review(workshop);
      parallel = await pending(photo, { club_id: photoClub.id, venue_id: venue2.id, capacity: 10 });
      await review(parallel);
    },
  );
  await t.test('last seat, FIFO waitlist, cross-venue clash warning and explicit override', async () => {
    const path = '/events/' + workshop.id + '/registrations';
    const results = await Promise.all([post(alice, path, {}, 201), post(bob, path, {}, 201)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['confirmed', 'waitlisted']);
    const winner = results[0].status === 'confirmed' ? alice : bob;
    const next = winner === alice ? bob : alice;
    await post(winner, path, {}, 409);
    await call(winner, 'DELETE', path + '/me');
    assert.equal((await get(next, '/me/registrations'))[0].status, 'confirmed');
    const p = '/events/' + parallel.id + '/registrations';
    assert.equal((await post(next, p, {}, 409)).details.conflicts[0].id, workshop.id);
    assert.equal((await post(next, p, { allow_clash: true }, 201)).status, 'confirmed');
    assert.equal((await get('', '/events/' + workshop.id)).seats_left, 0);
  });
  await t.test('attendance, passport, first-timer reserve and timed release', async () => {
    const [reg] = await get(student, '/me/registrations');
    await patch(student, '/registrations/' + reg.id + '/attendance', {}, 403);
    await patch(photo, '/registrations/' + reg.id + '/attendance', {}, 403);
    await patch(coding, '/registrations/' + reg.id + '/attendance', {});
    await patch(coding, '/registrations/' + reg.id + '/attendance', {}, 409);
    assert.equal((await get(student, '/me/history')).length, 1);
    const { campus_time_zone } = await get('', '/config');
    const parts = new Intl.DateTimeFormat('en', {
      year: 'numeric',
      month: 'numeric',
      timeZone: campus_time_zone,
    }).formatToParts(new Date(reg.starts_at));
    const semester =
      '?year=' +
      parts.find((p) => p.type === 'year').value +
      '&half=' +
      (Number(parts.find((p) => p.type === 'month').value) <= 6 ? 1 : 2);
    assert.equal((await get(student, '/me/passport' + semester)).clubs[0].count, 1);
    assert.match(await get(student, '/me/passport/print' + semester), /Welcome meetup/);
    const e = await pending(coding, { starts_at: at(180), ends_at: at(240), reserved_seats: 1 });
    await review(e);
    const path = '/events/' + e.id + '/registrations';
    assert.equal((await post(student, path, {}, 201)).status, 'waitlisted');
    assert.equal((await post(alice, path, {}, 201)).status, 'confirmed');
    await call(alice, 'DELETE', path + '/me');
    assert.equal((await get('', '/events/' + e.id)).seats_left, 1);
    await store.set('events', e.id, {
      starts_at: new Date(Date.now() + 20 * 3600000),
      ends_at: new Date(Date.now() + 21 * 3600000),
    });
    await Promise.all([maintainWaitlists(), maintainWaitlists()]);
    assert.equal((await get('', '/events/' + e.id)).confirmed, 1);
  });
  await t.test(
    'club matches require both acceptances, handover belongs to club, voters can see scheduling',
    async () => {
      const [m] = await get(coding, '/collaborations/matches');
      const args = { need_id: m.need_id, partner_id: photoClub.id };
      await post(coding, '/collaborations/accept', { ...args, side: 'partner' }, 403);
      await post(coding, '/collaborations/accept', { ...args, side: 'host' });
      assert.equal((await get(admin, '/events/' + m.event_id)).co_hosts.length, 0);
      await post(photo, '/collaborations/accept', { ...args, side: 'partner' });
      assert.equal((await get(admin, '/events/' + m.event_id)).co_hosts[0].id, photoClub.id);
      const h = await post(
        coding,
        '/clubs/' + codeClub.id + '/handover',
        { kind: 'task', body: 'Call venue coordinator' },
        201,
      );
      await patch(photo, '/handover/' + h.id, { done: true }, 403);
      assert.equal((await patch(coding, '/handover/' + h.id, { done: true })).done, true);
      const d = await post(student, '/demands', { title: 'Résumé workshop' }, 201);
      await Promise.all([
        post(alice, '/demands/' + d.id + '/votes'),
        post(alice, '/demands/' + d.id + '/votes'),
      ]);
      await post(coding, '/demands/' + d.id + '/claim', { club_id: codeClub.id });
      await post(photo, '/demands/' + d.id + '/claim', { club_id: photoClub.id }, 409);
      const e = await post(
        coding,
        '/demands/' + d.id + '/event',
        { venue_id: venue1.id, starts_at: at(400), ends_at: at(450), capacity: 20 },
        201,
      );
      await post(coding, '/events/' + e.id + '/submit');
      await review(e);
      const [read] = await get(alice, '/demands');
      assert.equal(read.scheduled_event_id, e.id);
      assert.equal(read.votes, 2);
      assert.equal(read.voted, true);
    },
  );
  await t.test('volunteer assignment respects shift capacity and exposes personal schedule', async () => {
    const s = await post(
      coding,
      '/events/' + workshop.id + '/shifts',
      { title: 'Reception', location: 'Front desk', starts_at: at(5), ends_at: at(25), slots: 1 },
      201,
    );
    assert.equal((await get(student, '/shifts?event_id=' + workshop.id))[0].slots_left, 1);
    const a = await post(alice, '/shifts/' + s.id + '/applications', {}, 201);
    const b = await post(bob, '/shifts/' + s.id + '/applications', {}, 201);
    await patch(photo, '/applications/' + a.id, { status: 'accepted' }, 403);
    const decisions = await Promise.all(
      [a, b].map((app) => request(coding, 'PATCH', '/applications/' + app.id, { status: 'accepted' })),
    );
    assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
    const volunteer = decisions[0].ok ? alice : bob;
    const [assigned] = await get(volunteer, '/me/shifts');
    assert.equal(assigned.location, 'Front desk');
    assert.equal(assigned.application_status, 'accepted');
  });
  await t.test('equipment owner approval, overlapping loans, rescheduling, pickup and return', async () => {
    const [resource] = await get(coding, '/resources');
    const a = await post(coding, '/events/' + workshop.id + '/loans', { resource_id: resource.id }, 201);
    const b = await post(photo, '/events/' + parallel.id + '/loans', { resource_id: resource.id }, 201);
    const status = (who, l, value, code) => patch(who, '/loans/' + l.id, { status: value }, code);
    await status(coding, a, 'approved', 403);
    const decisions = await Promise.all(
      [a, b].map((loan) => request(photo, 'PATCH', '/loans/' + loan.id, { status: 'approved' })),
    );
    assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
    const conflict = await decisions.find((r) => !r.ok).json();
    assert.equal(conflict.details.conflicts[0].id, decisions[0].ok ? workshop.id : parallel.id);
    const winner = decisions[0].ok ? a : b,
      next = decisions[0].ok ? b : a;
    const manager = decisions[0].ok ? coding : photo;
    await status(photo, winner, 'picked_up');
    await post(manager, '/events/' + winner.event_id + '/cancel', {}, 409);
    assert.ok((await status(photo, winner, 'returned')).returned_at);
    await status(photo, next, 'approved');
    await patch(next === a ? coding : photo, '/events/' + next.event_id, { title: 'Revised' });
    assert.equal((await get(photo, '/loans')).find((l) => l.id === next.id).status, 'requested');
  });
});
