import { Router } from 'express';
import { currentUser, requireAuth } from '../../middleware/auth.js';
import { idParam, parse } from '../../lib/validation.js';
import { idempotent } from '../../lib/idempotency.js';
import { cancelOrderBody, listOrdersQuery, placeOrderBody } from './orders.schema.js';
import * as orders from './orders.service.js';
import { paymentsRouter } from '../payments/payments.routes.js';
import { refundsRouter } from '../refunds/refunds.routes.js';
import { orderReturnsRouter } from '../returns/returns.routes.js';

export const ordersRouter = Router();
ordersRouter.use(requireAuth);

ordersRouter.get('/', async (req, res) => {
  res.json(await orders.listOrders(currentUser(req), parse(listOrdersQuery, req.query)));
});

ordersRouter.post('/', async (req, res) => {
  const user = currentUser(req);
  const body = parse(placeOrderBody, req.body ?? {});
  await idempotent(req, res, async (tx) => ({ status: 201, body: await orders.placeOrder(tx, user, body) }));
});

ordersRouter.get('/:orderId', async (req, res) => {
  res.json(await orders.getOrder(currentUser(req), parse(idParam, req.params.orderId)));
});

ordersRouter.post('/:orderId/cancel', async (req, res) => {
  const body = parse(cancelOrderBody, req.body ?? {});
  res.json(await orders.cancelOrder(currentUser(req), parse(idParam, req.params.orderId), body.reason));
});

ordersRouter.post('/:orderId/fulfil', async (req, res) => {
  res.json(await orders.fulfilOrder(currentUser(req), parse(idParam, req.params.orderId)));
});

ordersRouter.use('/:orderId/payments', paymentsRouter);
ordersRouter.use('/:orderId/refunds', refundsRouter);
ordersRouter.use('/:orderId/returns', orderReturnsRouter);
