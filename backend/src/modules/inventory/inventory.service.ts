import type { InventoryAdjustment } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import type { Tx } from '../../lib/idempotency.js';
import { pageArgs, pageResult, type Pagination } from '../../lib/validation.js';
import { toProductDto } from '../products/products.service.js';

export const toAdjustmentDto = ({ createdById, ...a }: InventoryAdjustment) => ({ ...a, createdBy: createdById });

export async function listAdjustments(productId: number, p: Pagination) {
  const exists = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
  if (!exists) throw notFound('Product');
  const where = { productId };
  const [rows, total] = await prisma.$transaction([
    prisma.inventoryAdjustment.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(p) }),
    prisma.inventoryAdjustment.count({ where }),
  ]);
  return pageResult(rows.map(toAdjustmentDto), total, p);
}

/** Manual stock change; runs inside the idempotency transaction (backend-spec §5.1). */
export async function adjustStock(
  tx: Tx,
  user: AuthUser,
  productId: number,
  input: { delta: number; reason: 'RESTOCK' | 'CORRECTION' | 'DAMAGE'; note?: string },
) {
  // Conditional atomic update: only succeeds if stock stays >= 0. Takes a row lock.
  const { count } = await tx.product.updateMany({
    where: { id: productId, stockQuantity: { gte: Math.max(0, -input.delta) } },
    data: { stockQuantity: { increment: input.delta } },
  });
  const product = await tx.product.findUnique({ where: { id: productId } });
  if (!product) throw notFound('Product');
  if (count === 0) {
    throw new AppError('NEGATIVE_STOCK', `Adjustment would make stock negative (current stock ${product.stockQuantity})`, [
      { productId, delta: input.delta, available: product.stockQuantity },
    ]);
  }
  await tx.inventoryAdjustment.create({
    data: {
      productId,
      delta: input.delta,
      reason: input.reason,
      note: input.note ?? null,
      stockAfter: product.stockQuantity,
      createdById: user.id,
    },
  });
  return toProductDto(product);
}
