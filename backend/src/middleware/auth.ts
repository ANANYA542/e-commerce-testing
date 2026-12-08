import type { NextFunction, Request, Response } from 'express';
import type { Role } from '@prisma/client';
import { AppError, forbidden } from '../lib/errors.js';
import { verifyAccessToken, type AuthUser } from '../lib/auth.js';
import { prisma } from '../lib/prisma.js';

const unauthenticated = () => new AppError('UNAUTHENTICATED', 'Missing, invalid or expired access token');

/**
 * Resolve the Bearer token to a live user. The user is re-read from the DB on every
 * request so disabling an account or changing a role takes effect immediately (D-29).
 */
async function resolveUser(header: string | undefined): Promise<AuthUser | null | 'invalid'> {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  const claims = match?.[1] ? verifyAccessToken(match[1]) : null;
  if (!claims) return 'invalid';
  const user = await prisma.user.findUnique({ where: { id: claims.id }, select: { id: true, role: true, isActive: true } });
  if (!user || !user.isActive) return 'invalid';
  return { id: user.id, role: user.role };
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const user = await resolveUser(req.headers.authorization);
  if (!user || user === 'invalid') return next(unauthenticated());
  req.user = user;
  next();
}

/** Public endpoints: no token is fine (guest); a bad token is still rejected. */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const user = await resolveUser(req.headers.authorization);
  if (user === 'invalid') return next(unauthenticated());
  if (user) req.user = user;
  next();
}

export const requireRole =
  (...roles: Role[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) return next(forbidden());
    next();
  };

export function currentUser(req: Request): AuthUser {
  if (!req.user) throw unauthenticated();
  return req.user;
}

export const isStaff = (u: AuthUser | undefined) => u?.role === 'OPERATOR' || u?.role === 'ADMIN';
