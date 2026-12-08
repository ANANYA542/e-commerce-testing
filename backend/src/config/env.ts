import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(3600),
  RATE_LIMIT_GLOBAL_PER_MIN: z.coerce.number().int().positive().default(100),
  RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_REGISTER_PER_MIN: z.coerce.number().int().positive().default(5),
  ORDER_PAYMENT_TIMEOUT_MIN: z.coerce.number().int().positive().default(15),
  ORDER_EXPIRY_SWEEP_SEC: z.coerce.number().int().positive().default(60),
  RETURN_WINDOW_DAYS: z.coerce.number().int().positive().default(30),
  PAYMENT_PROVIDER: z.enum(['mock']).default('mock'),
  IDEMPOTENCY_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast at boot with a readable message (backend-spec §7).
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
