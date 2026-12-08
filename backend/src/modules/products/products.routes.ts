import { Router, type Response } from 'express';
import type { Product } from '@prisma/client';
import { currentUser, optionalAuth, requireAuth, requireRole } from '../../middleware/auth.js';
import { idParam, parse } from '../../lib/validation.js';
import { createProductBody, listProductsQuery, updateProductBody } from './products.schema.js';
import * as products from './products.service.js';
import { inventoryRouter } from '../inventory/inventory.routes.js';
import { productReviewsRouter } from '../reviews/reviews.routes.js';

export const productsRouter = Router();

const sendProduct = (res: Response, status: number, p: Product) =>
  res.status(status).setHeader('ETag', products.etagOf(p)).json(products.toProductDto(p));

// Public catalog (guests welcome).
productsRouter.get('/', optionalAuth, async (req, res) => {
  res.json(await products.listProducts(req.user, parse(listProductsQuery, req.query)));
});

productsRouter.get('/:productId', optionalAuth, async (req, res) => {
  sendProduct(res, 200, await products.getProduct(req.user, parse(idParam, req.params.productId)));
});

productsRouter.post('/', requireAuth, requireRole('ADMIN'), async (req, res) => {
  sendProduct(res, 201, await products.createProduct(currentUser(req), parse(createProductBody, req.body)));
});

productsRouter.patch('/:productId', requireAuth, requireRole('ADMIN'), async (req, res) => {
  const id = parse(idParam, req.params.productId);
  const body = parse(updateProductBody, req.body);
  sendProduct(res, 200, await products.updateProduct(id, body, products.parseIfMatch(req.header('if-match'))));
});

productsRouter.use('/:productId/inventory-adjustments', requireAuth, inventoryRouter);
productsRouter.use('/:productId/reviews', productReviewsRouter);
