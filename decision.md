# Decision Log

Each entry records what we decided, why, and what we gave up. Add new entries at the bottom. Don't rewrite old ones; supersede them with a new entry.

| ID | Decision | Status |
|---|---|---|
| D-01 | Scope is a backend API for an order console. No client | Accepted |
| D-02 | Auth with Bearer JWT, roles OPERATOR and ADMIN | Accepted |
| D-03 | REST, versioned under `/api/v1` | Accepted |
| D-04 | Node.js + TypeScript, Express, PostgreSQL, Prisma | Accepted |
| D-05 | Integer IDs | Accepted |
| D-06 | Money as integer cents, USD only | Accepted |
| D-07 | Subtract stock when the order is placed, not in the cart | Accepted |
| D-08 | One error envelope with machine-readable codes | Accepted |
| D-09 | Atomic order placement with row locks and idempotency key | Accepted |
| D-10 | Return 404, not 403, for another user's order | Accepted |
| D-11 | Every stock change goes through an inventory-adjustment ledger | Accepted |
| D-12 | Deactivate products, never delete them | Accepted |
| D-13 | OpenAPI 3.1 is the contract, linted in GitHub Actions | Accepted |
| D-14 | v1 scope cuts | Accepted |
| D-15 | Idempotency keys are kept indefinitely (supersedes 24h in spec) | Accepted |
| D-16 | Order placement locks the cart row too, and re-checks the key after locking | Accepted |
| D-17 | Database CHECK constraints back up the business rules | Accepted |
| D-18 | Implementation libraries: bcryptjs, jsonwebtoken, pino, express-rate-limit, Prisma 6 | Accepted |
| D-19 | Tests: real Postgres, migrate deploy plus truncate, run serially | Accepted |
| D-20 | Local Docker Postgres runs on port 5433 | Accepted |
| D-21 | Release 2 (e-commerce) replaces Release 1 under `/api/v1`; one spec | Accepted |
| D-22 | New CUSTOMER role with self-registration; console roles kept | Accepted |
| D-23 | Generic idempotency: required keys, body fingerprint, 2xx-only storage, 30-day retention | Accepted |
| D-24 | Mock payment provider behind a provider interface | Accepted |
| D-25 | Reserve stock at checkout by subtracting; release on cancel or expiry | Accepted |
| D-26 | 15-minute payment deadline; sweeper plus lazy expiry | Accepted |
| D-27 | Operators check out their own cart on behalf of a customer | Accepted |
| D-28 | Carts are not restored when an order expires or is cancelled | Accepted |
| D-29 | Account status and role checked in the DB on every request | Accepted |
| D-30 | Refund model: three sources, Σ refunds ≤ paid, order status unchanged | Accepted |
| D-31 | Returns: request, admin approve, receive plus auto-refund; 30-day window | Accepted |
| D-32 | Reviews: verified buyers, one per product, published immediately, admin hide | Accepted |
| D-33 | Optional optimistic locking (ETag/If-Match) on product edits | Accepted |
| D-34 | Release 2 scope cuts | Accepted |
| D-35 | Migrations must run as one transaction; enum values used in a later migration | Accepted |
| D-36 | All payment-deadline checks use the application clock | Accepted |
| D-37 | `Refund.paymentId` is nullable for orders migrated from Release 1 | Accepted |
| D-38 | Product `version` changes only on edits, not stock movements | Accepted |
| D-39 | Test suite rebuilt from scratch: integration tests first, unit tests after | Accepted |
| D-40 | Test depth: a baseline set for every endpoint, extra depth by risk | Accepted |
| D-41 | Deepen every area, not just the untested ones | Accepted |
| D-42 | Test every race condition we can identify | Accepted |
| D-43 | Time-based rules tested with a fake clock (`Date` only) | Accepted |
| D-44 | Coverage gate in CI, raised in phases to 80/80/80/70 | Accepted |
| D-45 | Non-functional testing deferred | Accepted |
| D-46 | Test plan, area 1: auth, users and HTTP basics (27 tests) | Accepted |
| D-47 | Test plan, area 2: products and inventory (17 tests) | Accepted |
| D-48 | Test plan, areas 3–8: cart to sweeper (90 tests); full race list | Accepted |
| D-49 | Coverage after the rewrite; phase 2 gate on in CI; three critical files below target | Accepted |
| D-50 | Known bugs are pinned with `it.fails`, not fixed by the test work | Accepted |
| D-51 | Unit tests (112): pure helpers, idempotency engine, middleware, config, sweeper; phase 3 gate | Accepted |
| D-52 | B-1 is fixed with a single atomic upsert, not a cart lock | Accepted |
| D-53 | CI runs the full suite with the coverage gate on every PR and push to `main` | Accepted |
| D-54 | End-to-end tests: 8 journeys against the real server process | Accepted |
| D-55 | Unit tests cut from 112 to 17; keep only what HTTP can't reach (supersedes D-51's list) | Accepted |

## Decisions

### D-01: Backend API only

**Decision:** We specify only the HTTP API. Any web UI or CLI console is a separate later spec that consumes it.
**Why:** It keeps v1 focused on the one core flow: select products, add to cart, check inventory, place the order and subtract stock.

### D-02: Bearer JWT, two roles

**Decision:** `POST /auth/login` returns a 1-hour HS256 JWT, which clients send as `Authorization: Bearer <token>`. `OPERATOR` places orders. `ADMIN` also manages users, products and stock. There is no public sign-up; admins create users and a seed script creates the first admin.
**Why:** A stateless token works for any future client. Two roles separate "sell" from "manage inventory".
**Trade-off:** There are no refresh tokens, so users log in again after an hour, and a token can't be revoked before it expires. Both are acceptable for an internal console.

### D-03: REST under `/api/v1`

**Why:** It is simple and widely understood. The path version allows breaking changes later.

### D-04: Node.js + TypeScript, Express 5, PostgreSQL 16, Prisma, Zod

**Why:** One typed language. Postgres gives the transactions and row locks that stock subtraction needs. Prisma provides migrations and type-safe queries.
**Trade-off:** The locking query (`FOR UPDATE`) needs raw SQL through Prisma. We accept that.

### D-05: Integer IDs

