const fs = require('node:fs');
const { MongoClient } = require('mongodb');
const schema = require('../db/schema');
if (fs.existsSync('.env')) process.loadEnvFile('.env');

let client;
function connection() {
  if (!process.env.MONGODB_URI) throw Object.assign(new Error('Set MONGODB_URI'), { status: 503 });
  client ??= new MongoClient(process.env.MONGODB_URI, {
    appName: 'ClubHive',
    serverSelectionTimeoutMS: 8000,
    maxPoolSize: 30,
  });
  return client;
}
function database() {
  return connection().db(process.env.MONGODB_DB || 'clubhive');
}
function record(doc) {
  if (!doc) return null;
  const { _id, revision, ...fields } = doc;
  return { id: _id, ...fields };
}
function required(doc) {
  if (!doc) throw Object.assign(new Error('Record not found'), { status: 404 });
  return doc;
}

class Store {
  constructor(session) {
    this.options = session ? { session } : {};
  }
  c(name) {
    return database().collection(name);
  }
  async find(name, filter, projection) {
    return record(await this.c(name).findOne(filter, { ...this.options, projection }));
  }
  async get(name, id) {
    return required(await this.find(name, { _id: id }));
  }
  async list(name, filter = {}, sort = {}, projection) {
    return this.c(name)
      .find(filter, { ...this.options, projection, sort })
      .map(record)
      .toArray();
  }
  async byIds(name, ids, projection) {
    const values = [...new Set(ids.filter((v) => v != null))];
    const docs = values.length ? await this.list(name, { _id: { $in: values } }, {}, projection) : [];
    return new Map(docs.map((doc) => [doc.id, doc]));
  }
  async insert(name, fields) {
    // Allocate outside the business transaction so unrelated writes only contend for a single atomic increment.
    const seq = await this.c('counters').findOneAndUpdate(
      { _id: name },
      { $inc: { value: 1 } },
      { returnDocument: 'after' },
    );
    if (!seq) throw Object.assign(new Error('Run npm run migrate'), { status: 503 });
    const doc = { _id: seq.value, ...fields };
    await this.c(name).insertOne(doc, this.options);
    return record(doc);
  }
  async change(name, filter, update) {
    return required(
      record(
        await this.c(name).findOneAndUpdate(filter, update, { ...this.options, returnDocument: 'after' }),
      ),
    );
  }
  async set(name, id, fields) {
    return this.change(name, { _id: id }, { $set: fields });
  }
  async touch(name, id) {
    return this.change(name, { _id: id }, { $inc: { revision: 1 } });
  }
}
const store = new Store();
async function transaction(work) {
  return connection().withSession((session) =>
    session.withTransaction(() => work(new Store(session)), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      readPreference: 'primary',
    }),
  );
}
const initialVenues = ['Seminar Hall', 'Auditorium', 'Computer Lab'];

async function migrate() {
  const db = database();
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const [name, spec] of Object.entries(schema)) {
    if (!existing.has(name)) {
      try {
        await db.createCollection(name, { validator: spec.validator });
      } catch (error) {
        if (error.code !== 48) throw error;
      }
    }
    if (spec.indexes.length) await db.collection(name).createIndexes(spec.indexes);
  }
  const counters = Object.entries(schema).filter(([, spec]) => spec.sequence);
  await db.collection('counters').bulkWrite(
    counters.map(([name]) => ({
      updateOne: { filter: { _id: name }, update: { $setOnInsert: { value: 0 } }, upsert: true },
    })),
  );
  if (await store.find('settings', { _id: 'schema_v1' })) return;
  for (const name of initialVenues) {
    if (!(await store.find('venues', { name }))) {
      try {
        await store.insert('venues', { name });
      } catch (error) {
        if (error.code !== 11000 || !(await store.find('venues', { name }))) throw error;
      }
    }
  }
  await db
    .collection('settings')
    .updateOne({ _id: 'schema_v1' }, { $setOnInsert: { initialized_at: new Date() } }, { upsert: true });
}
async function ready() {
  if (!(await store.find('settings', { _id: 'schema_v1' })))
    throw Object.assign(new Error('Run npm run migrate'), { status: 503 });
}
async function close() {
  await client?.close();
  client = undefined;
}
module.exports = { store, transaction, migrate, ready, close, database };
