// Unit tests for pure functions: no database, no HTTP.
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { signAccessToken, verifyAccessToken } from '../../src/lib/auth.js';
import { AppError, forbidden, insufficientStock, invalidOrderState, invalidReturnState, isUniqueViolation, notFound, type ErrorCode } from '../../src/lib/errors.js';
import { pageArgs, pageResult, pagination, parse, queryBool } from '../../src/lib/validation.js';
import { canSeeOrder, isOverdue, paymentStatus, returnedQuantity, visibleOrdersWhere } from '../../src/modules/orders/orders.core.js';
import { etagOf, parseIfMatch, toProductDto } from '../../src/modules/products/products.service.js';
import { refundable, toRefundDto } from '../../src/modules/refunds/refunds.service.js';
import { toUserDto } from '../../src/modules/users/users.service.js';
import { mockProvider, paymentProvider } from '../../src/lib/payments/provider.js';
import { isStaff } from '../../src/middleware/auth.js';

const SECRET = process.env.JWT_SECRET!;

describe('lib/auth: access tokens', () => {
  it('round-trips id and role', () => {
    expect(verifyAccessToken(signAccessToken({ id: 42, role: 'ADMIN' }))).toEqual({ id: 42, role: 'ADMIN' });
  });

  it.each([
    ['string payload', jwt.sign('just-a-string', SECRET)],
    ['sub 0', jwt.sign({ role: 'ADMIN' }, SECRET, { subject: '0' })],
    ['negative sub', jwt.sign({ role: 'ADMIN' }, SECRET, { subject: '-1' })],
    ['fractional sub', jwt.sign({ role: 'ADMIN' }, SECRET, { subject: '1.5' })],
    ['missing sub', jwt.sign({ role: 'ADMIN' }, SECRET)],
    ['missing role', jwt.sign({}, SECRET, { subject: '1' })],
    ['unknown role', jwt.sign({ role: 'ROOT' }, SECRET, { subject: '1' })],
    ['HS384', jwt.sign({ role: 'ADMIN' }, SECRET, { subject: '1', algorithm: 'HS384' })],
    ['expired', jwt.sign({ role: 'ADMIN' }, SECRET, { subject: '1', expiresIn: -1 })],
    ['tampered', `${signAccessToken({ id: 1, role: 'CUSTOMER' })}x`],
    ['empty', ''],
  ])('returns null for %s', (_label, token) => {
    expect(verifyAccessToken(token)).toBeNull();
  });
});

describe('lib/errors', () => {
  const expected: Record<ErrorCode, number> = {
    VALIDATION_ERROR: 400, INVALID_CREDENTIALS: 401, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
    EMAIL_TAKEN: 409, SKU_TAKEN: 409, INSUFFICIENT_STOCK: 409, NEGATIVE_STOCK: 409, PRODUCT_INACTIVE: 422,
    CART_EMPTY: 422, SELF_MODIFICATION: 409, CUSTOMER_NOT_FOUND: 422, PRICE_CHANGED: 409, INVALID_ORDER_STATE: 409,
    ORDER_EXPIRED: 409, REFUND_EXCEEDS_PAID: 422, INVALID_RETURN_STATE: 409, RETURN_WINDOW_CLOSED: 422,
    RETURN_QUANTITY_EXCEEDED: 422, NOT_VERIFIED_BUYER: 403, ALREADY_REVIEWED: 409, IDEMPOTENCY_KEY_REUSED: 422,
    IDEMPOTENCY_IN_PROGRESS: 409, PRECONDITION_FAILED: 412, RATE_LIMITED: 429, INTERNAL: 500,
  };
  it.each(Object.entries(expected))('%s maps to HTTP %i', (code, status) => {
    const err = new AppError(code as ErrorCode, 'm');
    expect(err.status).toBe(status);
    expect(err).toBeInstanceOf(Error);
  });

  it('helper constructors carry code, message and details', () => {
    expect(forbidden()).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(notFound()).toMatchObject({ code: 'NOT_FOUND', message: 'Resource not found' });
    expect(notFound('Order').message).toBe('Order not found');
    expect(invalidOrderState('PAID')).toMatchObject({ code: 'INVALID_ORDER_STATE', details: [{ status: 'PAID' }] });
    expect(invalidReturnState('REJECTED')).toMatchObject({ code: 'INVALID_RETURN_STATE', details: [{ status: 'REJECTED' }] });
  });

  it('insufficientStock: singular/plural message, details copied', () => {
    const line = { productId: 1, requested: 3, available: 1 };
    const one = insufficientStock([line]);
    expect(one.message).toBe('Not enough stock for 1 product');
    expect(one.details).toEqual([line]);
    expect(one.details![0]).not.toBe(line);
    expect(insufficientStock([line, { ...line, productId: 2 }]).message).toBe('Not enough stock for 2 products');
  });

  it.each([
    [null, undefined, false],
    ['P2002', undefined, false],
    [{ code: 'P2025' }, undefined, false],
    [{ code: 'P2002' }, undefined, true],
    [{ code: 'P2002', meta: { target: ['email'] } }, 'email', true],
    [{ code: 'P2002', meta: { target: ['sku'] } }, 'email', false],
    [{ code: 'P2002', meta: { target: 'User_email_key' } }, 'email', true],
    [{ code: 'P2002', meta: {} }, 'email', false],
    [{ code: 'P2002' }, 'email', false],
  ])('isUniqueViolation(%j, %s) is %s', (err, field, result) => {
    expect(isUniqueViolation(err, field)).toBe(result);
  });
});

