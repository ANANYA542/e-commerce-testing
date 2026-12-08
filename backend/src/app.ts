import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { logger } from './lib/logger.js';
import { requestId } from './middleware/requestId.js';
import { globalLimiter } from './middleware/rateLimit.js';
import { errorHandler, notFoundRoute } from './middleware/errorHandler.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { productsRouter } from './modules/products/products.routes.js';
import { cartRouter } from './modules/cart/cart.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { returnsRouter } from './modules/returns/returns.routes.js';
import { reviewsRouter } from './modules/reviews/reviews.routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');

  app.use(requestId);
  app.use(pinoHttp({ logger, genReqId: (req) => (req as express.Request).id }));
  app.use(helmet());
  app.use(express.json({ limit: '100kb' }));

  const api = express.Router();
  api.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  api.use(globalLimiter);
  api.use('/auth', authRouter);
  api.use('/users', usersRouter);
  api.use('/products', productsRouter);
  api.use('/cart', cartRouter);
  api.use('/orders', ordersRouter);
  api.use('/returns', returnsRouter);
  api.use('/reviews', reviewsRouter);

  app.use('/api/v1', api);
  app.use(notFoundRoute);
  app.use(errorHandler);
  return app;
}
