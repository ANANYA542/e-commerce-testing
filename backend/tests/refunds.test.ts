import { beforeEach, describe, expect, it } from 'vitest';
import {
  api, checkout, expectMoneyConsistent, fulfilledOrder, key, makeProduct, makeUser, pay, prisma, resetDb, stockOf,
} from './helpers.js';

beforeEach(resetDb);

type Auth = Record<string, string>;
const refund = (auth: Auth, orderId: number, body: object, k: Auth = key()) =>
  api().post(`/api/v1/orders/${orderId}/refunds`).set(auth).set(k).send(body);

/** A PAID order of 2 × 1000 = 2000 cents. */
async function paidOrder() {
  const c = await makeUser('CUSTOMER');
  const admin = await makeUser('ADMIN');
  const p = await makeProduct({ priceCents: 1000, stockQuantity: 10 });
  const order = await checkout(c.auth, [[p.id, 2]]);
  await pay(c.auth, order.id);
  return { c, admin, p, order };
}

describe('manual refunds', () => {
  it('partial then full: paymentStatus moves PAID → PARTIALLY_REFUNDED → REFUNDED; order status and stock never change', async () => {
    const { c, admin, p, order } = await paidOrder();
    const r1 = await refund(admin.auth, order.id, { amountCents: 500, reason: ' goodwill ' });
    expect(r1.status).toBe(201);
    expect(r1.body).toMatchObject({ orderId: order.id, amountCents: 500, reason: 'goodwill', source: 'MANUAL', status: 'SUCCEEDED', createdBy: admin.user.id, returnId: null });
    expect(r1.body.paymentId).toBeUndefined();
    expect(r1.body.providerRef).toBeUndefined();

    let o = (await api().get(`/api/v1/orders/${order.id}`).set(c.auth)).body;
    expect(o).toMatchObject({ status: 'PAID', paymentStatus: 'PARTIALLY_REFUNDED', refundedCents: 500 });

    await refund(admin.auth, order.id, { amountCents: 1500, reason: 'rest' }); // exactly the remainder
    o = (await api().get(`/api/v1/orders/${order.id}`).set(c.auth)).body;
    expect(o).toMatchObject({ status: 'PAID', paymentStatus: 'REFUNDED', refundedCents: 2000 });
    expect(await stockOf(p.id)).toBe(8);

    const pay1 = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } });
    expect(await prisma.refund.count({ where: { paymentId: pay1.id } })).toBe(2);
    await expectMoneyConsistent(order.id);
  });

  it('REFUND_EXCEEDS_PAID reports what is left and changes nothing', async () => {
    const { admin, order } = await paidOrder();
    const over = await refund(admin.auth, order.id, { amountCents: 2001, reason: 'x' });
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({ code: 'REFUND_EXCEEDS_PAID', details: [{ requestedCents: 2001, refundableCents: 2000 }] });
    await refund(admin.auth, order.id, { amountCents: 2000, reason: 'all' });
    const more = await refund(admin.auth, order.id, { amountCents: 1, reason: 'x' });
    expect(more.body.error.details).toEqual([{ requestedCents: 1, refundableCents: 0 }]);
    expect((await expectMoneyConsistent(order.id)).refundedCents).toBe(2000);
  });

  it('works on FULFILLED orders; unpaid orders are INVALID_ORDER_STATE', async () => {
    const c = await makeUser('CUSTOMER');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ priceCents: 1000 });
    const done = await fulfilledOrder(c, admin, [[p.id, 1]]);
    expect((await refund(admin.auth, done.id, { amountCents: 100, reason: 'late delivery' })).status).toBe(201);
    expect((await api().get(`/api/v1/orders/${done.id}`).set(c.auth)).body.status).toBe('FULFILLED');

    const pending = await checkout(c.auth, [[p.id, 1]]);
    const res = await refund(admin.auth, pending.id, { amountCents: 100, reason: 'x' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'INVALID_ORDER_STATE', details: [{ status: 'PENDING_PAYMENT' }] });
    await api().post(`/api/v1/orders/${pending.id}/cancel`).set(c.auth);
    expect((await refund(admin.auth, pending.id, { amountCents: 100, reason: 'x' })).body.error.code).toBe('INVALID_ORDER_STATE');
    expect((await refund(admin.auth, 999999, { amountCents: 100, reason: 'x' })).status).toBe(404);
  });

  it('a Release 1 order with no Payment row is still refundable (D-37)', async () => {
    const c = await makeUser('CUSTOMER');
    const admin = await makeUser('ADMIN');
    const legacy = await prisma.order.create({
      data: { customerId: c.user.id, placedById: c.user.id, status: 'FULFILLED', totalItems: 1, totalCents: 800, paidCents: 800, fulfilledAt: new Date() },
    });
    const res = await refund(admin.auth, legacy.id, { amountCents: 800, reason: 'legacy' });
    expect(res.status).toBe(201);
    expect((await prisma.refund.findFirstOrThrow({ where: { orderId: legacy.id } })).paymentId).toBeNull();
  });

  it('cancelling a partially refunded PAID order refunds only the remainder', async () => {
    const { c, admin, order } = await paidOrder();
    await refund(admin.auth, order.id, { amountCents: 700, reason: 'goodwill' });
    const res = await api().post(`/api/v1/orders/${order.id}/cancel`).set(c.auth);
    expect(res.body).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedCents: 2000 });
    const rows = await prisma.refund.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => [r.source, r.amountCents])).toEqual([['MANUAL', 700], ['CANCELLATION', 1300]]);
  });

  it('cancelling a fully refunded PAID order creates no zero refund', async () => {
    const { c, admin, p, order } = await paidOrder();
    await refund(admin.auth, order.id, { amountCents: 2000, reason: 'all' });
    expect((await api().post(`/api/v1/orders/${order.id}/cancel`).set(c.auth)).body.status).toBe('CANCELLED');
    expect(await prisma.refund.count()).toBe(1);
    expect(await stockOf(p.id)).toBe(10);
  });
});

