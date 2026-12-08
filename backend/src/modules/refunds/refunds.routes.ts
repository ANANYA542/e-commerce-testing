import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireRole } from '../../middleware/auth.js';
import { idParam, parse } from '../../lib/validation.js';
import { idempotent } from '../../lib/idempotency.js';
import { lockOrder } from '../orders/orders.core.js';
import { issueRefund, listRefunds, toRefundDto } from './refunds.service.js';

const createRefundBody = z
  .object({ amountCents: z.number().int().min(1), reason: z.string().trim().min(1).max(500) })
  .strict();

// Mounted at /orders/:orderId/refunds (auth applied by parent).
export const refundsRouter = Router({ mergeParams: true });
const orderIdOf = (params: unknown) => parse(idParam, (params as { orderId?: string }).orderId);

refundsRouter.get('/', async (req, res) => {
  res.json(await listRefunds(currentUser(req), orderIdOf(req.params)));
});

refundsRouter.post('/', requireRole('ADMIN'), async (req, res) => {
  const user = currentUser(req);
  const orderId = orderIdOf(req.params);
  const body = parse(createRefundBody, req.body);
  await idempotent(req, res, async (tx) => {
    const order = await lockOrder(tx, user, orderId);
    const refund = await issueRefund(tx, order, { ...body, source: 'MANUAL', createdById: user.id });
    return { status: 201, body: toRefundDto(refund) };
  });
});
