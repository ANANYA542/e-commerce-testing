import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api, checkout, expectLedgerReconciles, expectMoneyConsistent, key, makeOverdue, makeProduct, makeUser, pay, prisma, resetDb, stockOf,
} from './helpers.js';
import { sweepExpiredOrders } from '../src/modules/orders/orders.core.js';

beforeEach(resetDb);
afterEach(() => {
  vi.useRealTimers();
});

const MIN = 60_000;
/** Fake only Date (D-43): real timers keep Supertest and Prisma working. */
const advanceClock = (ms: number) => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now + ms);
};
type Auth = Record<string, string>;
const getOrder = (auth: Auth, id: number) => api().get(`/api/v1/orders/${id}`).set(auth);
const cancel = (auth: Auth, id: number, body: object = {}) => api().post(`/api/v1/orders/${id}/cancel`).set(auth).send(body);
const fulfil = (auth: Auth, id: number) => api().post(`/api/v1/orders/${id}/fulfil`).set(auth);

async function pendingOrder(qty = 2, stock = 10, priceCents = 1000) {
  const c = await makeUser('CUSTOMER');
  const p = await makeProduct({ stockQuantity: stock, priceCents });
  const order = await checkout(c.auth, [[p.id, qty]]);
  return { c, p, order };
}

