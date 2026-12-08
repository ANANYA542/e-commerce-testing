import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireRole } from '../../middleware/auth.js';
import { idParam, pagination, parse } from '../../lib/validation.js';
import { idempotent } from '../../lib/idempotency.js';
import * as inventory from './inventory.service.js';

const adjustBody = z
  .object({
    delta: z.number().int().min(-100_000).max(100_000).refine((d) => d !== 0, 'delta must not be 0'),
    // ORDER is system-only (D-11), so clients can't send it.
    reason: z.enum(['RESTOCK', 'CORRECTION', 'DAMAGE']),
    note: z.string().max(500).optional(),
  })
  .strict();

// Mounted at /products/:productId/inventory-adjustments (auth applied by parent).
export const inventoryRouter = Router({ mergeParams: true });
inventoryRouter.use(requireRole('ADMIN'));

inventoryRouter.get('/', async (req, res) => {
  const productId = parse(idParam, (req.params as { productId?: string }).productId);
  res.json(await inventory.listAdjustments(productId, parse(pagination, req.query)));
});

inventoryRouter.post('/', async (req, res) => {
  const user = currentUser(req);
  const productId = parse(idParam, (req.params as { productId?: string }).productId);
  const body = parse(adjustBody, req.body);
  await idempotent(req, res, async (tx) => ({ status: 201, body: await inventory.adjustStock(tx, user, productId, body) }));
});
