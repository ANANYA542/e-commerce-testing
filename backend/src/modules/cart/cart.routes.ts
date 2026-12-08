import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth } from '../../middleware/auth.js';
import { idParam, parse } from '../../lib/validation.js';
import * as cart from './cart.service.js';

const quantity = z.number().int().min(1).max(cart.MAX_LINE_QTY);
const addBody = z.object({ productId: z.number().int().min(1), quantity }).strict();
const updateBody = z.object({ quantity }).strict();

export const cartRouter = Router();
cartRouter.use(requireAuth);

cartRouter.get('/', async (req, res) => {
  res.json(await cart.getCart(currentUser(req).id));
});

cartRouter.delete('/', async (req, res) => {
  await cart.clearCart(currentUser(req).id);
  res.status(204).end();
});

cartRouter.post('/items', async (req, res) => {
  const body = parse(addBody, req.body);
  res.json(await cart.addItem(currentUser(req).id, body.productId, body.quantity));
});

cartRouter.patch('/items/:productId', async (req, res) => {
  const productId = parse(idParam, req.params.productId);
  res.json(await cart.updateItem(currentUser(req).id, productId, parse(updateBody, req.body).quantity));
});

cartRouter.delete('/items/:productId', async (req, res) => {
  res.json(await cart.removeItem(currentUser(req).id, parse(idParam, req.params.productId)));
});
