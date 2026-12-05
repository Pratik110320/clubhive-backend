const { DateTime } = require('luxon');
const { account, createAccount } = require('../src/auth');
const { createEvent } = require('../src/routes/events');
async function seed(db) {
  const setup = await db.touch('settings', 'schema_v1');
  if (setup.demo_seeded) return 'Demo already seeded.';
  if ((await db.find('users', {})) || (await db.find('clubs', {})))
    throw new Error('Seed requires an empty demo database.');
  const password = account.password.parse(process.env.DEMO_PASSWORD);
  const add = (name, alias, role) =>
    createAccount(db, { name, email: alias + '@clubhive.test', password }, role);
  await add('Faculty Admin', 'faculty', 'admin');
  const coding = await add('Coding Coordinator', 'coding', 'coordinator');
  const photo = await add('Photography Coordinator', 'photo', 'coordinator');
  const student = await add('Demo Student', 'student', 'student');
  const c = await db.insert('clubs', {
    name: 'Coding Club',
    description: 'Workshops and hackathons',
    category: 'Technology',
    category_key: 'technology',
    coordinators: [coding.id],
  });
  const p = await db.insert('clubs', {
    name: 'Photography Club',
    description: 'Campus photography and exhibitions',
    category: 'Arts',
    category_key: 'arts',
    coordinators: [photo.id],
  });
  const venue = await db.find('venues', { name: 'Seminar Hall' });
  const start = DateTime.now()
    .setZone(process.env.CAMPUS_TIME_ZONE || 'Asia/Kolkata')
    .plus({ days: 7 })
    .startOf('day')
    .set({ hour: 14 });
  const at = (minutes) => start.plus({ minutes }).toJSDate();
  const addEvent = (club, title, starts_at, ends_at, status) =>
    createEvent(
      db,
      club,
      { title, description: '', venue_id: venue.id, starts_at, ends_at, capacity: 30, reserved_seats: 5 },
      status,
    );
  const workshop = await addEvent(c, 'Coding workshop', at(0), at(60), 'pending');
  await addEvent(p, 'Campus photography', at(30), at(90), 'pending');
  const live = await addEvent(
    c,
    'Welcome meetup',
    new Date(Date.now() - 3600000),
    new Date(Date.now() + 3600000),
    'approved',
  );
  await db.insert('registrations', {
    event_id: live.id,
    club_id: c.id,
    student_id: student.id,
    status: 'confirmed',
    first_timer: true,
    allow_clash: false,
    attended_at: null,
    queued_at: new Date(),
  });
  await db.set('events', live.id, { confirmed: 1, newcomers: 1 });
  await db.insert('offers', { club_id: p.id, club_name: p.name, skill: 'event photography' });
  await db.insert('needs', { event_id: workshop.id, club_id: c.id, skill: 'event photography' });
  await db.insert('resources', { owner_club_id: p.id, owner_name: p.name, name: 'Tripod' });
  await db.set('settings', 'schema_v1', { demo_seeded: true });
  return 'Seeded faculty, coding, photo and student accounts at @clubhive.test.';
}
module.exports = { seed };
