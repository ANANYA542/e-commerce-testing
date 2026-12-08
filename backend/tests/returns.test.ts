import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addToCart, api, authFor, checkout, expectLedgerReconciles, expectMoneyConsistent, fulfilledOrder, key, makeProduct, makeUser, pay, prisma, resetDb, stockOf,
} from './helpers.js';

beforeEach(resetDb);
afterEach(() => {
  vi.useRealTimers();
});

type Auth = Record<string, string>;
type Line = { orderItemId: number; quantity: number };
const DAY = 86_400_000;

const requestReturn = (auth: Auth, orderId: number, items: Line[], reason = 'DAMAGED', k: Auth = key()) =>
  api().post(`/api/v1/orders/${orderId}/returns`).set(auth).set(k).send({ items, reason });
const approve = (auth: Auth, id: number, body: object = {}) => api().post(`/api/v1/returns/${id}/approve`).set(auth).send(body);
const reject = (auth: Auth, id: number, note = 'no') => api().post(`/api/v1/returns/${id}/reject`).set(auth).send({ note });
const cancelReturn = (auth: Auth, id: number) => api().post(`/api/v1/returns/${id}/cancel`).set(auth);
const receive = (auth: Auth, id: number, items: { orderItemId: number; restock: boolean }[], k: Auth = key()) =>
  api().post(`/api/v1/returns/${id}/receive`).set(auth).set(k).send({ items });

/** FULFILLED order: product A × 3 at 1000, product B × 1 at 500 (total 3500). */
async function setup() {
  const c = await makeUser('CUSTOMER');
  const admin = await makeUser('ADMIN');
  const a = await makeProduct({ priceCents: 1000, stockQuantity: 10 });
  const b = await makeProduct({ priceCents: 500, stockQuantity: 10 });
  const order = await fulfilledOrder(c, admin, [[a.id, 3], [b.id, 1]]);
  const itemA = order.items.find((i: { productId: number }) => i.productId === a.id).id as number;
  const itemB = order.items.find((i: { productId: number }) => i.productId === b.id).id as number;
  return { c, admin, a, b, order, itemA, itemB };
}

describe('return workflow', () => {
  it('request → approve → receive: restocks chosen lines, refunds automatically, ends REFUNDED', async () => {
    const { c, admin, a, b, order, itemA, itemB } = await setup();
    const req = await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 2 }, { orderItemId: itemB, quantity: 1 }]);
    expect(req.status).toBe(201);
    expect(req.body).toMatchObject({ orderId: order.id, customerId: c.user.id, status: 'REQUESTED', reason: 'DAMAGED', refundCents: 2500, refundId: null });

    const ord = (await api().get(`/api/v1/orders/${order.id}`).set(c.auth)).body;
    expect(ord.items.find((i: { id: number }) => i.id === itemA).returnedQuantity).toBe(2);

    const ok = await approve(admin.auth, req.body.id, { note: 'send it back' });
    expect(ok.body).toMatchObject({ status: 'APPROVED', decisionNote: 'send it back' });

    const got = await receive(admin.auth, req.body.id, [{ orderItemId: itemA, restock: true }, { orderItemId: itemB, restock: false }]);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ status: 'REFUNDED', refundCents: 2500, refundId: expect.any(Number) });
    expect(got.body.items.map((i: { orderItemId: number; restocked: boolean }) => [i.orderItemId, i.restocked])).toEqual([[itemA, true], [itemB, false]]);

    expect(await stockOf(a.id)).toBe(9); // 10 - 3 + 2
    expect(await stockOf(b.id)).toBe(9); // damaged, not restocked
    expect(await prisma.inventoryAdjustment.findMany({ where: { reason: 'RETURN' } })).toEqual([
      expect.objectContaining({ productId: a.id, delta: 2, stockAfter: 9, orderId: order.id, returnId: req.body.id }),
    ]);
    expect(await prisma.refund.findMany()).toEqual([expect.objectContaining({ source: 'RETURN', amountCents: 2500, returnId: req.body.id })]);
    const o = await expectMoneyConsistent(order.id);
    expect(o.status).toBe('FULFILLED'); // fulfilment status never changes on refunds (D-30)
    await expectLedgerReconciles(a.id, 10);
  });

  it('receive replays with the same key without restocking or refunding twice', async () => {
    const { c, admin, a, order, itemA } = await setup();
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body;
    await approve(admin.auth, r.id);
    const k = key();
    const first = await receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }], k);
    const replay = await receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }], k);
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    const again = await receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }]);
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'INVALID_RETURN_STATE', details: [{ status: 'REFUNDED' }] });
    expect(await stockOf(a.id)).toBe(8);
    expect(await prisma.refund.count()).toBe(1);
  });

  it('the refund is capped at what is still refundable; nothing left means no refund row', async () => {
    const { c, admin, order, itemA, itemB } = await setup();
    await api().post(`/api/v1/orders/${order.id}/refunds`).set(admin.auth).set(key()).send({ amountCents: 3000, reason: 'goodwill' });
    const r1 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body;
    await approve(admin.auth, r1.id);
    const got = await receive(admin.auth, r1.id, [{ orderItemId: itemA, restock: true }]);
    expect(got.body.refundCents).toBe(500); // owed 1000, only 500 left

    const r2 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemB, quantity: 1 }])).body;
    await approve(admin.auth, r2.id);
    const none = await receive(admin.auth, r2.id, [{ orderItemId: itemB, restock: true }]);
    expect(none.body).toMatchObject({ status: 'REFUNDED', refundCents: 0, refundId: null });
    expect((await expectMoneyConsistent(order.id)).refundedCents).toBe(3500);
  });
});

