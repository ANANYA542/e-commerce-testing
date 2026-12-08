import { beforeEach, describe, expect, it } from 'vitest';
import {
  addToCart, api, checkout, expectLedgerReconciles, key, makeProduct, makeUser, prisma, resetDb, stockOf,
} from './helpers.js';

beforeEach(resetDb);

type Auth = Record<string, string>;
const getCart = (auth: Auth) => api().get('/api/v1/cart').set(auth);
const placeOrder = (auth: Auth, body: object = {}, k: Auth = key()) => api().post('/api/v1/orders').set(auth).set(k).send(body);

// ── Cart (medium) ──────────────────────────────────────────────────────────
describe('cart basics', () => {
  it('starts empty; adding the same product merges; totals use live prices', async () => {
    const c = await makeUser('CUSTOMER');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ priceCents: 250, stockQuantity: 10 });

    const empty = await getCart(c.auth);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ items: [], totalItems: 0, totalCents: 0, canCheckout: false, updatedAt: null });

    await addToCart(c.auth, p.id, 2);
    const merged = await addToCart(c.auth, p.id, 3);
    expect(merged.status).toBe(200);
    expect(merged.body.items).toEqual([
      expect.objectContaining({ productId: p.id, quantity: 5, unitPriceCents: 250, lineTotalCents: 1250, availableStock: 10, isAvailable: true }),
    ]);
    expect(merged.body).toMatchObject({ totalItems: 5, totalCents: 1250, canCheckout: true });

    await api().patch(`/api/v1/products/${p.id}`).set(admin.auth).send({ priceCents: 300 });
    expect((await getCart(c.auth)).body.totalCents).toBe(1500);
  });

  it('update and remove lines; clear the cart; 404 for a line not in the cart', async () => {
    const c = await makeUser('CUSTOMER');
    const a = await makeProduct();
    const b = await makeProduct();
    await addToCart(c.auth, a.id, 1);
    await addToCart(c.auth, b.id, 1);

    const upd = await api().patch(`/api/v1/cart/items/${a.id}`).set(c.auth).send({ quantity: 4 });
    expect(upd.body.items.find((i: { productId: number }) => i.productId === a.id).quantity).toBe(4);

    const rem = await api().delete(`/api/v1/cart/items/${b.id}`).set(c.auth);
    expect(rem.status).toBe(200);
    expect(rem.body.items.map((i: { productId: number }) => i.productId)).toEqual([a.id]);

    expect((await api().delete(`/api/v1/cart/items/${b.id}`).set(c.auth)).status).toBe(404);
    expect((await api().patch(`/api/v1/cart/items/${b.id}`).set(c.auth).send({ quantity: 1 })).status).toBe(404);

    expect((await api().delete('/api/v1/cart').set(c.auth)).status).toBe(204);
    expect((await getCart(c.auth)).body.items).toEqual([]);
    const fresh = await makeUser('CUSTOMER');
    expect((await api().delete('/api/v1/cart').set(fresh.auth)).status).toBe(204); // no cart yet: still fine
  });

  it('validation: quantity 1–999 including merged total; unknown and inactive products', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 5000 });
    const off = await makeProduct({ isActive: false });

    for (const quantity of [0, -1, 1000, 1.5]) {
      expect((await addToCart(c.auth, p.id, quantity)).status, String(quantity)).toBe(400);
    }
    await addToCart(c.auth, p.id, 999);
    const over = await addToCart(c.auth, p.id, 1);
    expect(over.status).toBe(400);
    expect(over.body.error.details[0].field).toBe('quantity');

    expect((await addToCart(c.auth, 999999, 1)).status).toBe(404);
    const inactive = await addToCart(c.auth, off.id, 1);
    expect(inactive.status).toBe(422);
    expect(inactive.body.error.code).toBe('PRODUCT_INACTIVE');
    expect((await api().post('/api/v1/cart/items').set(c.auth).send({ productId: p.id, quantity: 1, price: 1 })).status).toBe(400);
  });
});

