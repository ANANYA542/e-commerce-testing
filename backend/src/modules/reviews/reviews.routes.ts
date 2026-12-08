import { Router } from 'express';
import { z } from 'zod';
import { currentUser, optionalAuth, requireAuth, requireRole } from '../../middleware/auth.js';
import { idParam, pagination, parse } from '../../lib/validation.js';
import * as reviews from './reviews.service.js';

const rating = z.number().int().min(1).max(5);
const createBody = z.object({ rating, title: z.string().max(120).optional(), body: z.string().max(5000).optional() }).strict();
const updateBody = z
  .object({ rating: rating.optional(), title: z.string().max(120).nullable().optional(), body: z.string().max(5000).nullable().optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Provide at least one field to update' });
const productReviewsQuery = pagination.extend({ sort: z.enum(['newest', 'rating_desc', 'rating_asc']).default('newest') }).strict();
const allReviewsQuery = pagination
  .extend({ status: z.enum(['PUBLISHED', 'HIDDEN']).optional(), productId: z.coerce.number().int().min(1).optional() })
  .strict();
const moderateBody = z.object({ status: z.enum(['PUBLISHED', 'HIDDEN']), note: z.string().max(500).optional() }).strict();

// /products/:productId/reviews
export const productReviewsRouter = Router({ mergeParams: true });
const productIdOf = (params: unknown) => parse(idParam, (params as { productId?: string }).productId);

productReviewsRouter.get('/', optionalAuth, async (req, res) => {
  res.json(await reviews.listProductReviews(req.user, productIdOf(req.params), parse(productReviewsQuery, req.query)));
});

productReviewsRouter.post('/', requireAuth, async (req, res) => {
  res.status(201).json(await reviews.createReview(currentUser(req), productIdOf(req.params), parse(createBody, req.body)));
});

// /reviews
export const reviewsRouter = Router();
reviewsRouter.use(requireAuth);

reviewsRouter.get('/', requireRole('ADMIN'), async (req, res) => {
  res.json(await reviews.listAllReviews(parse(allReviewsQuery, req.query)));
});

reviewsRouter.patch('/:reviewId', async (req, res) => {
  res.json(await reviews.updateReview(currentUser(req), parse(idParam, req.params.reviewId), parse(updateBody, req.body)));
});

reviewsRouter.delete('/:reviewId', async (req, res) => {
  await reviews.deleteReview(currentUser(req), parse(idParam, req.params.reviewId));
  res.status(204).end();
});

reviewsRouter.post('/:reviewId/moderation', requireRole('ADMIN'), async (req, res) => {
  const body = parse(moderateBody, req.body);
  res.json(await reviews.moderateReview(parse(idParam, req.params.reviewId), body.status));
});