**Decision:** Every ID is an auto-increment integer, as requested in the spec requirements.
**Trade-off:** IDs are guessable. That's acceptable because every route requires auth and ownership is enforced (D-10).

### D-06: Integer cents, USD only

**Why:** Floating-point numbers cause rounding errors. Multi-currency is out of scope.

### D-07: Subtract stock at order placement

**Decision:** Cart operations only *check* stock. Stock is subtracted when `POST /orders` succeeds.
**Why:** Abandoned carts can't tie up inventory, and nothing has to expire or release stock.
**Trade-off:** An item that fit in the cart can sell out before checkout. Order placement then fails with `409 INSUFFICIENT_STOCK` listing every short line, so the operator can fix the cart.

### D-08: One error envelope

**Decision:** Errors use `{ error: { code, message, details?, requestId } }`, with a fixed list of codes in the OpenAPI file.
**Why:** Clients branch on `code`, not on message text, and `requestId` links an error to the server logs.

### D-09: Atomic, idempotent order placement

**Decision:** Order placement runs in one transaction: lock the product rows in id order, validate, subtract stock, write ledger rows, create the order and empty the cart. It requires an `Idempotency-Key`.
**Why:**

- Stock can never go negative under concurrent orders.
- Locking rows in a fixed order avoids deadlocks.
- If a network retry happens, the key stops it from placing a second order and subtracting stock twice.

### D-10: Return 404 for another operator's order

**Why:** It doesn't reveal that the order exists.

### D-11: Inventory-adjustment ledger

**Decision:** `stockQuantity` changes only through adjustments. The reasons are `INITIAL`, `RESTOCK`, `CORRECTION`, `DAMAGE` and `ORDER`, and `ORDER` is set by the system only. Each row stores `stockAfter`.
**Why:** It gives a full audit trail of why stock is what it is, and stock can be reconciled from the ledger.

### D-12: Deactivate products, never delete them

**Why:** Orders and the ledger reference products. Order items also snapshot the name, SKU and price, so history stays correct when a product is edited.

### D-13: OpenAPI 3.1 as the contract, linted in CI

**Decision:** [docs/openapi.yaml](docs/openapi.yaml) is the source of truth. GitHub Actions runs `redocly lint` on it and `markdownlint` on the docs for every push and pull request.
**Why:** The spec is checked by a machine before any code exists. Later, the implementation can be validated against it, for example with request validation and contract tests.

### D-14: v1 scope cuts

**Out of scope:** payments, customers, shipping and addresses, order cancellation and returns, discounts, tax, categories, product variants, multiple warehouses, refresh tokens and a UI.
**Why:** v1 covers only the basic order flow. Order `status` is an enum with only `PLACED` today, so cancellation can be added later without a breaking change.

### D-15: Keep idempotency keys indefinitely

**Decision:** `(placedById, idempotencyKey)` is a unique constraint on `Order`. A repeated key always replays the original order with 200, however old the key is.
**Why:** It is simpler than expiring keys after 24 hours, which would need a separate table and a cleanup job. Clients see the same behaviour inside 24 hours, and it is stricter after that.
**Trade-off:** A client must not reuse a key for a new order. It should send a fresh UUID for every checkout.

### D-16: Lock the cart, then re-check the key

**Decision:** Placing an order first runs `SELECT … FROM "Cart" … FOR UPDATE`, then looks up the idempotency key again inside the transaction.
**Why:**

- The cart lock stops two checkouts by the same user (with different keys) from both turning the same cart into orders.
- A test found that a concurrent retry with the *same* key waited for the lock and then saw an empty cart (`CART_EMPTY`). Re-checking the key after taking the lock makes that retry replay the order instead.

### D-17: CHECK constraints in the database

**Decision:** The migration adds `stockQuantity >= 0`, `priceCents >= 0`, cart quantity 1–999, order quantity ≥ 1, ledger `delta <> 0` and `stockAfter >= 0`.
**Why:** It is defence in depth. If application code has a bug, the database rejects the write instead of storing negative stock.

### D-18: Libraries

**Decision:**

- `bcryptjs`: pure JS, so there's no native build in CI.
- `jsonwebtoken`: the token algorithm is pinned to HS256 when verifying.
- `pino` and `pino-http`: JSON logs, with the Authorization header and passwords redacted.
- `express-rate-limit`: its errors use our error envelope.
- `helmet`.
- Prisma pinned to v6: v7 changes client generation and configuration, so upgrading is a separate task.

### D-19: How the tests run

**Decision:**

- Vitest and Supertest run against a separate `shop_test` database.
- `globalSetup` runs `prisma migrate deploy`, and each test truncates the tables.
- Test files run one at a time.

**Why:**

- The real migrations, including the CHECK constraints, are what get tested.
- The concurrency tests (overselling, concurrent idempotent retries) need real row locks.
- We don't use `prisma migrate reset`, because Prisma blocks AI agents from running it and truncating is enough.

### D-20: Local Postgres on port 5433

**Why:** A local Homebrew Postgres often already uses 5432. Docker Compose also creates `shop_test` on first start.

## Release 2: E-commerce

These decisions are implemented. The spec is [docs/backend-spec.md](docs/backend-spec.md) and [docs/openapi.yaml](docs/openapi.yaml).

### D-21: Replace Release 1 under `/api/v1`, with one spec

**Decision:** Release 2 keeps the `/api/v1` base path and replaces Release 1. There is a single `docs/backend-spec.md` and a single `docs/openapi.yaml`; the console rules are folded into them.
**Why:** There are no deployed clients, so a `/v2` path would only add maintenance. One spec means one source of truth.
**Breaking changes accepted:**

- `POST /orders` now creates `PENDING_PAYMENT`, not `PLACED`.
- Replays return the original 201, not 200.
- Inventory adjustments now require an `Idempotency-Key`.

### D-22: CUSTOMER role and self-registration

**Decision:** `POST /auth/register` always creates a `CUSTOMER`. Staff accounts are only created by admins. Browsing the catalog and reviews needs no login.
**Why:** A store has to be browsable by anyone, and self-registration must never be able to grant staff rights.

### D-23: Generic idempotency

**Decision:** Every POST that moves money or stock, or creates a record that could be duplicated, requires an `Idempotency-Key`. The rules:

