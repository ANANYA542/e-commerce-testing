import type { Payment } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError, invalidOrderState, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import type { Tx } from '../../lib/idempotency.js';
import { paymentProvider, type MockOutcome } from '../../lib/payments/provider.js';
import { canSeeOrder, isOverdue, lockOrder } from '../orders/orders.core.js';

export const toPaymentDto = ({ createdById, ...p }: Payment) => ({ ...p, createdBy: createdById });

/**
 * One payment attempt for the full order total (backend-spec §8). Runs inside the
 * idempotency transaction with the order row locked, so it can't race expiry or cancel.
 */
export async function payOrder(
  tx: Tx,
  user: AuthUser,
  orderId: number,
  body: { method: 'MOCK_CARD'; mockOutcome?: MockOutcome },
  idempotencyKey: string,
) {
  const provider = paymentProvider();
  if (body.mockOutcome !== undefined && !provider.isMock) {
    throw new AppError('VALIDATION_ERROR', 'Request validation failed', [
      { field: 'mockOutcome', issue: 'Only accepted with the mock payment provider' },
    ]);
  }

  const order = await lockOrder(tx, user, orderId);
  // Expired (or overdue but not yet swept): never charge. The expiry itself is
  // committed by the lazy-expiry step the route runs before this transaction.
  if (order.status === 'EXPIRED' || isOverdue(order)) {
    throw new AppError('ORDER_EXPIRED', 'The payment deadline for this order has passed');
  }
  if (order.status !== 'PENDING_PAYMENT') throw invalidOrderState(order.status);

  const result = await provider.charge({
    orderId,
    amountCents: order.totalCents,
    method: body.method,
    idempotencyKey,
    mockOutcome: body.mockOutcome,
  });
  const payment = await tx.payment.create({
    data: {
      orderId,
      provider: provider.name,
      providerRef: result.providerRef,
      method: body.method,
      amountCents: order.totalCents,
      status: result.status,
      failureCode: result.failureCode,
      createdById: user.id,
    },
  });
  if (result.status === 'SUCCEEDED') {
    await tx.order.update({
      where: { id: orderId },
      data: { status: 'PAID', paidCents: order.totalCents, paidAt: new Date(), expiresAt: null },
    });
  }
  return toPaymentDto(payment);
}

export async function listPayments(user: AuthUser, orderId: number) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { customerId: true, placedById: true } });
  if (!order || !canSeeOrder(user, order)) throw notFound('Order');
  const rows = await prisma.payment.findMany({ where: { orderId }, orderBy: { id: 'asc' } });
  return { data: rows.map(toPaymentDto) };
}
