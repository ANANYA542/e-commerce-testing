// G-4: the full permission matrix — every documented operation × every role, from spec §3.
// G-5: proof that the contract checker (tests/contract.ts) really catches drift.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, key, makeProduct, makeUser, PASSWORD, resetDb } from './helpers.js';
import { check, documentedOperations } from './contract.js';

beforeEach(resetDb);

type Who = 'guest' | 'CUSTOMER' | 'OPERATOR' | 'ADMIN';
/** public: anyone, even guests. any: any logged-in role. Otherwise the roles allowed past the guard. */
type Access = 'public' | 'any' | Who[];
interface Row { op: string; path: (pid: number) => string; body?: () => object; key?: boolean; access: Access }

const X = 999999; // a resource that doesn't exist: allowed callers get 404, never 401/403
const C: Who[] = ['CUSTOMER'];
const S: Who[] = ['OPERATOR', 'ADMIN'];
const A: Who[] = ['ADMIN'];
const CA: Who[] = ['CUSTOMER', 'ADMIN'];

const matrix: Row[] = [
  { op: 'GET /health', path: () => '/health', access: 'public' },
  { op: 'POST /auth/register', path: () => '/auth/register', body: () => ({ email: `${randomUUID()}@m.dev`, name: 'N', password: 'longenough' }), access: 'public' },
  { op: 'POST /auth/login', path: () => '/auth/login', body: () => ({ email: 'nobody@m.dev', password: 'x' }), access: 'public' },
  { op: 'GET /auth/me', path: () => '/auth/me', access: 'any' },
  { op: 'PATCH /auth/me', path: () => '/auth/me', body: () => ({ name: 'Renamed' }), access: 'any' },
  { op: 'POST /auth/me/password', path: () => '/auth/me/password', body: () => ({ currentPassword: PASSWORD, newPassword: PASSWORD }), access: 'any' },
  { op: 'GET /users', path: () => '/users', access: S },
  { op: 'POST /users', path: () => '/users', body: () => ({ email: `${randomUUID()}@m.dev`, name: 'N', password: 'longenough', role: 'CUSTOMER' }), access: A },
  { op: 'GET /users/{userId}', path: () => `/users/${X}`, access: S },
  { op: 'PATCH /users/{userId}', path: () => `/users/${X}`, body: () => ({ name: 'x' }), access: A },
  { op: 'GET /products', path: () => '/products', access: 'public' },
  { op: 'POST /products', path: () => '/products', body: () => ({ sku: `M-${randomUUID().slice(0, 8).toUpperCase()}`, name: 'N', priceCents: 1 }), access: A },
  { op: 'GET /products/{productId}', path: (pid) => `/products/${pid}`, access: 'public' },
  { op: 'PATCH /products/{productId}', path: () => `/products/${X}`, body: () => ({ name: 'x' }), access: A },
  { op: 'GET /products/{productId}/inventory-adjustments', path: (pid) => `/products/${pid}/inventory-adjustments`, access: A },
  { op: 'POST /products/{productId}/inventory-adjustments', path: (pid) => `/products/${pid}/inventory-adjustments`, body: () => ({ delta: 1, reason: 'RESTOCK' }), key: true, access: A },
  { op: 'GET /products/{productId}/reviews', path: (pid) => `/products/${pid}/reviews`, access: 'public' },
  { op: 'POST /products/{productId}/reviews', path: (pid) => `/products/${pid}/reviews`, body: () => ({ rating: 5 }), access: C },
  { op: 'GET /cart', path: () => '/cart', access: 'any' },
  { op: 'DELETE /cart', path: () => '/cart', access: 'any' },
  { op: 'POST /cart/items', path: () => '/cart/items', body: () => ({ productId: X, quantity: 1 }), access: 'any' },
  { op: 'PATCH /cart/items/{productId}', path: () => `/cart/items/${X}`, body: () => ({ quantity: 1 }), access: 'any' },
  { op: 'DELETE /cart/items/{productId}', path: () => `/cart/items/${X}`, access: 'any' },
  { op: 'GET /orders', path: () => '/orders', access: 'any' },
  { op: 'POST /orders', path: () => '/orders', body: () => ({}), key: true, access: 'any' },
  { op: 'GET /orders/{orderId}', path: () => `/orders/${X}`, access: 'any' },
  { op: 'POST /orders/{orderId}/cancel', path: () => `/orders/${X}/cancel`, body: () => ({}), access: 'any' },
  { op: 'POST /orders/{orderId}/fulfil', path: () => `/orders/${X}/fulfil`, access: S },
  { op: 'GET /orders/{orderId}/payments', path: () => `/orders/${X}/payments`, access: 'any' },
  { op: 'POST /orders/{orderId}/payments', path: () => `/orders/${X}/payments`, body: () => ({ method: 'MOCK_CARD' }), key: true, access: 'any' },
  { op: 'GET /orders/{orderId}/refunds', path: () => `/orders/${X}/refunds`, access: 'any' },
  { op: 'POST /orders/{orderId}/refunds', path: () => `/orders/${X}/refunds`, body: () => ({ amountCents: 1, reason: 'x' }), key: true, access: A },
  { op: 'POST /orders/{orderId}/returns', path: () => `/orders/${X}/returns`, body: () => ({ items: [{ orderItemId: X, quantity: 1 }], reason: 'OTHER' }), key: true, access: C },
  { op: 'GET /returns', path: () => '/returns', access: CA },
  { op: 'GET /returns/{returnId}', path: () => `/returns/${X}`, access: CA },
  { op: 'POST /returns/{returnId}/cancel', path: () => `/returns/${X}/cancel`, access: C },
  { op: 'POST /returns/{returnId}/approve', path: () => `/returns/${X}/approve`, body: () => ({}), access: A },
  { op: 'POST /returns/{returnId}/reject', path: () => `/returns/${X}/reject`, body: () => ({ note: 'no' }), access: A },
  { op: 'POST /returns/{returnId}/receive', path: () => `/returns/${X}/receive`, body: () => ({ items: [{ orderItemId: X, restock: true }] }), key: true, access: A },
  { op: 'GET /reviews', path: () => '/reviews', access: A },
  { op: 'PATCH /reviews/{reviewId}', path: () => `/reviews/${X}`, body: () => ({ rating: 3 }), access: 'any' },
  { op: 'DELETE /reviews/{reviewId}', path: () => `/reviews/${X}`, access: 'any' },
  { op: 'POST /reviews/{reviewId}/moderation', path: () => `/reviews/${X}/moderation`, body: () => ({ status: 'HIDDEN' }), access: A },
];