- Keys are scoped by user plus method plus route plus path params.
- The body is fingerprinted. The same key with a different body returns 422.
- A request still in progress returns 409.
- **Only 2xx responses are stored.** Replays return the original status and body, plus `Idempotent-Replayed: true`.
- The record is committed in the same transaction as the business writes.
- Records are kept for 30 days. This supersedes D-15.

**Why not store 4xx like Stripe?** Our 4xx responses guarantee no side effects, because every operation is one transaction. Not storing them lets a client retry with the same key after fixing the cause, for example once stock arrives. That is simpler for clients and still safe.
**Why 30 days and not forever?** Keys now cover high-volume endpoints, and retries happen within minutes, not months.
**Trade-off:** It adds an extra table and a purge job.

### D-24: Mock payment provider behind an interface

**Decision:** A `PaymentProvider` interface (`charge`, `refund`) with only a deterministic `mock` implementation. The client chooses the outcome with `mockOutcome`, which is accepted only in mock mode. The amount is always computed server-side.
**Why:** It exercises the whole order and money lifecycle (paid, declined, refunded) without vendor work. The interface keeps a real provider as an add-on rather than a rewrite.
**Known gap:** a real provider charges outside our transaction. It would need authorise-then-capture, or webhooks, so a payment racing expiry can't charge for an expired order. That is noted, not specified.

### D-25: Reserve by subtracting, release on cancel or expiry

**Decision:** `stockQuantity` keeps meaning *available to sell*. Placing an order subtracts stock (ledger `ORDER`). Cancellation or expiry adds it back (`ORDER_RELEASE`). There is no separate `reservedQuantity` column.
**Why:** It reuses the proven console mechanism (locks, CHECK constraint, ledger) unchanged. A single number means listings and cart checks need no arithmetic. The ledger still shows exactly what is reserved by pending orders.
**Trade-off:** Stock can be held by unpaid orders for up to 15 minutes.

### D-26: 15-minute deadline, sweeper plus lazy expiry

**Decision:** `expiresAt = placedAt + 15 min`. A sweeper runs every 60 seconds using `SKIP LOCKED`. Any read or write of an overdue pending order also expires it first.
**Why:** The sweeper returns stock even if no one touches the order. Lazy expiry makes the behaviour exact for clients, whatever the sweeper's lag. `SKIP LOCKED` makes it safe to run several instances.

### D-27: Operators order on behalf of customers with their own cart

**Decision:** An operator fills **their own** cart and sends `customerId` at checkout. The order records both `customerId` (the owner) and `placedBy` (the operator). Customers can't send `customerId`.
**Why:** It keeps one cart per user and no shared-cart concurrency problems, and the console flow stays the same. The customer sees the order as theirs.

### D-28: Carts aren't restored after expiry or cancellation

**Why:** Restoring a cart could silently merge with items the user added since, and prices may have changed. Clients can rebuild the cart from the order's items if they want.

### D-29: Account status and role are read from the DB on every request

**Decision:** The auth middleware loads the user by id, one primary-key lookup per request. A disabled account returns 401. The role comes from the DB, not the token.
**Why:** Disabling an account must take effect immediately, and JWTs alone can't be revoked. The cost is negligible at this scale, and it removes the need for refresh tokens or a denylist for now.
**Also:** an admin can't change their own role or disable themselves (`SELF_MODIFICATION`), which avoids locking everyone out.

### D-30: Refund model

**Decision:**

- There are three sources: `MANUAL` (admin), `CANCELLATION` (a paid order is cancelled, full amount) and `RETURN` (a return is received).
- The invariant `Σ refunds ≤ paidCents` is checked under the order lock.
- Refunds change `refundedCents` and the derived `paymentStatus`, never the order `status`.
- Manual refunds never touch stock.

**Why:** Keeping money (`paymentStatus`) separate from fulfilment (`status`) avoids states like "fulfilled but half refunded", and the two can be reasoned about independently.

### D-31: Returns workflow

**Decision:**

- The flow is REQUESTED, then APPROVED or REJECTED by an admin, then the customer can withdraw or the admin receives the goods. Receiving restocks lines with `restock: true` and refunds automatically, ending in REFUNDED.
- The window is 30 days after fulfilment, checked when the customer requests.
- Quantities are tracked so items can't be returned twice. Rejected or cancelled returns free the quantity up again.
- The refund is the snapshot unit price times the quantity, capped at what's still refundable.

**Why:** It is the smallest workflow that covers real cases, such as damaged goods that can't be restocked and multiple partial returns, without a separate warehouse model. Folding "received" and "refunded" into one step is possible because mock refunds are synchronous.

### D-32: Reviews

**Decision:**

- Only verified buyers can review: they need a FULFILLED order with the product.
- One review per customer per product.
- Reviews are published immediately, and admins can hide or re-publish them.
- Ratings count published reviews only. They are stored on the product and updated in the same transaction as the review change.

**Why:** Verified-buyer gating is the main defence against spam, which makes pre-moderation unnecessary. Stored ratings keep sorting by rating cheap.

### D-33: Optional ETag/If-Match on product edits

**Decision:** Products carry a `version`. GET returns `ETag: W/"<version>"`. PATCH with a stale `If-Match` returns 412.
**Why:** Two admins editing price at the same time shouldn't silently overwrite each other. It is optional, so simple clients aren't forced to use it.

### D-34: Release 2 scope cuts

**Out of scope:** real payment provider, guest checkout, addresses and shipping, tax, coupons and discounts, categories and variants, product images, email notifications, password reset and email verification, refresh tokens, cursor pagination, and any frontend.
**Why:** The release focuses on customers, the money lifecycle (pay, cancel, refund, return) and reviews, as you chose. Each cut can be added without reworking the model above.

### D-35: Migrations run as one transaction

**Decision:** Hand-check generated migrations. Remove any inner `BEGIN`/`COMMIT`, and set a new enum value as a default (or otherwise use it) only in a *later* migration.
**Why:** Prisma sends a migration as one script, which Postgres runs as a single transaction, unless the script has its own `BEGIN`/`COMMIT`. The generated Release 2 migration had one, so when a later statement failed, the first half stayed committed. Postgres also refuses to use an enum value in the transaction that adds it. Both happened while building this release, which is why `CUSTOMER` became a default in a separate migration.

