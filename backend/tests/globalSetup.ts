import { execSync } from 'node:child_process';

export default function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://shop:shop@localhost:5433/shop_test';
  // Apply the real migrations; each test truncates tables itself (D-15: tests use real Postgres).
  execSync('npx prisma migrate deploy', {
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url },
  });
}
