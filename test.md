# Test Definitions

This file defines every test in the e-commerce backend:

- what each test is for
- how it should behave when the suite is healthy
- what counts as **right** (a pass) and what counts as **wrong** (a failure, and what that failure tells you)

It also lists the tests that are **still missing**.

The plain-English explanation of each test is in [docs/test-report.md](docs/test-report.md). The reasons behind the test design are in [decision.md](decision.md) (D-39 to D-55).

## 1. What every test must do

These rules apply to every test. A test that breaks one is a bad test, even if it passes.

| Rule | Right | Wrong |
|---|---|---|
| **Independent** | The test sets up its own data. Integration tests start from an empty database (`resetDb` in `beforeEach`). The test passes alone or in any order. | It relies on data left by another test, or only passes when run after another test. |
| **Deterministic** | It gives the same result every run. Races assert an *invariant* ("exactly one wins", "stock adds up"), never *which* request wins. Time comes from the fake clock with an **absolute** time, never "now + offset" computed twice. | It passes sometimes and fails sometimes ("flaky"). Treat a flaky test as a bug, and fix the test or the code. |
| **Checks outcomes, not just status codes** | It checks the HTTP answer **and** the side effects in the database: stock, ledger rows, money, record counts. | It only checks `status === 200`. The code could do the wrong thing and the test would still pass. |
| **Checks that failures change nothing** | Every rejected request is followed by a check that stock, money and rows are unchanged. | It checks the error code but not that the database was left untouched. |
| **One reason to fail** | Each test has one purpose, named in its title. When it fails, the title tells you what broke. | A test checks many unrelated things, so a failure doesn't tell you where to look. |
| **Real where it matters** | Integration and E2E tests use real Postgres, real transactions and real row locks. Mocks appear only in unit tests, and only for situations HTTP can't create (D-55). | Mocking the database in a test about locking or money. |
| **Fast enough** | It stays inside the budget in §2. | It gets slower over time. Usually the cause is real bcrypt or an unnecessary `sleep`. |
| **Cleans up** | Fake timers are restored in `afterEach`, and E2E kills its server process. | It leaks a fake clock or a running process into the next test. |

## 2. Speed budgets

These were measured on 8 December 2026. A file that goes more than 50% over its budget should be investigated.

| File | Tests | Total time now | Budget | Slowest test now |
|---|---|---|---|---|
| `auth-users.test.ts` | 27 | 16.6 s | 20 s | 3.1 s (creating 3 users uses real bcrypt, cost 12) |
| `cart-checkout.test.ts` | 23 | 3.9 s | 6 s | 0.3 s |
| `order-lifecycle.test.ts` | 22 | 8.4 s | 12 s | 1.3 s |
| `products-inventory.test.ts` | 17 | 2.1 s | 4 s | 0.2 s |
| `refunds.test.ts` | 10 | 2.2 s | 4 s | 0.7 s |
| `returns.test.ts` | 15 | 4.4 s | 6 s | 0.7 s |
| `reviews.test.ts` | 13 | 4.4 s | 6 s | 0.8 s |
| `idempotency-sweeper.test.ts` | 8 | 0.9 s | 2 s | 0.2 s |
| `e2e/journeys.e2e.test.ts` | 8 | 7.3 s + about 5 s startup | 20 s | 2.2 s |
| `unit/*` | 17 | under 0.1 s | 1 s | under 0.01 s |
| **Whole suite** (`npm run test:coverage`) | **160** | **about 40 s** | **90 s** | |

## 3. How to read the tables

- **Right** is what must happen for the test to pass. That's the correct behaviour of the app.
- **Wrong** is what a failure looks like, and what it most likely means is broken in the app.
- 🏁 marks a race test. It fires requests at the same moment and checks an invariant.
- 🕒 marks a fake-clock test.

---

## 4. Integration tests (real app in-process, real Postgres)

