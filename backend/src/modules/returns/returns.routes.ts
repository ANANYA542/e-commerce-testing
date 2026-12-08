import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth, requireRole } from '../../middleware/auth.js';
import { idParam, pagination, parse } from '../../lib/validation.js';
import { idempotent } from '../../lib/idempotency.js';
import * as returns from './returns.service.js';

const createBody = z
  .object({
    items: z.array(z.object({ orderItemId: z.number().int().min(1), quantity: z.number().int().min(1) }).strict()).min(1).max(100),
    reason: z.enum(['DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'NO_LONGER_NEEDED', 'OTHER']),
    comment: z.string().max(1000).optional(),
  })
  .strict();
const listQuery = pagination.extend({ status: z.enum(['REQUESTED', 'APPROVED', 'REJECTED', 'CANCELLED', 'REFUNDED']).optional() }).strict();
const approveBody = z.object({ note: z.string().max(1000).optional() }).strict();
const rejectBody = z.object({ note: z.string().trim().min(1).max(1000) }).strict();
const receiveBody = z
  .object({ items: z.array(z.object({ orderItemId: z.number().int().min(1), restock: z.boolean() }).strict()).min(1) })
  .strict();

// POST /orders/:orderId/returns (auth applied by parent).
export const orderReturnsRouter = Router({ mergeParams: true });
orderReturnsRouter.post('/', async (req, res) => {
  const user = currentUser(req);
  const orderId = parse(idParam, (req.params as { orderId?: string }).orderId);
  const body = parse(createBody, req.body);
  await idempotent(req, res, async (tx) => ({ status: 201, body: await returns.requestReturn(tx, user, orderId, body) }));
});

// /returns
export const returnsRouter = Router();
returnsRouter.use(requireAuth);

returnsRouter.get('/', async (req, res) => {
  res.json(await returns.listReturns(currentUser(req), parse(listQuery, req.query)));
});

returnsRouter.get('/:returnId', async (req, res) => {
  res.json(await returns.getReturn(currentUser(req), parse(idParam, req.params.returnId)));
});

returnsRouter.post('/:returnId/cancel', async (req, res) => {
  res.json(await returns.cancelReturn(currentUser(req), parse(idParam, req.params.returnId)));
});

returnsRouter.post('/:returnId/approve', requireRole('ADMIN'), async (req, res) => {
  const { note } = parse(approveBody, req.body ?? {});
  res.json(await returns.decideReturn(currentUser(req), parse(idParam, req.params.returnId), 'APPROVED', note));
});

returnsRouter.post('/:returnId/reject', requireRole('ADMIN'), async (req, res) => {
  const { note } = parse(rejectBody, req.body);
  res.json(await returns.decideReturn(currentUser(req), parse(idParam, req.params.returnId), 'REJECTED', note));
});

returnsRouter.post('/:returnId/receive', requireRole('ADMIN'), async (req, res) => {
  const user = currentUser(req);
  const id = parse(idParam, req.params.returnId);
  const body = parse(receiveBody, req.body);
  await idempotent(req, res, async (tx) => ({ status: 200, body: await returns.receiveReturn(tx, user, id, body.items) }));
});
