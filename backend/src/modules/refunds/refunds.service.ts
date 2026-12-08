import type { Refund, RefundSource } from '@prisma/client';
import { AppError, invalidOrderState } from '../../lib/errors.js';
import type { Tx } from '../../lib/idempotency.js';
import { paymentProvider } from '../../lib/payments/provider.js';
import type { OrderWithItems } from '../orders/orders.core.js';
import { prisma } from '../../lib/prisma.js';
import type { AuthUser } from '../../lib/auth.js';
import { notFound } from '../../lib/errors.js';
import { canSeeOrder } from '../orders/orders.core.js';

export const toRefundDto = ({ createdById, paymentId: _p, providerRef: _r, ...r }: Refund) => ({ ...r, createdBy: createdById });

export const refundable = (o: { paidCents: number; refundedCents: number }) => o.paidCents - o.refundedCents;

/**
 * Issue a refund against a LOCKED order (backend-spec §9). Enforces Σ refunds ≤ paidCents.
 * Never touches stock.
 */
export async function issueRefund(
  tx: Tx,
  order: OrderWithItems,
  args: { amountCents: number; source: RefundSource; reason: string; createdById: number | null; returnId?: number },
) {
  if (order.paidCents === 0) throw invalidOrderState(order.status);
  const available = refundable(order);
  if (args.amountCents > available) {
    throw new AppError('REFUND_EXCEEDS_PAID', `At most ${available} cents can still be refunded`, [
      { requestedCents: args.amountCents, refundableCents: available },
    ]);
  }
  const payment = await tx.payment.findFirst({ where: { orderId: order.id, status: 'SUCCEEDED' }, orderBy: { id: 'desc' } });
  const result = await paymentProvider().refund(payment?.providerRef ?? null, args.amountCents);
  const refund = await tx.refund.create({
    data: {
      orderId: order.id,
      returnId: args.returnId ?? null,
      paymentId: payment?.id ?? null,
      amountCents: args.amountCents,
      reason: args.reason,
      source: args.source,
      status: result.status,
      providerRef: result.providerRef,
      createdById: args.createdById,
    },
  });
  await tx.order.update({ where: { id: order.id }, data: { refundedCents: { increment: args.amountCents } } });
  return refund;
}

export async function listRefunds(user: AuthUser, orderId: number) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { customerId: true, placedById: true } });
  if (!order || !canSeeOrder(user, order)) throw notFound('Order');
  const rows = await prisma.refund.findMany({ where: { orderId }, orderBy: { id: 'asc' } });
  return { data: rows.map(toRefundDto) };
}
