import jwt from 'jsonwebtoken';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, makeUser, prisma, PASSWORD, resetDb } from './helpers.js';

const SECRET = process.env.JWT_SECRET!;
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const register = (body: object) => api().post('/api/v1/auth/register').send(body);
const login = (email: string, password: string) => api().post('/api/v1/auth/login').send({ email, password });

beforeEach(resetDb);

// ── Cross-cutting HTTP behaviour (low risk) ────────────────────────────────
describe('HTTP basics', () => {
  it('GET /health needs no token', async () => {
    const res = await api().get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('unknown route: NOT_FOUND envelope whose requestId matches the X-Request-Id header', async () => {
    const res = await api().get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: expect.any(String) });
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('a safe incoming X-Request-Id is echoed; an unsafe one is replaced', async () => {
    const ok = await api().get('/api/v1/health').set('X-Request-Id', 'abc_123-XYZ');
    expect(ok.headers['x-request-id']).toBe('abc_123-XYZ');
    const bad = await api().get('/api/v1/health').set('X-Request-Id', 'bad id;<script>');
    expect(bad.headers['x-request-id']).toMatch(/^req_[0-9a-f]{12}$/);
  });

  it('malformed JSON and oversized bodies are VALIDATION_ERROR', async () => {
    const malformed = await api().post('/api/v1/auth/login').set('content-type', 'application/json').send('{"email":');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
    const big = await api().post('/api/v1/auth/login').send({ email: 'a@b.co', password: 'x'.repeat(200_000) });
    expect(big.status).toBe(400);
    expect(big.body.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Request body too large' });
  });

  it('does not advertise Express', async () => {
    const res = await api().get('/api/v1/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

// ── Registration (medium) ──────────────────────────────────────────────────
describe('POST /auth/register', () => {
  it('creates a CUSTOMER, logs them in, and never returns the password hash', async () => {
    const res = await register({ email: 'New@Example.com ', name: ' Ann ', password: 'longenough' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ tokenType: 'Bearer', expiresIn: 3600, accessToken: expect.any(String) });
    expect(res.body.user).toEqual({
      id: expect.any(Number), email: 'new@example.com', name: 'Ann', role: 'CUSTOMER', isActive: true, createdAt: expect.any(String),
    });
    const me = await api().get('/api/v1/auth/me').set(bearer(res.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(res.body.user.id);
  });

  it('a client cannot choose its role (strict body)', async () => {
    const res = await register({ email: 'x@example.com', name: 'X', password: 'longenough', role: 'ADMIN' });
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual(expect.arrayContaining([expect.objectContaining({ field: '(root)' })]));
    expect(await prisma.user.count()).toBe(0);
  });

  it('validates email, name and password with field details', async () => {
    const res = await register({ email: 'not-an-email', name: '', password: 'short' });
    expect(res.status).toBe(400);
    const fields = res.body.error.details.map((d: { field: string }) => d.field).sort();
    expect(fields).toEqual(['email', 'name', 'password']);
  });

  it('duplicate email is EMAIL_TAKEN, case-insensitively', async () => {
    await register({ email: 'dup@example.com', name: 'A', password: 'longenough' });
    const res = await register({ email: 'DUP@example.com', name: 'B', password: 'longenough' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('race: concurrent registrations with the same email create exactly one user', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => register({ email: 'race@example.com', name: 'R', password: 'longenough' })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'EMAIL_TAKEN')).toBe(true);
    expect(await prisma.user.count({ where: { email: 'race@example.com' } })).toBe(1);
  });
});

// ── Login (medium) ─────────────────────────────────────────────────────────
describe('POST /auth/login', () => {
  it('returns an HS256 token with sub and role, valid for an hour', async () => {
    const { user } = await makeUser('OPERATOR', 'op@example.com');
    const res = await login('OP@example.com', PASSWORD);
    expect(res.status).toBe(200);
    const decoded = jwt.decode(res.body.accessToken, { complete: true })!;
    expect(decoded.header.alg).toBe('HS256');
    const payload = decoded.payload as jwt.JwtPayload;
    expect(payload).toMatchObject({ sub: String(user.id), role: 'OPERATOR' });
    expect(payload.exp! - payload.iat!).toBe(3600);
    expect(res.body.user.passwordHash).toBeUndefined();
    // G-7: login emails are trimmed and lowercased too (spec §13).
    expect((await login('  Op@Example.com  ', PASSWORD)).status).toBe(200);
  });

  it('wrong password, unknown email and disabled account give the same INVALID_CREDENTIALS', async () => {
    await makeUser('CUSTOMER', 'c@example.com');
    const disabled = await makeUser('CUSTOMER', 'off@example.com');
    await prisma.user.update({ where: { id: disabled.user.id }, data: { isActive: false } });

    const answers = await Promise.all([
      login('c@example.com', 'wrong-password'),
      login('ghost@example.com', PASSWORD),
      login('off@example.com', PASSWORD),
    ]);
    for (const r of answers) {
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(r.body.error.message).toBe(answers[0]!.body.error.message);
    }
  });

  it('rejects missing fields and extra fields', async () => {
    expect((await api().post('/api/v1/auth/login').send({ email: 'a@b.co' })).status).toBe(400);
    expect((await api().post('/api/v1/auth/login').send({ email: 'a@b.co', password: 'x', otp: 1 })).status).toBe(400);
  });
});

// ── Token handling (medium: security) ──────────────────────────────────────
describe('authentication middleware', () => {
  it('protected routes need a token', async () => {
    const res = await api().get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects malformed, wrongly signed, expired, alg=none and bad-claim tokens', async () => {
    const { user } = await makeUser('CUSTOMER');
    const sub = String(user.id);
    const tokens = {
      garbage: 'not.a.jwt',
      wrongSecret: jwt.sign({ role: 'CUSTOMER' }, 'some-other-secret-value', { subject: sub }),
      expired: jwt.sign({ role: 'CUSTOMER' }, SECRET, { subject: sub, expiresIn: -10 }),
      algNone: jwt.sign({ role: 'CUSTOMER' }, '', { subject: sub, algorithm: 'none' }),
      hs512: jwt.sign({ role: 'CUSTOMER' }, SECRET, { subject: sub, algorithm: 'HS512' }),
      badRole: jwt.sign({ role: 'GOD' }, SECRET, { subject: sub }),
      badSub: jwt.sign({ role: 'CUSTOMER' }, SECRET, { subject: 'abc' }),
      unknownUser: jwt.sign({ role: 'CUSTOMER' }, SECRET, { subject: '999999' }),
    };
    for (const [name, token] of Object.entries(tokens)) {
      const res = await api().get('/api/v1/auth/me').set(bearer(token));
      expect(res.status, name).toBe(401);
      expect(res.body.error.code, name).toBe('UNAUTHENTICATED');
    }
    const notBearer = await api().get('/api/v1/auth/me').set('Authorization', `Basic ${tokens.badRole}`);
    expect(notBearer.status).toBe(401);
  });

  it('public endpoints accept guests but still reject a bad token', async () => {
    expect((await api().get('/api/v1/products')).status).toBe(200);
    const res = await api().get('/api/v1/products').set(bearer('not.a.jwt'));
    expect(res.status).toBe(401);
  });

  it('disabling a user cuts off their existing token immediately (D-29)', async () => {
    const c = await makeUser('CUSTOMER');
    expect((await api().get('/api/v1/auth/me').set(c.auth)).status).toBe(200);
    await prisma.user.update({ where: { id: c.user.id }, data: { isActive: false } });
    expect((await api().get('/api/v1/auth/me').set(c.auth)).status).toBe(401);
  });

  it('the role comes from the DB, not the token (D-29)', async () => {
    const op = await makeUser('OPERATOR');
    expect((await api().get('/api/v1/users').set(op.auth)).status).toBe(200);
    await prisma.user.update({ where: { id: op.user.id }, data: { role: 'CUSTOMER' } });
    expect((await api().get('/api/v1/users').set(op.auth)).status).toBe(403);

    const c = await makeUser('CUSTOMER');
    await prisma.user.update({ where: { id: c.user.id }, data: { role: 'ADMIN' } });
    expect((await api().post('/api/v1/users').set(c.auth).send({})).status).toBe(400); // past the role check
  });
});

// ── /auth/me (low) and password change (medium) ────────────────────────────
describe('/auth/me', () => {
  it('GET returns the caller; PATCH renames (trimmed) and rejects other fields', async () => {
    const c = await makeUser('CUSTOMER');
    const ok = await api().patch('/api/v1/auth/me').set(c.auth).send({ name: '  New Name ' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ id: c.user.id, name: 'New Name', role: 'CUSTOMER' });
    for (const body of [{ name: '' }, { role: 'ADMIN' }, { email: 'x@y.co' }, {}]) {
      expect((await api().patch('/api/v1/auth/me').set(c.auth).send(body)).status).toBe(400);
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { id: c.user.id } })).role).toBe('CUSTOMER');
  });

  it('password change: requires the current password; old one stops working, new one works', async () => {
    const c = await makeUser('CUSTOMER', 'pw@example.com');
    const wrong = await api().post('/api/v1/auth/me/password').set(c.auth).send({ currentPassword: 'nope', newPassword: 'brand-new-pass' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    const short = await api().post('/api/v1/auth/me/password').set(c.auth).send({ currentPassword: PASSWORD, newPassword: 'short' });
    expect(short.status).toBe(400);

    const ok = await api().post('/api/v1/auth/me/password').set(c.auth).send({ currentPassword: PASSWORD, newPassword: 'brand-new-pass' });
    expect(ok.status).toBe(204);
    expect((await login('pw@example.com', PASSWORD)).status).toBe(401);
    expect((await login('pw@example.com', 'brand-new-pass')).status).toBe(200);
    // Current behaviour (open question in decision.md): existing tokens stay valid until they expire.
    expect((await api().get('/api/v1/auth/me').set(c.auth)).status).toBe(200);
  });
});

// ── /users (medium: permissions) ────────────────────────────────────────────
describe('/users permissions', () => {
  it('customers get 403 on every /users route; guests get 401', async () => {
    const c = await makeUser('CUSTOMER');
    const other = await makeUser('CUSTOMER');
    const calls = [
      api().get('/api/v1/users'),
      api().post('/api/v1/users').send({}),
      api().get(`/api/v1/users/${other.user.id}`),
      api().patch(`/api/v1/users/${other.user.id}`).send({ name: 'x' }),
    ];
    for (const call of calls) expect((await call.set(c.auth)).status).toBe(403);
    expect((await api().get('/api/v1/users')).status).toBe(401);
  });

  it('operators only ever see customers', async () => {
    const op = await makeUser('OPERATOR');
    const admin = await makeUser('ADMIN');
    const cust = await makeUser('CUSTOMER');

    const list = await api().get('/api/v1/users').set(op.auth);
    expect(list.status).toBe(200);
    expect(list.body.data.map((u: { id: number }) => u.id)).toEqual([cust.user.id]);
    expect(list.body.meta.total).toBe(1);

    expect((await api().get('/api/v1/users?role=ADMIN').set(op.auth)).status).toBe(403);
    expect((await api().get(`/api/v1/users/${admin.user.id}`).set(op.auth)).status).toBe(404);
    expect((await api().get(`/api/v1/users/${cust.user.id}`).set(op.auth)).status).toBe(200);
    expect((await api().post('/api/v1/users').set(op.auth).send({})).status).toBe(403);
    expect((await api().patch(`/api/v1/users/${cust.user.id}`).set(op.auth).send({ name: 'x' })).status).toBe(403);
  });
});

describe('/users as admin', () => {
  it('lists with role filter, case-insensitive search and pagination', async () => {
    const admin = await makeUser('ADMIN');
    await makeUser('CUSTOMER', 'alice@example.com');
    await makeUser('CUSTOMER', 'bob@example.com');
    await makeUser('OPERATOR', 'carol@example.com');

    const customers = await api().get('/api/v1/users?role=CUSTOMER').set(admin.auth);
    expect(customers.body.meta.total).toBe(2);

    const search = await api().get('/api/v1/users?q=ALICE').set(admin.auth);
    expect(search.body.data.map((u: { email: string }) => u.email)).toEqual(['alice@example.com']);

    const page2 = await api().get('/api/v1/users?pageSize=2&page=2').set(admin.auth);
    expect(page2.body.meta).toEqual({ page: 2, pageSize: 2, total: 4 });
    expect(page2.body.data).toHaveLength(2);

    for (const q of ['pageSize=101', 'page=0', 'role=ROOT', 'foo=1']) {
      expect((await api().get(`/api/v1/users?${q}`).set(admin.auth)).status, q).toBe(400);
    }
  });

  it('gets a user; 404 for a missing one; 400 for a bad id', async () => {
    const admin = await makeUser('ADMIN');
    const res = await api().get(`/api/v1/users/${admin.user.id}`).set(admin.auth);
    expect(res.status).toBe(200);
    expect(res.body.passwordHash).toBeUndefined();
    expect((await api().get('/api/v1/users/999999').set(admin.auth)).status).toBe(404);
    expect((await api().get('/api/v1/users/abc').set(admin.auth)).status).toBe(400);
  });

  it('creates users of any role, who can then log in; duplicate email is EMAIL_TAKEN', async () => {
    const admin = await makeUser('ADMIN');
    for (const role of ['CUSTOMER', 'OPERATOR', 'ADMIN']) {
      const email = `${role.toLowerCase()}@new.dev`;
      const res = await api().post('/api/v1/users').set(admin.auth).send({ email, name: role, password: 'longenough', role });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email, role, isActive: true });
      expect((await login(email, 'longenough')).body.user.role).toBe(role);
    }
    const dup = await api().post('/api/v1/users').set(admin.auth).send({ email: 'CUSTOMER@new.dev', name: 'x', password: 'longenough', role: 'CUSTOMER' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
    expect((await api().post('/api/v1/users').set(admin.auth).send({ email: 'n@new.dev', name: 'x', password: 'longenough' })).status).toBe(400);
  });

  it('updates name, role and active flag of another user', async () => {
    const admin = await makeUser('ADMIN');
    const c = await makeUser('CUSTOMER');
    const res = await api().patch(`/api/v1/users/${c.user.id}`).set(admin.auth).send({ name: 'Renamed', role: 'OPERATOR', isActive: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Renamed', role: 'OPERATOR', isActive: false });
    expect((await api().patch(`/api/v1/users/${c.user.id}`).set(admin.auth).send({})).status).toBe(400);
    expect((await api().patch(`/api/v1/users/${c.user.id}`).set(admin.auth).send({ email: 'x@y.co' })).status).toBe(400);
    expect((await api().patch('/api/v1/users/999999').set(admin.auth).send({ name: 'x' })).status).toBe(404);
  });

  it('admins cannot change their own role or disable themselves, but may rename or re-send their role', async () => {
    const admin = await makeUser('ADMIN');
    const url = `/api/v1/users/${admin.user.id}`;
    for (const body of [{ role: 'OPERATOR' }, { isActive: false }]) {
      const res = await api().patch(url).set(admin.auth).send(body);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SELF_MODIFICATION');
    }
    expect((await api().patch(url).set(admin.auth).send({ name: 'Me', role: 'ADMIN', isActive: true })).status).toBe(200);

    const other = await makeUser('ADMIN');
    expect((await api().patch(`/api/v1/users/${other.user.id}`).set(admin.auth).send({ isActive: false })).status).toBe(200);
  });
});