### 4.1 `auth-users.test.ts`: sign-up, login, tokens, users (27)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Health needs no token | 200 `{status:"ok"}` with no login. | 401: health was moved behind auth, so monitoring breaks. |
| Unknown route | 404 `NOT_FOUND`, and `error.requestId` equals the `X-Request-Id` header. | A different shape, or IDs don't match: the error handler or request-ID middleware is broken. |
| Request ID safety | A safe ID is echoed back. An unsafe one is replaced with `req_` plus 12 hex characters. | An unsafe ID is echoed: log injection is possible. |
| Bad or huge body | Both get 400 `VALIDATION_ERROR`, and huge bodies say "Request body too large". | 500: body-parser errors aren't mapped, so the server looks like it crashed. |
| No `X-Powered-By` | Header absent. | Present: `app.disable('x-powered-by')` was removed. |
| Register creates a customer | 201. Email trimmed and lowercased. Role `CUSTOMER`. Token works. No `passwordHash` in the response. | The password hash is returned (data leak), or the email isn't normalised (duplicate accounts). |
| Can't choose a role | 400 and zero users. | 201: **anyone can become admin**. Critical. |
| Validation details | 400 listing `email`, `name` and `password`. | Fields missing from the details: clients can't show the user what to fix. |
| Duplicate email (any case) | 409 `EMAIL_TAKEN`. | 201: two accounts for one email. |
| 🏁 5 sign-ups with the same email | Exactly one 201 and four 409, and 1 user in the DB. | Any 500, or 2+ users: the unique constraint is missing or the error isn't caught. |
| Token shape | HS256, `sub` = user id, `role`, lifetime exactly 3600 s. No hash in the response. | A different algorithm or lifetime: the token config drifted from the spec. |
| All login failures look alike | Same 401 code **and message** for a wrong password, an unknown email and a disabled account. | Different messages: attackers can find out which emails exist. |
| Login body strict | Missing or extra fields give 400. | 200 or 500: validation was weakened. |
| No token | 401 `UNAUTHENTICATED`. | 200: a protected route lost its guard. |
| 8 forged tokens rejected | Every one gives 401. Basic auth is refused. | Any 200: **token forgery is possible**. Critical. |
| Guests on public routes | Guest 200. Bad token 401. | A bad token treated as a guest: a broken token is silently ignored. |
| Disable cuts off at once | 200, then 401 after disabling. | Still 200: disabled users keep access until their token expires. |
| Role read from the DB | The demoted operator loses access. The promoted customer gains it. | Old token rights still apply: the role is read from the token. |
| Edit profile | Name trimmed. Role and email edits get 400. The role is unchanged in the DB. | A role edit accepted: privilege escalation. |
| Change password | Wrong current password gives 401. A short new one gives 400. Success gives 204. The old password then fails and the new one works. The old token still works (documented behaviour). | The old password still works: the hash wasn't updated. |
| Customers blocked from `/users` | 403 on all 4 routes. Guests 401. | Any 200: customers can read or change other users. |
| Operators see only customers | The list has customers only. `role=ADMIN` gives 403. Getting an admin gives 404. Create or edit gives 403. | Staff are visible to operators. |
| Admin list, search, pages | Filters, case-insensitive search and `meta` are right. Bad params give 400. | Wrong totals or pages: pagination maths is broken. |
| Admin get user | 200 without a hash. 404 for a missing user. 400 for a bad id. | 500 on a bad id: the id isn't validated. |
| Admin creates users | Each role is created and can log in. Duplicate gives 409. Missing role gives 400. | The created user can't log in: the password is hashed wrongly. |
| Admin edits users | Fields change. Empty, unknown or missing gives 400/400/404. | An email edit accepted: an account takeover risk. |
| No self-lockout | Own role change or self-disable gives 409 `SELF_MODIFICATION`. Renaming yourself is fine. Disabling another admin is fine. | 200: the last admin can lock everyone out. |

