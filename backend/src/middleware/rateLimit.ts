import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';

const handler = (_req: unknown, _res: unknown, next: (err: unknown) => void) =>
  next(new AppError('RATE_LIMITED', 'Too many requests, slow down'));

const limiter = (limit: number) =>
  rateLimit({ windowMs: 60_000, limit, standardHeaders: 'draft-7', legacyHeaders: false, handler });

export const globalLimiter = limiter(env.RATE_LIMIT_GLOBAL_PER_MIN);
export const loginLimiter = limiter(env.RATE_LIMIT_LOGIN_PER_MIN);
export const registerLimiter = limiter(env.RATE_LIMIT_REGISTER_PER_MIN);
