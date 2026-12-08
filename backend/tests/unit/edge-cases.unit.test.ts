// Unit tests only for branches a real HTTP request can't reach (D-55): wiring mistakes,
// crashes, startup config and odd error shapes. Everything else is tested through HTTP.
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { currentUser, requireRole } from '../../src/middleware/auth.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { isUniqueViolation } from '../../src/lib/errors.js';
import { verifyAccessToken } from '../../src/lib/auth.js';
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

  it('currentUser throws UNAUTHENTICATED when no user is attached', () => {
    expect(() => currentUser(req())).toThrow(expect.objectContaining({ code: 'UNAUTHENTICATED' }));
    expect(currentUser(req({ user: { id: 3, role: 'ADMIN' } }))).toEqual({ id: 3, role: 'ADMIN' });
  });
});

describe('middleware/errorHandler', () => {
  it('encoding and charset errors from the body parser are 400 VALIDATION_ERROR', () => {
    for (const type of ['encoding.unsupported', 'charset.unsupported']) {
      const res = makeRes();
      errorHandler(Object.assign(new Error('x'), { type }), req(), res as unknown as Response, vi.fn());
      expect(res.status, type).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0]![0].error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Malformed JSON body' });
    }
  });

  it('unexpected errors are 500 INTERNAL, logged, and never leak their message', () => {
    for (const err of [new Error('db password is hunter2'), { type: 'something.else' }, 'oops', null]) {
      const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const res = makeRes();
      errorHandler(err, req(), res as unknown as Response, vi.fn());
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ error: { code: 'INTERNAL', message: 'Something went wrong', requestId: 'req_test' } });
      expect(spy).toHaveBeenCalledWith({ err, requestId: 'req_test' }, 'Unhandled error');
      spy.mockRestore();
    }
  });
});

describe('lib edge cases', () => {
  it('a validly signed token whose payload is a plain string is rejected', () => {
    expect(verifyAccessToken(jwt.sign('just-a-string', process.env.JWT_SECRET!))).toBeNull();
  });

  it('isUniqueViolation handles every error shape Prisma or a driver might throw', () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation('P2002')).toBe(false);
    expect(isUniqueViolation({ code: 'P2002', meta: { target: 'User_email_key' } }, 'email')).toBe(true);
    expect(isUniqueViolation({ code: 'P2002', meta: { target: ['sku'] } }, 'email')).toBe(false);
    expect(isUniqueViolation({ code: 'P2002' }, 'email')).toBe(false);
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
