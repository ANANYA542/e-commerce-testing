import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, authFor, checkout, key, makeOverdue, makeProduct, makeUser, prisma, resetDb, stockOf } from './helpers.js';
import { purgeIdempotencyRecords } from '../src/lib/idempotency.js';
import { startSweeper } from '../src/jobs/sweeper.js';

beforeEach(resetDb);
afterEach(() => {
  vi.useRealTimers();
});

const DAY = 86_400_000;
const advanceClock = (ms: number) => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now + ms);
};

/** Same canonical-JSON hash as src/lib/idempotency.ts, to seed records directly. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
const hashBody = (b: unknown) => createHash('sha256').update(JSON.stringify(canonical(b))).digest('hex');

async function adjustSetup() {
  const admin = await makeUser('ADMIN');
  const p = await makeProduct({ stockQuantity: 10 });
  const body = { delta: 1, reason: 'RESTOCK' };
  const scope = `POST /api/v1/products/${p.id}/inventory-adjustments/`;
  const adjust = (k: string, b: object = body, auth = admin.auth) =>
    api().post(`/api/v1/products/${p.id}/inventory-adjustments`).set(auth).set('Idempotency-Key', k).send(b);
  return { admin, p, body, scope, adjust };
}

describe('idempotency engine edge cases', () => {
  it('a request still in progress is 409; a body mismatch on it is 422', async () => {
    const { admin, body, scope, adjust } = await adjustSetup();
    const k = randomUUID();
    await prisma.idempotencyRecord.create({
      data: { userId: admin.user.id, scope, key: k, requestHash: hashBody(body), status: 'IN_PROGRESS', lockedUntil: new Date(Date.now() + 60_000) },
    });
    const busy = await adjust(k);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect((await adjust(k, { delta: 2, reason: 'RESTOCK' })).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('a stale IN_PROGRESS record (crashed worker) is taken over and completed', async () => {
    const { admin, p, body, scope, adjust } = await adjustSetup();
    const k = randomUUID();
    await prisma.idempotencyRecord.create({
      data: { userId: admin.user.id, scope, key: k, requestHash: hashBody(body), status: 'IN_PROGRESS', lockedUntil: new Date(Date.now() - 1000) },
    });
    const res = await adjust(k);
    expect(res.status).toBe(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(await stockOf(p.id)).toBe(11);
    const rec = await prisma.idempotencyRecord.findFirstOrThrow({ where: { key: k } });
    expect(rec).toMatchObject({ status: 'COMPLETED', responseStatus: 201 });
    expect((await adjust(k)).headers['idempotent-replayed']).toBe('true');
  });

  it('the in-progress lock expires after 60 s on the app clock', async () => {
    const { admin, body, scope, adjust } = await adjustSetup();
    const k = randomUUID();
    await prisma.idempotencyRecord.create({
      data: { userId: admin.user.id, scope, key: k, requestHash: hashBody(body), status: 'IN_PROGRESS', lockedUntil: new Date(Date.now() + 60_000) },
    });
    expect((await adjust(k)).status).toBe(409);
    advanceClock(61_000);
    expect((await adjust(k)).status).toBe(201);
  });

  it('errors release the key: no record is left behind', async () => {
    const { adjust } = await adjustSetup();
    const k = randomUUID();
    expect((await adjust(k, { delta: -100, reason: 'DAMAGE' })).status).toBe(409);
    expect(await prisma.idempotencyRecord.count()).toBe(0);
  });

  it('keys are scoped by route: the same key on checkout and on payment are separate requests', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct();
    await api().post('/api/v1/cart/items').set(c.auth).send({ productId: p.id, quantity: 1 });
    const k = key();
    const order = await api().post('/api/v1/orders').set(c.auth).set(k).send({});
    const payment = await api().post(`/api/v1/orders/${order.body.id}/payments`).set(c.auth).set(k).send({ method: 'MOCK_CARD' });
    expect(order.status).toBe(201);
    expect(payment.status).toBe(201);
    expect(payment.headers['idempotent-replayed']).toBeUndefined();
  });
});

describe('30-day retention (fake clock, D-23, D-43)', () => {
  it('a key replays for 30 days; after that the same key counts as a new request', async () => {
    const { admin, p, adjust } = await adjustSetup();
    const k = randomUUID();
    await adjust(k);
    expect(await stockOf(p.id)).toBe(11);

    advanceClock(29 * DAY);
    const replay = await adjust(k, undefined, authFor(admin.user));
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(await stockOf(p.id)).toBe(11);

    vi.setSystemTime(Date.now() + 2 * DAY); // now 31 days after the first request
    const fresh = await adjust(k, undefined, authFor(admin.user));
    expect(fresh.status).toBe(201);
    expect(fresh.headers['idempotent-replayed']).toBeUndefined();
    expect(await stockOf(p.id)).toBe(12);
    expect(await prisma.idempotencyRecord.count()).toBe(1); // old record replaced
  });

  it('purgeIdempotencyRecords deletes only records older than 30 days', async () => {
    const { adjust } = await adjustSetup();
    await adjust(randomUUID());
    await adjust(randomUUID());
    advanceClock(31 * DAY);
    const { admin: admin2 } = await adjustSetup();
    await prisma.idempotencyRecord.create({
      data: { userId: admin2.user.id, scope: 'POST /x', key: randomUUID(), requestHash: 'h', status: 'COMPLETED', createdAt: new Date(), lockedUntil: new Date() },
    });
    expect(await purgeIdempotencyRecords()).toBe(2);
    expect(await prisma.idempotencyRecord.count()).toBe(1);
    expect(await purgeIdempotencyRecords()).toBe(0);
  });
});

describe('background sweeper job', () => {
  it('runs immediately on start: expires overdue orders and purges old idempotency records', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 10 });
    const order = await checkout(c.auth, [[p.id, 4]]);
    await makeOverdue(order.id);
    await prisma.idempotencyRecord.updateMany({ data: { createdAt: new Date(Date.now() - 31 * DAY) } });
    expect(await prisma.idempotencyRecord.count()).toBe(1);

    const stop = startSweeper();
    try {
      await vi.waitFor(async () => {
        expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('EXPIRED');
        expect(await prisma.idempotencyRecord.count()).toBe(0);
      }, { timeout: 5000, interval: 50 });
    } finally {
      stop();
    }
    expect(await stockOf(p.id)).toBe(10);
  });
});