### 4.2 `products-inventory.test.ts`: catalogue and stock (17)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Admin creates a product | 201, `ETag W/"1"`, `ratingSum` hidden. One `INITIAL` ledger row (`+7`, `stockAfter 7`). None when stock is 0. | No ledger row: stock can't be reconciled. `ratingSum` shown: an internal field leaks. |
| Duplicate SKU | 409 `SKU_TAKEN`. Still 1 product and 1 ledger row. | A second ledger row: a failed create left stock history behind (no transaction). |
| 8 invalid bodies | All 400. No products. | Any 201: bad data enters the catalogue. A `stockQuantity` field accepted means stock bypasses the ledger. |
| Guest browsing | Search, filter, sorts and pages return exactly the expected ids. Inactive products are hidden. | A hidden product appears, or the order is wrong. |
| `includeInactive` | Only admins get inactive products. Bad params give 400. | Operators or guests see inactive products. |
| Get one product | ETag. Missing gives 404. Inactive gives 404 except for admins. Bad id gives 400. | An inactive product is visible to shoppers. |
| Edit and If-Match | Version and ETag go up. All 3 formats accepted. A stale or garbage tag gives 412 with `currentETag`. Without the header the edit applies. | A stale edit applies: lost updates between admins. |
| Non-editable fields | Stock, SKU and version give 400. Stock unchanged. Missing product gives 404. | Stock edited directly: the ledger no longer reconciles. |
| Sales don't bump the version | After a sale and a restock, still version 1. | The version changes: busy products' edits keep failing with 412. |
| Permissions | Customer and operator 403 on all writes and the ledger. Guest 401. Stock unchanged. | Non-admins can change stock. |
| Add and remove stock | Stock 10 → 15 → 12 → 0. Ledger newest first with the right `stockAfter`. 404s for missing products. | `stockAfter` wrong: the ledger can't be trusted. |
| NEGATIVE_STOCK and bad reasons | 409 with `available`. System reasons and bad deltas give 400. Stock 2 and no rows. | Negative stock accepted, or a system reason faked by a client. |
| Key required, replay once | No key or a bad key gives 400. A replay (keys in any order) returns the same body with the header. Stock 14 with 1 row. | Stock 18: **a retry applied twice**. |
| Key reuse rules | Different body gives 422. Another product or another user is independent. After a 409, the same key works once the cause is fixed. | A 4xx stored: the client is forced to make a new key. A scope leak: one user's key blocks another's. |
| 🏁 8 concurrent removals | Exactly 3 succeed. Stock 1. Ledger `[7,4,1]` and it sums correctly. | Stock below 0, or 4+ succeed: **overselling of stock**. |
| 🏁 Same key ×5 at once | Exactly one real 201. The others replay or get `IN_PROGRESS`. Stock 5 with 1 row. | Stock 10+: a concurrent retry applied twice. |
| 🏁 Two admins, same If-Match | One 200 and one 412. Final price equals the winner's. Version 2. | Both 200: a lost update. |

### 4.3 `cart-checkout.test.ts`: cart and placing orders (23)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Cart basics | Empty cart shape is exact. 2+3 merge to one line of 5. Total follows a price change. | Two lines for one product, or an old price in the total. |
| Edit lines | Update, remove and clear work. Missing line gives 404. Clearing with no cart gives 204. | 500 on a missing cart. |
| Limits | 0, −1, 1000 and 1.5 give 400. 999 + 1 gives 400 on `quantity`. Missing 404, inactive 422. | An over-999 line accepted: the DB CHECK would 500 later. |
| Checks stock, doesn't hold it | Over-stock gives 409 with `requested`/`available`. Stock unchanged. Another user can take it. | Stock dropped by a cart add: carts reserve stock against D-07. |
| Problem lines flagged | Both lines `isAvailable:false`. `canCheckout:false`. | A flag missing: customers find out only at checkout. |
| Private carts | Guest 401. Another user sees an empty cart and gets 404 on a delete. | One user sees another's cart. |
| Successful checkout | `PENDING_PAYMENT`, deadline about 15 min, totals, snapshots. Stock 8 and 0. Two `ORDER` ledger rows. Cart emptied. | Any missing side effect. In particular, stock not taken means **overselling**. |
| Snapshots survive edits | The order keeps the original name and price after a product edit. | Order history changes when the catalogue changes. |
| `CART_EMPTY` | 422, with no cart and with an emptied cart. | 500 or 201: an empty order. |
| `PRODUCT_INACTIVE` | 422 naming the inactive line. Stock and order count unchanged. | A partial order created. |
| `INSUFFICIENT_STOCK` | 409 listing **both** short lines with numbers. Nothing changed. Cart still has 3 lines. | Only the first problem reported, or the cart emptied on failure. |
| `PRICE_CHANGED` | 409 with expected and actual totals. Bad bodies 400. The right total gives 201. | A checkout at a price the customer never saw. |
| On-behalf rules | Customer with `customerId` gets 400. Staff without it get 400. Admin, disabled or missing customer gets 422. | An order placed for a staff account or a disabled user. |
| On-behalf flow | The operator's cart is used. The order has the customer and `placedBy`. The customer's own cart is untouched. The customer can see it. | The customer's cart is emptied: the wrong cart was used. |
| Checkout idempotency | Replay gives the same 201 body with the header. 1 order. Stock 8. A different body gives 422. No key gives 400. | 2 orders: a **double order on retry**. |
| Order visibility | Each role sees exactly the expected ids. Others get 404. `customerId` is ignored for non-admins. Bad status gives 400. | A customer sees another customer's order. |
| 🏁 6 buyers, stock for 2 | Exactly 2 × 201. The rest `INSUFFICIENT_STOCK`. Stock 1. Ledger reconciles. | 3+ orders: **overselling**. |
| 🏁 Opposite cart orders | All 6 get 201. Stock 94/94. No timeout. | A timeout or 500: a deadlock (locks not taken in id order). |
| 🏁 One user, 3 keys | One 201 and two `CART_EMPTY`. 1 order. | 2+ orders from one cart: the cart lock is missing (D-16). |
| 🏁 Same key ×5 | One order id. The rest replay or `IN_PROGRESS`, **never** `CART_EMPTY`. | `CART_EMPTY` on a retry: the key isn't re-checked after the lock. |
| 🏁 Checkout vs admin removal | Every answer is 201 or 409. Stock ≥ 0. Ledger reconciles. | Negative stock or a ledger mismatch. |
| 🏁 Add 1 ×5 at once | All 200. Line = 5. | A 500 or a line under 5: **bug B-1 has returned**. |
| 🏁 Fast adds past limits | Stock 7, adds of 2: exactly 3 succeed, line 6. Adds of 400: 2 succeed, line 800. | A line past stock or past 999. |

