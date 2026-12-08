import { Prisma, type ReturnReason } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError, forbidden, invalidOrderState, invalidReturnState, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import type { Tx } from '../../lib/idempotency.js';
import { pageArgs, pageResult, type Pagination } from '../../lib/validation.js';
import { env } from '../../config/env.js';
import { lockOrder, returnedQuantity } from '../orders/orders.core.js';
import { issueRefund, refundable } from '../refunds/refunds.service.js';

const returnInclude = {
  items: { orderBy: { id: 'asc' }, include: { orderItem: true } },
  refund: { select: { id: true, amountCents: true } },
} satisfies Prisma.ReturnInclude;
type ReturnWithItems = Prisma.ReturnGetPayload<{ include: typeof returnInclude }>;

function toReturnDto(r: ReturnWithItems) {
  const items = r.items.map((i) => ({
    orderItemId: i.orderItemId,
    productId: i.orderItem.productId,
    sku: i.orderItem.sku,
    name: i.orderItem.name,
    quantity: i.quantity,
    unitPriceCents: i.orderItem.unitPriceCents,
    restocked: i.restocked,
  }));
  const owed = items.reduce((n, i) => n + i.unitPriceCents * i.quantity, 0);
  return {
    id: r.id,
    orderId: r.orderId,
    customerId: r.customerId,
    status: r.status,
    reason: r.reason,
    comment: r.comment,
    items,
    // After receipt: what was actually refunded (may be capped). Before: what is owed.
    refundCents: r.status === 'REFUNDED' ? (r.refund?.amountCents ?? 0) : owed,
    refundId: r.refund?.id ?? null,
    decisionNote: r.decisionNote,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Lock the return row; customers only see their own (404 otherwise). */
async function lockReturn(tx: Tx, user: AuthUser, id: number) {
  await tx.$queryRaw`SELECT "id" FROM "Return" WHERE "id" = ${id} FOR UPDATE`;
  const r = await tx.return.findUnique({ where: { id }, include: returnInclude });
  if (!r || (user.role === 'CUSTOMER' && r.customerId !== user.id)) throw notFound('Return');
  return r;
}

export async function requestReturn(
  tx: Tx,
  user: AuthUser,
  orderId: number,
  body: { items: { orderItemId: number; quantity: number }[]; reason: ReturnReason; comment?: string },
) {
  if (user.role !== 'CUSTOMER') throw forbidden();
  const order = await lockOrder(tx, user, orderId);
  if (order.status !== 'FULFILLED') throw invalidOrderState(order.status);

  const windowEnds = new Date(order.fulfilledAt!.getTime() + env.RETURN_WINDOW_DAYS * 86_400_000);
  if (new Date() > windowEnds) {
    throw new AppError('RETURN_WINDOW_CLOSED', `Returns closed ${env.RETURN_WINDOW_DAYS} days after fulfilment`, [
      { windowEndedAt: windowEnds.toISOString() },
    ]);
  }

  const seen = new Set<number>();
  const fieldErrors: Record<string, unknown>[] = [];
  body.items.forEach((line, idx) => {
    if (seen.has(line.orderItemId)) fieldErrors.push({ field: `items.${idx}.orderItemId`, issue: 'Duplicate orderItemId' });
    seen.add(line.orderItemId);
    if (!order.items.some((i) => i.id === line.orderItemId)) {
      fieldErrors.push({ field: `items.${idx}.orderItemId`, issue: 'Not an item of this order' });
    }
  });
  if (fieldErrors.length) throw new AppError('VALIDATION_ERROR', 'Request validation failed', fieldErrors);

  // Order row is locked, so concurrent return requests are serialised here.
  const exceeded = body.items
    .map((line) => {
      const item = order.items.find((i) => i.id === line.orderItemId)!;
      const returnable = item.quantity - returnedQuantity(item);
      return { orderItemId: line.orderItemId, requested: line.quantity, returnable };
    })
    .filter((l) => l.requested > l.returnable);
  if (exceeded.length) throw new AppError('RETURN_QUANTITY_EXCEEDED', 'More than the returnable quantity', exceeded);

  const created = await tx.return.create({
    data: {
      orderId,
      customerId: user.id,
      reason: body.reason,
      comment: body.comment ?? null,
      items: { create: body.items.map((l) => ({ orderItemId: l.orderItemId, quantity: l.quantity })) },
    },
    include: returnInclude,
  });
  return toReturnDto(created);
}

export async function listReturns(user: AuthUser, query: Pagination & { status?: ReturnWithItems['status'] }) {
  if (user.role === 'OPERATOR') throw forbidden();
  const where: Prisma.ReturnWhereInput = user.role === 'CUSTOMER' ? { customerId: user.id } : {};
  if (query.status) where.status = query.status;
  const [rows, total] = await prisma.$transaction([
    prisma.return.findMany({ where, include: returnInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(query) }),
    prisma.return.count({ where }),
  ]);
  return pageResult(rows.map(toReturnDto), total, query);
}

export async function getReturn(user: AuthUser, id: number) {
  if (user.role === 'OPERATOR') throw forbidden();
  const r = await prisma.return.findUnique({ where: { id }, include: returnInclude });
  if (!r || (user.role === 'CUSTOMER' && r.customerId !== user.id)) throw notFound('Return');
  return toReturnDto(r);
}

export async function cancelReturn(user: AuthUser, id: number) {
  if (user.role !== 'CUSTOMER') throw forbidden();
  return prisma.$transaction(async (tx) => {
    const r = await lockReturn(tx, user, id);
    if (r.status === 'CANCELLED') return toReturnDto(r);
    if (r.status !== 'REQUESTED') throw invalidReturnState(r.status);
    return toReturnDto(await tx.return.update({ where: { id }, data: { status: 'CANCELLED' }, include: returnInclude }));
  });
}

export async function decideReturn(user: AuthUser, id: number, decision: 'APPROVED' | 'REJECTED', note?: string) {
  return prisma.$transaction(async (tx) => {
    const r = await lockReturn(tx, user, id);
    if (r.status === decision) return toReturnDto(r);
    if (r.status !== 'REQUESTED') throw invalidReturnState(r.status);
    return toReturnDto(
      await tx.return.update({ where: { id }, data: { status: decision, decisionNote: note ?? null }, include: returnInclude }),
    );
  });
}

/** Goods arrived: restock chosen lines and refund automatically (backend-spec §10 rule 5). */
export async function receiveReturn(tx: Tx, user: AuthUser, id: number, lines: { orderItemId: number; restock: boolean }[]) {
  // Lock order: order → return (backend-spec §12).
  const peek = await tx.return.findUnique({ where: { id }, select: { orderId: true } });
  if (!peek) throw notFound('Return');
  const order = await lockOrder(tx, null, peek.orderId);
  const r = await lockReturn(tx, user, id);
  if (r.status !== 'APPROVED') throw invalidReturnState(r.status);

  const expected = new Set(r.items.map((i) => i.orderItemId));
  const given = lines.map((l) => l.orderItemId);
  if (given.length !== expected.size || new Set(given).size !== given.length || !given.every((g) => expected.has(g))) {
    throw new AppError('VALIDATION_ERROR', 'Request validation failed', [
      { field: 'items', issue: 'List every line of the return exactly once' },
    ]);
  }

  const restockByItem = new Map(lines.map((l) => [l.orderItemId, l.restock]));
  const sorted = [...r.items].sort((a, b) => a.orderItem.productId - b.orderItem.productId);
  for (const item of sorted) {
    const restock = restockByItem.get(item.orderItemId)!;
    await tx.returnItem.update({ where: { id: item.id }, data: { restocked: restock } });
    if (!restock) continue;
    const product = await tx.product.update({
      where: { id: item.orderItem.productId },
      data: { stockQuantity: { increment: item.quantity } },
      select: { stockQuantity: true },
    });
    await tx.inventoryAdjustment.create({
      data: {
        productId: item.orderItem.productId,
        delta: item.quantity,
        reason: 'RETURN',
        orderId: order.id,
        returnId: id,
        stockAfter: product.stockQuantity,
        createdById: user.id,
      },
    });
  }

  const owed = r.items.reduce((n, i) => n + i.orderItem.unitPriceCents * i.quantity, 0);
  const amount = Math.min(owed, refundable(order)); // capped by what is still refundable
  if (amount > 0) {
    await issueRefund(tx, order, { amountCents: amount, source: 'RETURN', reason: `Return #${id}`, createdById: user.id, returnId: id });
  }
  return toReturnDto(await tx.return.update({ where: { id }, data: { status: 'REFUNDED' }, include: returnInclude }));
}