describe('cart stock checks', () => {
  it('adding or updating above stock is INSUFFICIENT_STOCK; the cart never holds stock', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 3 });
    await addToCart(c.auth, p.id, 2);

    const add = await addToCart(c.auth, p.id, 2);
    expect(add.status).toBe(409);
    expect(add.body.error).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: [{ productId: p.id, requested: 4, available: 3 }] });
    expect((await api().patch(`/api/v1/cart/items/${p.id}`).set(c.auth).send({ quantity: 4 })).status).toBe(409);

    expect(await stockOf(p.id)).toBe(3);
    const other = await makeUser('CUSTOMER');
    expect((await addToCart(other.auth, p.id, 3)).status).toBe(200); // the first cart reserved nothing
  });

  it('lines that went out of stock or inactive are flagged and block checkout', async () => {
    const c = await makeUser('CUSTOMER');
    const a = await makeProduct({ stockQuantity: 5 });
    const b = await makeProduct({ stockQuantity: 5 });
    await addToCart(c.auth, a.id, 2);
    await addToCart(c.auth, b.id, 2);
    await prisma.product.update({ where: { id: a.id }, data: { stockQuantity: 1 } });
    await prisma.product.update({ where: { id: b.id }, data: { isActive: false } });

    const cart = await getCart(c.auth);
    expect(cart.body.canCheckout).toBe(false);
    expect(cart.body.items.map((i: { isAvailable: boolean; availableStock: number }) => [i.isAvailable, i.availableStock])).toEqual([
      [false, 1],
      [false, 5],
    ]);
  });
});

describe('cart permissions', () => {
  it('guests get 401; every user has a private cart', async () => {
    expect((await api().get('/api/v1/cart')).status).toBe(401);
    expect((await api().post('/api/v1/cart/items').send({ productId: 1, quantity: 1 })).status).toBe(401);
    const a = await makeUser('CUSTOMER');
    const b = await makeUser('OPERATOR');
    const p = await makeProduct();
    await addToCart(a.auth, p.id, 1);
    expect((await getCart(b.auth)).body.items).toEqual([]);
    expect((await api().delete(`/api/v1/cart/items/${p.id}`).set(b.auth)).status).toBe(404);
  });
});

// ── Checkout (high) ────────────────────────────────────────────────────────
describe('checkout success', () => {
  it('creates PENDING_PAYMENT with a 15-minute deadline, reserves stock with ledger rows, snapshots lines, empties the cart', async () => {
    const c = await makeUser('CUSTOMER');
    const a = await makeProduct({ sku: 'AAA-1', name: 'Apple', priceCents: 300, stockQuantity: 10 });
    const b = await makeProduct({ sku: 'BBB-1', name: 'Banana', priceCents: 125, stockQuantity: 4 });
    await addToCart(c.auth, b.id, 4);
    await addToCart(c.auth, a.id, 2);

    const before = Date.now();
    const res = await placeOrder(c.auth, { expectedTotalCents: 1100 });
    expect(res.status).toBe(201);
    const o = res.body;
    expect(o).toMatchObject({
      status: 'PENDING_PAYMENT', paymentStatus: 'UNPAID', customerId: c.user.id, placedBy: c.user.id,
      totalItems: 6, totalCents: 1100, paidCents: 0, refundedCents: 0, paidAt: null,
    });
    // G-7: timestamps are ISO-8601 in UTC (spec §2).
    const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
    expect(o.placedAt).toMatch(isoUtc);
    expect(o.expiresAt).toMatch(isoUtc);
    const deadline = new Date(o.expiresAt).getTime() - before;
    expect(deadline).toBeGreaterThanOrEqual(15 * 60_000 - 1000);
    expect(deadline).toBeLessThanOrEqual(15 * 60_000 + 5000);
    expect(o.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ productId: a.id, sku: 'AAA-1', name: 'Apple', unitPriceCents: 300, quantity: 2, lineTotalCents: 600, returnedQuantity: 0 }),
      expect.objectContaining({ productId: b.id, sku: 'BBB-1', name: 'Banana', unitPriceCents: 125, quantity: 4, lineTotalCents: 500 }),
    ]));

    expect(await stockOf(a.id)).toBe(8);
    expect(await stockOf(b.id)).toBe(0); // exactly all remaining stock is allowed
    const ledger = await prisma.inventoryAdjustment.findMany({ where: { orderId: o.id }, orderBy: { productId: 'asc' } });
    expect(ledger.map((l) => [l.productId, l.delta, l.reason, l.stockAfter])).toEqual([
      [a.id, -2, 'ORDER', 8],
      [b.id, -4, 'ORDER', 0],
    ]);
    expect((await getCart(c.auth)).body.items).toEqual([]);
  });

  it('snapshots survive later product edits', async () => {
    const c = await makeUser('CUSTOMER');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ name: 'Original', priceCents: 1000 });
    const order = await checkout(c.auth, [[p.id, 1]]);
    await api().patch(`/api/v1/products/${p.id}`).set(admin.auth).send({ name: 'Renamed', priceCents: 1 });
    const res = await api().get(`/api/v1/orders/${order.id}`).set(c.auth);
    expect(res.body.items[0]).toMatchObject({ name: 'Original', unitPriceCents: 1000 });
    expect(res.body.totalCents).toBe(1000);
  });
});

