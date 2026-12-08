// End-to-end tests (D-54): seed the database with the real seed script, start the real server as
// a separate process, and drive whole user journeys over HTTP like a real client would.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDb } from '../helpers.js';

const ADMIN = { email: 'admin@e2e.test', password: 'admin-password-123' };
let server: ChildProcess;
let base = '';
let seedEnv: NodeJS.ProcessEnv = {};

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

type Res = { status: number; body: any; headers: Headers };
async function call(method: string, path: string, opts: { token?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.key) headers['idempotency-key'] = opts.key;
  const res = await fetch(`${base}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const login = async (email: string, password: string) => (await call('POST', '/auth/login', { body: { email, password } })).body.accessToken as string;
const register = async (name: string) => {
  const email = `${name.toLowerCase()}-${randomUUID().slice(0, 6)}@e2e.test`;
  const r = await call('POST', '/auth/register', { body: { email, name, password: 'customer-pass-1' } });
  expect(r.status).toBe(201);
  return { id: r.body.user.id as number, email, token: r.body.accessToken as string };
};
const productBySku = async (sku: string) => (await call('GET', `/products?q=${sku}`)).body.data[0];
const checkout = async (token: string, lines: [number, number][], body: object = {}) => {
  for (const [productId, quantity] of lines) expect((await call('POST', '/cart/items', { token, body: { productId, quantity } })).status).toBe(200);
  const r = await call('POST', '/orders', { token, body, key: randomUUID() });
  expect(r.status).toBe(201);
  return r.body;
};
const pay = (token: string, orderId: number, mockOutcome = 'SUCCEED') =>
  call('POST', `/orders/${orderId}/payments`, { token, key: randomUUID(), body: { method: 'MOCK_CARD', mockOutcome } });

beforeAll(async () => {
  await resetDb();
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    ORDER_EXPIRY_SWEEP_SEC: '1', // so the expiry journey can watch the real background job
  };
  seedEnv = env;
  // The real seed script: first admin and three sample products.
  execFileSync('npx', ['tsx', 'prisma/seed.ts'], { env, stdio: 'pipe' });

  const port = await freePort();
  base = `http://127.0.0.1:${port}/api/v1`;
  // Run node directly (no npx/tsx wrapper process) so SIGTERM reaches the server itself.
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env: { ...env, PORT: String(port) }, stdio: 'pipe' });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
}, 60_000);

afterAll(() => {
  if (server.exitCode === null) server.kill('SIGKILL');
});