### 4.4 `order-lifecycle.test.ts`: pay, expire, cancel, fulfil (22)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Successful payment | 201 `SUCCEEDED` with a `mock_ch_` ref. Order `PAID`, `paidCents 2000`, `paidAt` set, `expiresAt null`. Payment listed. | The order still has a deadline: the sweeper could expire a paid order. |
| Decline | 201 `FAILED CARD_DECLINED`. Order still pending. A retry with a new key succeeds. Payments listed `[FAILED, SUCCEEDED]`. | A decline gives 4xx (not stored, a retry could double-charge), or the order is blocked. |
| No double pay, no client amount | PAID or CANCELLED gives 409 with the status. Sending `amountCents` gives 400. | A second charge, or the client sets the price. |
| Who can pay | Strangers and other operators get 404. The owner, the placing operator and admins can pay. | A stranger pays, or learns the order exists (403 instead of 404). |
| Body and key | 4 bad bodies and a missing key give 400. Zero payments. | A payment row created for a bad request. |
| Payment replay | The same body is replayed with the header. A different outcome with the same key gives 422. 1 payment. | 2 payments: **a double charge on retry**. |
| 🕒 1 ms before the deadline | Payment `SUCCEEDED`. | Refused: the deadline is cut short (`<` and `<=` mixed up). |
| 🕒 At the deadline | GET shows `EXPIRED`. Stock back with an `ORDER_RELEASE` row (actor null). Pay gives 409 `ORDER_EXPIRED`. Zero payments. Ledger reconciles. | Payment accepted after the deadline, or stock not returned. |
| 🕒 Paying an unseen overdue order | 409 `ORDER_EXPIRED`. DB status `EXPIRED`. Stock back. | DB still `PENDING`: the expiry was rolled back with the failed payment (D-36). |
| 🕒 Lists and actions after the deadline | List shows `EXPIRED`. Filtering pending returns none. Cancel and fulfil give 409 `{status:EXPIRED}`. | An overdue order shown as payable. |
| Sweeper, 120 overdue | First run returns 120, second returns 0. Fresh order still pending. Stock 999. | 100: batching stops after one batch. 240 stock: double release. |
| Cancel pending | 200 `CANCELLED` with the reason. Stock back. A repeat cancel gives 200 unchanged. 1 release row. No refunds. | 2 release rows: a repeat cancel returns stock twice. |
| Cancel paid | Stock back. Full `CANCELLATION` refund. `REFUNDED`. Money consistent. | A paid cancel with no refund: **the customer loses money**. |
| Who can cancel | Strangers and other operators get 404. Reason over 500 gives 400. Admin and placing operator can. | A stranger cancels someone's order. |
| Fulfil rules | Customer 403. Pending 409. Paid gives `FULFILLED`. A repeat keeps `fulfilledAt`. Fulfilled can't be cancelled. | Unpaid goods shipped, or a shipped order cancelled and refunded. |
| Who can fulfil | Operators only for orders they placed. Cancelled gives 409. | An operator ships other operators' orders. |
| 🏁 Pay vs sweeper ×5 | Each order is `PAID` or `EXPIRED` matching the pay answer. None left pending. Ledger reconciles. | A paid **and** released order, or one stuck pending. |
| 🏁 Pay vs cancel ×5 | Final `PAID` or `CANCELLED`. A cancelled paid order is fully refunded. ≤1 successful payment. Stock matches. | Paid and cancelled without a refund, or stock released twice. |
| 🏁 4 payments, different keys | Exactly one 201. The rest `INVALID_ORDER_STATE`. 1 payment. | 2+ charges. |
| 🏁 3 cancels | All 200. 1 release row. Stock 10. | Stock 13: a double release. |
| 🏁 Cancel vs fulfil | One 200 and one 409. Cancelled means refunded with stock back. Fulfilled means no refund. | Both succeed: shipped and refunded. |
| 🏁 Cancel vs sweeper vs GET | `EXPIRED`. 1 release row. Stock 10. | 2+ release rows. |

