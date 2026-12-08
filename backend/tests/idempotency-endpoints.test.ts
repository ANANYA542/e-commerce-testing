// G-1 (spec §17.4, D-23): the full idempotency contract on all six endpoints that require a key.
// For each endpoint: replay, different body → 422, concurrent same key → one effect, and a 4xx
// frees the key so the same key works once the cause is fixed.
import { beforeEach, describe, expect, it } from 'vitest';
import { addToCart, api, checkout, fulfilledOrder, key, makeProduct, makeUser, pay, prisma, resetDb } from './helpers.js';

beforeEach(resetDb);

type Auth = Record<string, string>;
interface Ctx { auth: Auth; url: string; body: object; otherBody: object; status: number }
interface Endpoint {
  name: string;
  /** A state where the request succeeds. */
  ready(): Promise<Ctx>;
  /** A state where the request fails with a 4xx, plus how to fix it. */
  blocked(): Promise<Ctx & { fix(): Promise<void> }>;
  /** Count of the thing the request creates, to prove it happened exactly once. */
  effect(): Promise<number>;
}

const send = (c: Ctx, k: Auth) => api().post(c.url).set(c.auth).set(k).send(c.body);
const sendBody = (c: Ctx, k: Auth, body: object) => api().post(c.url).set(c.auth).set(k).send(body);

const endpoints: Endpoint[] = [
  {
    name: 'POST /orders',
    async ready() {
      const c = await makeUser('CUSTOMER');
      const p = await makeProduct({ stockQuantity: 10, priceCents: 500 });
      await addToCart(c.auth, p.id, 2);
      return { auth: c.auth, url: '/api/v1/orders', body: {}, otherBody: { expectedTotalCents: 1000 }, status: 201 };
    },
    async blocked() {
      const ctx = await this.ready();
      const line = await prisma.cartItem.findFirstOrThrow();
      await prisma.product.update({ where: { id: line.productId }, data: { stockQuantity: 1 } }); // now short
      return { ...ctx, fix: async () => void (await prisma.product.update({ where: { id: line.productId }, data: { stockQuantity: 10 } })) };
    },
    effect: () => prisma.order.count(),
  },
  {
    name: 'POST /orders/{id}/payments',
    async ready() {
      const c = await makeUser('CUSTOMER');
      const p = await makeProduct();
      const order = await checkout(c.auth, [[p.id, 1]]);
      return { auth: c.auth, url: `/api/v1/orders/${order.id}/payments`, body: { method: 'MOCK_CARD', mockOutcome: 'SUCCEED' }, otherBody: { method: 'MOCK_CARD', mockOutcome: 'DECLINE' }, status: 201 };
    },
    async blocked() {
      // Paying an order that's on hold (simulated as PAID in the DB) is a 409; releasing the hold fixes it.
      const ctx = await this.ready();
      const orderId = Number(ctx.url.split('/')[4]);
      await prisma.order.update({ where: { id: orderId }, data: { status: 'PAID' } });
      return { ...ctx, fix: async () => void (await prisma.order.update({ where: { id: orderId }, data: { status: 'PENDING_PAYMENT' } })) };
    },
    effect: () => prisma.payment.count(),
  },
  {
    name: 'POST /orders/{id}/refunds',
    async ready() {
      const c = await makeUser('CUSTOMER');
      const admin = await makeUser('ADMIN');
      const p = await makeProduct({ priceCents: 2000 });
      const order = await checkout(c.auth, [[p.id, 1]]);
      await pay(c.auth, order.id);
      return { auth: admin.auth, url: `/api/v1/orders/${order.id}/refunds`, body: { amountCents: 500, reason: 'goodwill' }, otherBody: { amountCents: 600, reason: 'goodwill' }, status: 201 };
    },
    async blocked() {
      // Refunding an unpaid order is a 409; paying it fixes that.
      const c = await makeUser('CUSTOMER');
      const admin = await makeUser('ADMIN');
      const p = await makeProduct({ priceCents: 2000 });
      const order = await checkout(c.auth, [[p.id, 1]]);
      return {
        auth: admin.auth, url: `/api/v1/orders/${order.id}/refunds`, body: { amountCents: 500, reason: 'goodwill' }, otherBody: {}, status: 201,
        fix: async () => void (await pay(c.auth, order.id)),
      };
    },
    effect: () => prisma.refund.count(),
  },
  {
    name: 'POST /orders/{id}/returns',
    async ready() {
      const c = await makeUser('CUSTOMER');
      const admin = await makeUser('ADMIN');
      const p = await makeProduct();
      const order = await fulfilledOrder(c, admin, [[p.id, 3]]);
      const orderItemId = order.items[0].id;
      return {
        auth: c.auth, url: `/api/v1/orders/${order.id}/returns`, status: 201,
        body: { items: [{ orderItemId, quantity: 1 }], reason: 'DAMAGED' },
        otherBody: { items: [{ orderItemId, quantity: 2 }], reason: 'DAMAGED' },
      };
    },
    async blocked() {
      // Requesting a return before the order ships is a 409; shipping it fixes that.
      const c = await makeUser('CUSTOMER');
      const admin = await makeUser('ADMIN');
      const p = await makeProduct();
      const order = await checkout(c.auth, [[p.id, 3]]);
      await pay(c.auth, order.id);
      return {
        auth: c.auth, url: `/api/v1/orders/${order.id}/returns`, status: 201, otherBody: {},
        body: { items: [{ orderItemId: order.items[0].id, quantity: 1 }], reason: 'DAMAGED' },
        fix: async () => void (await api().post(`/api/v1/orders/${order.id}/fulfil`).set(admin.auth)),
      };
    },
    effect: () => prisma.return.count(),
  },
  {
    name: 'POST /returns/{id}/receive',
    async ready() {
      const ctx = await this.blocked();
      await ctx.fix();
      return ctx;
    },
    async blocked() {
      // Receiving before approval is a 409; approving fixes that.
      const c = await makeUser('CUSTOMER');
      const admin = await makeUser('ADMIN');
      const p = await makeProduct();
      const order = await fulfilledOrder(c, admin, [[p.id, 2]]);
      const orderItemId = order.items[0].id;
      const ret = await api().post(`/api/v1/orders/${order.id}/returns`).set(c.auth).set(key()).send({ items: [{ orderItemId, quantity: 1 }], reason: 'DAMAGED' });
      return {
        auth: admin.auth, url: `/api/v1/returns/${ret.body.id}/receive`, status: 200,
        body: { items: [{ orderItemId, restock: true }] },
        otherBody: { items: [{ orderItemId, restock: false }] },
        fix: async () => void (await api().post(`/api/v1/returns/${ret.body.id}/approve`).set(admin.auth).send({})),
      };
    },
    effect: () => prisma.refund.count(),
  },
  {
    name: 'POST /products/{id}/inventory-adjustments',
    async ready() {
      const admin = await makeUser('ADMIN');
      const p = await makeProduct({ stockQuantity: 10 });
      return { auth: admin.auth, url: `/api/v1/products/${p.id}/inventory-adjustments`, body: { delta: -5, reason: 'DAMAGE' }, otherBody: { delta: -6, reason: 'DAMAGE' }, status: 201 };
    },
    async blocked() {
      const ctx = await this.ready();
      const productId = Number(ctx.url.split('/')[4]);
      await prisma.product.update({ where: { id: productId }, data: { stockQuantity: 2 } }); // -5 would go negative
      return { ...ctx, fix: async () => void (await prisma.product.update({ where: { id: productId }, data: { stockQuantity: 10 } })) };
    },
    effect: () => prisma.inventoryAdjustment.count(),
  },
];