describe('end-to-end journeys against the running server', () => {
  it('a new customer browses, buys, pays after a decline, receives the order and reviews it', async () => {
    const catalog = await call('GET', '/products');
    expect(catalog.body.data.map((p: { sku: string }) => p.sku).sort()).toEqual(['MUG-001', 'NOTE-A5', 'TEE-BLK-M']);
    const mug = await productBySku('MUG-001');

    const ann = await register('Ann');
    const cart = await call('POST', '/cart/items', { token: ann.token, body: { productId: mug.id, quantity: 2 } });
    expect(cart.body).toMatchObject({ totalCents: 2400, canCheckout: true });

    const key = randomUUID();
    const order = await call('POST', '/orders', { token: ann.token, key, body: { expectedTotalCents: 2400 } });
    expect(order.status).toBe(201);
    expect(order.body).toMatchObject({ status: 'PENDING_PAYMENT', totalCents: 2400 });
    const retry = await call('POST', '/orders', { token: ann.token, key, body: { expectedTotalCents: 2400 } });
    expect(retry.body.id).toBe(order.body.id);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');

    expect((await pay(ann.token, order.body.id, 'DECLINE')).body.status).toBe('FAILED');
    expect((await pay(ann.token, order.body.id)).body.status).toBe('SUCCEEDED');

    const admin = await login(ADMIN.email, ADMIN.password);
    expect((await call('POST', `/orders/${order.body.id}/fulfil`, { token: admin })).body.status).toBe('FULFILLED');

    const review = await call('POST', `/products/${mug.id}/reviews`, { token: ann.token, body: { rating: 5, title: 'Great mug' } });
    expect(review.status).toBe(201);
    const publicView = await call('GET', `/products/${mug.id}`);
    expect(publicView.body).toMatchObject({ stockQuantity: 48, ratingCount: 1, ratingAverage: 5 });
    expect((await call('GET', `/products/${mug.id}/reviews`)).body.data[0]).toMatchObject({ authorName: 'Ann', title: 'Great mug' });
  });

  it('an unpaid order is expired by the background job, its stock returns, and it can no longer be paid', async () => {
    const bob = await register('Bob');
    const notebook = await productBySku('NOTE-A5');
    const order = await checkout(bob.token, [[notebook.id, 3]]);
    expect((await productBySku('NOTE-A5')).stockQuantity).toBe(97);

    // Pretend 15 minutes passed, then wait for the server's own sweeper (no API call touches the order).
    await prisma.order.update({ where: { id: order.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const until = Date.now() + 10_000;
    while ((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status !== 'EXPIRED') {
      if (Date.now() > until) throw new Error('sweeper did not expire the order');
      await new Promise((r) => setTimeout(r, 200));
    }
    expect((await productBySku('NOTE-A5')).stockQuantity).toBe(100);
    const late = await pay(bob.token, order.id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('ORDER_EXPIRED');
  });

  it('an admin hires an operator, who takes a phone order for a customer; the customer sees and pays it', async () => {
    const admin = await login(ADMIN.email, ADMIN.password);
    const hired = await call('POST', '/users', { token: admin, body: { email: 'op@e2e.test', name: 'Olive', password: 'operator-pass-1', role: 'OPERATOR' } });
    expect(hired.status).toBe(201);
    const operator = await login('op@e2e.test', 'operator-pass-1');

    const cara = await register('Cara');
    const found = await call('GET', `/users?q=${encodeURIComponent(cara.email)}`, { token: operator });
    expect(found.body.data.map((u: { id: number }) => u.id)).toEqual([cara.id]);

    const tee = await productBySku('TEE-BLK-M');
    const order = await checkout(operator, [[tee.id, 1]], { customerId: cara.id });
    expect(order).toMatchObject({ customerId: cara.id, placedBy: hired.body.id });

    const mine = await call('GET', '/orders', { token: cara.token });
    expect(mine.body.data.map((o: { id: number }) => o.id)).toContain(order.id);
    expect((await pay(cara.token, order.id)).body.status).toBe('SUCCEEDED');
    expect((await call('GET', `/orders/${order.id}`, { token: operator })).body.status).toBe('PAID');
  });

  it('a customer returns a damaged item: request, approval, receipt and automatic refund', async () => {
    const admin = await login(ADMIN.email, ADMIN.password);
    const dan = await register('Dan');
    const tee = await productBySku('TEE-BLK-M');
    const order = await checkout(dan.token, [[tee.id, 2]]);
    await pay(dan.token, order.id);
    await call('POST', `/orders/${order.id}/fulfil`, { token: admin });
    const stockAfterSale = (await productBySku('TEE-BLK-M')).stockQuantity;

    const req = await call('POST', `/orders/${order.id}/returns`, {
      token: dan.token, key: randomUUID(), body: { items: [{ orderItemId: order.items[0].id, quantity: 1 }], reason: 'DAMAGED' },
    });
    expect(req.body).toMatchObject({ status: 'REQUESTED', refundCents: 2000 });
    expect((await call('POST', `/returns/${req.body.id}/approve`, { token: admin, body: {} })).body.status).toBe('APPROVED');
    const received = await call('POST', `/returns/${req.body.id}/receive`, {
      token: admin, key: randomUUID(), body: { items: [{ orderItemId: order.items[0].id, restock: false }] },
    });
    expect(received.body).toMatchObject({ status: 'REFUNDED', refundCents: 2000 });

    const after = await call('GET', `/orders/${order.id}`, { token: dan.token });
    expect(after.body).toMatchObject({ status: 'FULFILLED', paymentStatus: 'PARTIALLY_REFUNDED', refundedCents: 2000 });
    expect((await productBySku('TEE-BLK-M')).stockQuantity).toBe(stockAfterSale); // damaged: not restocked
    expect((await call('GET', '/returns', { token: dan.token })).body.data[0].status).toBe('REFUNDED');
  });

  it('a customer cancels a paid order and gets all the money and stock back', async () => {
    const eve = await register('Eve');
    const mug = await productBySku('MUG-001');
    const before = mug.stockQuantity;
    const order = await checkout(eve.token, [[mug.id, 1]]);
    await pay(eve.token, order.id);
    const cancelled = await call('POST', `/orders/${order.id}/cancel`, { token: eve.token, body: { reason: 'ordered by mistake' } });
    expect(cancelled.body).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED', refundedCents: 1200 });
    expect((await productBySku('MUG-001')).stockQuantity).toBe(before);
  });

  it('an admin runs the shop: new product, edit conflict, safe restock retry, and banning a customer', async () => {
    const admin = await login(ADMIN.email, ADMIN.password);
    const created = await call('POST', '/products', { token: admin, body: { sku: 'CAP-E2E', name: 'Cap', priceCents: 900, initialStock: 5 } });
    expect(created.status).toBe(201);
    expect(created.headers.get('etag')).toBe('W/"1"');
    const id = created.body.id;

    expect((await call('PATCH', `/products/${id}`, { token: admin, headers: { 'if-match': 'W/"1"' }, body: { priceCents: 1000 } })).status).toBe(200);
    const stale = await call('PATCH', `/products/${id}`, { token: admin, headers: { 'if-match': 'W/"1"' }, body: { priceCents: 1 } });
    expect(stale.status).toBe(412);

    const key = randomUUID();
    await call('POST', `/products/${id}/inventory-adjustments`, { token: admin, key, body: { delta: 10, reason: 'RESTOCK' } });
    const again = await call('POST', `/products/${id}/inventory-adjustments`, { token: admin, key, body: { delta: 10, reason: 'RESTOCK' } });
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    const product = await call('GET', `/products/${id}`);
    expect(product.body).toMatchObject({ stockQuantity: 15, priceCents: 1000 });
    expect((await call('GET', `/products/${id}/inventory-adjustments`, { token: admin })).body.meta.total).toBe(2);

    const fay = await register('Fay');
    expect((await call('PATCH', `/users/${fay.id}`, { token: admin, body: { isActive: false } })).status).toBe(200);
    expect((await call('GET', '/auth/me', { token: fay.token })).status).toBe(401);
    expect((await call('POST', '/auth/login', { body: { email: fay.email, password: 'customer-pass-1' } })).status).toBe(401);
  });

  it('errors reach the client in the standard envelope', async () => {
    const missing = await call('GET', '/nope');
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatchObject({ code: 'NOT_FOUND', requestId: missing.headers.get('x-request-id') });
    const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR');
  });

  it('G-7: running the seed script again creates no duplicates', async () => {
    const before = { users: await prisma.user.count(), products: await prisma.product.count(), ledger: await prisma.inventoryAdjustment.count() };
    execFileSync('npx', ['tsx', 'prisma/seed.ts'], { env: seedEnv, stdio: 'pipe' });
    expect({ users: await prisma.user.count(), products: await prisma.product.count(), ledger: await prisma.inventoryAdjustment.count() }).toEqual(before);
    expect(await prisma.user.count({ where: { email: ADMIN.email, role: 'ADMIN' } })).toBe(1);
  });

  it('the server shuts down cleanly on SIGTERM', async () => {
    const exited = new Promise<number | null>((resolve) => server.once('exit', (code) => resolve(code)));
    // server.ts closes the HTTP server, stops the sweeper and disconnects Prisma, then exits.
    server.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 10_000))]);
    expect(code).toBe(0);
    await expect(fetch(`${base}/health`)).rejects.toThrow();
  });
});