### 4.5 `refunds.test.ts`: money back (10)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Partial then full | 201 `MANUAL`, reason trimmed, internals hidden. `PARTIALLY_REFUNDED` then `REFUNDED`. Order still `PAID`. Stock unchanged. Both refunds linked to the payment. | The order status changes, or stock moves on a manual refund (against D-30). |
| Exceeds paid | 422 with `requestedCents`/`refundableCents`. After full, 1 cent gives 422. `refundedCents` 2000. | Any amount over paid accepted. |
| Fulfilled ok, unpaid refused | Fulfilled order refundable and stays `FULFILLED`. Pending and cancelled-unpaid give 409. Missing gives 404. | A refund on an order that was never paid. |
| Release 1 order | 201. `paymentId` null. | 500: old orders can't be refunded. |
| Cancel after partial | Refunds `[MANUAL 700, CANCELLATION 1300]`. | 2000 refunded on cancel: a 2700 total, **over-refund**. |
| Cancel after full | 1 refund row. Stock back. | A zero-amount refund row. |
| Only admins | Customer and operator 403. Guest 401. List follows visibility. Zero refunds. | A customer refunds themselves. |
| Body, key, replay | 5 bad bodies 400. No key 400. Replay same with header. Different body 422. `refundedCents` 300. | 600: **a double refund on retry**. |
| 🏁 6 × 700 on 2000 | Exactly 2 succeed. The rest `REFUND_EXCEEDS_PAID`. 1400. | 2100+: over-refund under load. |
| 🏁 Refund vs cancel ×4 | `CANCELLED` and exactly 2000 refunded. | Over 2000. |

### 4.6 `returns.test.ts`: returns (15)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Full journey | `REQUESTED` (owed 2500). `returnedQuantity` 2. Approve with a note. Receive gives `REFUNDED` 2500. Item A restocked, B not. 1 `RETURN` ledger row. 1 `RETURN` refund. Order still `FULFILLED`. | Restocking a damaged item, a wrong refund, or the order status changing. |
| Receive replay | Same key: same body with the header. A new key gives 409 `{status:REFUNDED}`. Stock 8. 1 refund. | A second refund or restock. |
| Capped refund | After 3000 refunded, owed 1000 pays 500. Next return pays 0 with no refund row. Total 3500. | A refund over paid via returns. |
| Who can request | Admin and operator 403. Stranger 404. `PAID` (not fulfilled) gives 409. Zero returns. | A return on goods never shipped. |
| 🕒 30-day window | At exactly 30 days, 201. At +1 ms, 422 with `windowEndedAt`. | Off by one at the boundary. |
| Line validation | Duplicate and foreign lines give 400 with the exact field paths. Empty, 0 qty or unknown reason give 400. No key gives 400. | A return for items from another order. |
| Quantity tracking | 2 then 2 of 3 gives 422 `returnable:1`. Rejected or cancelled frees it. Refunded holds it. | **The same item returned twice.** |
| Customer withdraw | Staff 403. Cancel, then repeat is a no-op. Approve after gives 409. Approved can't be withdrawn. | Withdrawing after approval. |
| Approve and reject | Non-admin 403. Reject needs a note. Repeats are no-ops. The opposite decision gives 409. Rejected can't be received. | A decision flipped after it's made. |
| Receive rules | Before approval 409. Missing, duplicate or foreign lines 400. Customer 403. Missing 404. No refunds. | A partial receipt accepted. |
| Visibility | Customer own, admin all, operator 403. Status filter. Stranger 404. | Customers see others' returns. |
| 🏁 5 requests at once | One 201. The rest `RETURN_QUANTITY_EXCEEDED`. 2 held. | 4+ held: over-return. |
| 🏁 3 receives at once | One 200 and two 409. 1 refund. Stock 9. 2000. | A double refund. |
| 🏁 Approve vs withdraw | One 200 and one 409. The final state matches the winner. | Both succeed. |
| 🏁 Receive vs manual refund ×3 | Money consistent. Total ≤ 3500. Return `REFUNDED`. | Over 3500. |

