import { z, type ZodTypeAny } from 'zod';
import { AppError } from './errors.js';

/** Parse input with a Zod schema or throw VALIDATION_ERROR with {field, issue} details. */
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  throw new AppError(
    'VALIDATION_ERROR',
    'Request validation failed',
    result.error.issues.map((i) => ({
      field: i.path.length ? i.path.join('.') : '(root)',
      issue: i.message,
    })),
  );
}

export const idParam = z.coerce.number().int().min(1);

/** Query-string boolean: only "true"/"false" are accepted. */
export const queryBool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type Pagination = z.infer<typeof pagination>;

export const pageArgs = ({ page, pageSize }: Pagination) => ({ skip: (page - 1) * pageSize, take: pageSize });

export const pageResult = <T>(data: T[], total: number, { page, pageSize }: Pagination) => ({
  data,
  meta: { page, pageSize, total },
});
