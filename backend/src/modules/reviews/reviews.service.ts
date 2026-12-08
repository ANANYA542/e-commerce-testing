import { Prisma, type ReviewStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError, forbidden, isUniqueViolation, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import type { Tx } from '../../lib/idempotency.js';
import { pageArgs, pageResult, type Pagination } from '../../lib/validation.js';

const reviewInclude = { customer: { select: { name: true } } } satisfies Prisma.ReviewInclude;
type ReviewWithAuthor = Prisma.ReviewGetPayload<{ include: typeof reviewInclude }>;

const toReviewDto = ({ customer, ...r }: ReviewWithAuthor) => ({
  id: r.id,
  productId: r.productId,
  customerId: r.customerId,
  authorName: customer.name,
  rating: r.rating,
  title: r.title,
  body: r.body,
  status: r.status,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

/**
 * Keep Product.ratingSum/ratingCount/ratingAverage in step with PUBLISHED reviews, in the
 * same transaction as the review change (D-32). Pass the rating to remove and/or add.
 */
async function applyRating(tx: Tx, productId: number, change: { remove?: number; add?: number }) {
  const sumDelta = (change.add ?? 0) - (change.remove ?? 0);
  const countDelta = (change.add !== undefined ? 1 : 0) - (change.remove !== undefined ? 1 : 0);
  if (sumDelta === 0 && countDelta === 0) return;
  const p = await tx.product.update({
    where: { id: productId },
    data: { ratingSum: { increment: sumDelta }, ratingCount: { increment: countDelta } },
    select: { ratingSum: true, ratingCount: true },
  });
  const ratingAverage = p.ratingCount > 0 ? Math.round((p.ratingSum / p.ratingCount) * 10) / 10 : null;
  await tx.product.update({ where: { id: productId }, data: { ratingAverage } });
}

const sortOrders = {
  newest: [{ createdAt: 'desc' }, { id: 'desc' }],
  rating_desc: [{ rating: 'desc' }, { id: 'desc' }],
  rating_asc: [{ rating: 'asc' }, { id: 'desc' }],
} satisfies Record<string, Prisma.ReviewOrderByWithRelationInput[]>;

export async function listProductReviews(user: AuthUser | undefined, productId: number, query: Pagination & { sort: keyof typeof sortOrders }) {
  const product = await prisma.product.findUnique({ where: { id: productId }, select: { isActive: true } });
  if (!product || (!product.isActive && user?.role !== 'ADMIN')) throw notFound('Product');
  const where = { productId, status: 'PUBLISHED' as const };
  const [rows, total] = await prisma.$transaction([
    prisma.review.findMany({ where, include: reviewInclude, orderBy: sortOrders[query.sort], ...pageArgs(query) }),
    prisma.review.count({ where }),
  ]);
  return pageResult(rows.map(toReviewDto), total, query);
}

export async function createReview(user: AuthUser, productId: number, body: { rating: number; title?: string; body?: string }) {
  if (user.role !== 'CUSTOMER') throw forbidden();
  const product = await prisma.product.findUnique({ where: { id: productId }, select: { isActive: true } });
  if (!product || !product.isActive) throw notFound('Product');

  const bought = await prisma.order.findFirst({
    where: { customerId: user.id, status: 'FULFILLED', items: { some: { productId } } },
    select: { id: true },
  });
  if (!bought) throw new AppError('NOT_VERIFIED_BUYER', 'Only customers who received this product can review it');

  try {
    return await prisma.$transaction(async (tx) => {
      const review = await tx.review.create({
        data: { productId, customerId: user.id, rating: body.rating, title: body.title ?? null, body: body.body ?? null },
        include: reviewInclude,
      });
      await applyRating(tx, productId, { add: body.rating });
      return toReviewDto(review);
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError('ALREADY_REVIEWED', 'You already reviewed this product');
    throw err;
  }
}

async function lockReview(tx: Tx, id: number) {
  await tx.$queryRaw`SELECT "id" FROM "Review" WHERE "id" = ${id} FOR UPDATE`;
  return tx.review.findUnique({ where: { id }, include: reviewInclude });
}

export async function updateReview(
  user: AuthUser,
  id: number,
  body: { rating?: number; title?: string | null; body?: string | null },
) {
  return prisma.$transaction(async (tx) => {
    const r = await lockReview(tx, id);
    if (!r || r.customerId !== user.id) throw notFound('Review');
    const updated = await tx.review.update({ where: { id }, data: body, include: reviewInclude });
    if (r.status === 'PUBLISHED' && body.rating !== undefined && body.rating !== r.rating) {
      await applyRating(tx, r.productId, { remove: r.rating, add: body.rating });
    }
    return toReviewDto(updated);
  });
}

export async function deleteReview(user: AuthUser, id: number) {
  await prisma.$transaction(async (tx) => {
    const r = await lockReview(tx, id);
    if (!r || (r.customerId !== user.id && user.role !== 'ADMIN')) throw notFound('Review');
    await tx.review.delete({ where: { id } });
    if (r.status === 'PUBLISHED') await applyRating(tx, r.productId, { remove: r.rating });
  });
}

export async function moderateReview(id: number, status: ReviewStatus) {
  return prisma.$transaction(async (tx) => {
    const r = await lockReview(tx, id);
    if (!r) throw notFound('Review');
    if (r.status === status) return toReviewDto(r);
    const updated = await tx.review.update({ where: { id }, data: { status }, include: reviewInclude });
    await applyRating(tx, r.productId, status === 'HIDDEN' ? { remove: r.rating } : { add: r.rating });
    return toReviewDto(updated);
  });
}

export async function listAllReviews(query: Pagination & { status?: ReviewStatus; productId?: number }) {
  const where: Prisma.ReviewWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.productId) where.productId = query.productId;
  const [rows, total] = await prisma.$transaction([
    prisma.review.findMany({ where, include: reviewInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(query) }),
    prisma.review.count({ where }),
  ]);
  return pageResult(rows.map(toReviewDto), total, query);
}
