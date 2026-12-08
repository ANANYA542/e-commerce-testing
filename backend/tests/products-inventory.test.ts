import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, checkout, key, makeProduct, makeUser, prisma, resetDb, stockOf } from './helpers.js';

beforeEach(resetDb);

const create = (auth: Record<string, string>, body: object) => api().post('/api/v1/products').set(auth).send(body);
const adjust = (auth: Record<string, string>, productId: number, body: object, k: Record<string, string> = key()) =>
  api().post(`/api/v1/products/${productId}/inventory-adjustments`).set(auth).set(k).send(body);
const ids = (res: { body: { data: { id: number }[] } }) => res.body.data.map((p) => p.id);

// ── Create (medium) ────────────────────────────────────────────────────────
describe('POST /products', () => {
  it('admin creates a product; initial stock is an INITIAL ledger row; ETag W/"1"; ratingSum hidden', async () => {
    const admin = await makeUser('ADMIN');
    const res = await create(admin.auth, { sku: 'TSHIRT-01', name: ' T-shirt ', priceCents: 1999, initialStock: 7 });
    expect(res.status).toBe(201);
    expect(res.headers.etag).toBe('W/"1"');
    expect(res.body).toMatchObject({ sku: 'TSHIRT-01', name: 'T-shirt', priceCents: 1999, stockQuantity: 7, isActive: true, version: 1 });
    expect(res.body.ratingSum).toBeUndefined();

    const ledger = await prisma.inventoryAdjustment.findMany({ where: { productId: res.body.id } });
    expect(ledger).toEqual([expect.objectContaining({ delta: 7, reason: 'INITIAL', stockAfter: 7, createdById: admin.user.id })]);

    const noStock = await create(admin.auth, { sku: 'EMPTY-01', name: 'Empty', priceCents: 0 });
    expect(noStock.body.stockQuantity).toBe(0);
    expect(await prisma.inventoryAdjustment.count({ where: { productId: noStock.body.id } })).toBe(0);
  });

  it('duplicate SKU is SKU_TAKEN and creates nothing', async () => {
    const admin = await makeUser('ADMIN');
    await create(admin.auth, { sku: 'DUP-1', name: 'A', priceCents: 100, initialStock: 1 });
    const res = await create(admin.auth, { sku: 'DUP-1', name: 'B', priceCents: 100, initialStock: 5 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SKU_TAKEN');
    expect(await prisma.product.count()).toBe(1);
    expect(await prisma.inventoryAdjustment.count()).toBe(1);
  });

  it('validates the body', async () => {
    const admin = await makeUser('ADMIN');
    const good = { sku: 'OK-123', name: 'Ok', priceCents: 100 };
    const bad: [string, object][] = [
      ['lowercase sku', { ...good, sku: 'ok-123' }],
      ['short sku', { ...good, sku: 'AB' }],
      ['negative price', { ...good, priceCents: -1 }],
      ['fractional price', { ...good, priceCents: 9.99 }],
      ['negative stock', { ...good, initialStock: -1 }],
      ['empty name', { ...good, name: '  ' }],
      ['stockQuantity is not a field', { ...good, stockQuantity: 5 }],
      ['missing price', { sku: 'OK-123', name: 'Ok' }],
    ];
    for (const [label, body] of bad) {
      const res = await create(admin.auth, body);
      expect(res.status, label).toBe(400);
      expect(res.body.error.code, label).toBe('VALIDATION_ERROR');
    }
    expect(await prisma.product.count()).toBe(0);
  });
});

// ── Browse / get (low) ─────────────────────────────────────────────────────
describe('GET /products', () => {
  it('guests browse: search by name or SKU, inStock, sorts, pagination; inactive hidden', async () => {
    const a = await makeProduct({ sku: 'MUG-001', name: 'Blue Mug', priceCents: 500, stockQuantity: 0 });
    const b = await makeProduct({ sku: 'CAP-001', name: 'Red Cap', priceCents: 1500, stockQuantity: 3 });
    const c = await makeProduct({ sku: 'MUG-002', name: 'Green mug', priceCents: 900, stockQuantity: 2 });
    await makeProduct({ sku: 'MUG-OLD', name: 'Old Mug', isActive: false });

    const all = await api().get('/api/v1/products');
    expect(all.status).toBe(200);
    expect(ids(all)).toEqual([c.id, b.id, a.id]); // newest first
    expect(all.body.meta).toEqual({ page: 1, pageSize: 20, total: 3 });

    expect(ids(await api().get('/api/v1/products?q=MUG')).sort()).toEqual([a.id, c.id].sort());
    expect(ids(await api().get('/api/v1/products?q=cap-0'))).toEqual([b.id]); // SKU match, case-insensitive
    expect(ids(await api().get('/api/v1/products?inStock=true')).sort()).toEqual([b.id, c.id].sort());
    expect(ids(await api().get('/api/v1/products?sort=price_asc'))).toEqual([a.id, c.id, b.id]);
    expect(ids(await api().get('/api/v1/products?sort=price_desc'))).toEqual([b.id, c.id, a.id]);

    const page2 = await api().get('/api/v1/products?sort=price_asc&pageSize=2&page=2');
    expect(ids(page2)).toEqual([b.id]);
    expect(page2.body.meta).toEqual({ page: 2, pageSize: 2, total: 3 });
  });

  it('includeInactive works for admins only; bad query params are 400', async () => {
    const admin = await makeUser('ADMIN');
    const op = await makeUser('OPERATOR');
    await makeProduct();
    await makeProduct({ isActive: false });
    expect((await api().get('/api/v1/products?includeInactive=true').set(admin.auth)).body.meta.total).toBe(2);
    expect((await api().get('/api/v1/products?includeInactive=true').set(op.auth)).body.meta.total).toBe(1);
    expect((await api().get('/api/v1/products?includeInactive=true')).body.meta.total).toBe(1);

    for (const q of ['sort=cheapest', 'inStock=yes', 'minRating=6', 'pageSize=0', 'pageSize=101', 'colour=red']) {
      const res = await api().get(`/api/v1/products?${q}`);
      expect(res.status, q).toBe(400);
    }
  });

  it('GET /products/:id: ETag; 404 for missing; inactive is 404 except for admins; 400 for bad id', async () => {
    const admin = await makeUser('ADMIN');
    const c = await makeUser('CUSTOMER');
    const active = await makeProduct();
    const inactive = await makeProduct({ isActive: false });

    const res = await api().get(`/api/v1/products/${active.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.etag).toBe('W/"1"');
    expect((await api().get('/api/v1/products/999999')).status).toBe(404);
    expect((await api().get(`/api/v1/products/${inactive.id}`)).status).toBe(404);
    expect((await api().get(`/api/v1/products/${inactive.id}`).set(c.auth)).status).toBe(404);
    expect((await api().get(`/api/v1/products/${inactive.id}`).set(admin.auth)).status).toBe(200);
    expect((await api().get('/api/v1/products/0')).status).toBe(400);
  });
});

// ── Edit (medium) ──────────────────────────────────────────────────────────
describe('PATCH /products/:id', () => {
  it('bumps the version and ETag; accepts W/"n", "n" or n; stale or garbage If-Match is 412 with currentETag', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ priceCents: 1000 });
    const url = `/api/v1/products/${p.id}`;

    const r1 = await api().patch(url).set(admin.auth).set('If-Match', 'W/"1"').send({ priceCents: 1200 });
    expect(r1.status).toBe(200);
    expect(r1.headers.etag).toBe('W/"2"');
    expect(r1.body).toMatchObject({ priceCents: 1200, version: 2 });

    expect((await api().patch(url).set(admin.auth).set('If-Match', '"2"').send({ name: 'Renamed' })).status).toBe(200);
    expect((await api().patch(url).set(admin.auth).set('If-Match', '3').send({ description: 'd' })).status).toBe(200);

    for (const stale of ['W/"1"', 'garbage']) {
      const res = await api().patch(url).set(admin.auth).set('If-Match', stale).send({ priceCents: 1 });
      expect(res.status, stale).toBe(412);
      expect(res.body.error).toMatchObject({ code: 'PRECONDITION_FAILED', details: [{ currentETag: 'W/"4"' }] });
    }
    // Without If-Match the edit just applies (optional locking, D-33).
    expect((await api().patch(url).set(admin.auth).send({ isActive: false })).body.version).toBe(5);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).priceCents).toBe(1200);
  });

  it('stock and SKU are not editable; empty body is 400; missing product is 404', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 4 });
    for (const body of [{ stockQuantity: 100 }, { sku: 'NEW-SKU' }, { version: 9 }, {}]) {
      expect((await api().patch(`/api/v1/products/${p.id}`).set(admin.auth).send(body)).status).toBe(400);
    }
    expect(await stockOf(p.id)).toBe(4);
    expect((await api().patch('/api/v1/products/999999').set(admin.auth).send({ name: 'x' })).status).toBe(404);
  });

  it('sales and stock adjustments do not change the version (D-38)', async () => {
    const admin = await makeUser('ADMIN');
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 10 });
    await checkout(c.auth, [[p.id, 2]]);
    await adjust(admin.auth, p.id, { delta: 5, reason: 'RESTOCK' });
    const res = await api().get(`/api/v1/products/${p.id}`);
    expect(res.body).toMatchObject({ stockQuantity: 13, version: 1 });
    expect(res.headers.etag).toBe('W/"1"');
  });
});

// ── Permissions (medium) ───────────────────────────────────────────────────
describe('product and inventory permissions', () => {
  it('customers and operators get 403 on every write and on the ledger; guests get 401', async () => {
    const p = await makeProduct();
    for (const role of ['CUSTOMER', 'OPERATOR'] as const) {
      const u = await makeUser(role);
      expect((await create(u.auth, { sku: 'NOPE-1', name: 'x', priceCents: 1 })).status, role).toBe(403);
      expect((await api().patch(`/api/v1/products/${p.id}`).set(u.auth).send({ name: 'x' })).status, role).toBe(403);
      expect((await adjust(u.auth, p.id, { delta: 1, reason: 'RESTOCK' })).status, role).toBe(403);
      expect((await api().get(`/api/v1/products/${p.id}/inventory-adjustments`).set(u.auth)).status, role).toBe(403);
    }
    expect((await create({}, { sku: 'NOPE-1', name: 'x', priceCents: 1 })).status).toBe(401);
    expect((await adjust({}, p.id, { delta: 1, reason: 'RESTOCK' })).status).toBe(401);
    expect(await stockOf(p.id)).toBe(10);
  });
});

// ── Inventory adjustments (high) ───────────────────────────────────────────
describe('inventory adjustments', () => {
  it('adds and removes stock; each change is a ledger row with stockAfter; history newest first', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 10 });

    const add = await adjust(admin.auth, p.id, { delta: 5, reason: 'RESTOCK', note: 'pallet 7' });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ id: p.id, stockQuantity: 15 });
    const remove = await adjust(admin.auth, p.id, { delta: -3, reason: 'DAMAGE' });
    expect(remove.body.stockQuantity).toBe(12);
    await adjust(admin.auth, p.id, { delta: -12, reason: 'CORRECTION' }); // down to exactly 0 is allowed
    expect(await stockOf(p.id)).toBe(0);

    const history = await api().get(`/api/v1/products/${p.id}/inventory-adjustments`).set(admin.auth);
    expect(history.status).toBe(200);
    expect(history.body.data.map((a: { delta: number; reason: string; stockAfter: number }) => [a.delta, a.reason, a.stockAfter])).toEqual([
      [-12, 'CORRECTION', 0],
      [-3, 'DAMAGE', 12],
      [5, 'RESTOCK', 15],
    ]);
    expect(history.body.data[2]).toMatchObject({ note: 'pallet 7', createdBy: admin.user.id });
    expect(history.body.meta.total).toBe(3);

    expect((await api().get('/api/v1/products/999999/inventory-adjustments').set(admin.auth)).status).toBe(404);
    expect((await adjust(admin.auth, 999999, { delta: 1, reason: 'RESTOCK' })).status).toBe(404);
  });

  it('NEGATIVE_STOCK changes nothing; system reasons and bad deltas are rejected', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 2 });

    const neg = await adjust(admin.auth, p.id, { delta: -3, reason: 'DAMAGE' });
    expect(neg.status).toBe(409);
    expect(neg.body.error).toMatchObject({ code: 'NEGATIVE_STOCK', details: [{ productId: p.id, delta: -3, available: 2 }] });

    for (const body of [
      { delta: 1, reason: 'ORDER' },
      { delta: 1, reason: 'ORDER_RELEASE' },
      { delta: 1, reason: 'RETURN' },
      { delta: 1, reason: 'INITIAL' },
      { delta: 0, reason: 'RESTOCK' },
      { delta: 1.5, reason: 'RESTOCK' },
      { delta: 100_001, reason: 'RESTOCK' },
      { delta: 1, reason: 'RESTOCK', extra: true },
    ]) {
      expect((await adjust(admin.auth, p.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await stockOf(p.id)).toBe(2);
    expect(await prisma.inventoryAdjustment.count()).toBe(0);
  });

  it('Idempotency-Key: required and must be a UUID; a replay returns the original without applying twice', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 10 });
    const url = `/api/v1/products/${p.id}/inventory-adjustments`;

    expect((await api().post(url).set(admin.auth).send({ delta: 1, reason: 'RESTOCK' })).status).toBe(400);
    expect((await api().post(url).set(admin.auth).set('Idempotency-Key', 'abc').send({ delta: 1, reason: 'RESTOCK' })).status).toBe(400);

    const k = key();
    const first = await adjust(admin.auth, p.id, { delta: 4, reason: 'RESTOCK' }, k);
    // Same body with keys in a different order still matches the fingerprint.
    const replay = await adjust(admin.auth, p.id, { reason: 'RESTOCK', delta: 4 }, k);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(await stockOf(p.id)).toBe(14);
    expect(await prisma.inventoryAdjustment.count()).toBe(1);
  });

  it('Idempotency-Key reuse with a different body is 422; failures are not stored, so the key can be retried', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 1 });
    const other = await makeProduct({ stockQuantity: 1 });

    const k = key();
    await adjust(admin.auth, p.id, { delta: 1, reason: 'RESTOCK' }, k);
    const reused = await adjust(admin.auth, p.id, { delta: 2, reason: 'RESTOCK' }, k);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // Keys are scoped by path: the same key on another product is a new request.
    expect((await adjust(admin.auth, other.id, { delta: 2, reason: 'RESTOCK' }, k)).status).toBe(201);
    // ...and by user: another admin can use the same key.
    const admin2 = await makeUser('ADMIN');
    expect((await adjust(admin2.auth, p.id, { delta: 1, reason: 'RESTOCK' }, k)).headers['idempotent-replayed']).toBeUndefined();

    // A 4xx is not stored: after fixing the cause, the same key succeeds (D-23).
    const k2 = { 'Idempotency-Key': randomUUID() };
    const short = await adjust(admin.auth, other.id, { delta: -10, reason: 'DAMAGE' }, k2);
    expect(short.status).toBe(409);
    await prisma.product.update({ where: { id: other.id }, data: { stockQuantity: 20 } });
    const retry = await adjust(admin.auth, other.id, { delta: -10, reason: 'DAMAGE' }, k2);
    expect(retry.status).toBe(201);
    expect(retry.body.stockQuantity).toBe(10);
  });
});

// ── Races (high) ───────────────────────────────────────────────────────────
describe('races', () => {
  it('concurrent removals never take stock below zero, and the ledger reconciles', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 10 });
    const results = await Promise.all(Array.from({ length: 8 }, () => adjust(admin.auth, p.id, { delta: -3, reason: 'DAMAGE' })));

    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(3);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'NEGATIVE_STOCK')).toBe(true);
    expect(await stockOf(p.id)).toBe(1);

    const ledger = await prisma.inventoryAdjustment.findMany({ where: { productId: p.id }, orderBy: { id: 'asc' } });
    expect(ledger.map((l) => l.stockAfter)).toEqual([7, 4, 1]);
    expect(10 + ledger.reduce((s, l) => s + l.delta, 0)).toBe(1);
  });

  it('concurrent retries with the same key apply once: one 201, the rest replay or get 409 in progress', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 0 });
    const k = key();
    const results = await Promise.all(Array.from({ length: 5 }, () => adjust(admin.auth, p.id, { delta: 5, reason: 'RESTOCK' }, k)));

    for (const r of results) {
      if (r.status === 409) expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      else expect(r.status).toBe(201);
    }
    expect(results.filter((r) => r.status === 201 && !r.headers['idempotent-replayed'])).toHaveLength(1);
    expect(await stockOf(p.id)).toBe(5);
    expect(await prisma.inventoryAdjustment.count()).toBe(1);
  });

  it('two admins editing with the same If-Match: exactly one wins, the other gets 412', async () => {
    const a = await makeUser('ADMIN');
    const b = await makeUser('ADMIN');
    const p = await makeProduct({ priceCents: 1000 });
    const [ra, rb] = await Promise.all([
      api().patch(`/api/v1/products/${p.id}`).set(a.auth).set('If-Match', 'W/"1"').send({ priceCents: 1100 }),
      api().patch(`/api/v1/products/${p.id}`).set(b.auth).set('If-Match', 'W/"1"').send({ priceCents: 1200 }),
    ]);
    expect([ra.status, rb.status].sort()).toEqual([200, 412]);
    const winner = ra.status === 200 ? ra : rb;
    const final = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect(final).toMatchObject({ version: 2, priceCents: winner.body.priceCents });
  });
});
