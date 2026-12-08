import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from './prisma.js';
import { AppError, isUniqueViolation } from './errors.js';
import { parse } from './validation.js';
import { env } from '../config/env.js';

export type Tx = Prisma.TransactionClient;
export interface HandlerResult {
  status: number;
  body: unknown;
}

const LOCK_MS = 60_000;
const keyHeader = z.object({ 'idempotency-key': z.string().uuid('Idempotency-Key header must be a UUID') });

/** Canonical JSON: object keys sorted recursively, so formatting/key order don't change the hash. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}
const hashBody = (body: unknown) => createHash('sha256').update(JSON.stringify(canonical(body ?? {}))).digest('hex');

/**
 * Run `handler` at most once per (user, scope, key) — backend-spec §5.
 * - Same key + same body after completion: replay stored status/body with Idempotent-Replayed: true.
 * - Same key + different body: 422 IDEMPOTENCY_KEY_REUSED.
 * - Same key while still running: 409 IDEMPOTENCY_IN_PROGRESS.
 * - Only 2xx results are stored, in the same transaction as the business writes.
 *   Any error releases the key so the client can retry with it.
 */
export async function idempotent(req: Request, res: Response, handler: (tx: Tx) => Promise<HandlerResult>) {
  const userId = req.user!.id;
  const key = parse(keyHeader, req.headers)['idempotency-key'];
  const scope = `${req.method} ${req.baseUrl}${req.path}`;
  const requestHash = hashBody(req.body);

  const recordId = await claim(userId, scope, key, requestHash, res);
  if (recordId === null) return; // replayed

  try {
    const result = await prisma.$transaction(async (tx) => {
      const out = await handler(tx);
      const body = JSON.parse(JSON.stringify(out.body ?? null)) as Prisma.InputJsonValue;
      await tx.idempotencyRecord.update({
        where: { id: recordId },
        data: { status: 'COMPLETED', responseStatus: out.status, responseBody: body },
      });
      return out;
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    await prisma.idempotencyRecord.deleteMany({ where: { id: recordId, status: 'IN_PROGRESS' } });
    throw err;
  }
}

/** Returns the record id to proceed with, or null after sending a replay. */
async function claim(userId: number, scope: string, key: string, requestHash: string, res: Response): Promise<number | null> {
  const lockedUntil = () => new Date(Date.now() + LOCK_MS);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rec = await prisma.idempotencyRecord.create({ data: { userId, scope, key, requestHash, lockedUntil: lockedUntil() } });
      return rec.id;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }

    const existing = await prisma.idempotencyRecord.findUnique({ where: { userId_scope_key: { userId, scope, key } } });
    if (!existing) continue; // released between our insert and read: try again

    const retentionCutoff = new Date(Date.now() - env.IDEMPOTENCY_RETENTION_DAYS * 86_400_000);
    if (existing.createdAt < retentionCutoff) {
      await prisma.idempotencyRecord.deleteMany({ where: { id: existing.id } });
      continue; // expired key counts as new
    }
    if (existing.requestHash !== requestHash) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request');
    }
    if (existing.status === 'COMPLETED') {
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(existing.responseStatus ?? 200).json(existing.responseBody);
      return null;
    }
    if (existing.lockedUntil > new Date()) {
      throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed; retry shortly');
    }
    // Stale IN_PROGRESS (crashed worker): take it over atomically.
    const { count } = await prisma.idempotencyRecord.updateMany({
      where: { id: existing.id, status: 'IN_PROGRESS', lockedUntil: { lte: new Date() } },
      data: { lockedUntil: lockedUntil() },
    });
    if (count === 1) return existing.id;
    throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed; retry shortly');
  }
  throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed; retry shortly');
}

export async function purgeIdempotencyRecords() {
  const cutoff = new Date(Date.now() - env.IDEMPOTENCY_RETENTION_DAYS * 86_400_000);
  const { count } = await prisma.idempotencyRecord.deleteMany({ where: { createdAt: { lt: cutoff } } });
  return count;
}