// ── Payments (high) ────────────────────────────────────────────────────────
describe('payments (mock provider)', () => {
  it('success marks the order PAID with paidCents/paidAt and clears the deadline; payment is listed', async () => {
    const { c, order } = await pendingOrder(2);
    const res = await pay(c.auth, order.id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      orderId: order.id, status: 'SUCCEEDED', amountCents: 2000, method: 'MOCK_CARD', provider: 'MOCK', failureCode: null, createdBy: c.user.id,
    });
    expect(res.body.providerRef).toMatch(/^mock_ch_/);

    const o = (await getOrder(c.auth, order.id)).body;
    expect(o).toMatchObject({ status: 'PAID', paymentStatus: 'PAID', paidCents: 2000, expiresAt: null });
    expect(o.paidAt).not.toBeNull();

    const list = await api().get(`/api/v1/orders/${order.id}/payments`).set(c.auth);
    expect(list.body.data).toHaveLength(1);
  });

  it('a decline is recorded as 201 FAILED; the order stays payable and a new key can retry', async () => {
    const { c, order } = await pendingOrder();
    const declined = await pay(c.auth, order.id, 'DECLINE');
    expect(declined.status).toBe(201);
    expect(declined.body).toMatchObject({ status: 'FAILED', failureCode: 'CARD_DECLINED' });
    expect((await getOrder(c.auth, order.id)).body).toMatchObject({ status: 'PENDING_PAYMENT', paidCents: 0 });

    expect((await pay(c.auth, order.id)).body.status).toBe('SUCCEEDED');
    const list = await api().get(`/api/v1/orders/${order.id}/payments`).set(c.auth);
    expect(list.body.data.map((p: { status: string }) => p.status)).toEqual(['FAILED', 'SUCCEEDED']);
  });

  it('cannot pay a PAID or CANCELLED order; amount is always server-computed', async () => {
    const { c, order } = await pendingOrder();
    await pay(c.auth, order.id);
    const again = await pay(c.auth, order.id);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'INVALID_ORDER_STATE', details: [{ status: 'PAID' }] });

    const other = await checkout(c.auth, [[order.items[0].productId, 1]]);
    await cancel(c.auth, other.id);
    expect((await pay(c.auth, other.id)).body.error.code).toBe('INVALID_ORDER_STATE');

    const tamper = await api().post(`/api/v1/orders/${order.id}/payments`).set(c.auth).set(key()).send({ method: 'MOCK_CARD', amountCents: 1 });
    expect(tamper.status).toBe(400);
  });

  it('who can pay: owner customer, the placing operator and admins; others get 404', async () => {
    const c = await makeUser('CUSTOMER');
    const stranger = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const op2 = await makeUser('OPERATOR');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 20 });

    const own = await checkout(c.auth, [[p.id, 1]]);
    expect((await pay(stranger.auth, own.id)).status).toBe(404);
    expect((await pay(op.auth, own.id)).status).toBe(404);
    expect((await api().get(`/api/v1/orders/${own.id}/payments`).set(stranger.auth)).status).toBe(404);

    const placed = await checkout(op.auth, [[p.id, 1]], { customerId: c.user.id });
    expect((await pay(op2.auth, placed.id)).status).toBe(404);
    expect((await pay(op.auth, placed.id)).status).toBe(201);

    const forAdmin = await checkout(c.auth, [[p.id, 1]]);
    expect((await pay(admin.auth, forAdmin.id)).status).toBe(201);
    expect((await pay(admin.auth, 999999)).status).toBe(404);
  });

  it('validates the body and requires an Idempotency-Key', async () => {
    const { c, order } = await pendingOrder();
    const url = `/api/v1/orders/${order.id}/payments`;
    for (const body of [{}, { method: 'CASH' }, { method: 'MOCK_CARD', mockOutcome: 'MAYBE' }, { method: 'MOCK_CARD', extra: 1 }]) {
      expect((await api().post(url).set(c.auth).set(key()).send(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await api().post(url).set(c.auth).send({ method: 'MOCK_CARD' })).status).toBe(400);
    expect(await prisma.payment.count()).toBe(0);
  });

  it('a replayed payment does not charge twice; the same key with a different outcome is 422', async () => {
    const { c, order } = await pendingOrder();
    const k = key();
    const first = await pay(c.auth, order.id, 'SUCCEED', k);
    const replay = await pay(c.auth, order.id, 'SUCCEED', k);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect((await pay(c.auth, order.id, 'DECLINE', k)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await prisma.payment.count()).toBe(1);
  });
});

// ── Expiry (high, fake clock) ──────────────────────────────────────────────
describe('payment deadline (fake clock, D-43)', () => {
  it('still payable 1 ms before the deadline', async () => {
    const { c, order } = await pendingOrder();
    // Set an absolute time: computing an offset from Date.now() drifts by the ms that pass in between.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(order.expiresAt).getTime() - 1);
    expect((await pay(c.auth, order.id)).body.status).toBe('SUCCEEDED');
  });

  it('at the deadline: GET shows EXPIRED, stock is back with an ORDER_RELEASE row; paying is ORDER_EXPIRED with no charge', async () => {
    const { c, p, order } = await pendingOrder(3);
    expect(await stockOf(p.id)).toBe(7);
    advanceClock(15 * MIN + 1000);

    const got = await getOrder(c.auth, order.id);
    expect(got.body).toMatchObject({ status: 'EXPIRED', expiresAt: null });
    expect(await stockOf(p.id)).toBe(10);
    const release = await prisma.inventoryAdjustment.findMany({ where: { orderId: order.id, reason: 'ORDER_RELEASE' } });
    expect(release).toEqual([expect.objectContaining({ delta: 3, stockAfter: 10, createdById: null })]);

    const res = await pay(c.auth, order.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDER_EXPIRED');
    expect(await prisma.payment.count()).toBe(0);
    expect(await expectLedgerReconciles(p.id, 10)).toBe(10);
  });

  it('paying an overdue order that nobody has read yet is ORDER_EXPIRED, and the expiry is committed', async () => {
    const { c, p, order } = await pendingOrder(2);
    advanceClock(16 * MIN);
    expect((await pay(c.auth, order.id)).body.error.code).toBe('ORDER_EXPIRED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('EXPIRED');
    expect(await stockOf(p.id)).toBe(10);
  });

  it('lists never show an overdue pending order; cancel and fulfil see it as EXPIRED', async () => {
    const { c, order } = await pendingOrder();
    const admin = await makeUser('ADMIN');
    advanceClock(16 * MIN);
    const list = await api().get('/api/v1/orders').set(c.auth);
    expect(list.body.data[0]).toMatchObject({ id: order.id, status: 'EXPIRED' });
    expect((await api().get('/api/v1/orders?status=PENDING_PAYMENT').set(admin.auth)).body.data).toEqual([]);

    const cancelled = await cancel(c.auth, order.id);
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error.details).toEqual([{ status: 'EXPIRED' }]);
    expect((await fulfil(admin.auth, order.id)).body.error.details).toEqual([{ status: 'EXPIRED' }]);
  });

  it('the sweeper expires every overdue order exactly once, in batches, and leaves others alone', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 1000 });
    const fresh = await checkout(c.auth, [[p.id, 1]]);
    // 120 overdue orders with one item each (more than one batch of 100).
    const past = new Date(Date.now() - MIN);
    for (let i = 0; i < 120; i++) {
      await prisma.order.create({
        data: {
          customerId: c.user.id, placedById: c.user.id, totalItems: 1, totalCents: 1000, expiresAt: past,
          items: { create: [{ productId: p.id, sku: p.sku, name: p.name, unitPriceCents: 1000, quantity: 1, lineTotalCents: 1000 }] },
        },
      });
    }
    await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: 1000 - 1 - 120 } });

    expect(await sweepExpiredOrders()).toBe(120);
    expect(await sweepExpiredOrders()).toBe(0);
    expect(await prisma.order.count({ where: { status: 'EXPIRED' } })).toBe(120);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe('PENDING_PAYMENT');
    expect(await stockOf(p.id)).toBe(999);
  });
});

