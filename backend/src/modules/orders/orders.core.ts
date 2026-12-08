import { Prisma, type OrderStatus, type ReturnStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import type { Tx } from '../../lib/idempotency.js';
import { logger } from '../../lib/logger.js';

/** Returns in these states hold quantity against the order item (backend-spec §10 rule 3). */
export const ACTIVE_RETURN_STATUSES: ReturnStatus[] = ['REQUESTED', 'APPROVED', 'REFUNDED'];

export const orderInclude = {
  items: {
    orderBy: { id: 'asc' },
    include: { returnItems: { where: { return: { status: { in: ACTIVE_RETURN_STATUSES } } }, select: { quantity: true } } },
  },
} satisfies Prisma.OrderInclude;
export type OrderWithItems = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export function paymentStatus(o: { paidCents: number; refundedCents: number }) {
  if (o.paidCents === 0) return 'UNPAID' as const;
  if (o.refundedCents === 0) return 'PAID' as const;
  return o.refundedCents >= o.paidCents ? ('REFUNDED' as const) : ('PARTIALLY_REFUNDED' as const);
}

export const returnedQuantity = (item: OrderWithItems['items'][number]) =>
  item.returnItems.reduce((n, r) => n + r.quantity, 0);

export const toOrderDto = (o: OrderWithItems) => ({
  id: o.id,
  status: o.status,
  paymentStatus: paymentStatus(o),
  customerId: o.customerId,
  placedBy: o.placedById,
  items: o.items.map((i) => ({
    id: i.id,
    productId: i.productId,
    sku: i.sku,
    name: i.name,
    unitPriceCents: i.unitPriceCents,
    quantity: i.quantity,
    lineTotalCents: i.lineTotalCents,
    returnedQuantity: returnedQuantity(i),
  })),
  totalItems: o.totalItems,
  totalCents: o.totalCents,
  paidCents: o.paidCents,
  refundedCents: o.refundedCents,
  expiresAt: o.expiresAt,
  placedAt: o.placedAt,
  paidAt: o.paidAt,
  fulfilledAt: o.fulfilledAt,
  cancelledAt: o.cancelledAt,
  cancelReason: o.cancelReason,
});

/** Which orders a user can see (backend-spec §3). Everything else is 404. */
export function visibleOrdersWhere(user: AuthUser): Prisma.OrderWhereInput {
  if (user.role === 'ADMIN') return {};
  if (user.role === 'CUSTOMER') return { customerId: user.id };
  return { placedById: user.id };
}

export function canSeeOrder(user: AuthUser, o: { customerId: number; placedById: number }) {
  if (user.role === 'ADMIN') return true;
  if (user.role === 'CUSTOMER') return o.customerId === user.id;
  return o.placedById === user.id;
}

/** Lock the order row (FOR UPDATE) and load it. Throws 404 if missing or not visible. */
export async function lockOrder(tx: Tx, user: AuthUser | null, orderId: number): Promise<OrderWithItems> {
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!order || (user && !canSeeOrder(user, order))) throw notFound('Order');
  return order;
}

export const isOverdue = (o: { status: OrderStatus; expiresAt: Date | null }, now = new Date()) =>
  o.status === 'PENDING_PAYMENT' && o.expiresAt !== null && o.expiresAt <= now;

/** Give reserved stock back (ledger ORDER_RELEASE). Locks products in id order. */
export async function releaseStock(tx: Tx, order: OrderWithItems, actorId: number | null) {
  const lines = [...order.items].sort((a, b) => a.productId - b.productId);
  for (const line of lines) {
    const product = await tx.product.update({
      where: { id: line.productId },
      data: { stockQuantity: { increment: line.quantity } },
      select: { stockQuantity: true },
    });
    await tx.inventoryAdjustment.create({
      data: {
        productId: line.productId,
        delta: line.quantity,
        reason: 'ORDER_RELEASE',
        orderId: order.id,
        stockAfter: product.stockQuantity,
        createdById: actorId,
      },
    });
  }
}

/** Expire a locked order if its payment deadline has passed. Returns the fresh order. */
export async function expireIfDue(tx: Tx, order: OrderWithItems): Promise<OrderWithItems> {
  if (!isOverdue(order)) return order;
  await releaseStock(tx, order, null);
  return tx.order.update({
    where: { id: order.id },
    data: { status: 'EXPIRED', expiresAt: null },
    include: orderInclude,
  });
}

/**
 * Lazy expiry (D-26): expire the given overdue orders in their own short transactions,
 * so a later failing request can't roll the expiry back.
 */
export async function expireOrders(ids: number[]) {
  let expired = 0;
  for (const id of ids) {
    const done = await prisma.$transaction(async (tx) => {
      // SKIP LOCKED: if someone else holds the order, they will deal with it.
      // App clock, not the DB's now(): every deadline check must use the same clock.
      const now = new Date();
      const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT "id" FROM "Order" WHERE "id" = ${id} AND "status" = 'PENDING_PAYMENT' AND "expiresAt" <= ${now}
        FOR UPDATE SKIP LOCKED`;
      if (rows.length === 0) return false;
      const order = await tx.order.findUniqueOrThrow({ where: { id }, include: orderInclude });
      await expireIfDue(tx, order);
      return true;
    });
    if (done) expired++;
  }
  return expired;
}

export async function expireDueOrders(where: Prisma.OrderWhereInput = {}, limit = 100) {
  const due = await prisma.order.findMany({
    where: { AND: [where, { status: 'PENDING_PAYMENT', expiresAt: { lte: new Date() } }] },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: limit,
  });
  return expireOrders(due.map((o) => o.id));
}

/** Background sweeper body: expire everything overdue, in batches. */
export async function sweepExpiredOrders() {
  let total = 0;
  for (;;) {
    const n = await expireDueOrders({}, 100);
    total += n;
    if (n < 100) break;
  }
  if (total) logger.info({ expired: total }, 'Expired unpaid orders');
  return total;
}
