import bcrypt from 'bcryptjs';
import type { User } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../lib/errors.js';
import { signAccessToken } from '../../lib/auth.js';
import { env } from '../../config/env.js';
import { BCRYPT_COST, createUser, toUserDto } from '../users/users.service.js';

// Compared against when the email is unknown, so response time doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', BCRYPT_COST);
const invalidCredentials = () => new AppError('INVALID_CREDENTIALS', 'Email or password is incorrect');

const tokenResponse = (user: Pick<User, 'id' | 'role'> & Parameters<typeof toUserDto>[0]) => ({
  accessToken: signAccessToken({ id: user.id, role: user.role }),
  tokenType: 'Bearer' as const,
  expiresIn: env.JWT_EXPIRES_IN_SECONDS,
  user: toUserDto(user),
});

/** Self-registration always creates a CUSTOMER (D-22) and logs them in. */
export async function register(input: { email: string; name: string; password: string }) {
  const dto = await createUser({ ...input, role: 'CUSTOMER' });
  const user = await prisma.user.findUniqueOrThrow({ where: { id: dto.id } });
  return tokenResponse(user);
}

export async function login(email: string, password: string) {
  const user = await prisma.user.findUnique({ where: { email } });
  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  // Disabled accounts get the same answer as wrong credentials (backend-spec §13).
  if (!user || !ok || !user.isActive) throw invalidCredentials();
  return tokenResponse(user);
}

export async function me(userId: number) {
  return toUserDto(await prisma.user.findUniqueOrThrow({ where: { id: userId } }));
}

export async function updateMe(userId: number, name: string) {
  return toUserDto(await prisma.user.update({ where: { id: userId }, data: { name } }));
}

export async function changePassword(userId: number, currentPassword: string, newPassword: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!(await bcrypt.compare(currentPassword, user.passwordHash))) throw invalidCredentials();
  await prisma.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash(newPassword, BCRYPT_COST) } });
}