describe('lib/validation', () => {
  it('parse treats null/undefined input as {} and reports (root) for object-level issues', () => {
    const schema = z.object({ a: z.number().default(1) }).strict();
    expect(parse(schema, undefined)).toEqual({ a: 1 });
    expect(parse(schema, null)).toEqual({ a: 1 });
    try {
      parse(schema, { b: 1 });
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: 'VALIDATION_ERROR', details: [{ field: '(root)', issue: expect.any(String) }] });
    }
  });

  it('parse joins nested paths', () => {
    const schema = z.object({ items: z.array(z.object({ q: z.number() })) });
    try {
      parse(schema, { items: [{ q: 1 }, { q: 'x' }] });
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).details).toEqual([{ field: 'items.1.q', issue: expect.any(String) }]);
    }
  });

  it('queryBool accepts only "true" and "false"', () => {
    expect(queryBool.parse('true')).toBe(true);
    expect(queryBool.parse('false')).toBe(false);
    for (const v of ['1', 'TRUE', 'yes', '']) expect(queryBool.safeParse(v).success).toBe(false);
  });

  it('pagination defaults, coercion and the page maths', () => {
    expect(pagination.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(pagination.parse({ page: '3', pageSize: '10' })).toEqual({ page: 3, pageSize: 10 });
    expect(pageArgs({ page: 3, pageSize: 10 })).toEqual({ skip: 20, take: 10 });
    expect(pageResult(['a'], 21, { page: 3, pageSize: 10 })).toEqual({ data: ['a'], meta: { page: 3, pageSize: 10, total: 21 } });
  });
});

describe('orders.core: money and deadline rules', () => {
  it.each([
    [0, 0, 'UNPAID'],
    [1000, 0, 'PAID'],
    [1000, 1, 'PARTIALLY_REFUNDED'],
    [1000, 999, 'PARTIALLY_REFUNDED'],
    [1000, 1000, 'REFUNDED'],
  ])('paymentStatus(paid %i, refunded %i) = %s', (paidCents, refundedCents, status) => {
    expect(paymentStatus({ paidCents, refundedCents })).toBe(status);
  });

  it('isOverdue: only PENDING_PAYMENT with a deadline at or before now', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const at = (ms: number) => new Date(now.getTime() + ms);
    expect(isOverdue({ status: 'PENDING_PAYMENT', expiresAt: at(-1) }, now)).toBe(true);
    expect(isOverdue({ status: 'PENDING_PAYMENT', expiresAt: at(0) }, now)).toBe(true);
    expect(isOverdue({ status: 'PENDING_PAYMENT', expiresAt: at(1) }, now)).toBe(false);
    expect(isOverdue({ status: 'PENDING_PAYMENT', expiresAt: null }, now)).toBe(false);
    expect(isOverdue({ status: 'PAID', expiresAt: at(-1) }, now)).toBe(false);
    expect(isOverdue({ status: 'PENDING_PAYMENT', expiresAt: new Date(Date.now() - 1) })).toBe(true); // default clock
  });

  it('order visibility per role', () => {
    const o = { customerId: 1, placedById: 2 };
    expect(canSeeOrder({ id: 9, role: 'ADMIN' }, o)).toBe(true);
    expect(canSeeOrder({ id: 1, role: 'CUSTOMER' }, o)).toBe(true);
    expect(canSeeOrder({ id: 2, role: 'CUSTOMER' }, o)).toBe(false);
    expect(canSeeOrder({ id: 2, role: 'OPERATOR' }, o)).toBe(true);
    expect(canSeeOrder({ id: 1, role: 'OPERATOR' }, o)).toBe(false);
    expect(visibleOrdersWhere({ id: 9, role: 'ADMIN' })).toEqual({});
    expect(visibleOrdersWhere({ id: 1, role: 'CUSTOMER' })).toEqual({ customerId: 1 });
    expect(visibleOrdersWhere({ id: 2, role: 'OPERATOR' })).toEqual({ placedById: 2 });
  });

  it('returnedQuantity sums active return lines; refundable is paid minus refunded', () => {
    const item = { returnItems: [{ quantity: 2 }, { quantity: 1 }] } as Parameters<typeof returnedQuantity>[0];
    expect(returnedQuantity(item)).toBe(3);
    expect(returnedQuantity({ returnItems: [] } as unknown as Parameters<typeof returnedQuantity>[0])).toBe(0);
    expect(refundable({ paidCents: 1000, refundedCents: 300 })).toBe(700);
  });
});