describe('requesting a return', () => {
  it('only the customer who owns a FULFILLED order may request', async () => {
    const { c, admin, a, order, itemA } = await setup();
    const op = await makeUser('OPERATOR');
    const stranger = await makeUser('CUSTOMER');
    const line = [{ orderItemId: itemA, quantity: 1 }];
    expect((await requestReturn(admin.auth, order.id, line)).status).toBe(403);
    expect((await requestReturn(op.auth, order.id, line)).status).toBe(403);
    expect((await requestReturn(stranger.auth, order.id, line)).status).toBe(404);

    const paidOnly = await checkout(c.auth, [[a.id, 1]]);
    await pay(c.auth, paidOnly.id);
    const res = await requestReturn(c.auth, paidOnly.id, [{ orderItemId: paidOnly.items[0].id, quantity: 1 }]);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'INVALID_ORDER_STATE', details: [{ status: 'PAID' }] });
    expect(await prisma.return.count()).toBe(0);
  });

  it('30-day window from fulfilment (fake clock, D-43)', async () => {
    const { c, order, itemA, itemB } = await setup();
    const fulfilledAt = new Date(order.fulfilledAt).getTime();
    vi.useFakeTimers({ toFake: ['Date'] });

    vi.setSystemTime(fulfilledAt + 30 * DAY); // last moment of the window
    const inside = await requestReturn(authFor(c.user), order.id, [{ orderItemId: itemA, quantity: 1 }]);
    expect(inside.status).toBe(201);

    vi.setSystemTime(fulfilledAt + 30 * DAY + 1);
    const late = await requestReturn(authFor(c.user), order.id, [{ orderItemId: itemB, quantity: 1 }]);
    expect(late.status).toBe(422);
    expect(late.body.error).toMatchObject({
      code: 'RETURN_WINDOW_CLOSED',
      details: [{ windowEndedAt: new Date(fulfilledAt + 30 * DAY).toISOString() }],
    });
  });

  it('validates lines: duplicates, foreign items, quantities, reason; key required', async () => {
    const { c, order, itemA } = await setup();
    const dup = await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }, { orderItemId: itemA, quantity: 1 }]);
    expect(dup.status).toBe(400);
    expect(dup.body.error.details).toEqual([{ field: 'items.1.orderItemId', issue: 'Duplicate orderItemId' }]);
    const foreign = await requestReturn(c.auth, order.id, [{ orderItemId: 999999, quantity: 1 }]);
    expect(foreign.body.error.details).toEqual([{ field: 'items.0.orderItemId', issue: 'Not an item of this order' }]);
    for (const items of [[], [{ orderItemId: itemA, quantity: 0 }]]) {
      expect((await requestReturn(c.auth, order.id, items)).status).toBe(400);
    }
    expect((await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }], 'BORED')).status).toBe(400);
    expect((await api().post(`/api/v1/orders/${order.id}/returns`).set(c.auth).send({ items: [{ orderItemId: itemA, quantity: 1 }], reason: 'OTHER' })).status).toBe(400);
    expect(await prisma.return.count()).toBe(0);
  });

  it('tracks quantity: no returning twice; REJECTED and CANCELLED free it again, REFUNDED keeps holding it', async () => {
    const { c, admin, order, itemA } = await setup();
    const r1 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 2 }])).body;
    const over = await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 2 }]);
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({ code: 'RETURN_QUANTITY_EXCEEDED', details: [{ orderItemId: itemA, requested: 2, returnable: 1 }] });

    await reject(admin.auth, r1.id, 'not damaged');
    const r2 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 3 }])).body;
    expect(r2.status).toBe('REQUESTED');
    await cancelReturn(c.auth, r2.id);
    const r3 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 3 }])).body;
    await approve(admin.auth, r3.id);
    await receive(admin.auth, r3.id, [{ orderItemId: itemA, restock: true }]);
    expect((await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body.error.details[0].returnable).toBe(0);
  });
});