### D-36: One clock for payment deadlines

**Decision:** Every comparison against `expiresAt` uses the application's clock, passed into SQL as a parameter, never the database's `now()`.
**Why:** The race test between payment and expiry found that the app and the database disagreed by a few milliseconds. A payment could see the order as expired while the expiry query saw it as still valid, leaving a pending order past its deadline. When a payment gets `ORDER_EXPIRED`, the route also commits the expiry afterwards, because the failed payment's transaction rolled it back.

### D-37: `Refund.paymentId` is nullable

**Why:** Orders migrated from Release 1 count as paid but have no `Payment` row. They still need to be refundable, for example through returns.

### D-38: Product `version` changes only on edits

**Decision:** `version`, and so the ETag, increases on `PATCH /products/{id}` only. Orders, releases, returns and adjustments don't change it.
**Why:** If-Match exists to stop two admins overwriting each other's edits. If every sale changed the version, admin edits on popular products would keep failing with 412.

## Testing

### D-39: Rebuild the test suite; integration tests first, unit tests after

**Decision:** The four Release 1/2 test files are deleted. The suite is rewritten area by area as integration tests (Vitest and Supertest against real Postgres; D-19 still applies). The helpers, `globalSetup` and `setupEnv` are kept. When the integration suite is done, a coverage report shows which functions are still untested, and unit tests are added for those.
**Why:** We want a suite planned from the features, not one that grew piece by piece. Integration tests come first because the main risks are transactions, locks and the DB constraints, and unit tests can't see any of them.
**Trade-off:** Until the rewrite reaches the old suite's coverage, the code has less protection than before.

### D-40: Baseline for every endpoint, then depth by risk

**Decision:** Every endpoint gets a baseline: the success path, a validation error (400), no token (401), wrong role (403) and someone else's resource (404) where they apply. On top of that, how many tests an area gets depends on what a bug there would cost:

- **High** (money and stock): checkout, payments, refunds, returns, cancel, expiry, inventory and idempotency. Every rule, state transition, error code and race.
- **Medium**: auth and permissions, cart, reviews and ratings. The main flows, every role and ownership check, and the key validation.
- **Low**: profile edits, catalog search and sort, health. The success path and one or two edge cases.

**Why:** Security checks are cheap to test and easy to get wrong, so every endpoint gets them. The rest of the effort goes where a bug costs money or stock.

### D-41: Deepen the existing areas too

**Decision:** The rewrite fills the gaps (refunds, returns, reviews, idempotency edge cases) and also adds depth to areas that were already tested (auth, products, cart, checkout, payments, expiry).

### D-42: Test every race condition we can identify

**Decision:** Every race we can identify gets a test. Each test fires the requests concurrently and asserts an invariant, not a particular winner: for example "exactly one wins", "stock adds up from the ledger", or "total refunds ≤ amount paid".
**Why:** Row locks, `SKIP LOCKED` and the cart lock are the core of the design, and only concurrent tests against a real database prove they work. D-16 and D-36 were both found this way.

### D-43: Fake clock for time-based rules

**Decision:** Tests use `vi.useFakeTimers({ toFake: ['Date'] })` and `vi.setSystemTime()` to move the app's clock forward. This covers the 15-minute payment deadline, the 30-day return window and 30-day idempotency retention. Real timers keep running, so Supertest and Prisma work normally. No clock needs to be injected into the app code.
**Caveat:** Columns with a `@default(now())` (such as `placedAt` and `createdAt`) are set by Prisma's query engine, which the fake doesn't affect. So tests only move the clock *forward* past a deadline the app calculated. They never move it backwards.
**Why:** It's faster and more exact than backdating rows. It also exercises the real comparison against the app's clock (D-36).

### D-44: Coverage gate, raised in phases

**Decision:** `@vitest/coverage-v8` measures `src/**`, excluding `server.ts` and the timer wiring in `jobs/sweeper.ts`. Run it with `npm run test:coverage`. When any threshold is missed, Vitest exits with an error and fails the CI job.

| Phase | When | Lines | Statements | Functions | Branches |
|---|---|---|---|---|---|
| 1 | CI runs `test:coverage` once the rewrite reaches the old baseline | 74 | 70 | 67 | 60 |
| 2 | Integration rewrite done | 80 | 80 | 80 | 70 |
| 3 | Unit tests added | 80 | 80 | 80 | 75 |

From phase 2 there are stricter thresholds for critical files:

- `modules/{orders,payments,refunds,returns,inventory}`, `lib/idempotency.ts`, `middleware/auth.ts` and `lib/auth.ts`: 95% lines and functions, 90% branches.
- `modules/reviews`: 90% lines, 80% branches.

**Why:** The baseline measured before the rewrite was 74% lines, 70.6% statements, 67% functions and 61% branches. Orders, cart and products were already at 94–100%, but returns and reviews were near 0%. 80% is reachable with integration tests alone. Branches are set 10 points lower because many of them are defensive fallbacks that HTTP tests can't reach. Going above 80% overall would mean writing tests for startup and logging code instead of business rules.
**Thresholds only go up.** Lowering one needs a new decision entry.

### D-45: Non-functional testing deferred

**Decision:** Load and performance tests, security header checks, log-redaction checks and rate-limit behaviour aren't part of this round. Tests set the rate limits very high so they don't interfere.

### D-46: Test plan, area 1: auth, users and HTTP basics

**File:** `backend/tests/auth-users.test.ts`. **27 tests**, all passing.