describe('products: ETag / If-Match', () => {
  it.each([
    [undefined, null],
    ['W/"7"', 7],
    ['"7"', 7],
    ['7', 7],
    ['  W/"12"  ', 12],
    ['W/7', 7],
    ['*', 'invalid'],
    ['W/"abc"', 'invalid'],
    ['"7", "8"', 'invalid'],
    ['', 'invalid'],
  ])('parseIfMatch(%j) = %j', (header, result) => {
    expect(parseIfMatch(header)).toBe(result);
  });

  it('etagOf is weak and quoted', () => {
    expect(etagOf({ version: 3 })).toBe('W/"3"');
  });
});

describe('DTOs never leak internal fields', () => {
  it('user DTO drops passwordHash', () => {
    const dto = toUserDto({ id: 1, email: 'a@b.co', name: 'A', role: 'CUSTOMER', isActive: true, createdAt: new Date(0), passwordHash: 'secret', updatedAt: new Date(0) } as never);
    expect(dto).not.toHaveProperty('passwordHash');
    expect(Object.keys(dto).sort()).toEqual(['createdAt', 'email', 'id', 'isActive', 'name', 'role']);
  });

  it('product DTO drops ratingSum', () => {
    expect(toProductDto({ id: 1, ratingSum: 9, version: 1 } as never)).toEqual({ id: 1, version: 1 });
  });

  it('refund DTO drops paymentId and providerRef and renames createdById', () => {
    const dto = toRefundDto({ id: 1, paymentId: 5, providerRef: 'mock_re_x', createdById: 3, amountCents: 10 } as never);
    expect(dto).toEqual({ id: 1, amountCents: 10, createdBy: 3 });
  });
});

describe('mock payment provider (D-24)', () => {
  it('charges succeed by default and decline on request; refunds always succeed', async () => {
    const base = { orderId: 1, amountCents: 100, method: 'MOCK_CARD' as const, idempotencyKey: 'k' };
    const ok = await mockProvider.charge(base);
    expect(ok).toEqual({ status: 'SUCCEEDED', providerRef: expect.stringMatching(/^mock_ch_[0-9a-f]{16}$/), failureCode: null });
    expect(await mockProvider.charge({ ...base, mockOutcome: 'DECLINE' })).toMatchObject({ status: 'FAILED', failureCode: 'CARD_DECLINED' });
    expect(await mockProvider.refund(null, 50)).toEqual({ status: 'SUCCEEDED', providerRef: expect.stringMatching(/^mock_re_/) });
    expect(paymentProvider()).toBe(mockProvider);
  });
});

describe('isStaff', () => {
  it.each([
    [{ id: 1, role: 'ADMIN' as const }, true],
    [{ id: 1, role: 'OPERATOR' as const }, true],
    [{ id: 1, role: 'CUSTOMER' as const }, false],
    [undefined, false],
  ])('isStaff(%j) = %s', (user, result) => {
    expect(isStaff(user)).toBe(result);
  });
});