describe('return state machine', () => {
  it('customer cancels only while REQUESTED; repeat cancel is a no-op; staff cannot cancel', async () => {
    const { c, admin, order, itemA, itemB } = await setup();
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body;
    expect((await cancelReturn(admin.auth, r.id)).status).toBe(403);
    expect((await cancelReturn(c.auth, r.id)).body.status).toBe('CANCELLED');
    expect((await cancelReturn(c.auth, r.id)).status).toBe(200);
    expect((await approve(admin.auth, r.id)).body.error).toMatchObject({ code: 'INVALID_RETURN_STATE', details: [{ status: 'CANCELLED' }] });

    const r2 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemB, quantity: 1 }])).body;
    await approve(admin.auth, r2.id);
    expect((await cancelReturn(c.auth, r2.id)).body.error.details).toEqual([{ status: 'APPROVED' }]);
  });

  it('approve and reject: admin only, repeat is a no-op, the opposite decision is 409; reject needs a note', async () => {
    const { c, admin, order, itemA, itemB } = await setup();
    const op = await makeUser('OPERATOR');
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body;
    expect((await approve(c.auth, r.id)).status).toBe(403);
    expect((await approve(op.auth, r.id)).status).toBe(403);
    expect((await api().post(`/api/v1/returns/${r.id}/reject`).set(admin.auth).send({ note: '  ' })).status).toBe(400);
    expect((await api().post(`/api/v1/returns/${r.id}/reject`).set(admin.auth).send({})).status).toBe(400);

    expect((await approve(admin.auth, r.id)).body.status).toBe('APPROVED');
    expect((await approve(admin.auth, r.id)).status).toBe(200);
    expect((await reject(admin.auth, r.id)).status).toBe(409);

    const r2 = (await requestReturn(c.auth, order.id, [{ orderItemId: itemB, quantity: 1 }])).body;
    expect((await reject(admin.auth, r2.id, 'outside policy')).body).toMatchObject({ status: 'REJECTED', decisionNote: 'outside policy' });
    expect((await approve(admin.auth, r2.id)).status).toBe(409);
    expect((await receive(admin.auth, r2.id, [{ orderItemId: itemB, restock: true }])).status).toBe(409);
    expect((await approve(admin.auth, 999999)).status).toBe(404);
  });

  it('receive: only APPROVED; must list every line exactly once; admin only', async () => {
    const { c, admin, order, itemA, itemB } = await setup();
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }, { orderItemId: itemB, quantity: 1 }])).body;
    const early = await receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }, { orderItemId: itemB, restock: true }]);
    expect(early.body.error).toMatchObject({ code: 'INVALID_RETURN_STATE', details: [{ status: 'REQUESTED' }] });
    await approve(admin.auth, r.id);
    for (const items of [
      [{ orderItemId: itemA, restock: true }],
      [{ orderItemId: itemA, restock: true }, { orderItemId: itemA, restock: false }],
      [{ orderItemId: itemA, restock: true }, { orderItemId: 999999, restock: true }],
    ]) {
      const res = await receive(admin.auth, r.id, items);
      expect(res.status).toBe(400);
    }
    expect((await receive(c.auth, r.id, [{ orderItemId: itemA, restock: true }, { orderItemId: itemB, restock: true }])).status).toBe(403);
    expect((await receive(admin.auth, 999999, [{ orderItemId: itemA, restock: true }])).status).toBe(404);
    expect(await prisma.refund.count()).toBe(0);
  });
});