const expected = (access: Access, who: Who): 'UNAUTHENTICATED' | 'FORBIDDEN' | 'allowed' => {
  if (access === 'public') return 'allowed';
  if (who === 'guest') return 'UNAUTHENTICATED';
  if (access === 'any') return 'allowed';
  return access.includes(who) ? 'allowed' : 'FORBIDDEN';
};

describe('permission matrix (G-4, spec §3)', () => {
  it('has exactly one row for every operation in docs/openapi.yaml', () => {
    expect(matrix.map((r) => r.op).sort()).toEqual([...documentedOperations].sort());
  });

  it.each(matrix)('$op', async (row) => {
    const product = await makeProduct();
    const users = {
      CUSTOMER: await makeUser('CUSTOMER'),
      OPERATOR: await makeUser('OPERATOR'),
      ADMIN: await makeUser('ADMIN'),
    };
    const [method, template] = row.op.split(' ') as [string, string];
    for (const who of ['guest', 'CUSTOMER', 'OPERATOR', 'ADMIN'] as Who[]) {
      let req = (api() as unknown as Record<string, (u: string) => ReturnType<ReturnType<typeof api>['get']>>)[method.toLowerCase()]!(`/api/v1${row.path(product.id)}`);
      if (who !== 'guest') req = req.set(users[who].auth);
      if (row.key) req = req.set(key());
      const res = await (row.body ? req.send(row.body()) : req);
      const code: string | undefined = res.body?.error?.code;
      const got = code === 'UNAUTHENTICATED' || code === 'FORBIDDEN' ? code : 'allowed';
      expect(got, `${who} → ${method} ${template} returned ${res.status} ${code ?? ''}`).toBe(expected(row.access, who));
    }
  });
});

describe('contract checker catches drift (G-5)', () => {
  it('flags an undocumented status, a wrong field type and a missing required field', () => {
    expect(check({ method: 'GET', path: '/api/v1/health', status: 418, body: { status: 'ok' } })).toMatch(/status 418 is not documented/);
    expect(check({ method: 'GET', path: '/api/v1/health', status: 200, body: { status: 'ok' } })).toBeNull();
    expect(check({ method: 'GET', path: '/api/v1/cart', status: 200, body: { items: [], totalItems: 'zero', totalCents: 0, canCheckout: false, updatedAt: null } }))
      .toMatch(/totalItems must be integer/);
    expect(check({ method: 'GET', path: '/api/v1/products/5', status: 404, body: { error: { message: 'x', requestId: 'r' } } }))
      .toMatch(/must have required property 'code'/);
  });
});
