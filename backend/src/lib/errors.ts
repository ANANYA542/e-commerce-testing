export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_CREDENTIALS'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'EMAIL_TAKEN'
  | 'SKU_TAKEN'
  | 'INSUFFICIENT_STOCK'
  | 'NEGATIVE_STOCK'
  | 'PRODUCT_INACTIVE'
  | 'CART_EMPTY'
  | 'SELF_MODIFICATION'
  | 'CUSTOMER_NOT_FOUND'
  | 'PRICE_CHANGED'
  | 'INVALID_ORDER_STATE'
  | 'ORDER_EXPIRED'
  | 'REFUND_EXCEEDS_PAID'
  | 'INVALID_RETURN_STATE'
  | 'RETURN_WINDOW_CLOSED'
  | 'RETURN_QUANTITY_EXCEEDED'
  | 'NOT_VERIFIED_BUYER'
  | 'ALREADY_REVIEWED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'PRECONDITION_FAILED'
  | 'RATE_LIMITED'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  INVALID_CREDENTIALS: 401,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  EMAIL_TAKEN: 409,
  SKU_TAKEN: 409,
  INSUFFICIENT_STOCK: 409,
  NEGATIVE_STOCK: 409,
  PRODUCT_INACTIVE: 422,
  CART_EMPTY: 422,
  SELF_MODIFICATION: 409,
  CUSTOMER_NOT_FOUND: 422,
  PRICE_CHANGED: 409,
  INVALID_ORDER_STATE: 409,
  ORDER_EXPIRED: 409,
  REFUND_EXCEEDS_PAID: 422,
  INVALID_RETURN_STATE: 409,
  RETURN_WINDOW_CLOSED: 422,
  RETURN_QUANTITY_EXCEEDED: 422,
  NOT_VERIFIED_BUYER: 403,
  ALREADY_REVIEWED: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_IN_PROGRESS: 409,
  PRECONDITION_FAILED: 412,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>[],
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export const forbidden = () => new AppError('FORBIDDEN', 'You do not have permission to do this');

export const invalidOrderState = (status: string) =>
  new AppError('INVALID_ORDER_STATE', `Not allowed while the order is ${status}`, [{ status }]);

export const invalidReturnState = (status: string) =>
  new AppError('INVALID_RETURN_STATE', `Not allowed while the return is ${status}`, [{ status }]);

export const notFound = (what = 'Resource') => new AppError('NOT_FOUND', `${what} not found`);

export interface ShortLine {
  productId: number;
  requested: number;
  available: number;
}

export const insufficientStock = (lines: ShortLine[]) =>
  new AppError(
    'INSUFFICIENT_STOCK',
    `Not enough stock for ${lines.length} product${lines.length === 1 ? '' : 's'}`,
    lines.map((l) => ({ ...l })),
  );

/** Prisma unique-constraint violation on the given field. */
export function isUniqueViolation(err: unknown, field?: string): boolean {
  if (typeof err !== 'object' || err === null || (err as { code?: string }).code !== 'P2002') return false;
  if (!field) return true;
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  return Array.isArray(target) ? target.includes(field) : String(target ?? '').includes(field);
}
