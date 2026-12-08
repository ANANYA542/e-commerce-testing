// Unit tests for middleware and config branches that HTTP tests can't reach.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { currentUser, requireRole } from '../../src/middleware/auth.js';
import { errorHandler, notFoundRoute } from '../../src/middleware/errorHandler.js';
import { AppError } from '../../src/lib/errors.js';
import { logger } from '../../src/lib/logger.js';

function makeRes() {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const req = (extra: object = {}) => ({ id: 'req_test', ...extra }) as unknown as Request;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('middleware/auth', () => {
  it('requireRole without an authenticated user is FORBIDDEN (route mounted without requireAuth)', () => {
    const next = vi.fn();
    requireRole('ADMIN')(req(), {} as Response, next as NextFunction);
    expect(next.mock.calls[0]![0]).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('requireRole passes matching roles and rejects others', () => {
    const next = vi.fn();
    requireRole('ADMIN', 'OPERATOR')(req({ user: { id: 1, role: 'OPERATOR' } }), {} as Response, next as NextFunction);
    expect(next).toHaveBeenCalledWith();
    next.mockClear();
    requireRole('ADMIN')(req({ user: { id: 1, role: 'CUSTOMER' } }), {} as Response, next as NextFunction);
    expect(next.mock.calls[0]![0]).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('currentUser throws UNAUTHENTICATED when no user is attached', () => {
    expect(() => currentUser(req())).toThrow(expect.objectContaining({ code: 'UNAUTHENTICATED' }));
    expect(currentUser(req({ user: { id: 3, role: 'ADMIN' } }))).toEqual({ id: 3, role: 'ADMIN' });
  });
});

describe('middleware/errorHandler', () => {
  it('AppError → its status and envelope, with details only when present', () => {
    const res = makeRes();
    errorHandler(new AppError('NOT_FOUND', 'Order not found'), req(), res as unknown as Response, vi.fn());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: { code: 'NOT_FOUND', message: 'Order not found', requestId: 'req_test' } });

    const res2 = makeRes();
    errorHandler(new AppError('PRICE_CHANGED', 'x', [{ a: 1 }]), req(), res2 as unknown as Response, vi.fn());
    expect(res2.json.mock.calls[0]![0].error.details).toEqual([{ a: 1 }]);
  });

  it.each([
    ['entity.parse.failed', 'Malformed JSON body'],
    ['encoding.unsupported', 'Malformed JSON body'],
    ['charset.unsupported', 'Malformed JSON body'],
    ['entity.too.large', 'Request body too large'],
  ])('body-parser error %s → 400 VALIDATION_ERROR "%s"', (type, message) => {
    const res = makeRes();
    errorHandler(Object.assign(new Error('x'), { type }), req(), res as unknown as Response, vi.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0]![0].error).toMatchObject({ code: 'VALIDATION_ERROR', message });
  });

  it.each([
    ['a plain Error', new Error('db password is hunter2')],
    ['an object with an unknown type', { type: 'something.else' }],
    ['a string', 'oops'],
    ['null', null],
  ])('%s → 500 INTERNAL, logged, without leaking the message', (_label, err) => {
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const res = makeRes();
    errorHandler(err, req(), res as unknown as Response, vi.fn());
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: { code: 'INTERNAL', message: 'Something went wrong', requestId: 'req_test' } });
    expect(spy).toHaveBeenCalledWith({ err, requestId: 'req_test' }, 'Unhandled error');
  });

  it('notFoundRoute forwards NOT_FOUND', () => {
    const next = vi.fn();
    notFoundRoute(req(), {} as Response, next);
    expect(next.mock.calls[0]![0]).toMatchObject({ code: 'NOT_FOUND', message: 'Route not found' });
  });
});

describe('config/env', () => {
  it('fails fast at boot with a readable message when the environment is invalid', async () => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', 'too-short');
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(import('../../src/config/env.js')).rejects.toThrow('exit 1');
    expect(exit).toHaveBeenCalledWith(1);
    expect(errorLog).toHaveBeenCalledWith('Invalid environment configuration:', expect.objectContaining({ JWT_SECRET: expect.any(Array) }));
  });

  it('applies defaults and coerces numbers', async () => {
    vi.resetModules();
    vi.stubEnv('ORDER_PAYMENT_TIMEOUT_MIN', '');
    vi.stubEnv('PORT', '8080');
    delete process.env.ORDER_PAYMENT_TIMEOUT_MIN;
    const { env } = await import('../../src/config/env.js');
    expect(env.PORT).toBe(8080);
    expect(env.ORDER_PAYMENT_TIMEOUT_MIN).toBe(15);
    expect(env.RETURN_WINDOW_DAYS).toBe(30);
    expect(env.IDEMPOTENCY_RETENTION_DAYS).toBe(30);
    expect(env.PAYMENT_PROVIDER).toBe('mock');
  });
});
