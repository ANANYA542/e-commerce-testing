-- Separate migration: the CUSTOMER value must be committed before it can be used.
ALTER TABLE "User" ALTER COLUMN "role" SET DEFAULT 'CUSTOMER';