// ── Cancel and fulfil (high) ───────────────────────────────────────────────
describe('cancel', () => {
  it('cancelling a pending order releases stock once; repeating is a no-op', async () => {
    const { c, p, order } = await pendingOrder(4);
    const res = await cancel(c.auth, order.id, { reason: 'changed my mind' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'CANCELLED', cancelReason: 'changed my mind', expiresAt: null, paymentStatus: 'UNPAID' });
    expect(res.body.cancelledAt).not.toBeNull();
    expect(await stockOf(p.id)).toBe(10);

    const again = await cancel(c.auth, order.id);
    expect(again.status).toBe(200);
    expect(again.body.cancelReason).toBe('changed my mind');
    expect(await prisma.inventoryAdjustment.count({ where: { orderId: order.id, reason: 'ORDER_RELEASE' } })).toBe(1);
    expect(await expectLedgerReconciles(p.id, 10)).toBe(10);
    expect(await prisma.refund.count()).toBe(0);
  });

  it('cancelling a PAID order releases stock and refunds in full (CANCELLATION)', async () => {
    const { c, p, order } = await pendingOrder(2);
    await pay(c.auth, order.id);
    const res = await cancel(c.auth, order.id);
    expect(res.body).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', paidCents: 2000, refundedCents: 2000 });
    const refunds = await api().get(`/api/v1/orders/${order.id}/refunds`).set(c.auth);
    expect(refunds.body.data).toEqual([expect.objectContaining({ amountCents: 2000, source: 'CANCELLATION', status: 'SUCCEEDED', reason: 'Order cancelled' })]);
    expect(await stockOf(p.id)).toBe(10);
    await expectMoneyConsistent(order.id);
  });

  it('who can cancel: owner customer, placing operator, admin; others 404; reason max 500', async () => {
    const c = await makeUser('CUSTOMER');
    const stranger = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 20 });
    const a = await checkout(c.auth, [[p.id, 1]]);
    expect((await cancel(stranger.auth, a.id)).status).toBe(404);
    expect((await cancel(op.auth, a.id)).status).toBe(404);
    expect((await cancel(c.auth, a.id, { reason: 'x'.repeat(501) })).status).toBe(400);
    expect((await cancel(admin.auth, a.id)).status).toBe(200);
    const b = await checkout(op.auth, [[p.id, 1]], { customerId: c.user.id });
    expect((await cancel(op.auth, b.id)).status).toBe(200);
  });
});

describe('fulfil', () => {
  it('staff only, PAID only, idempotent; FULFILLED cannot be cancelled', async () => {
    const { c, order } = await pendingOrder();
    const admin = await makeUser('ADMIN');
    expect((await fulfil(c.auth, order.id)).status).toBe(403);
    const pending = await fulfil(admin.auth, order.id);
    expect(pending.status).toBe(409);
    expect(pending.body.error.details).toEqual([{ status: 'PENDING_PAYMENT' }]);

    await pay(c.auth, order.id);
    const done = await fulfil(admin.auth, order.id);
    expect(done.body).toMatchObject({ status: 'FULFILLED', paymentStatus: 'PAID' });
    const fulfilledAt = done.body.fulfilledAt;
    const again = await fulfil(admin.auth, order.id);
    expect(again.status).toBe(200);
    expect(again.body.fulfilledAt).toBe(fulfilledAt);

    const cancelled = await cancel(c.auth, order.id);
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error.details).toEqual([{ status: 'FULFILLED' }]);
  });

  it('operators fulfil only orders they placed; cancelled orders cannot be fulfilled', async () => {
    const c = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 20 });
    const own = await checkout(c.auth, [[p.id, 1]]);
    await pay(c.auth, own.id);
    expect((await fulfil(op.auth, own.id)).status).toBe(404);
    const placed = await checkout(op.auth, [[p.id, 1]], { customerId: c.user.id });
    await pay(op.auth, placed.id);
    expect((await fulfil(op.auth, placed.id)).status).toBe(200);

    const x = await checkout(c.auth, [[p.id, 1]]);
    await cancel(c.auth, x.id);
    expect((await fulfil(admin.auth, x.id)).body.error.details).toEqual([{ status: 'CANCELLED' }]);
  });
});