| Group | Risk | Tests | What they check |
|---|---|---|---|
| HTTP basics | Low | 5 | Health is public. Unknown route gives the `NOT_FOUND` envelope, and its `requestId` matches `X-Request-Id`. A safe incoming request ID is echoed and an unsafe one is replaced. Malformed JSON and bodies over 100 kB give `VALIDATION_ERROR`. No `X-Powered-By` header. |
| Register | Medium | 5 | Creates a `CUSTOMER` with email trimmed and lowercased and logs them in. The hash is never returned. A `role` field is rejected because the body is strict. Field-level validation details. `EMAIL_TAKEN` ignores case. **Race:** 5 concurrent registrations with the same email create exactly one user. |
| Login | Medium | 3 | HS256 token with `sub` and `role`, valid for 3600 s. Wrong password, unknown email and a disabled account all get the same `INVALID_CREDENTIALS` message. Missing or extra fields give 400. |
| Token middleware | Medium | 5 | No token gives 401. 8 bad tokens all give 401: garbage, wrong secret, expired, `alg=none`, HS512, unknown role, non-numeric `sub`, unknown user. Non-Bearer schemes are rejected. Guests can use public routes, but a bad token is still rejected there. Disabling an account cuts it off at once. The role is read from the DB. |
| `/auth/me` and password | Low/Medium | 2 | Rename is trimmed. Other fields are rejected. Changing password requires the current one, enforces a minimum length, makes the old password fail and the new one work. Existing tokens stay valid (current behaviour). |
| `/users` permissions | Medium | 2 | Customers get 403 on all four routes and guests get 401. Operators see only customers: the list is filtered, `role=ADMIN` gives 403, getting a non-customer gives 404, and create or edit gives 403. |
| `/users` as admin | Medium | 5 | Filter by role, case-insensitive search, page metadata, 400 for bad query params. Get, 404 for a missing user, 400 for a bad id. Create in any role, and the new user can log in. `EMAIL_TAKEN`. Edit name, role and active flag. 400 for an empty body or unknown field. `SELF_MODIFICATION` for changing one's own role or disabling oneself. Renaming oneself or re-sending the same role is allowed. |

### D-47: Test plan, area 2: products and inventory

**File:** `backend/tests/products-inventory.test.ts`. **17 tests**, all passing in 4 consecutive runs.

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Create | Medium | 3 | 201 with `ETag: W/"1"`. The name is trimmed. `ratingSum` is hidden. Initial stock creates one `INITIAL` ledger row, and zero stock creates none. `SKU_TAKEN` creates nothing. 8 invalid bodies give 400, including a `stockQuantity` field and a lowercase SKU. |
| Browse / get | Low | 3 | Guests can search by name or SKU (case-insensitive), filter in-stock, sort by newest or price, and page. Inactive products are hidden. `includeInactive` works for admins only. 400 for bad query params. Get returns the ETag. 404 for a missing product. Inactive gives 404 except for admins. 400 for a bad id. |
| Edit | Medium | 3 | Version and ETag go up. `If-Match` accepts `W/"n"`, `"n"` or `n`. A stale or garbage `If-Match` gives 412 with `currentETag`. Without `If-Match` the edit applies. Stock, SKU and version can't be edited. 400 for an empty body. 404 for a missing product. Sales and stock adjustments don't change the version (D-38). |
| Permissions | Medium | 1 | Customers and operators get 403 on create, edit, adjust and the ledger. Guests get 401. |
| Adjustments | High | 4 | Add and remove stock, down to exactly 0. Each change is a ledger row with the right `stockAfter`. History is newest first. `NEGATIVE_STOCK` returns details and changes nothing. System reasons (`ORDER`, `ORDER_RELEASE`, `RETURN`, `INITIAL`) and bad deltas give 400. `Idempotency-Key` is required and must be a UUID. A replay returns the original with `Idempotent-Replayed`, even when the body's keys are in a different order. Reusing a key with a different body gives 422. Keys are scoped by path and by user. A 4xx isn't stored, so the same key works once the cause is fixed. |
| **Races** | High | 3 | 8 concurrent removals of 3 from a stock of 10: exactly 3 succeed, stock ends at 1, and the ledger adds up. 5 concurrent requests with the same key: the stock change applies once, and the rest replay or get `IDEMPOTENCY_IN_PROGRESS`. Two admins edit with the same `If-Match`: one gets 200 and the other 412. |

### D-48: Test plan, areas 3–8

All files are in `backend/tests/`. **90 tests**: 89 pass and 1 is an expected failure (D-50). The full suite passed 3 times in a row.

#### Area 3: cart and checkout (`cart-checkout.test.ts`, 22 tests)

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Cart basics | Medium | 3 | Cart starts empty. Adding the same product merges. Totals use live prices. Update, remove and clear lines. 404 for a line that isn't in the cart. Quantity must be 1–999, including the merged total. 404 for an unknown product, `PRODUCT_INACTIVE` for an inactive one. |
| Cart stock | Medium | 2 | Adding or updating above stock gives `INSUFFICIENT_STOCK`, and stock is never held. Lines that went out of stock or inactive are flagged, and `canCheckout` is false. |
| Cart permissions | Medium | 1 | Guests get 401. Each cart is private. |
| Checkout success | High | 2 | `PENDING_PAYMENT` with a 15-minute deadline. Stock reserved, with an `ORDER` ledger row per line. Taking exactly the last unit is allowed. Name, SKU and price snapshots survive later product edits. The cart is emptied. |
| Checkout failures | High | 4 | `CART_EMPTY`, `PRODUCT_INACTIVE` with details, `INSUFFICIENT_STOCK` listing every short line, `PRICE_CHANGED`. Each one leaves stock, ledger and cart unchanged. |
| On behalf (D-27) | High | 2 | Customers can't send `customerId`. Staff must send it. Admin, disabled or missing customers give `CUSTOMER_NOT_FOUND`. Staff check out their own cart, and the order records both the customer and the staff member who placed it. |
| Idempotency | High | 1 | A replay returns the original 201 with no second order. A different body gives 422. The key is required. |
| Visibility | Medium | 1 | Customers see their own orders, operators the ones they placed, admins all. Others get 404. Status and `customerId` filters (`customerId` is ignored for non-admins). |
| **Races** | High | 6 | No overselling across users. No deadlock when carts list the same products in opposite orders. One order from a user's concurrent checkouts with different keys. One order from concurrent same-key retries, never `CART_EMPTY`. Checkout racing an admin removal keeps the ledger consistent. Concurrent add-to-cart (**fails: bug B-1**). |

