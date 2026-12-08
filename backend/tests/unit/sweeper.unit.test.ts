// Unit tests for the sweeper's scheduling: overlap guard, error handling, logging and stop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jobs = vi.hoisted(() => ({ sweep: vi.fn(), purge: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock('../../src/modules/orders/orders.core.js', () => ({ sweepExpiredOrders: jobs.sweep }));
vi.mock('../../src/lib/idempotency.js', () => ({ purgeIdempotencyRecords: jobs.purge }));
vi.mock('../../src/lib/logger.js', () => ({ logger: { info: jobs.info, error: jobs.error } }));

const { startSweeper } = await import('../../src/jobs/sweeper.js');

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  jobs.sweep.mockResolvedValue(0);
  jobs.purge.mockResolvedValue(0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startSweeper', () => {
  it('runs once at start and then every ORDER_EXPIRY_SWEEP_SEC (60 s); stop() ends it', async () => {
    const stop = startSweeper();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.sweep).toHaveBeenCalledTimes(1);
    expect(jobs.purge).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(jobs.sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(jobs.sweep).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(jobs.sweep).toHaveBeenCalledTimes(2);
  });

  it('never overlaps runs: a slow sweep makes the next ticks skip', async () => {
    let finish!: () => void;
    jobs.sweep.mockReturnValueOnce(new Promise<number>((r) => { finish = () => r(0); }));
    const stop = startSweeper();
    await vi.advanceTimersByTimeAsync(180_000); // three more ticks while the first is still running
    expect(jobs.sweep).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(jobs.sweep).toHaveBeenCalledTimes(2);
    stop();
  });

  it('logs a failed run and keeps going', async () => {
    const boom = new Error('db down');
    jobs.sweep.mockRejectedValueOnce(boom);
    const stop = startSweeper();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.error).toHaveBeenCalledWith({ err: boom }, 'Sweeper run failed');
    expect(jobs.purge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(jobs.sweep).toHaveBeenCalledTimes(2);
    expect(jobs.purge).toHaveBeenCalledTimes(1);
    stop();
  });

  it('logs purges only when something was purged', async () => {
    jobs.purge.mockResolvedValueOnce(0).mockResolvedValueOnce(3);
    const stop = startSweeper();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.info).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(jobs.info).toHaveBeenCalledWith({ purged: 3 }, 'Purged old idempotency records');
    stop();
  });

  it('does not keep the process alive', () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as NodeJS.Timeout);
    const stop = startSweeper();
    expect(unref).toHaveBeenCalled();
    stop();
    spy.mockRestore();
  });
});
