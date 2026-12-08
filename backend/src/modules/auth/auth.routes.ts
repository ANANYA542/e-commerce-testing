import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth } from '../../middleware/auth.js';
import { loginLimiter, registerLimiter } from '../../middleware/rateLimit.js';
import { parse } from '../../lib/validation.js';
import { email, name, password } from '../users/users.schema.js';
import * as auth from './auth.service.js';

const loginBody = z.object({ email, password: z.string().min(1).max(128) }).strict();
const registerBody = z.object({ email, name, password }).strict();
const updateMeBody = z.object({ name }).strict();
const changePasswordBody = z.object({ currentPassword: z.string().min(1).max(128), newPassword: password }).strict();

export const authRouter = Router();

authRouter.post('/register', registerLimiter, async (req, res) => {
  res.status(201).json(await auth.register(parse(registerBody, req.body)));
});

authRouter.post('/login', loginLimiter, async (req, res) => {
  const body = parse(loginBody, req.body);
  res.json(await auth.login(body.email, body.password));
});

authRouter.get('/me', requireAuth, async (req, res) => {
  res.json(await auth.me(currentUser(req).id));
});

authRouter.patch('/me', requireAuth, async (req, res) => {
  res.json(await auth.updateMe(currentUser(req).id, parse(updateMeBody, req.body).name));
});

authRouter.post('/me/password', requireAuth, async (req, res) => {
  const body = parse(changePasswordBody, req.body);
  await auth.changePassword(currentUser(req).id, body.currentPassword, body.newPassword);
  res.status(204).end();
});
