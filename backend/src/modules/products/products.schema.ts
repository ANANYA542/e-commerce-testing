import { z } from 'zod';
import { pagination, queryBool } from '../../lib/validation.js';

const sku = z.string().regex(/^[A-Z0-9-]{3,32}$/, 'SKU must be 3-32 chars of A-Z, 0-9 or -');
const name = z.string().trim().min(1).max(200);
const priceCents = z.number().int().min(0).max(100_000_000);

export const listProductsQuery = pagination
  .extend({
    q: z.string().trim().max(100).optional(),
    inStock: queryBool.optional(),
    minRating: z.coerce.number().int().min(1).max(5).optional(),
    sort: z.enum(['newest', 'price_asc', 'price_desc', 'rating']).default('newest'),
    includeInactive: queryBool.default('false'),
  })
  .strict();

export const createProductBody = z
  .object({
    sku,
    name,
    description: z.string().max(2000).optional(),
    priceCents,
    initialStock: z.number().int().min(0).max(100_000).default(0),
  })
  .strict();

export const updateProductBody = z
  .object({
    name: name.optional(),
    description: z.string().max(2000).nullable().optional(),
    priceCents: priceCents.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Provide at least one field to update' });
