const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { store, transaction } = require('./db');
const { z, label, body, fail } = require('./http');

const email = z
  .email()
  .trim()
  .max(254)
  .transform((s) => s.toLowerCase());
const password = z.string().min(8).max(256);
const account = { name: label, email, password };
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const cookie = 'clubhive_session';
const duration = 7 * 24 * 60 * 60 * 1000;
const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: process.env.COOKIE_SAME_SITE === 'none' && process.env.NODE_ENV === 'production' ? 'none' : 'lax',
  path: '/',
});

async function hashPassword(value) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + (await scrypt(value, salt, 64)).toString('hex');
}
async function createAccount(db, input, role) {
  const user = await db.insert('users', {
    name: input.name,
    email: input.email,
    role,
    password_hash: await hashPassword(input.password),
  });
  delete user.password_hash;
  return user;
}
async function identify(req, res, next) {
  const token = (req.headers.cookie || '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(cookie + '='))
    ?.slice(cookie.length + 1);
  if (token && /^[\da-f]{64}$/.test(token)) {
    req.sessionHash = hashToken(token);
    const session = await store.find('sessions', { _id: req.sessionHash, expires_at: { $gt: new Date() } });
    const user =
      session && (await store.find('users', { _id: session.user_id }, { name: 1, email: 1, role: 1 }));
    req.user = user;
  }
  next();
}
async function establish(db, req, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  if (req.sessionHash) await db.c('sessions').deleteOne({ _id: req.sessionHash }, db.options);
  await db
    .c('sessions')
    .insertOne(
      { _id: hashToken(token), user_id: userId, expires_at: new Date(Date.now() + duration) },
      db.options,
    );
  return token;
}
function authRoutes(router) {
  router.post('/auth/signup', async (req, res) => {
    const input = body(req, account);
    const { user, token } = await transaction(async (db) => {
      const user = await createAccount(db, input, 'student');
      return { user, token: await establish(db, req, user.id) };
    });
    res
      .cookie(cookie, token, { ...cookieOptions(), maxAge: duration })
      .status(201)
      .json(user);
  });
  router.post('/auth/login', async (req, res) => {
    const input = body(req, { email, password: z.string().min(1).max(256) });
    const { user, token } = await transaction(async (db) => {
      const user = await db.find('users', { email: input.email });
      const [salt, hash] = (user?.password_hash ?? '0'.repeat(32) + ':' + '0'.repeat(128)).split(':');
      const actual = await scrypt(input.password, salt, 64);
      if (!crypto.timingSafeEqual(actual, Buffer.from(hash, 'hex')) || !user)
        fail(401, 'Invalid email or password');
      delete user.password_hash;
      return { user, token: await establish(db, req, user.id) };
    });
    res.cookie(cookie, token, { ...cookieOptions(), maxAge: duration }).json(user);
  });
  router.get('/auth/me', (req, res) => {
    if (!req.user) fail(401, 'Log in to continue');
    res.json(req.user);
  });
  router.post('/auth/logout', async (req, res) => {
    if (req.sessionHash) await store.c('sessions').deleteOne({ _id: req.sessionHash });
    res.clearCookie(cookie, cookieOptions()).sendStatus(204);
  });
}
module.exports = { identify, authRoutes, createAccount, account, hashPassword, email, password };
