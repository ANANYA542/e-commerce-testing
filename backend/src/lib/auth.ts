import jwt from 'jsonwebtoken';
import type { Role } from '@prisma/client';
import { env } from '../config/env.js';

export interface AuthUser {
  id: number;
  role: Role;
}

export function signAccessToken(user: AuthUser): string {
  return jwt.sign({ role: user.role }, env.JWT_SECRET, {
    algorithm: 'HS256',
    subject: String(user.id),
    expiresIn: env.JWT_EXPIRES_IN_SECONDS,
  });
}

/** Returns the user from a valid token, or null for anything invalid/expired. */
export function verifyAccessToken(token: string): AuthUser | null {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof payload === 'string') return null;
    const id = Number(payload.sub);
    const role = payload.role;
    if (!Number.isInteger(id) || id < 1 || !['CUSTOMER', 'OPERATOR', 'ADMIN'].includes(role)) return null;
    return { id, role };
  } catch {
    return null;
  }
}