describe('checkout failures change nothing', () => {
  it('CART_EMPTY for a user with no cart and with an emptied cart', async () => {
    const c = await makeUser('CUSTOMER');
    const r1 = await placeOrder(c.auth);
    expect(r1.status).toBe(422);
    expect(r1.body.error.code).toBe('CART_EMPTY');
    const p = await makeProduct();
    await addToCart(c.auth, p.id, 1);
    await api().delete('/api/v1/cart').set(c.auth);
    expect((await placeOrder(c.auth)).body.error.code).toBe('CART_EMPTY');
  });

  it('PRODUCT_INACTIVE lists the inactive lines', async () => {
    const c = await makeUser('CUSTOMER');
    const a = await makeProduct();
    const b = await makeProduct();
    await addToCart(c.auth, a.id, 1);
    await addToCart(c.auth, b.id, 1);
    await prisma.product.update({ where: { id: b.id }, data: { isActive: false } });
    const res = await placeOrder(c.auth);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'PRODUCT_INACTIVE', details: [{ productId: b.id }] });
    expect(await stockOf(a.id)).toBe(10);
    expect(await prisma.order.count()).toBe(0);
  });

  it('INSUFFICIENT_STOCK lists every short line; stock, ledger and cart untouched', async () => {
    const c = await makeUser('CUSTOMER');
    const a = await makeProduct({ stockQuantity: 5 });
    const b = await makeProduct({ stockQuantity: 5 });
    const ok = await makeProduct({ stockQuantity: 5 });
    await addToCart(c.auth, a.id, 3);
    await addToCart(c.auth, b.id, 4);
    await addToCart(c.auth, ok.id, 1);
    await prisma.product.update({ where: { id: a.id }, data: { stockQuantity: 2 } });
    await prisma.product.update({ where: { id: b.id }, data: { stockQuantity: 0 } });

    const res = await placeOrder(c.auth);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
    expect(res.body.error.details).toEqual([
      { productId: a.id, requested: 3, available: 2 },
      { productId: b.id, requested: 4, available: 0 },
    ]);
    expect(await stockOf(ok.id)).toBe(5);
    expect(await prisma.inventoryAdjustment.count()).toBe(0);
    expect((await getCart(c.auth)).body.items).toHaveLength(3);
  });

  it('PRICE_CHANGED when expectedTotalCents differs; bad bodies are 400', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ priceCents: 500 });
    await addToCart(c.auth, p.id, 2);
    const res = await placeOrder(c.auth, { expectedTotalCents: 999 });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'PRICE_CHANGED', details: [{ expectedTotalCents: 999, actualTotalCents: 1000 }] });
    expect(await stockOf(p.id)).toBe(10);
    for (const body of [{ expectedTotalCents: -1 }, { expectedTotalCents: 'x' }, { coupon: 'FREE' }]) {
      expect((await placeOrder(c.auth, body)).status).toBe(400);
    }
    expect((await placeOrder(c.auth, { expectedTotalCents: 1000 })).status).toBe(201);
  });
});

