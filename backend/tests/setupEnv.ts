// Runs before any app module is imported in each test file.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://shop:shop@localhost:5433/shop_test';
process.env.JWT_SECRET = 'test-secret-at-least-16-chars';
process.env.LOG_LEVEL = 'silent';
process.env.RATE_LIMIT_GLOBAL_PER_MIN = '100000';
process.env.RATE_LIMIT_LOGIN_PER_MIN = '100000';
process.env.RATE_LIMIT_REGISTER_PER_MIN = '100000';
