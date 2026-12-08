import { z } from 'zod';
import { pagination } from '../../lib/validation.js';

export const email = z.string().trim().toLowerCase().email().max(254);
export const password = z.string().min(8).max(128);
export const name = z.string().trim().min(1).max(100);
const role = z.enum(['CUSTOMER', 'OPERATOR', 'ADMIN']);

export const createUserBody = z.object({ email, name, password, role }).strict();

export const updateUserBody = z
  .object({ name: name.optional(), role: role.optional(), isActive: z.boolean().optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Provide at least one field to update' });

export const listUsersQuery = pagination.extend({ role: role.optional(), q: z.string().trim().max(100).optional() }).strict();
