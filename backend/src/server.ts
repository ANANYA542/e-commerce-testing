import { env } from './config/env.js';
import { createApp } from './app.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { startSweeper } from './jobs/sweeper.js';

const server = createApp().listen(env.PORT, () => {
  logger.info(`Order Console API listening on http://localhost:${env.PORT}/api/v1`);
});

const stopSweeper = startSweeper();

const shutdown = (signal: string) => {
  logger.info({ signal }, 'Shutting down');
  stopSweeper();
  server.close(() => {
    void prisma.$disconnect().finally(() => process.exit(0));
  });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
