import bcrypt from 'bcryptjs';
import type { Prisma, Role, User } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AppError, forbidden, isUniqueViolation, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../../lib/auth.js';
import { pageArgs, pageResult } from '../../lib/validation.js';
import type { createUserBody, listUsersQuery, updateUserBody } from './users.schema.js';

export const BCRYPT_COST = 12;

/** Public shape of a user: never exposes passwordHash. */
export const toUserDto = ({ id, email, name, role, isActive, createdAt }: User) => ({ id, email, name, role, isActive, createdAt });

export async function listUsers(caller: AuthUser, query: z.output<typeof listUsersQuery>) {
  // Operators may only look up customers (backend-spec §13).
  if (caller.role === 'OPERATOR' && query.role && query.role !== 'CUSTOMER') throw forbidden();
  const role: Role | undefined = caller.role === 'OPERATOR' ? 'CUSTOMER' : query.role;
  const where: Prisma.UserWhereInput = {};
  if (role) where.role = role;
  if (query.q) {
    where.OR = [
      { email: { contains: query.q, mode: 'insensitive' } },
      { name: { contains: query.q, mode: 'insensitive' } },
    ];
  }
  const [rows, total] = await prisma.$transaction([
    prisma.user.findMany({ where, orderBy: { id: 'asc' }, ...pageArgs(query) }),
    prisma.user.count({ where }),
  ]);
  return pageResult(rows.map(toUserDto), total, query);
}

export async function getUser(caller: AuthUser, id: number) {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user || (caller.role === 'OPERATOR' && user.role !== 'CUSTOMER')) throw notFound('User');
  return toUserDto(user);
}

export async function createUser(input: { email: string; name: string; password: string; role: Role }) {
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
  try {
    const user = await prisma.user.create({
      data: { email: input.email, name: input.name, role: input.role, passwordHash },
    });
    return toUserDto(user);
  } catch (err) {
    if (isUniqueViolation(err, 'email')) throw new AppError('EMAIL_TAKEN', 'Email is already in use');
    throw err;
  }
}
export type CreateUserInput = z.output<typeof createUserBody>;

export async function updateUser(caller: AuthUser, id: number, input: z.output<typeof updateUserBody>) {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw notFound('User');
  const changesOwnAccess =
    id === caller.id && ((input.role !== undefined && input.role !== user.role) || input.isActive === false);
  if (changesOwnAccess) {
    throw new AppError('SELF_MODIFICATION', 'You cannot change your own role or disable your own account');
  }
  return toUserDto(await prisma.user.update({ where: { id }, data: input }));
}
