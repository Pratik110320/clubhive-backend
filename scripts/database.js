const { close, migrate, transaction } = require('../src/db');
const { z } = require('../src/http');
const { account, createAccount } = require('../src/auth');
const { seed } = require('./seed');
async function main() {
  const action = process.argv[2];
  if (action === 'migrate') {
    await migrate();
    console.log('Database migrations applied.');
  } else if (action === 'seed') {
    console.log(await transaction(seed));
  } else if (action === 'admin') {
    const input = z.object(account).parse({
      name: process.env.ADMIN_NAME,
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
    });
    await transaction(async (db) => {
      await db.touch('settings', 'schema_v1');
      if (await db.find('users', { role: 'admin' })) throw new Error('An admin already exists.');
      await createAccount(db, input, 'admin');
    });
    console.log('Faculty admin created.');
  } else throw new Error('Choose migrate, seed, or admin.');
}
main()
  .catch((err) => {
    let detail = err.message;
    if (err instanceof z.ZodError) detail = 'Check the required account settings in README.md';
    if (err.name === 'MongoServerSelectionError')
      detail = 'Could not reach a MongoDB primary. Check the connection and Atlas network access.';
    else if (err.code === 8000 && /space quota/.test(err.message))
      detail = 'Atlas has blocked writes because the cluster exceeded its storage quota.';
    else if (err.name.startsWith('Mongo'))
      detail = [err.name, err.codeName || err.code].filter(Boolean).join(' ');
    console.error('Database setup failed', detail);
    process.exitCode = 1;
  })
  .finally(close);