#### Area 4: payments, expiry, cancel and fulfil (`order-lifecycle.test.ts`, 22 tests)

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Payments | High | 6 | Success sets `PAID`, `paidCents` and `paidAt` and clears the deadline. A decline is a 201 `FAILED`, and the order can be paid again with a new key. A PAID or CANCELLED order gives `INVALID_ORDER_STATE`. A client-sent amount is rejected. The owner, the placing operator or an admin can pay. Everyone else gets 404. Body validation. Key required. A replay doesn't charge again. A different outcome with the same key gives 422. |
| Deadline (fake clock) | High | 5 | Payable 1 ms before the deadline. At the deadline: GET shows EXPIRED, stock comes back with an `ORDER_RELEASE` row (actor null), and paying gives `ORDER_EXPIRED` with no charge. Paying an overdue order commits the expiry. Lists never show an overdue pending order. Cancel and fulfil see it as EXPIRED. The sweeper expires 120 orders (more than one batch) exactly once and leaves other orders alone. |
| Cancel | High | 3 | Pending: stock released once, a repeat cancel does nothing, no refund. PAID: a full `CANCELLATION` refund and paymentStatus `REFUNDED`. Who can cancel. Reason max 500 characters. |
| Fulfil | High | 2 | Staff only, PAID only, and repeatable (`fulfilledAt` stays the same). FULFILLED can't be cancelled. Operators can fulfil only orders they placed. Cancelled orders can't be fulfilled. |
| **Races** | High | 6 | Pay vs the sweeper at the deadline. Pay vs cancel: stock released at most once, and a paid-then-cancelled order is refunded in full. 4 concurrent payments with different keys charge exactly once. Concurrent cancels release stock once. Cancel vs fulfil: exactly one wins. Cancel vs sweeper vs GET on an overdue order: stock released once. |

#### Area 5: refunds (`refunds.test.ts`, 10 tests)

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Manual refunds | High | 6 | paymentStatus moves PAID, then PARTIALLY_REFUNDED, then REFUNDED. Order status and stock never change. The refund is linked to the payment, and internal fields are hidden. `REFUND_EXCEEDS_PAID` details. Refunds work on FULFILLED orders. Unpaid orders give `INVALID_ORDER_STATE`. Release 1 orders without a payment row can be refunded (D-37). Cancelling refunds only the remainder. A fully refunded order creates no zero-amount refund on cancel. |
| Permissions / validation | Medium | 2 | Only admins can refund. Listing follows order visibility. Body validation. Key required. A replay doesn't refund twice. A different body gives 422. |
| **Races** | High | 2 | 6 concurrent refunds of 700 on a 2000 order: exactly 2 succeed. A manual refund racing a cancellation: the total stays at exactly what was paid. |

#### Area 6: returns (`returns.test.ts`, 15 tests)

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Workflow | High | 3 | Request, approve, receive: lines are restocked or not, as chosen. A `RETURN` ledger row only for restocked lines. Automatic `RETURN` refund. Status REFUNDED. Order status unchanged. Receive replays don't apply twice. The refund is capped at what's left, and a zero amount creates no refund row. |
| Request rules | High | 4 | Only the customer who owns the order (staff get 403, strangers 404). Order must be FULFILLED. **30-day window on the fake clock: still open at the last millisecond, closed 1 ms later.** Line validation (duplicates, items from another order, quantity, reason). Key required. Quantity tracking: REJECTED and CANCELLED returns free the quantity, REFUNDED ones keep holding it. |
| State machine | High | 3 | The customer can cancel only while REQUESTED, and a repeat cancel does nothing. Approve and reject are admin-only and repeatable, and the opposite decision gives 409. Reject needs a note. Receive needs APPROVED and every line listed exactly once. |
| Visibility | Medium | 1 | Customers see their own returns, admins all, operators get 403. Status filter. |
| **Races** | High | 4 | Concurrent requests never return more than was bought. Receiving the same return twice at once: one refund and one restock. Approve vs the customer's cancel: exactly one wins. Receive vs manual refund: the total never exceeds what was paid. |

#### Area 7: reviews (`reviews.test.ts`, 13 tests)

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Writing | Medium | 3 | Published immediately, and the product rating updates without changing `version`. `NOT_VERIFIED_BUYER` for no order, a PAID-but-not-fulfilled order, or a different product. An order placed by an operator on the customer's behalf counts. Staff get 403. `ALREADY_REVIEWED`. Validation. Inactive or missing product gives 404. |
| Reading | Low | 2 | Only published reviews are listed. Sort and paging. Inactive product gives 404 except for admins. The average is rounded to 1 decimal. Product `sort=rating` (unrated last) and `minRating`. |
| Edit / delete | Medium | 3 | Only the author can edit, and the aggregate moves with the rating. Editing a hidden review doesn't touch the aggregate. The author or an admin can delete. The customer can review again after deleting. |
| Moderation | Medium | 2 | Hide and re-publish are repeatable, and the rating follows. Admin-only `/reviews` list with filters. |
| **Races** | Medium | 3 | Duplicate concurrent reviews: exactly one is created. 8 concurrent reviewers: the stored rating is exact. Concurrent edits, hides and deletes: the stored rating equals what is recomputed from published reviews. |

#### Area 8: idempotency engine and sweeper (`idempotency-sweeper.test.ts`, 8 tests)

| Group | Risk | Tests | What they check |
|---|---|---|---|
| Engine | High | 5 | IN_PROGRESS gives 409, and a different body on it gives 422. A stale lock left by a crashed worker is taken over. The lock expires after 60 s on the app clock. Errors leave no record. The same key on different routes is treated as separate requests. |
| Retention (fake clock) | High | 2 | Still replayed at day 29. At day 31 the same key counts as a new request. Purge deletes only records older than 30 days. |
| Sweeper job | High | 1 | `startSweeper()` runs at once: it expires overdue orders, restores stock and purges old records. |

#### Every race condition tested (D-42)

1. Concurrent registrations with the same email
2. Concurrent stock removals
3. Concurrent same-key adjustment retries
4. Two admins editing with the same `If-Match`
5. Checkouts by different users on scarce stock
6. Checkouts whose carts list products in opposite orders (deadlock check)
7. The same user checking out with different keys
8. Same-key checkout retries
9. Checkout vs admin stock removal
10. Concurrent add-to-cart (B-1)
11. Pay vs the sweeper
12. Pay vs cancel
13. Concurrent payments
14. Concurrent cancels
15. Cancel vs fulfil
16. Cancel vs sweeper vs GET
17. Concurrent manual refunds
18. Refund vs cancel
19. Concurrent return requests
20. Concurrent receives of the same return
21. Approve vs the customer's cancel
22. Receive vs manual refund
23. Duplicate concurrent reviews
24. Concurrent reviewers
25. Concurrent edits, hides and deletes of reviews