### 4.7 `reviews.test.ts`: reviews and ratings (13)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Verified buyer reviews | 201 `PUBLISHED`. Product `ratingCount 1, average 4`. Version still 1. | The rating doesn't update, or the version bumps. |
| Not a verified buyer | No order, a paid-not-fulfilled order, or a different product gives 403. An operator-placed order counts. Staff 403. Guest 401. | **Fake reviews possible.** |
| One each, validation | 6 bad bodies 400. Second review 409. Missing or inactive product 404. Rating consistent. | Two reviews from one buyer. |
| Reading | Hidden excluded. Sorts and paging right. Bad sort 400. Inactive product 404 except admin. | A hidden review visible. |
| Average and filters | 5, 4, 4 gives 4.3. `sort=rating` puts unrated last. `minRating=4` returns only the good product. | Rounding or sort wrong. |
| Edit own | Rating 2→5 gives average 5. Others (including admin) 404. Empty or `status` 400. | An admin edits a customer's words. |
| Edit a hidden review | Stays `HIDDEN`. Count 0. Re-showing counts 5. | A hidden review counted. |
| Delete | Others 404. Author or admin can delete. Averages update. Count 0, average null. Re-review allowed. | A stale average after a delete. |
| Moderation | Non-admin 403. Bad status 400. Missing 404. Hide and show with no-op repeats. Count follows. | Hiding doesn't remove the rating. |
| Admin list | Total 2. Hidden filter. Product filter. Bad status 400. Customer 403. | Customers access moderation. |
| 🏁 4 duplicates | One 201 and three `ALREADY_REVIEWED`. Count 1. | 2+ reviews, or a 500. |
| 🏁 8 reviewers | All 201. Stored count, sum and average equal the recomputed values. | The aggregate drifts under load. |
| 🏁 Edits, hides, deletes mixed | Stored rating equals the recomputed published values. | Drift: the rating update isn't in the same transaction. |

### 4.8 `idempotency-sweeper.test.ts`: retry engine and cleaner (8)

| Test | Right | Wrong (and what it means) |
|---|---|---|
| In progress | Same key gives 409 `IN_PROGRESS`. A different body gives 422. | A duplicate runs in parallel. |
| Stale takeover | 201, stock 11, record `COMPLETED`, then replay. | Stuck forever after a crash. |
| 🕒 Lock expires at 60 s | 409, then 201 after +61 s. | Never expires, or expires too early. |
| Errors free the key | Zero records after a 409. | A failed request blocks honest retries. |
| Route scoping | The same key on checkout then payment gives both 201 and no replay. | The payment returns the checkout's response. |
| 🕒 30-day retention | Day 29 replays. Day 31 is new (stock 12). 1 record. | An expired key blocks, or a live key is forgotten. |
| 🕒 Purge | Deletes 2 old records and keeps 1 new one. Second purge 0. | Deletes live records. |
| Real sweeper job | Order `EXPIRED`, records purged, stock 10, within 5 s. | The job doesn't run on start. |

## 5. End-to-end tests (real server process, `e2e/journeys.e2e.test.ts`, 8)

These run against `src/server.ts` started as a child process, seeded by `prisma/seed.ts`, with the sweeper every 1 s.

