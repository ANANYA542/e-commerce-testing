import { Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../../middleware/auth.js';
import { idParam, parse } from '../../lib/validation.js';
import { createUserBody, listUsersQuery, updateUserBody } from './users.schema.js';
import * as users from './users.service.js';

export const usersRouter = Router();
usersRouter.use(requireAuth);

usersRouter.get('/', requireRole('OPERATOR', 'ADMIN'), async (req, res) => {
  res.json(await users.listUsers(currentUser(req), parse(listUsersQuery, req.query)));
});

usersRouter.post('/', requireRole('ADMIN'), async (req, res) => {
  res.status(201).json(await users.createUser(parse(createUserBody, req.body)));
});

usersRouter.get('/:userId', requireRole('OPERATOR', 'ADMIN'), async (req, res) => {
  res.json(await users.getUser(currentUser(req), parse(idParam, req.params.userId)));
});

usersRouter.patch('/:userId', requireRole('ADMIN'), async (req, res) => {
  res.json(await users.updateUser(currentUser(req), parse(idParam, req.params.userId), parse(updateUserBody, req.body)));
});
