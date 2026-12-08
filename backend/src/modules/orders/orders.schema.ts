import { z } from 'zod';
import { pagination } from '../../lib/validation.js';

export const placeOrderBody = z
  .object({
    customerId: z.number().int().min(1).optional(),
    expectedTotalCents: z.number().int().min(0).optional(),
  })
  .strict();

export const listOrdersQuery = pagination
  .extend({
    status: z.enum(['PENDING_PAYMENT', 'PAID', 'FULFILLED', 'CANCELLED', 'EXPIRED']).optional(),
    customerId: z.coerce.number().int().min(1).optional(),
  })
  .strict();

export const cancelOrderBody = z.object({ reason: z.string().max(500).optional() }).strict();