describe('ordering on behalf of a customer (D-27)', () => {
  it('customers cannot send customerId; staff must; it must be an active customer', async () => {
    const c = await makeUser('CUSTOMER');
    const other = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const admin = await makeUser('ADMIN');
    const disabled = await makeUser('CUSTOMER');
    await prisma.user.update({ where: { id: disabled.user.id }, data: { isActive: false } });
    const p = await makeProduct();
    await addToCart(c.auth, p.id, 1);
    await addToCart(op.auth, p.id, 1);

    const self = await placeOrder(c.auth, { customerId: other.user.id });
    expect(self.status).toBe(400);
    expect(self.body.error.details[0].field).toBe('customerId');

    const missing = await placeOrder(op.auth);
    expect(missing.status).toBe(400);
    for (const customerId of [admin.user.id, disabled.user.id, 999999]) {
      const r = await placeOrder(op.auth, { customerId });
      expect(r.status, String(customerId)).toBe(422);
      expect(r.body.error.code).toBe('CUSTOMER_NOT_FOUND');
    }
    expect(await stockOf(p.id)).toBe(10);
  });

  it('operator checkout uses the operator\'s own cart and records both customer and placer', async () => {
    const c = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const p = await makeProduct();
    await addToCart(c.auth, p.id, 5); // the customer's own cart is not used
    await addToCart(op.auth, p.id, 2);
    const res = await placeOrder(op.auth, { customerId: c.user.id });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ customerId: c.user.id, placedBy: op.user.id, totalItems: 2 });
    expect((await getCart(op.auth)).body.items).toEqual([]);
    expect((await getCart(c.auth)).body.items).toHaveLength(1);
    expect((await api().get(`/api/v1/orders/${res.body.id}`).set(c.auth)).status).toBe(200);
  });
});

describe('checkout idempotency', () => {
  it('a replay returns the original 201 without a second order; a different body is 422', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct();
    await addToCart(c.auth, p.id, 2);
    const k = key();
    const first = await placeOrder(c.auth, {}, k);
    const replay = await placeOrder(c.auth, {}, k);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(await prisma.order.count()).toBe(1);
    expect(await stockOf(p.id)).toBe(8);

    const reused = await placeOrder(c.auth, { expectedTotalCents: 2000 }, k);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await api().post('/api/v1/orders').set(c.auth).send({})).status).toBe(400); // key required
  });
});

describe('order visibility', () => {
  it('customers see their own, operators what they placed, admins all; others 404; list filters', async () => {
    const c1 = await makeUser('CUSTOMER');
    const c2 = await makeUser('CUSTOMER');
    const op = await makeUser('OPERATOR');
    const op2 = await makeUser('OPERATOR');
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });

    const own = await checkout(c1.auth, [[p.id, 1]]);
    const byOp = await checkout(op.auth, [[p.id, 1]], { customerId: c1.user.id });
    const other = await checkout(c2.auth, [[p.id, 1]]);

    const list = async (auth: Auth, q = '') => (await api().get(`/api/v1/orders${q}`).set(auth)).body.data.map((o: { id: number }) => o.id).sort();
    expect(await list(c1.auth)).toEqual([own.id, byOp.id].sort());
    expect(await list(op.auth)).toEqual([byOp.id]);
    expect(await list(op2.auth)).toEqual([]);
    expect(await list(admin.auth)).toEqual([own.id, byOp.id, other.id].sort());
    expect(await list(admin.auth, `?customerId=${c2.user.id}`)).toEqual([other.id]);
    expect(await list(c1.auth, `?customerId=${c2.user.id}`)).toEqual([own.id, byOp.id].sort()); // ignored for non-admins
    expect(await list(admin.auth, '?status=PAID')).toEqual([]);

    expect((await api().get(`/api/v1/orders/${other.id}`).set(c1.auth)).status).toBe(404);
    expect((await api().get(`/api/v1/orders/${own.id}`).set(op.auth)).status).toBe(404);
    expect((await api().get(`/api/v1/orders/${own.id}`).set(admin.auth)).status).toBe(200);
    expect((await api().get('/api/v1/orders/999999').set(admin.auth)).status).toBe(404);
    expect((await api().get('/api/v1/orders?status=LOST').set(admin.auth)).status).toBe(400);
    // G-7: order lists page like every other list (spec §2).
    const page2 = await api().get('/api/v1/orders?pageSize=1&page=2').set(admin.auth);
    expect(page2.body.meta).toEqual({ page: 2, pageSize: 1, total: 3 });
    expect(page2.body.data).toHaveLength(1);
    expect((await api().get('/api/v1/orders?pageSize=101').set(admin.auth)).status).toBe(400);
    expect((await api().get('/api/v1/orders')).status).toBe(401);
  });
});