### D-49: Coverage after the rewrite; phase 2 gate on in CI

**Result:** 134 tests in total (133 pass and 1 is an expected failure). Coverage is 98.4% lines, 97.4% statements, 97.3% functions and 93.9% branches. The baseline before the rewrite was 74/70.6/67/61.
**Decision:**

- CI now runs `npm run test:coverage`, with the phase 2 thresholds from D-44: 80/80/80/70 overall.
- The critical modules (orders, payments, refunds, returns, inventory) meet the stricter 95/95/90, and reviews meets 90/80.
- `jobs/sweeper.ts` is no longer excluded from coverage, because the sweeper job test now covers it.

**Below target:** three critical files are short of the 90% branch target:

| File | Branches now | Floor until phase 3 |
|---|---|---|
| `lib/idempotency.ts` | 78.6% | 78% |
| `middleware/auth.ts` | 88.5% | 88% |
| `lib/auth.ts` | 85.7% | 85% |

Their thresholds are set at today's level so the gate can't go backwards. The missing branches are defensive ones that HTTP tests can't reach, for example a record that disappears between insert and read, or `guard: currentUser` without `requireAuth`. Phase 3 unit tests should bring them up to 90%.

### D-50: Known bugs are pinned, not fixed, by the test work

**Decision:** When a test finds a bug, the test keeps the *correct* expectation and is marked `it.fails`, with a comment pointing to the bug list below. The suite stays green. When the bug is fixed, the test starts failing, and that's the signal to change `it.fails` back to `it`. Fixing the bug itself is a separate change.

#### Bugs found by the test suite

| ID | Bug | Found by | Impact |
|---|---|---|---|
| B-1 (**fixed**, D-52) | Concurrent `POST /cart/items` for the same user returns `500 INTERNAL`. `cart.upsert` and `cartItem.upsert` race on their unique constraints. The read-then-write `existing.quantity + n` can also lose units. | `cart-checkout.test.ts`, race test "concurrent add-to-cart" | A double-click or a retry gives the customer a 500 error and the wrong quantity in the cart. It doesn't affect stock or money. |

### D-51: Unit tests and the phase 3 coverage gate

**Files:** `backend/tests/unit/*.unit.test.ts`, **112 tests**, all passing. They need no database or HTTP. Where a function talks to Prisma or the logger, those modules are mocked with `vi.mock`.

| File | Tests | What they check |
|---|---|---|
| `pure-helpers.unit.test.ts` | 81 | **JWT:** round-trip, plus 11 kinds of invalid token (string payload, sub 0, negative or fractional sub, missing sub or role, unknown role, HS384, expired, tampered, empty). **Errors:** the HTTP status for each of the 27 error codes, the helper constructors, singular and plural messages for `insufficientStock`, and 9 `isUniqueViolation` cases. **Validation:** a null or missing body is parsed as `{}`, `(root)` and nested field paths, `queryBool`, pagination maths. **`paymentStatus`** at each threshold. **`isOverdue`** at the boundary (equal to now counts as overdue). Order visibility per role. `returnedQuantity` and `refundable`. **`parseIfMatch`:** 10 forms (`*` and lists are invalid). `etagOf`. **DTOs** never return `passwordHash`, `ratingSum`, `paymentId` or `providerRef`. **Mock provider:** succeed, decline, refund. `isStaff`. |
| `idempotency.unit.test.ts` | 11 | First use creates a record for that user and route and stores the response. A missing or non-UUID key is rejected before touching the DB. A non-unique DB error is rethrown. **A record that vanishes between the insert and the read is retried.** **The engine gives up after 3 attempts with `IN_PROGRESS`.** **Losing the race to take over a stale lock gives `IN_PROGRESS`.** A completed record with no stored status replays as 200. No body is stored as `null`. A failing handler releases the key. The fingerprint ignores key order at every depth, but array order and value types count. Purge cutoff is 30 days. |
| `middleware-config.unit.test.ts` | 15 | `requireRole` with no user attached gives `FORBIDDEN`. `currentUser` with no user gives `UNAUTHENTICATED`. Error envelope: `details` appear only when set. All 4 body-parser error types are handled. Unknown errors (Error, a string, null, an unknown `type`) give 500 `INTERNAL` with the message hidden and the error logged. **Env:** an invalid environment logs the problem fields and exits with code 1. Defaults and number coercion. |
| `sweeper.unit.test.ts` | 5 | Runs at start, then every 60 s, and `stop()` ends it. A slow run makes the next ticks skip. A failed run is logged and the next tick still runs. Purges are logged only when something was purged. The timer is `unref`'d so it doesn't keep the process alive. |

**Result:** 246 tests: 245 pass and 1 is an expected failure (B-1). Coverage is **99.1% lines, 98.8% statements, 98.2% functions, 97.8% branches**. `lib/idempotency.ts`, `lib/auth.ts` and `middleware/auth.ts` are now at 100% branch coverage, so the temporary floors from D-49 are removed.

**Phase 3 gate** (in `vitest.config.ts`, enforced in CI):

| Scope | Lines | Statements | Functions | Branches |
|---|---|---|---|---|
| Overall | 80 | 80 | 80 | 75 |
| Orders, payments, refunds, returns, inventory | 95 | — | 95 | 90 |
| `lib/idempotency.ts`, `lib/auth.ts`, `middleware/auth.ts` | 95 | — | 95 | 90 |
| Reviews | 90 | — | — | 80 |

**Not covered, on purpose:**

- `middleware/rateLimit.ts` handler: rate limiting is deferred (D-45).
- `orders.service.ts` `assertOrderVisible` was dead code and has been removed.
- `payments.service.ts`: the `mockOutcome` check that only applies with a non-mock provider. No real provider exists yet (D-24).
- The fallback `catch` rethrows in `users`, `products` and `reviews` services, and `req.body ?? {}` fallbacks in two routes. These are defensive one-liners. Mocking Prisma for each would add little.

