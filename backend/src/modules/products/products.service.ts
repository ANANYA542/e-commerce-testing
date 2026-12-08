import type { Prisma, Product } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AppError, isUniqueViolation, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import { pageArgs, pageResult } from '../../lib/validation.js';
import type { createProductBody, listProductsQuery, updateProductBody } from './products.schema.js';

/** Public shape: ratingSum is internal (backend-spec §15). */
export const toProductDto = ({ ratingSum: _s, ...p }: Product) => p;
export const etagOf = (p: { version: number }) => `W/"${p.version}"`;

const sortOrders = {
  newest: [{ createdAt: 'desc' }, { id: 'desc' }],
  price_asc: [{ priceCents: 'asc' }, { id: 'asc' }],
  price_desc: [{ priceCents: 'desc' }, { id: 'asc' }],
  rating: [{ ratingAverage: { sort: 'desc', nulls: 'last' } }, { ratingCount: 'desc' }, { id: 'asc' }],
} satisfies Record<string, Prisma.ProductOrderByWithRelationInput[]>;

export async function listProducts(user: AuthUser | undefined, query: z.output<typeof listProductsQuery>) {
  const where: Prisma.ProductWhereInput = {};
  // Only admins can see inactive products (backend-spec §3).
  if (!(user?.role === 'ADMIN' && query.includeInactive)) where.isActive = true;
  if (query.inStock) where.stockQuantity = { gt: 0 };
  if (query.minRating !== undefined) where.ratingAverage = { gte: query.minRating };
  if (query.q) {
    where.OR = [
      { name: { contains: query.q, mode: 'insensitive' } },
      { sku: { contains: query.q.toUpperCase() } },
    ];
  }
  const [rows, total] = await prisma.$transaction([
    prisma.product.findMany({ where, orderBy: sortOrders[query.sort], ...pageArgs(query) }),
    prisma.product.count({ where }),
  ]);
  return pageResult(rows.map(toProductDto), total, query);
}

export async function getProduct(user: AuthUser | undefined, id: number) {
  const product = await prisma.product.findUnique({ where: { id } });
  if (!product || (!product.isActive && user?.role !== 'ADMIN')) throw notFound('Product');
  return product;
}

export async function createProduct(user: AuthUser, input: z.output<typeof createProductBody>) {
  const { initialStock, ...data } = input;
  try {
    return await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({ data: { ...data, stockQuantity: initialStock } });
      if (initialStock > 0) {
        await tx.inventoryAdjustment.create({
          data: { productId: product.id, delta: initialStock, reason: 'INITIAL', stockAfter: initialStock, createdById: user.id },
        });
      }
      return product;
    });
  } catch (err) {
    if (isUniqueViolation(err, 'sku')) throw new AppError('SKU_TAKEN', 'SKU already exists');
    throw err;
  }
}

/** If-Match parsing: accepts W/"7", "7" or 7. Returns null when absent. */
export function parseIfMatch(header: string | undefined): number | null | 'invalid' {
  if (header === undefined) return null;
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  return m ? Number(m[1]) : 'invalid';
}

/** Optimistic locking (D-33): a stale If-Match changes nothing and returns 412. */
export async function updateProduct(id: number, input: z.output<typeof updateProductBody>, ifMatch: number | null | 'invalid') {
  const current = await prisma.product.findUnique({ where: { id }, select: { version: true } });
  if (!current) throw notFound('Product');
  const precondition = () =>
    new AppError('PRECONDITION_FAILED', 'The product changed since you read it; reload and retry', [{ currentETag: etagOf(current) }]);
  if (ifMatch === 'invalid') throw precondition();

  const { count } = await prisma.product.updateMany({
    where: { id, ...(ifMatch !== null ? { version: ifMatch } : {}) },
    data: { ...input, version: { increment: 1 } },
  });
  if (count === 0) throw precondition();
  return prisma.product.findUniqueOrThrow({ where: { id } });
}