// ── Races (high) ───────────────────────────────────────────────────────────
describe('checkout races', () => {
  it('concurrent checkouts by different users never oversell', async () => {
    const p = await makeProduct({ stockQuantity: 5 });
    const users = await Promise.all(Array.from({ length: 6 }, () => makeUser('CUSTOMER')));
    for (const u of users) await addToCart(u.auth, p.id, 2);
    const results = await Promise.all(users.map((u) => placeOrder(u.auth)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'INSUFFICIENT_STOCK')).toBe(true);
    expect(await expectLedgerReconciles(p.id, 5)).toBe(1);
  });

  it('opposite cart orders across products do not deadlock (products locked in id order)', async () => {
    const a = await makeProduct({ stockQuantity: 100 });
    const b = await makeProduct({ stockQuantity: 100 });
    const users = await Promise.all(Array.from({ length: 6 }, () => makeUser('CUSTOMER')));
    for (const [i, u] of users.entries()) {
      const [first, second] = i % 2 ? [a, b] : [b, a];
      await addToCart(u.auth, first.id, 1);
      await addToCart(u.auth, second.id, 1);
    }
    const results = await Promise.all(users.map((u) => placeOrder(u.auth)));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(await expectLedgerReconciles(a.id, 100)).toBe(94);
    expect(await expectLedgerReconciles(b.id, 100)).toBe(94);
  });

  it('the same user checking out twice with different keys creates one order (cart lock, D-16)', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct();
    await addToCart(c.auth, p.id, 3);
    const results = await Promise.all([placeOrder(c.auth), placeOrder(c.auth), placeOrder(c.auth)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422, 422]);
    expect(results.filter((r) => r.status === 422).every((r) => r.body.error.code === 'CART_EMPTY')).toBe(true);
    expect(await prisma.order.count()).toBe(1);
    expect(await expectLedgerReconciles(p.id, 10)).toBe(7);
  });

  it('concurrent retries with the same key: one order, the rest replay it or are told to wait — never CART_EMPTY', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct();
    await addToCart(c.auth, p.id, 1);
    const k = key();
    const results = await Promise.all(Array.from({ length: 5 }, () => placeOrder(c.auth, {}, k)));
    for (const r of results) {
      if (r.status === 409) expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      else expect(r.status).toBe(201);
    }
    const ids = new Set(results.filter((r) => r.status === 201).map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(await prisma.order.count()).toBe(1);
  });

  it('checkout racing an admin stock removal: stock never negative, ledger reconciles', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 5 });
    const users = await Promise.all(Array.from({ length: 3 }, () => makeUser('CUSTOMER')));
    for (const u of users) await addToCart(u.auth, p.id, 2);
    const results = await Promise.all([
      ...users.map((u) => placeOrder(u.auth)),
      api().post(`/api/v1/products/${p.id}/inventory-adjustments`).set(admin.auth).set(key()).send({ delta: -3, reason: 'DAMAGE' }),
    ]);
    for (const r of results) expect([201, 409]).toContain(r.status);
    const stock = await expectLedgerReconciles(p.id, 5);
    expect(stock).toBeGreaterThanOrEqual(0);
  });

  // Regression test for B-1 (fixed by D-52).
  it('concurrent add-to-cart of the same product keeps every unit (no lost update)', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 100 });
    const results = await Promise.all(Array.from({ length: 5 }, () => addToCart(c.auth, p.id, 1)));
    expect(results.map((r) => r.status)).toEqual(Array(5).fill(200));
    expect((await getCart(c.auth)).body.items[0].quantity).toBe(5);
  });

  it('concurrent adds that would exceed stock or the 999 cap never overfill the line', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 7 });
    const results = await Promise.all(Array.from({ length: 6 }, () => addToCart(c.auth, p.id, 2)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'INSUFFICIENT_STOCK')).toBe(true);
    expect((await getCart(c.auth)).body.items[0].quantity).toBe(6);

    const big = await makeProduct({ stockQuantity: 5000 });
    const capped = await Promise.all(Array.from({ length: 4 }, () => addToCart(c.auth, big.id, 400)));
    expect(capped.filter((r) => r.status === 200)).toHaveLength(2);
    expect(capped.filter((r) => r.status === 400).every((r) => r.body.error.details[0].field === 'quantity')).toBe(true);
    expect((await getCart(c.auth)).body.items.find((i: { productId: number }) => i.productId === big.id).quantity).toBe(800);
  });
});