// ── Races (high) ───────────────────────────────────────────────────────────
describe('lifecycle races', () => {
  it('pay racing the sweeper at the deadline: exactly one outcome per order, stock consistent', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 5 });
    for (let i = 0; i < 5; i++) {
      const order = await checkout(c.auth, [[p.id, 1]]);
      await prisma.order.update({ where: { id: order.id }, data: { expiresAt: new Date(Date.now() + 30) } });
      await new Promise((r) => setTimeout(r, 25));
      const [payRes] = await Promise.all([pay(c.auth, order.id), sweepExpiredOrders()]);
      const final = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      if (payRes.status === 201) {
        expect(payRes.body.status).toBe('SUCCEEDED');
        expect(final.status).toBe('PAID');
      } else {
        expect(payRes.body.error.code).toBe('ORDER_EXPIRED');
        expect(final.status).toBe('EXPIRED');
      }
    }
    const paid = await prisma.order.aggregate({ where: { status: 'PAID' }, _sum: { totalItems: true } });
    expect(await expectLedgerReconciles(p.id, 5)).toBe(5 - (paid._sum.totalItems ?? 0));
    expect(await prisma.order.count({ where: { status: 'PENDING_PAYMENT' } })).toBe(0);
  });

  it('pay racing cancel: stock released at most once; a cancelled paid order is fully refunded', async () => {
    for (let i = 0; i < 5; i++) {
      await resetDb();
      const { c, p, order } = await pendingOrder(2);
      await Promise.all([pay(c.auth, order.id), cancel(c.auth, order.id)]);
      const o = await expectMoneyConsistent(order.id);
      expect(['PAID', 'CANCELLED']).toContain(o.status);
      if (o.status === 'CANCELLED' && o.paidCents > 0) expect(o.refundedCents).toBe(o.paidCents);
      expect(await prisma.payment.count({ where: { status: 'SUCCEEDED' } })).toBeLessThanOrEqual(1);
      expect(await expectLedgerReconciles(p.id, 10)).toBe(o.status === 'CANCELLED' ? 10 : 8);
    }
  });

  it('concurrent payments with different keys charge exactly once', async () => {
    const { c, order } = await pendingOrder();
    const results = await Promise.all(Array.from({ length: 4 }, () => pay(c.auth, order.id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'INVALID_ORDER_STATE')).toBe(true);
    expect(await prisma.payment.count()).toBe(1);
  });

  it('concurrent cancels release stock exactly once', async () => {
    const { c, p, order } = await pendingOrder(3);
    const admin = await makeUser('ADMIN');
    const results = await Promise.all([cancel(c.auth, order.id), cancel(c.auth, order.id), cancel(admin.auth, order.id)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await prisma.inventoryAdjustment.count({ where: { orderId: order.id, reason: 'ORDER_RELEASE' } })).toBe(1);
    expect(await expectLedgerReconciles(p.id, 10)).toBe(10);
  });

  it('cancel racing fulfil on a PAID order: exactly one wins', async () => {
    const { c, p, order } = await pendingOrder(2);
    const admin = await makeUser('ADMIN');
    await pay(c.auth, order.id);
    const [rc, rf] = await Promise.all([cancel(c.auth, order.id), fulfil(admin.auth, order.id)]);
    expect([rc.status, rf.status].sort()).toEqual([200, 409]);
    const o = await expectMoneyConsistent(order.id);
    if (o.status === 'CANCELLED') {
      expect(o.refundedCents).toBe(2000);
      expect(await stockOf(p.id)).toBe(10);
    } else {
      expect(o.status).toBe('FULFILLED');
      expect(o.refundedCents).toBe(0);
      expect(await stockOf(p.id)).toBe(8);
    }
  });

  it('G-3: three sweepers running at once (several server instances) expire each order exactly once', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 100 });
    const past = new Date(Date.now() - MIN);
    for (let i = 0; i < 50; i++) {
      await prisma.order.create({
        data: {
          customerId: c.user.id, placedById: c.user.id, totalItems: 1, totalCents: 1000, expiresAt: past,
          items: { create: [{ productId: p.id, sku: p.sku, name: p.name, unitPriceCents: 1000, quantity: 1, lineTotalCents: 1000 }] },
        },
      });
    }
    await prisma.product.update({ where: { id: p.id }, data: { stockQuantity: 50 } }); // 50 reserved by the orders above

    const counts = await Promise.all([sweepExpiredOrders(), sweepExpiredOrders(), sweepExpiredOrders()]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(50);
    expect(await prisma.order.count({ where: { status: 'EXPIRED' } })).toBe(50);
    expect(await prisma.inventoryAdjustment.count({ where: { reason: 'ORDER_RELEASE' } })).toBe(50);
    expect(await stockOf(p.id)).toBe(100);
  });

  it('cancel racing the sweeper on an overdue order: stock released exactly once', async () => {
    const { c, p, order } = await pendingOrder(3);
    await makeOverdue(order.id);
    await Promise.all([cancel(c.auth, order.id), sweepExpiredOrders(), getOrder(c.auth, order.id)]);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('EXPIRED');
    expect(await prisma.inventoryAdjustment.count({ where: { orderId: order.id, reason: 'ORDER_RELEASE' } })).toBe(1);
    expect(await expectLedgerReconciles(p.id, 10)).toBe(10);
  });
});