describe.each(endpoints)('idempotency contract: $name', (ep) => {
  it('a replay returns the same status and body with Idempotent-Replayed, and acts once', async () => {
    const ctx = await ep.ready();
    const before = await ep.effect();
    const k = key();
    const first = await send(ctx, k);
    expect(first.status).toBe(ctx.status);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const replay = await send(ctx, k);
    expect(replay.status).toBe(ctx.status);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(await ep.effect()).toBe(before + 1);
  });

  it('the same key with a different body is 422 IDEMPOTENCY_KEY_REUSED and changes nothing', async () => {
    const ctx = await ep.ready();
    const k = key();
    await send(ctx, k);
    const after = await ep.effect();
    const reused = await sendBody(ctx, k, ctx.otherBody);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await ep.effect()).toBe(after);
  });

  it('🏁 five concurrent requests with one key act once; the rest replay or are told to wait', async () => {
    const ctx = await ep.ready();
    const before = await ep.effect();
    const k = key();
    const results = await Promise.all(Array.from({ length: 5 }, () => send(ctx, k)));
    for (const r of results) {
      if (r.status === 409) expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      else expect(r.status).toBe(ctx.status);
    }
    expect(results.filter((r) => r.status === ctx.status && !r.headers['idempotent-replayed'])).toHaveLength(1);
    expect(await ep.effect()).toBe(before + 1);
  });

  it('a 4xx is not stored: after fixing the cause, the same key succeeds', async () => {
    const ctx = await ep.blocked();
    const before = await ep.effect();
    const k = key();
    const failed = await send(ctx, k);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(failed.status).toBeLessThan(500);
    expect(await ep.effect()).toBe(before);
    expect(await prisma.idempotencyRecord.count({ where: { key: k['Idempotency-Key'] } })).toBe(0);

    await ctx.fix();
    const retry = await send(ctx, k);
    expect(retry.status).toBe(ctx.status);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    expect(await ep.effect()).toBe(before + 1);
  });
});

describe('declined payments are completed attempts (spec §5.3)', () => {
  it('replaying a declined payment returns the same FAILED attempt and never charges', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct();
    const order = await checkout(c.auth, [[p.id, 1]]);
    const k = key();
    const declined = await pay(c.auth, order.id, 'DECLINE', k);
    expect(declined.body.status).toBe('FAILED');
    const replay = await pay(c.auth, order.id, 'DECLINE', k);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(declined.body);
    expect(await prisma.payment.count()).toBe(1);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PENDING_PAYMENT');
  });
});
