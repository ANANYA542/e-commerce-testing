import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import request from 'supertest';
import type { Role } from '@prisma/client';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { signAccessToken } from '../src/lib/auth.js';
import { recordResponses } from './contract.js';

// Every response is recorded and checked against docs/openapi.yaml after each test (G-5).
export const app = express().use(recordResponses).use(createApp());
export const api = () => request(app);
export { prisma };

type Auth = Record<string, string>;

// Fast hash for test users; production uses cost 12.
export const PASSWORD = 'password123';
const HASH = bcrypt.hashSync(PASSWORD, 4);

export async function resetDb() {
  await prisma.$executeRawUnsafe(`TRUNCATE "IdempotencyRecord", "Review", "Refund", "ReturnItem", "Return", "Payment",
    "OrderItem", "InventoryAdjustment", "Order", "CartItem", "Cart", "Product", "User" RESTART IDENTITY CASCADE`);
}

export async function makeUser(role: Role, email = `${role.toLowerCase()}-${randomUUID()}@test.dev`) {
  const user = await prisma.user.create({ data: { email, name: `${role} user`, role, passwordHash: HASH } });
  return { user, password: PASSWORD, auth: { Authorization: `Bearer ${signAccessToken(user)}` } as Auth };
}

export async function makeProduct(overrides: Partial<{ sku: string; name: string; priceCents: number; stockQuantity: number; isActive: boolean }> = {}) {
  return prisma.product.create({
    data: {
      sku: overrides.sku ?? `SKU-${randomUUID().slice(0, 8).toUpperCase()}`,
      name: overrides.name ?? 'Widget',
      priceCents: overrides.priceCents ?? 1000,
      stockQuantity: overrides.stockQuantity ?? 10,
      isActive: overrides.isActive ?? true,
    },
  });
}

export const key = () => ({ 'Idempotency-Key': randomUUID() });

export const addToCart = (auth: Auth, productId: number, quantity: number) =>
  api().post('/api/v1/cart/items').set(auth).send({ productId, quantity });

export const stockOf = async (productId: number) =>
  (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity;

/** Fill the caller's cart and check out. Returns the order body. */
export async function checkout(auth: Auth, lines: [productId: number, qty: number][], body: object = {}) {
  for (const [productId, qty] of lines) {
    const r = await addToCart(auth, productId, qty);
    if (r.status !== 200) throw new Error(`addToCart failed: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const res = await api().post('/api/v1/orders').set(auth).set(key()).send(body);
  if (res.status !== 201) throw new Error(`checkout failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export const pay = (auth: Auth, orderId: number, mockOutcome: 'SUCCEED' | 'DECLINE' = 'SUCCEED', k = key()) =>
  api().post(`/api/v1/orders/${orderId}/payments`).set(auth).set(k).send({ method: 'MOCK_CARD', mockOutcome });

/** Customer buys and pays; admin fulfils. Returns the FULFILLED order. */
export async function fulfilledOrder(customer: { auth: Auth }, admin: { auth: Auth }, lines: [number, number][]) {
  const order = await checkout(customer.auth, lines);
  const p = await pay(customer.auth, order.id);
  if (p.body.status !== 'SUCCEEDED') throw new Error('payment failed');
  const f = await api().post(`/api/v1/orders/${order.id}/fulfil`).set(admin.auth);
  if (f.status !== 200) throw new Error(`fulfil failed: ${f.status}`);
  return f.body;
}

/** Push an order's payment deadline into the past. */
export const makeOverdue = (orderId: number) =>
  prisma.order.update({ where: { id: orderId }, data: { expiresAt: new Date(Date.now() - 1000) } });

/** Re-sign a user's token at the current (possibly faked) time, after moving the clock past the JWT lifetime. */
export const authFor = (user: { id: number; role: Role }) => ({ Authorization: `Bearer ${signAccessToken(user)}` }) as Auth;

/** Order totals in the DB must always reconcile: Σ refunds = refundedCents ≤ paidCents. */
export async function expectMoneyConsistent(orderId: number) {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  const refunds = await prisma.refund.aggregate({ where: { orderId }, _sum: { amountCents: true } });
  const sum = refunds._sum.amountCents ?? 0;
  if (sum !== o.refundedCents || o.refundedCents > o.paidCents) {
    throw new Error(`money inconsistent for order ${orderId}: refunds=${sum} refundedCents=${o.refundedCents} paidCents=${o.paidCents}`);
  }
  return o;
}

/** Stock must equal the starting stock plus every ledger delta since. */
export async function expectLedgerReconciles(productId: number, startingStock: number) {
  const agg = await prisma.inventoryAdjustment.aggregate({ where: { productId }, _sum: { delta: true } });
  const stock = await stockOf(productId);
  if (stock !== startingStock + (agg._sum.delta ?? 0) || stock < 0) {
    throw new Error(`ledger mismatch for product ${productId}: stock=${stock} start=${startingStock} Σdelta=${agg._sum.delta}`);
  }
  return stock;
}