describe('return visibility', () => {
  it('customers see their own, admins all, operators 403; status filter', async () => {
    const { c, admin, order, itemA } = await setup();
    const stranger = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body;

    expect((await api().get('/api/v1/returns').set(c.auth)).body.meta.total).toBe(1);
    expect((await api().get('/api/v1/returns').set(stranger.auth)).body.meta.total).toBe(0);
    expect((await api().get('/api/v1/returns').set(admin.auth)).body.meta.total).toBe(1);
    expect((await api().get('/api/v1/returns?status=APPROVED').set(admin.auth)).body.meta.total).toBe(0);
    expect((await api().get('/api/v1/returns?status=LOST').set(admin.auth)).status).toBe(400);
    // G-7: return lists page like every other list.
    expect((await api().get('/api/v1/returns?pageSize=1&page=1').set(admin.auth)).body.meta).toEqual({ page: 1, pageSize: 1, total: 1 });
    expect((await api().get('/api/v1/returns?pageSize=0').set(admin.auth)).status).toBe(400);
    expect((await api().get('/api/v1/returns').set(op.auth)).status).toBe(403);

    expect((await api().get(`/api/v1/returns/${r.id}`).set(c.auth)).status).toBe(200);
    expect((await api().get(`/api/v1/returns/${r.id}`).set(stranger.auth)).status).toBe(404);
    expect((await cancelReturn(stranger.auth, r.id)).status).toBe(404);
    expect((await api().get(`/api/v1/returns/${r.id}`).set(op.auth)).status).toBe(403);
    expect((await api().get('/api/v1/returns')).status).toBe(401);
  });
});

describe('return races', () => {
  it('concurrent requests never return more than was bought', async () => {
    const { c, order, itemA } = await setup();
    const results = await Promise.all(Array.from({ length: 5 }, () => requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 2 }])));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 422).every((r) => r.body.error.code === 'RETURN_QUANTITY_EXCEEDED')).toBe(true);
    const held = await prisma.returnItem.aggregate({ where: { orderItemId: itemA }, _sum: { quantity: true } });
    expect(held._sum.quantity).toBe(2);
  });

  it('receiving the same return twice at once (different keys) restocks and refunds once', async () => {
    const { c, admin, a, order, itemA } = await setup();
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 2 }])).body;
    await approve(admin.auth, r.id);
    const results = await Promise.all(Array.from({ length: 3 }, () => receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }])));
    expect(results.map((x) => x.status).sort()).toEqual([200, 409, 409]);
    expect(await prisma.refund.count()).toBe(1);
    expect(await expectLedgerReconciles(a.id, 10)).toBe(9);
    expect((await expectMoneyConsistent(order.id)).refundedCents).toBe(2000);
  });

  it('approve racing the customer\'s cancel: exactly one wins', async () => {
    const { c, admin, order, itemA } = await setup();
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 1 }])).body;
    const [ra, rc] = await Promise.all([approve(admin.auth, r.id), cancelReturn(c.auth, r.id)]);
    expect([ra.status, rc.status].sort()).toEqual([200, 409]);
    const final = await prisma.return.findUniqueOrThrow({ where: { id: r.id } });
    expect(final.status).toBe(ra.status === 200 ? 'APPROVED' : 'CANCELLED');
  });

  it('G-6: receiving a restocked return while customers buy the same product: no deadlock, stock consistent', async () => {
    const { c, admin, a, order, itemA } = await setup(); // stock of A is 7 after the sale
    const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 2 }])).body;
    await approve(admin.auth, r.id);
    const buyers = await Promise.all(Array.from({ length: 4 }, () => makeUser('CUSTOMER')));
    for (const b of buyers) await addToCart(b.auth, a.id, 2);

    const results = await Promise.all([
      receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }]),
      ...buyers.map((b) => api().post('/api/v1/orders').set(b.auth).set(key()).send({})),
    ]);
    expect(results[0]!.status).toBe(200);
    for (const res of results.slice(1)) expect([201, 409]).toContain(res.status);
    const sold = results.slice(1).filter((res) => res.status === 201).length;
    expect(await expectLedgerReconciles(a.id, 10)).toBe(7 + 2 - 2 * sold);
  });

  it('receive racing a manual refund: total refunded never exceeds paid', async () => {
    for (let i = 0; i < 3; i++) {
      await resetDb();
      const { c, admin, order, itemA } = await setup();
      const r = (await requestReturn(c.auth, order.id, [{ orderItemId: itemA, quantity: 3 }])).body;
      await approve(admin.auth, r.id);
      await Promise.all([
        receive(admin.auth, r.id, [{ orderItemId: itemA, restock: true }]),
        api().post(`/api/v1/orders/${order.id}/refunds`).set(admin.auth).set(key()).send({ amountCents: 2000, reason: 'x' }),
      ]);
      const o = await expectMoneyConsistent(order.id);
      expect(o.refundedCents).toBeLessThanOrEqual(3500);
      expect((await prisma.return.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('REFUNDED');
    }
  });
});