describe('refund permissions and validation', () => {
  it('only admins refund; listing follows order visibility', async () => {
    const { c, order } = await paidOrder();
    const op = await makeUser('OPERATOR');
    const stranger = await makeUser('CUSTOMER');
    expect((await refund(c.auth, order.id, { amountCents: 1, reason: 'x' })).status).toBe(403);
    expect((await refund(op.auth, order.id, { amountCents: 1, reason: 'x' })).status).toBe(403);
    expect((await api().post(`/api/v1/orders/${order.id}/refunds`).send({})).status).toBe(401);

    expect((await api().get(`/api/v1/orders/${order.id}/refunds`).set(c.auth)).status).toBe(200);
    expect((await api().get(`/api/v1/orders/${order.id}/refunds`).set(stranger.auth)).status).toBe(404);
    expect((await api().get(`/api/v1/orders/${order.id}/refunds`).set(op.auth)).status).toBe(404);
    expect(await prisma.refund.count()).toBe(0);
  });

  it('validates the body; requires a key; a replay does not refund twice; a different body is 422', async () => {
    const { admin, order } = await paidOrder();
    for (const body of [{ amountCents: 0, reason: 'x' }, { amountCents: 1.5, reason: 'x' }, { amountCents: 1 }, { amountCents: 1, reason: '  ' }, { amountCents: 1, reason: 'x', source: 'RETURN' }]) {
      expect((await refund(admin.auth, order.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await api().post(`/api/v1/orders/${order.id}/refunds`).set(admin.auth).send({ amountCents: 1, reason: 'x' })).status).toBe(400);

    const k = key();
    const first = await refund(admin.auth, order.id, { amountCents: 300, reason: 'x' }, k);
    const replay = await refund(admin.auth, order.id, { amountCents: 300, reason: 'x' }, k);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect((await refund(admin.auth, order.id, { amountCents: 301, reason: 'x' }, k)).status).toBe(422);
    expect((await expectMoneyConsistent(order.id)).refundedCents).toBe(300);
  });
});

describe('refund races', () => {
  it('concurrent manual refunds never exceed what was paid', async () => {
    const { admin, order } = await paidOrder();
    const results = await Promise.all(Array.from({ length: 6 }, () => refund(admin.auth, order.id, { amountCents: 700, reason: 'x' })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 422).every((r) => r.body.error.code === 'REFUND_EXCEEDS_PAID')).toBe(true);
    expect((await expectMoneyConsistent(order.id)).refundedCents).toBe(1400);
  });

  it('a manual refund racing a cancellation: total refunded never exceeds paid', async () => {
    for (let i = 0; i < 4; i++) {
      await resetDb();
      const { c, admin, order } = await paidOrder();
      await Promise.all([
        refund(admin.auth, order.id, { amountCents: 1500, reason: 'x' }),
        api().post(`/api/v1/orders/${order.id}/cancel`).set(c.auth),
      ]);
      const o = await expectMoneyConsistent(order.id);
      expect(o.status).toBe('CANCELLED');
      expect(o.refundedCents).toBe(2000);
    }
  });
});