| Test | Right | Wrong (and what it means) |
|---|---|---|
| Buy and review | The 3 seeded SKUs are listed. Cart 2400. Checkout replay returns the same id. Decline then succeed. Fulfil. Review shown. Stock 48. Rating 5. | Any step fails: a broken user journey or broken wiring in the real server. |
| Expiry by the real job | Without API calls, the DB shows `EXPIRED` within 10 s. Stock 100. Pay 409. | The sweeper isn't started by `server.ts`, or the interval is wrong. |
| Phone order | Operator created, logs in, finds the customer, orders for them. The customer sees it and pays. The operator sees `PAID`. | Staff and customer flows don't connect. |
| Return and refund | `REQUESTED` → `APPROVED` → `REFUNDED` 2000. Order `PARTIALLY_REFUNDED`. Stock unchanged (damaged). | Money or stock wrong end to end. |
| Cancel paid | `CANCELLED`, `REFUNDED` 1200. Stock restored. | The customer loses money. |
| Run the shop | ETag 1. Edit 200, stale 412. Restock replay with the header. Stock 15. 2 ledger rows. The banned customer's token and login both 401. | Admin operations broken over real HTTP. |
| Error envelope | 404 envelope with a matching request ID. Malformed JSON 400. | Clients get non-standard errors. |
| Clean shutdown | Exits within 10 s on SIGTERM. Health then refuses connections. | It hangs on shutdown: deploys are slow or killed mid-request. |

## 6. Unit tests (code alone, no DB or HTTP, `unit/`, 17)

Kept only for branches a real request can't reach (D-55).

| Test | Right | Wrong (and what it means) |
|---|---|---|
| **idempotency** (6): DB outage | Error rethrown. Handler not run. | Error swallowed: silent data loss. |
| Record vanishes | Retries, creates, runs once. | Crash or a duplicate run. |
| 3 attempts | `IN_PROGRESS` after exactly 3 creates. | An endless loop. |
| Lost takeover | `IN_PROGRESS`, using a guarded `updateMany`. | Two workers both run the request. |
| No stored status | Replays 200 with the header. | 500 on older records. |
| No body | Stores `null`. | A crash on empty responses. |
| **edge cases** (8): role guard, no user | `FORBIDDEN`. | A miswired route lets anyone in. |
| `currentUser`, no user | Throws `UNAUTHENTICATED`. | Crashes with a TypeError. |
| Encoding/charset errors | 400 `VALIDATION_ERROR`. | 500. |
| Unknown errors ×4 | 500 `INTERNAL`, generic message, logged. | **The internal message (possibly a secret) is sent to the client.** |
| String-payload token | `null`. | A crash or acceptance. |
| Duplicate-error shapes ×5 | Correct true/false for each. | Duplicates become 500s. |
| Invalid env | Logs the bad fields and exits with code 1. | The server starts misconfigured. |
| Env defaults | 15 min, 30 days, mock, port coerced. | Wrong defaults in production. |
| **sweeper** (3): schedule | Runs at 0 s and 60 s (not 59.999). `stop()` ends it. | Runs too often or never stops. |
| No overlap | A slow run blocks the next ticks. | Two sweeps fight over locks. |
| Error recovery | Logged, and the next tick still runs. | One failure stops expiry forever. |

---

## 7. Missing tests (found in the recheck)

The recheck compared the suite against all 43 OpenAPI operations (all are called), every error code (all are asserted except the deferred `RATE_LIMITED`), and the spec's acceptance list (§17). These gaps remain, highest priority first. They're defined here so they can be written to the same standard.

