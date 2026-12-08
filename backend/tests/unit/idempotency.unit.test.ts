// Unit tests for the idempotency engine with Prisma mocked, to reach the branches
// that real concurrency hits only rarely (records vanishing, lost takeovers, retries running out).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const db = vi.hoisted(() => ({
  idempotencyRecord: {
    create: vi.fn(),
    findUnique: vi.fn(),
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  $transaction: vi.fn(),
}));
vi.mock('../../src/lib/prisma.js', () => ({ prisma: db }));

const { idempotent, purgeIdempotencyRecords } = await import('../../src/lib/idempotency.js');

const KEY = '7f1c3a52-3c0e-4d7a-9a51-0d1f6a2b9c11';
const unique = () => Object.assign(new Error('unique'), { code: 'P2002' });

function makeReq(body: unknown = { a: 1 }, headers: Record<string, string> = { 'idempotency-key': KEY }) {
  return { user: { id: 1, role: 'ADMIN' }, headers, method: 'POST', baseUrl: '/api/v1/things', path: '/', body } as unknown as Request;
}
function makeRes() {
  const res = { setHeader: vi.fn(), status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}
const handler = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn({ idempotencyRecord: db.idempotencyRecord }));
  handler.mockResolvedValue({ status: 201, body: { ok: true } });
});

describe('idempotent(): claiming a key', () => {
  it('a non-unique DB error from create is rethrown', async () => {
    db.idempotencyRecord.create.mockRejectedValue(new Error('connection lost'));
    await expect(idempotent(makeReq(), makeRes() as unknown as Response, handler)).rejects.toThrow('connection lost');
    expect(handler).not.toHaveBeenCalled();
  });

  it('a record that vanishes between the failed insert and the read is retried', async () => {
    db.idempotencyRecord.create.mockRejectedValueOnce(unique()).mockResolvedValueOnce({ id: 9 });
    db.idempotencyRecord.findUnique.mockResolvedValueOnce(null);
    await idempotent(makeReq(), makeRes() as unknown as Response, handler);
    expect(db.idempotencyRecord.create).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('gives up after 3 attempts with IDEMPOTENCY_IN_PROGRESS', async () => {
    db.idempotencyRecord.create.mockRejectedValue(unique());
    db.idempotencyRecord.findUnique.mockResolvedValue(null);
    await expect(idempotent(makeReq(), makeRes() as unknown as Response, handler)).rejects.toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
    expect(db.idempotencyRecord.create).toHaveBeenCalledTimes(3);
    expect(handler).not.toHaveBeenCalled();
  });

  it('losing the race to take over a stale record is IDEMPOTENCY_IN_PROGRESS', async () => {
    const req = makeReq();
    db.idempotencyRecord.create.mockRejectedValueOnce(unique()).mockResolvedValueOnce({ id: 1 });
    // Capture the real hash from a first, successful call so the stale record matches it.
    await idempotent(req, makeRes() as unknown as Response, handler);
    const requestHash = db.idempotencyRecord.create.mock.calls[0]![0].data.requestHash;

    vi.resetAllMocks();
    db.idempotencyRecord.create.mockRejectedValue(unique());
    db.idempotencyRecord.findUnique.mockResolvedValue({
      id: 3, requestHash, status: 'IN_PROGRESS', createdAt: new Date(), lockedUntil: new Date(Date.now() - 1),
    });
    db.idempotencyRecord.updateMany.mockResolvedValue({ count: 0 });
    await expect(idempotent(req, makeRes() as unknown as Response, handler)).rejects.toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
    expect(db.idempotencyRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 3, status: 'IN_PROGRESS', lockedUntil: { lte: expect.any(Date) } },
      data: { lockedUntil: expect.any(Date) },
    });
  });

  it('a completed record without a stored status replays as 200 with the replay header', async () => {
    const req = makeReq();
    db.idempotencyRecord.create.mockResolvedValueOnce({ id: 1 });
    await idempotent(req, makeRes() as unknown as Response, handler);
    const requestHash = db.idempotencyRecord.create.mock.calls[0]![0].data.requestHash;

    db.idempotencyRecord.create.mockRejectedValue(unique());
    db.idempotencyRecord.findUnique.mockResolvedValue({ id: 1, requestHash, status: 'COMPLETED', responseStatus: null, responseBody: { x: 1 }, createdAt: new Date() });
    const res = makeRes();
    handler.mockClear();
    await idempotent(req, res as unknown as Response, handler);
    expect(res.setHeader).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ x: 1 });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('idempotent(): running the handler', () => {
  it('stores null when the handler returns no body', async () => {
    db.idempotencyRecord.create.mockResolvedValue({ id: 2 });
    handler.mockResolvedValue({ status: 204, body: undefined });
    await idempotent(makeReq(), makeRes() as unknown as Response, handler);
    expect(db.idempotencyRecord.update.mock.calls[0]![0].data.responseBody).toBeNull();
  });
});