### D-52: Fix B-1 with an atomic upsert

**Decision:** `POST /cart/items` becomes a single `INSERT … ON CONFLICT ("cartId", "productId") DO UPDATE SET quantity = "CartItem".quantity + EXCLUDED.quantity` statement, and the `Cart` row is created the same way. The 999 cap and the stock check move into the statement's `WHERE`, or into a check after the write in the same transaction. We are not taking a lock on the cart row.
**Why:** A single statement can't race with itself, so the 500 errors and the lost units both go away without adding a lock to a hot path.
**Status:** Done. `cart.service.ts` `addItem` now runs two `INSERT … ON CONFLICT` statements in one transaction. The 999 cap is in the upsert's `WHERE`, and the stock check runs on the merged quantity the statement returns. The `it.fails` test is a normal regression test again. A second race test checks that concurrent adds never take a line past its stock or past 999.

### D-53: CI pipeline for tests

**Decision:** The `backend` job in `.github/workflows/ci.yml` runs these steps against a Postgres 16 service, using the `shop_test` database through `TEST_DATABASE_URL`:

1. `npm ci`
2. `npm run typecheck`
3. `npm run build`
4. `npm run test:coverage`

The last step runs every integration and unit test (247 tests) and enforces the phase 3 thresholds in `vitest.config.ts` (D-51). A failing test or a missed threshold fails the job. Rate limits are raised for tests by `tests/setupEnv.ts`, so CI needs no extra environment variables.
**Triggers:** every pull request, and pushes to `main`. The local branch was renamed from `master` to `main` so that pushes trigger CI.
**To make it a merge gate:** mark the `Backend (typecheck, build, test)` job as a required status check in the branch protection settings for `main`. That's a GitHub setting, not part of the repo.
**Result when D-53 was written:** 247 of 247 tests passed. Coverage was 99.3% lines, 99.1% statements, 98.6% functions and 98.2% branches.

### D-54: End-to-end tests

**Decision:** `backend/tests/e2e/journeys.e2e.test.ts` has 8 tests. Before they run, it truncates `shop_test`, runs the **real seed script** (`prisma/seed.ts`), and starts the **real server** (`src/server.ts`) as a child process on a free port. It then talks to the server with `fetch`, the way a real client would. `ORDER_EXPIRY_SWEEP_SEC=1`, so one journey can watch the server's own background sweeper expire an order.

The journeys:

1. A customer browses, buys (with a checkout retry), pays after a decline, receives the order and reviews it.
2. An unpaid order is expired by the background job.
3. An admin hires an operator, who takes a phone order.
4. A damaged-item return and its refund.
5. Cancelling a paid order.
6. Admin shop operations (create, edit conflict, restock retry, banning a customer).
7. The error envelope over the network.
8. Clean shutdown on SIGTERM.

**Why:** Integration tests run the app in the same process. Only E2E tests check what they can't: the process starting up, the seed script, the sweeper actually being scheduled, network behaviour, and shutdown.
**How it runs:** It's in the normal `npm test` run, so CI runs it too. Its code coverage isn't counted, because it runs in a separate process.

### D-55: Fewer unit tests

**Decision:** Unit tests went from 112 to 17. 95 were removed because an integration or E2E test already checks the same behaviour through real requests. For example: error codes, token checks, payment-status labels, visibility rules, `If-Match` parsing, the absence of private fields, the mock provider, and pagination. The `pure-helpers` file was deleted, and `middleware-config` was renamed `edge-cases`. A unit test is kept **only** when a real request can't create the situation:

- `idempotency.unit.test.ts` (6): a DB outage, a record vanishing between the insert and the read, retries running out, losing a stale-lock takeover, a replay with no stored status, and a handler returning no body.
- `edge-cases.unit.test.ts` (8): `requireRole` and `currentUser` with no user attached, encoding and charset parser errors, unknown errors never leaking their message, string-payload tokens, unusual duplicate-key error shapes, invalid env at startup, and env defaults.
- `sweeper.unit.test.ts` (3): the schedule and stop, no overlapping runs, and recovering from a failed run.

**Result:** 160 tests (135 integration, 8 E2E, 17 unit), all passing in 3 runs in a row. Coverage is 99.3% lines, 99.1% statements, 98.6% functions and 97.8% branches. The cut cost under half a point of branch coverage, and every D-51 threshold still passes.
**Also:** `isStaff` in `middleware/auth.ts` was never used, so it was removed.
**Rule from now on:** test behaviour through HTTP first. Add a unit test only for a branch HTTP can't reach, and say why in the test.

---

### D-56: Gap tests G-1 to G-7

- **G-1:** idempotency tested on all six endpoints, with one table-driven file.
- **G-2:** DB CHECK and UNIQUE constraints tested with direct SQL.
- **G-3:** concurrent sweepers.
- **G-4:** a full 43 × 4 permission matrix, judged by error code (UNAUTHENTICATED, FORBIDDEN or allowed), which must list every operation in openapi.yaml.
- **G-5:** every integration-test response is validated against `docs/openapi.yaml` (ajv) in an `afterEach`. This exposed 8 undocumented 400/401/403 responses, which were added to the spec (the spec was fixed, not the code).
- **G-6:** receiving a return racing checkout.
- **G-7:** small spec checks folded into existing files.
- New dev dependencies: `ajv`, `ajv-formats`, `yaml`.
- Result: 243 tests, 99.1% line coverage.
- G-8 stays deferred. G-9 (Stryker) is still open.

---

## Open questions

Testing:

- Should there be a "last active admin" rule? Two admins can currently disable each other at the same moment and lock everyone out. The seed script is the only way to recover.

Release 2:

- Should operators see **all** customers' orders, to support customers by phone? It is currently limited to the orders they placed (D-10).
- Should changing a password revoke existing tokens? It currently doesn't; tokens expire within an hour.
- Should hidden reviews be visible to their author with a "hidden" notice, or silently? It is currently visible with `status: HIDDEN`.
- Is a 15-minute payment window and a 30-day return window right for the business?

Release 1:

- Do we need order cancellation that restores stock in v1? It is currently **no**.
- Should operators see stock counts, or just in stock / out of stock? It is currently **exact counts**.