| ID | Priority | Missing test | Right | Wrong (and what it means) |
|---|---|---|---|---|
| G-1 | Done ✅ (was **High**) | **Idempotency on all six endpoints** (spec §17.4). The full matrix (replay, different body 422, concurrent same key, 4xx frees the key) is only proven for inventory adjustments. Missing per endpoint: orders (4xx frees the key); payments (concurrent same key, and **replay of a declined payment**, §5.3); refunds (concurrent same key, 4xx frees the key); return requests (replay, 422, concurrent); receive (422, concurrent same key). | For each of the 6 endpoints: replay gives the same status and body with the header. A different body gives 422 with nothing changed. 5 concurrent copies give 1 effect. A 4xx followed by a fix lets the same key succeed. A replayed decline returns `FAILED` again with no new charge. | Any endpoint applies twice, stores a 4xx, or re-charges on a replayed decline. |
| G-2 | Done ✅ (was **High**) | **Database CHECK constraints** (D-17): never tested directly. | Writing straight to the DB with stock −1, price −1, cart quantity 0 or 1000, ledger `delta 0`, or `stockAfter` −1 is **rejected by Postgres**. | The write succeeds: a migration dropped a safety net, and the "defence in depth" no longer exists. |
| G-3 | Done ✅ (was **High**) | **Two sweepers at once** (D-26 says several server instances are safe because of `SKIP LOCKED`). | Two `sweepExpiredOrders()` running together over 50 overdue orders: each order expired once, one release row each, totals add to 50. | Double release. Running more than one server instance would corrupt stock. |
| G-4 | Done ✅ (was Medium) | **Full permission matrix**: all 43 operations × 4 roles (guest, customer, operator, admin) in one table-driven test. Today permissions are tested per area, so a newly added route could ship unguarded. | Each cell gets exactly the status in spec §3: 401 for guests on private routes, 403 when the role can never call it, 404 when it's someone else's resource. | An unexpected 200: a route is missing its guard. |
| G-5 | Done ✅ (was Medium) | **Contract tests**: check that responses match `docs/openapi.yaml`. Today the spec and the code can drift apart without anyone noticing. | Every response body in the integration tests validates against its OpenAPI schema. | A field renamed, missing or added in the code but not in the spec: client apps break. |
| G-6 | Done ✅ (was Medium) | **Return receipt vs checkout of the same product** (cross-lock race). | Receive with restock while customers check out the same product: stock ≥ 0 and the ledger reconciles. No deadlock. | A ledger mismatch or a timeout. |
| G-7 | Done ✅ (was Low) | Small spec details: login with an email that has spaces around it; timestamps are ISO-8601 UTC; pagination on `/orders` and `/returns`; running the seed script twice creates no duplicates. | Each behaves as spec §2/§13 says. | A minor drift from the spec. |
| G-8 | Deferred (D-45) | Rate limits (100/min, 5/min login and register), security headers, **passwords and tokens never appear in logs**, and load or performance. | | |
| G-9 | Next step | **Mutation testing** (Stryker): checks that these tests would actually catch bugs. | A mutation score of at least 80% on the critical files. | Surviving mutants: lines the tests run but don't really check. |

## 8. Gap tests added (G-1 to G-7)

| File | Tests | Right | Wrong |
|---|---|---|---|
| `db-constraints.test.ts` (G-2) | 10 | Every bad direct SQL write is rejected by the named CHECK or UNIQUE rule; a failed transaction leaves nothing behind. | Any bad row is stored. |
| `idempotency-endpoints.test.ts` (G-1) | 25 | For all 6 endpoints: replay matches, different body gives 422, 5 concurrent copies give 1 effect, a 4xx frees the key; a replayed decline creates no new charge. | A double effect, a stored 4xx, or a new charge. |
| `permissions-contract.test.ts` (G-4, G-5) | 45 | Each of 43 operations × 4 roles gets exactly the access in spec §3 (judged by error code); the matrix lists every operation in openapi.yaml; the contract checker flags an undocumented status, a wrong type and a missing field. | A role passes a guard it shouldn't, or is blocked from a route it should reach; a new route is missing from the matrix. |
| `order-lifecycle.test.ts` (G-3) | +1 | 3 sweepers over 50 overdue orders: 50 expired in total, 50 release rows, stock back to 100. | Any double release. |
| `returns.test.ts` (G-6, G-7) | +1 | Receive with restock racing 4 checkouts: stock ≥ 0 and the ledger reconciles. | A mismatch or a deadlock. |
| Contract check (G-5, `contractSetup.ts`) | every test | Every response recorded by the integration tests validates against `docs/openapi.yaml`, or the test fails. | Spec and code drift apart. |
| G-7 checks | folded in | Spaces around the login email are ignored; timestamps are ISO UTC; `/orders` and `/returns` paging; running the seed twice adds no duplicates. | Minor drift from the spec. |

Totals now: **243 tests**: 217 integration, 9 end-to-end and 17 unit. Coverage is 99.1% of lines.
