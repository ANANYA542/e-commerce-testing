import { Router } from 'express';
import { z } from 'zod';
import { currentUser } from '../../middleware/auth.js';
import { idParam, parse } from '../../lib/validation.js';
import { idempotent } from '../../lib/idempotency.js';
import { expireOrders } from '../orders/orders.core.js';
import { listPayments, payOrder } from './payments.service.js';
import { AppError } from '../../lib/errors.js';

const payBody = z
  .object({ method: z.literal('MOCK_CARD'), mockOutcome: z.enum(['SUCCEED', 'DECLINE']).optional() })
  .strict();

// Mounted at /orders/:orderId/payments (auth applied by parent).
export const paymentsRouter = Router({ mergeParams: true });
const orderIdOf = (params: unknown) => parse(idParam, (params as { orderId?: string }).orderId);

paymentsRouter.get('/', async (req, res) => {
  res.json(await listPayments(currentUser(req), orderIdOf(req.params)));
});

paymentsRouter.post('/', async (req, res) => {
  const user = currentUser(req);
  const orderId = orderIdOf(req.params);
  const body = parse(payBody, req.body);
  // Commit lazy expiry first so it survives the ORDER_EXPIRED error below (D-26).
  await expireOrders([orderId]);
  try {
    await idempotent(req, res, async (tx) => ({
      status: 201,
      body: await payOrder(tx, user, orderId, body, String(req.headers['idempotency-key'])),
    }));
  } catch (err) {
    // The deadline passed after the step above: the payment rolled back, so commit the
    // expiry now. The client must never see a pending order past its deadline.
    if (err instanceof AppError && err.code === 'ORDER_EXPIRED') await expireOrders([orderId]);
    throw err;
  }
});
