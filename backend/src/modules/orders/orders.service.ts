import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AppError, forbidden, insufficientStock, invalidOrderState, type ShortLine } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import type { Tx } from '../../lib/idempotency.js';
import { pageArgs, pageResult } from '../../lib/validation.js';
import { env } from '../../config/env.js';
import {
  expireDueOrders,
  expireIfDue,
  expireOrders,
  lockOrder,
  orderInclude,
  releaseStock,
  toOrderDto,
  visibleOrdersWhere,
} from './orders.core.js';
import { issueRefund, refundable } from '../refunds/refunds.service.js';
import type { listOrdersQuery, placeOrderBody } from './orders.schema.js';

interface LockedProduct {
  id: number;
  sku: string;
  name: string;
  priceCents: number;
  stockQuantity: number;
  isActive: boolean;
}

/** Checkout (backend-spec §7.1). Runs inside the idempotency transaction. */
export async function placeOrder(tx: Tx, user: AuthUser, body: z.output<typeof placeOrderBody>) {
  // 2. Resolve the customer the order is for.
  let customerId: number;
  if (user.role === 'CUSTOMER') {
    if (body.customerId !== undefined) {
      throw new AppError('VALIDATION_ERROR', 'Request validation failed', [
        { field: 'customerId', issue: 'Customers cannot set customerId; orders are placed for yourself' },
      ]);
    }
    customerId = user.id;
  } else {
    if (body.customerId === undefined) {
      throw new AppError('VALIDATION_ERROR', 'Request validation failed', [
        { field: 'customerId', issue: 'Required when staff place an order' },
      ]);
    }
    const customer = await tx.user.findUnique({ where: { id: body.customerId } });
    if (!customer || customer.role !== 'CUSTOMER' || !customer.isActive) {
      throw new AppError('CUSTOMER_NOT_FOUND', 'customerId is not an active customer', [{ customerId: body.customerId }]);
    }
    customerId = customer.id;
  }

  // 3. Lock order: cart → products (by id). The cart is always the caller's (D-27).
  const [cart] = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Cart" WHERE "userId" = ${user.id} FOR UPDATE`;
  const items = cart ? await tx.cartItem.findMany({ where: { cartId: cart.id }, orderBy: { productId: 'asc' } }) : [];
  if (items.length === 0) throw new AppError('CART_EMPTY', 'Cart is empty');

  const ids = items.map((i) => i.productId);
  const rows = await tx.$queryRaw<LockedProduct[]>`
    SELECT "id", "sku", "name", "priceCents", "stockQuantity", "isActive"
    FROM "Product" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
  const byId = new Map(rows.map((p) => [p.id, p]));
  const product = (id: number) => byId.get(id)!;

  // 4. Validate everything; report all problems; change nothing.
  const inactive = items.filter((i) => !product(i.productId).isActive).map((i) => ({ productId: i.productId }));
  if (inactive.length) throw new AppError('PRODUCT_INACTIVE', 'Cart contains products that are not available', inactive);

  const short: ShortLine[] = items
    .filter((i) => i.quantity > product(i.productId).stockQuantity)
    .map((i) => ({ productId: i.productId, requested: i.quantity, available: product(i.productId).stockQuantity }));
  if (short.length) throw insufficientStock(short);

  const lines = items.map((i) => {
    const p = product(i.productId);
    return { productId: p.id, sku: p.sku, name: p.name, unitPriceCents: p.priceCents, quantity: i.quantity, lineTotalCents: p.priceCents * i.quantity };
  });
  const totalCents = lines.reduce((n, l) => n + l.lineTotalCents, 0);
  if (body.expectedTotalCents !== undefined && body.expectedTotalCents !== totalCents) {
    throw new AppError('PRICE_CHANGED', 'Prices changed since you last saw the cart', [
      { expectedTotalCents: body.expectedTotalCents, actualTotalCents: totalCents },
    ]);
  }

  // 5. Create the order, awaiting payment.
  const order = await tx.order.create({
    data: {
      customerId,
      placedById: user.id,
      totalItems: lines.reduce((n, l) => n + l.quantity, 0),
      totalCents,
      expiresAt: new Date(Date.now() + env.ORDER_PAYMENT_TIMEOUT_MIN * 60_000),
      items: { create: lines },
    },
  });

  // 6. Reserve stock (D-25) with a ledger row per line.
  for (const line of lines) {
    const stockAfter = product(line.productId).stockQuantity - line.quantity;
    await tx.product.update({ where: { id: line.productId }, data: { stockQuantity: stockAfter } });
    await tx.inventoryAdjustment.create({
      data: { productId: line.productId, delta: -line.quantity, reason: 'ORDER', orderId: order.id, stockAfter, createdById: user.id },
    });
  }

  // 7. Empty the cart.
  await tx.cartItem.deleteMany({ where: { cartId: cart!.id } });
  await tx.cart.update({ where: { id: cart!.id }, data: { updatedAt: new Date() } });

  return toOrderDto(await tx.order.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude }));
}

export async function listOrders(user: AuthUser, query: z.output<typeof listOrdersQuery>) {
  const where: Prisma.OrderWhereInput = { ...visibleOrdersWhere(user) };
  if (query.status) where.status = query.status;
  if (query.customerId !== undefined && user.role === 'ADMIN') where.customerId = query.customerId;

  // Lazy expiry: never show a pending order past its deadline (D-26).
  await expireDueOrders(visibleOrdersWhere(user), 1000);

  const [rows, total] = await prisma.$transaction([
    prisma.order.findMany({ where, include: orderInclude, orderBy: [{ placedAt: 'desc' }, { id: 'desc' }], ...pageArgs(query) }),
    prisma.order.count({ where }),
  ]);
  return pageResult(rows.map(toOrderDto), total, query);
}

export async function getOrder(user: AuthUser, id: number) {
  await expireOrders([id]); // committed lazy expiry (D-26)
  return prisma.$transaction(async (tx) => toOrderDto(await expireIfDue(tx, await lockOrder(tx, user, id))));
}

/** Cancel before fulfilment; releases stock; refunds a paid order in full (backend-spec §6). */
export async function cancelOrder(user: AuthUser, id: number, reason: string | undefined) {
  await expireOrders([id]);
  return prisma.$transaction(async (tx) => {
    const order = await expireIfDue(tx, await lockOrder(tx, user, id));
    if (order.status === 'CANCELLED') return toOrderDto(order);
    if (order.status !== 'PENDING_PAYMENT' && order.status !== 'PAID') throw invalidOrderState(order.status);

    await releaseStock(tx, order, user.id);
    if (order.status === 'PAID' && refundable(order) > 0) {
      await issueRefund(tx, order, {
        amountCents: refundable(order),
        source: 'CANCELLATION',
        reason: reason ?? 'Order cancelled',
        createdById: user.id,
      });
    }
    const updated = await tx.order.update({
      where: { id },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason ?? null, expiresAt: null },
      include: orderInclude,
    });
    return toOrderDto(updated);
  });
}

export async function fulfilOrder(user: AuthUser, id: number) {
  if (user.role === 'CUSTOMER') throw forbidden();
  await expireOrders([id]);
  return prisma.$transaction(async (tx) => {
    const order = await expireIfDue(tx, await lockOrder(tx, user, id));
    if (order.status === 'FULFILLED') return toOrderDto(order);
    if (order.status !== 'PAID') throw invalidOrderState(order.status);
    return toOrderDto(await tx.order.update({ where: { id }, data: { status: 'FULFILLED', fulfilledAt: new Date() }, include: orderInclude }));
  });
}
