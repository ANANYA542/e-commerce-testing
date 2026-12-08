import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { purgeIdempotencyRecords } from '../lib/idempotency.js';
import { sweepExpiredOrders } from '../modules/orders/orders.core.js';

/**
 * Background jobs (backend-spec §7.3, §5.4): expire unpaid orders and purge old
 * idempotency records. Safe to run on several instances (SKIP LOCKED).
 */
export function startSweeper() {
  let running = false;
  const tick = async () => {
    if (running) return; // never overlap runs
    running = true;
    try {
      await sweepExpiredOrders();
      const purged = await purgeIdempotencyRecords();
      if (purged) logger.info({ purged }, 'Purged old idempotency records');
    } catch (err) {
      logger.error({ err }, 'Sweeper run failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), env.ORDER_EXPIRY_SWEEP_SEC * 1000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
