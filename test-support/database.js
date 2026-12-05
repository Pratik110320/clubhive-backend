const { MongoClient } = require('mongodb');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function testDatabase() {
  const name = 'clubhive_test_' + randomBytes(10).toString('hex');
  if (process.env.TEST_MONGODB_URI) {
    const uri = process.env.TEST_MONGODB_URI;
    return {
      uri,
      name,
      close: async () => {
        const client = new MongoClient(uri);
        try {
          await client.db(name).dropDatabase();
        } finally {
          await client.close();
        }
      },
    };
  }
  const dir = mkdtempSync(join(tmpdir(), 'clubhive-mongo-'));
  const port = await freePort(),
    host = '127.0.0.1:' + port;
  const uri = 'mongodb://' + host + '/?replicaSet=clubhive_test';
  let started = false;
  const stop = () => {
    if (started) execFileSync('mongod', ['--dbpath', dir, '--shutdown'], { stdio: 'pipe' });
    rmSync(dir, { recursive: true, force: true });
  };
  const client = new MongoClient('mongodb://' + host + '/?directConnection=true', {
    serverSelectionTimeoutMS: 3000,
  });
  try {
    execFileSync(
      'mongod',
      [
        '--replSet',
        'clubhive_test',
        '--bind_ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--dbpath',
        dir,
        '--logpath',
        join(dir, 'server.log'),
        '--fork',
      ],
      { stdio: 'pipe' },
    );
    started = true;
    const admin = client.db('admin');
    await admin.command({ replSetInitiate: { _id: 'clubhive_test', members: [{ _id: 0, host }] } });
    const deadline = Date.now() + 30000;
    while (!(await admin.command({ hello: 1 })).isWritablePrimary) {
      if (Date.now() > deadline) throw new Error('Test replica set did not elect a primary');
      await delay(100);
    }
    return { uri, name, close: stop };
  } catch (e) {
    stop();
    throw e;
  } finally {
    await client.close();
  }
}
module.exports = { testDatabase };
