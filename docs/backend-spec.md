# Backend Spec: E-commerce API

[openapi.yaml](openapi.yaml) is the source of truth for routes, schemas, responses and security. This document gives the conventions, the rules the YAML can't express, and how the ambiguous cases are settled. Rationale is in [decision.md](../decision.md) (`D-xx`).

## 1. Scope

The backend serves an e-commerce store and the order console it grew from (Release 1). The core loop is unchanged: select products, add them to a cart, check inventory, place the order and subtract stock. Release 2 adds:

| Area | Added in Release 2 |
|---|---|
| Customers | Self-registration, own account, own orders |
| Catalog | Public browsing (no login), ratings on products, optimistic locking for admin edits |
| Checkout | Orders reserve stock and wait for payment; unpaid orders expire |
| Payments | Mock payment provider behind a provider interface |
| Order lifecycle | Cancel, fulfil, full status model |
| Refunds | Manual partial refunds and automatic refunds on cancel or return |
| Returns | Customer return requests, admin approve/reject/receive, restock |
| Reviews | Verified-buyer reviews and admin moderation |
| Console | Kept. Operators place orders on behalf of customers |

**Out of scope:** real payment provider, guest checkout, addresses and shipping, tax, coupons, categories and variants, email notifications, password reset, refresh tokens. See D-34.

## 2. Conventions

- **Stack** (D-04): Node.js 22 with TypeScript, Express 5, PostgreSQL 16 with Prisma 6, Zod validation.
- **Base URL:** `/api/v1` (D-03, D-21).
- **Format:** JSON only, with camelCase fields. Request bodies reject unknown fields with 400. Bodies are limited to 100 kB.
- **IDs** are positive integers (D-05).
- **Money** is integer cents, USD (D-06). Every total is computed server-side.
- **Timestamps** are ISO-8601 UTC.
- **Pagination:** `?page=1&pageSize=20`, with `pageSize` at most 100. The response is `{ data: [...], meta: { page, pageSize, total } }`.
- **Errors** (D-08) always use this envelope, and every response carries an `X-Request-Id` header:

  ```json
  { "error": { "code": "INSUFFICIENT_STOCK", "message": "…", "details": [ … ], "requestId": "req_…" } }
  ```

- **Rate limits:** 100 requests per minute per IP overall. Login and registration are each limited to 5 per minute per IP.
- **Logs** are structured JSON with `requestId`. Tokens and passwords are never logged.

## 3. Roles and access

| Capability | Guest | Customer | Operator | Admin |
|---|:-:|:-:|:-:|:-:|
| Browse products and reviews | ✅ | ✅ | ✅ | ✅ |
| Register | ✅ | | | |
| Cart, place order | | ✅ own | ✅ for a customer | ✅ for a customer |
| See orders | | owned | placed by them | all |
| Pay order | | owned | placed by them | all |
| Cancel order | | owned | placed by them | all |
| Fulfil order | | | ✅ | ✅ |
| Request / cancel return | | owned orders | | |
| Approve / reject / receive return | | | | ✅ |
| Manual refund | | | | ✅ |
| Write / edit / delete review | | ✅ own, verified | | delete any |
| Moderate reviews | | | | ✅ |
| Manage products, stock, users | | | | ✅ |
| Search customers | | | ✅ | ✅ |

**Visibility:** a resource the caller isn't allowed to see returns **404, not 403** (D-10). 403 is only returned when the caller's *role* can never use the endpoint, for example a customer calling `POST /orders/{id}/fulfil`.

## 4. Routes

Base URL is still `/api/v1` (D-21). Access: 🌐 public · 🔑 any logged-in user · 👤 customer · 🧑‍💼 operator · 🛠 admin. **IK** means the `Idempotency-Key` header is required.

| Method | Path | Access | IK | Success |
|---|---|---|:-:|---|
| GET | `/health` | 🌐 | | 200 |
| POST | `/auth/register` | 🌐 | | 201 token |
| POST | `/auth/login` | 🌐 | | 200 token |
| GET / PATCH | `/auth/me` | 🔑 | | 200 User |
| POST | `/auth/me/password` | 🔑 | | 204 |
| GET | `/users` | 🧑‍💼 customers only, 🛠 all | | 200 page |
| POST | `/users` | 🛠 | | 201 User |
| GET | `/users/{userId}` | 🧑‍💼 customers only, 🛠 | | 200 User |
| PATCH | `/users/{userId}` | 🛠 | | 200 User |
| GET | `/products` | 🌐 | | 200 page |
| POST | `/products` | 🛠 | | 201 Product |
| GET | `/products/{productId}` | 🌐 | | 200 Product, ETag |
| PATCH | `/products/{productId}` | 🛠 (If-Match optional) | | 200 Product |
| GET | `/products/{productId}/inventory-adjustments` | 🛠 | | 200 page |
| POST | `/products/{productId}/inventory-adjustments` | 🛠 | ✅ | 201 Product |
| GET | `/products/{productId}/reviews` | 🌐 | | 200 page |
| POST | `/products/{productId}/reviews` | 👤 verified | | 201 Review |
| GET / DELETE | `/cart` | 🔑 | | 200 / 204 |
| POST | `/cart/items` | 🔑 | | 200 Cart |
| PATCH / DELETE | `/cart/items/{productId}` | 🔑 | | 200 Cart |
| GET | `/orders` | 🔑 scoped | | 200 page |
| POST | `/orders` | 🔑 | ✅ | 201 Order |
| GET | `/orders/{orderId}` | 🔑 scoped | | 200 Order |
| POST | `/orders/{orderId}/cancel` | 🔑 scoped | natural | 200 Order |
| POST | `/orders/{orderId}/fulfil` | 🧑‍💼 🛠 | natural | 200 Order |
| GET | `/orders/{orderId}/payments` | 🔑 scoped | | 200 list |
| POST | `/orders/{orderId}/payments` | 🔑 scoped | ✅ | 201 Payment |
| GET | `/orders/{orderId}/refunds` | 🔑 scoped | | 200 list |
| POST | `/orders/{orderId}/refunds` | 🛠 | ✅ | 201 Refund |
| POST | `/orders/{orderId}/returns` | 👤 owner | ✅ | 201 Return |
| GET | `/returns` | 👤 own, 🛠 all | | 200 page |
| GET | `/returns/{returnId}` | 👤 own, 🛠 | | 200 Return |
| POST | `/returns/{returnId}/cancel` | 👤 owner | natural | 200 Return |
| POST | `/returns/{returnId}/approve` | 🛠 | natural | 200 Return |
| POST | `/returns/{returnId}/reject` | 🛠 | natural | 200 Return |
| POST | `/returns/{returnId}/receive` | 🛠 | ✅ | 200 Return |
| GET | `/reviews` | 🛠 | | 200 page |
| PATCH / DELETE | `/reviews/{reviewId}` | 👤 author (🛠 delete) | | 200 / 204 |
| POST | `/reviews/{reviewId}/moderation` | 🛠 | natural | 200 Review |

"Natural" means the operation is idempotent by its state machine (§5.6). It needs no key.

## 5. Idempotency (D-23)

### 5.1 Which endpoints need a key

An `Idempotency-Key` is **required** on every POST that creates money movement, stock movement or a record the client can't tell apart from a duplicate:

- `POST /orders`
- `POST /orders/{id}/payments`
- `POST /orders/{id}/refunds`
- `POST /orders/{id}/returns`
- `POST /returns/{id}/receive`
- `POST /products/{id}/inventory-adjustments` (new requirement in Release 2)

If the key is missing or isn't a UUID, the request fails with 400 `VALIDATION_ERROR`.

### 5.2 Semantics

| Situation | Result |
|---|---|
| First request with key K | Processed normally |
| Same user, same endpoint, same K, **same body**, original finished | Stored response replayed: **same status code and body**, plus header `Idempotent-Replayed: true` |
| Same user, same endpoint, same K, **different body** | 422 `IDEMPOTENCY_KEY_REUSED`. Nothing happens |
| Same K while the original is still running | 409 `IDEMPOTENCY_IN_PROGRESS`. The client should retry after a short delay |
| Same K, different user | Independent. Keys are scoped per user |
| Same K, different endpoint or path | Independent. Keys are scoped per method plus route plus path params |

- **Body fingerprint:** a SHA-256 hash of the canonicalised JSON body (keys sorted, whitespace ignored). Headers other than the key are not part of it.

### 5.3 What gets stored

- **Stored and replayed:** 2xx responses. That includes `201` payment attempts with status `FAILED`, because a decline is a completed attempt and replaying it stops a retry from charging again.
- **Not stored:** 4xx and 5xx responses. The key is released, so the client can fix the problem (restock, top up the cart) and retry **with the same key**.

  This is the main ambiguity. Storing failures (Stripe's model) would force a new key after every `INSUFFICIENT_STOCK`. Not storing them is safe here, because a 4xx guarantees nothing changed: each operation is one transaction that rolls back fully. A 5xx after commit is the one gap, and it is covered by the transaction writing the idempotency record together with its effects (§5.4).

### 5.4 Storage and atomicity

- An `IdempotencyRecord` table holds `(userId, scope, key)` (unique), `requestHash`, `status` (`IN_PROGRESS`/`COMPLETED`), `responseStatus`, `responseBody`, `resourceType`, `resourceId`, `createdAt` and `lockedUntil`.
- A request inserts the record as `IN_PROGRESS` with `lockedUntil = now + 60s` in a short transaction. The business transaction then marks it `COMPLETED` with the response, **in the same transaction as the business writes**. Either both commit or neither does.
- If a process crashes, it can leave an `IN_PROGRESS` record whose `lockedUntil` has passed. The next request with that key takes it over and runs normally.
- **Retention:** records are kept for **30 days**, then purged. This supersedes D-15 (indefinite) now that keys cover more endpoints. A key reused after 30 days is treated as new.

### 5.5 Client guidance

Generate a new UUID per *logical action*, such as one checkout click. Reuse it only for retries of that action, including after network errors or timeouts.

### 5.6 Naturally idempotent operations

Some state transitions need no key, because repeating them is harmless:

- **Repeating a transition into the same state** returns 200 with the current resource and does nothing. For example, cancelling an order that is already `CANCELLED`, or fulfilling one that is already `FULFILLED`.
- **A transition from a different, incompatible state** returns 409 `INVALID_ORDER_STATE` or `INVALID_RETURN_STATE`, with `details: [{status}]`. For example, cancelling a `FULFILLED` order.

### 5.7 Changes from Release 1 (console)

- **Replay status:** a replayed `POST /orders` now returns the original `201` with `Idempotent-Replayed: true`. The console returned `200`. This is a breaking change, acceptable because there are no deployed clients (D-21).
- **Key storage:** the per-order unique `(placedById, idempotencyKey)` is replaced by the generic `IdempotencyRecord`.

## 6. Order lifecycle (D-25, D-26)

```text
                 pay OK                 fulfil
PENDING_PAYMENT ────────▶ PAID ───────────────▶ FULFILLED
   │      │                 │                       │
   │      │ deadline        │ cancel                │ returns / refunds
   │      ▼                 ▼                       ▼
   │   EXPIRED          CANCELLED (+ full refund)  (status stays FULFILLED;
   │ cancel                                          paymentStatus changes)
   └─────────▶ CANCELLED
```

| From \ action | pay (succeeds) | pay (declined) | cancel | expire | fulfil |
|---|---|---|---|---|---|
| PENDING_PAYMENT | → PAID | stays | → CANCELLED, release stock | → EXPIRED, release stock | 409 |
| PAID | 409 | 409 | → CANCELLED, release stock, full refund | n/a | → FULFILLED |
| FULFILLED | 409 | 409 | 409 (use returns) | n/a | 200 no-op |
| CANCELLED | 409 | 409 | 200 no-op | n/a | 409 |
| EXPIRED | 409 `ORDER_EXPIRED` | 409 `ORDER_EXPIRED` | 409 | no-op | 409 |

`paymentStatus` is derived from the amounts:

- `UNPAID`: `paidCents = 0`.
- `PAID`: `refundedCents = 0`.
- `PARTIALLY_REFUNDED`: `0 < refundedCents < paidCents`.
- `REFUNDED`: `refundedCents = paidCents > 0`.

All transitions lock the order row (`SELECT … FOR UPDATE`) before checking the status, so concurrent cancel, pay and expire calls are serialised. The first to commit wins, and the others see the new status.

## 7. Checkout and stock reservation (D-25)

### 7.1 Placing an order

`POST /orders` runs in one transaction, as follows:

1. Idempotency check (§5).
2. Resolve the customer:
   - A **customer caller** orders for themselves. Sending `customerId` returns 400.
   - An **operator or admin** must send `customerId`. If it isn't an active `CUSTOMER`, the request fails with 422 `CUSTOMER_NOT_FOUND`.
   - The cart used is always the **caller's** cart (D-27).
3. Lock the caller's cart row, then the product rows in id order.
4. Validate. On failure, nothing changes:
   - Empty cart: 422 `CART_EMPTY`.
   - Inactive product: 422 `PRODUCT_INACTIVE`.
   - Short stock: 409 `INSUFFICIENT_STOCK`, listing all short lines.
   - If `expectedTotalCents` is given and differs from the computed total: 409 `PRICE_CHANGED` with `details: [{expectedTotalCents, actualTotalCents}]`.
5. Create the order:
   - `status = PENDING_PAYMENT`.
   - `expiresAt = now + ORDER_PAYMENT_TIMEOUT_MIN`, default 15 minutes.
   - Price, name and SKU snapshots.
6. **Reserve stock:** subtract the quantities from `stockQuantity` and write ledger rows with reason `ORDER`. `stockQuantity` always means *available to sell* (D-25).
7. Empty the cart.

### 7.2 Releasing stock

Stock comes back on cancellation or expiry of a `PENDING_PAYMENT` or `PAID` order:

- Quantities are added back to `stockQuantity`.
- Ledger rows get reason `ORDER_RELEASE` and the `orderId`.
- `createdBy` is the user who cancelled, or null for expiry.

### 7.3 Expiry (D-26)

- **Sweeper:** a background job runs every 60 seconds. It expires `PENDING_PAYMENT` orders with `expiresAt <= now`, in batches of 100, using `FOR UPDATE SKIP LOCKED` so multiple instances don't collide.
- **Lazy expiry:** any request that loads a pending order past its deadline (get, pay, cancel) expires it first, in the same transaction, then continues. So:
  - `GET` shows `EXPIRED`.
  - `pay` returns 409 `ORDER_EXPIRED`.
  - `cancel` returns 409 `INVALID_ORDER_STATE`.

  Clients never see a pending order past its deadline, whatever the sweeper's lag.
- **Payment racing expiry:** both lock the order row. If the payment commits first, the order is `PAID` and expiry skips it. If expiry commits first, the payment gets `ORDER_EXPIRED` **and the provider is not charged**. The mock charges inside the locked transaction after the status check. A real provider would need an authorise-then-capture flow (D-24).
- **Carts are not restored** when an order expires or is cancelled (D-28).

## 8. Payments (D-24)

- **Provider interface:** `charge(orderId, amountCents, method, idempotencyKey) → {status, providerRef, failureCode}` and `refund(paymentRef, amountCents, idempotencyKey) → {status, providerRef}`. The provider is chosen by `PAYMENT_PROVIDER`. Only `mock` exists.
- **Mock provider:** `mockOutcome: SUCCEED | DECLINE`, default `SUCCEED`. If the field is sent when the provider isn't the mock, the request fails with 400. The mock is deterministic: no randomness and no delay.
- **Amount:** always the full `totalCents`, computed server-side. The client never sends an amount, so there are no partial payments.
- **Attempts:**
  - Each `POST …/payments` creates a `Payment` row and returns 201.
  - On `SUCCEEDED`, the same transaction sets the order to `PAID`, with `paidCents = totalCents`, `paidAt = now` and `expiresAt = null`.
  - On `FAILED` (`failureCode: CARD_DECLINED`), the order stays `PENDING_PAYMENT`. The client may retry with a **new key** until `expiresAt`.
- **Double payment** is impossible. The order row is locked, the status must be `PENDING_PAYMENT`, and once `PAID` any further attempt returns 409 `INVALID_ORDER_STATE`.
- **Who can pay:**
  - A customer pays for their own orders.
  - An operator can pay for orders they placed, for example taking payment over the phone.
  - Admins can pay for any order.

## 9. Refunds (D-30)

- **Sources:**
  - `MANUAL`: an admin issues it with any amount.
  - `CANCELLATION`: automatic, for the full amount, when a `PAID` order is cancelled.
  - `RETURN`: automatic, when a return is received.
- **Invariant:** `Σ refunds.amountCents ≤ paidCents`, checked under the order row lock. Breaking it returns 422 `REFUND_EXCEEDS_PAID` with `details: [{requestedCents, refundableCents}]`.
- **Allowed states:** refunds are allowed only on orders that have been paid (`paidCents > 0`). That means `PAID`, `FULFILLED`, or `CANCELLED` after payment, the last only if something is still refundable.
- **Stock:** manual refunds never touch stock. Restocking only happens through returns or adjustments.
- **Timing:** mock refunds succeed synchronously (`status: SUCCEEDED`). With a real provider, the status would gain `PENDING`/`FAILED`. This is called out so clients don't hard-code the single value.
- **Order effect:** `refundedCents` increases and `paymentStatus` is recomputed. The order `status` does not change.

## 10. Returns (D-31)

| From \ action | cancel (owner) | approve (admin) | reject (admin) | receive (admin) |
|---|---|---|---|---|
| REQUESTED | → CANCELLED | → APPROVED | → REJECTED | 409 |
| APPROVED | 409 | 200 no-op | 409 | → REFUNDED |
| REJECTED / CANCELLED | 200 no-op if same, else 409 | 409 | 200 no-op if same, else 409 | 409 |
| REFUNDED | 409 | 409 | 409 | replay via key |

### Rules

1. **Order state:** returns can only be requested on a `FULFILLED` order owned by the caller. Otherwise the request fails with 409 `INVALID_ORDER_STATE`.
2. **Return window:**
   - The window is `fulfilledAt + RETURN_WINDOW_DAYS`, default 30.
   - After that, the request fails with 422 `RETURN_WINDOW_CLOSED`.
   - The window is checked at **request** time only. Approval and receipt can happen later.
3. **Quantity:**
   - For each line: `quantity ≤ orderItem.quantity − returnedQuantity`.
   - `returnedQuantity` counts returns in `REQUESTED`, `APPROVED` and `REFUNDED`. Rejected and cancelled returns free their quantity up again.
   - Breaking this fails with 422 `RETURN_QUANTITY_EXCEEDED` and `details: [{orderItemId, requested, returnable}]`.
   - Duplicate `orderItemId`s in one request are a 400.
   - Several returns per order are allowed.
4. **Refund amount:** `refundCents = Σ unitPriceCents × quantity`, using the snapshot price. It is capped by the refundable remainder on the order, because a manual refund may already have been issued. If capped, the refund is the remainder; it is never negative and never blocks the receive.
5. **Receive** runs in one transaction:
   - Lock the return and the order.
   - The request must list **every** return line exactly once.
   - For `restock: true` lines, add the stock back with ledger reason `RETURN` and the `returnId`.
   - Create a `RETURN` refund through the provider.
   - Set the status to `REFUNDED` and record `refundId`.
6. **Approval** records an optional `decisionNote`. **Rejection** requires one.

## 11. Reviews (D-32)

1. **Verified buyer:** the caller is a `CUSTOMER` with at least one `FULFILLED` order containing the product. That is checked at creation only. Otherwise the request fails with 403 `NOT_VERIFIED_BUYER`.
   - A later return or refund doesn't remove the review.
2. **One per product:** each customer gets one review per product, enforced by a unique `(productId, customerId)` constraint. A second one fails with 409 `ALREADY_REVIEWED`.
   - Deleting the review allows writing a new one.
3. **Publishing:** reviews are published immediately (`PUBLISHED`), with no pre-moderation.
   - Admins can `HIDE` or re-`PUBLISH` reviews through the moderation endpoint.
   - The author can still see and edit a hidden review. Editing doesn't un-hide it.
4. **Ratings:**
   - `ratingAverage` (1 decimal, null if none) and `ratingCount` count `PUBLISHED` reviews only.
   - They are stored on `Product` and updated in the same transaction as any review create, edit, delete or moderation, so listing and sorting by rating stay cheap.
5. **Inactive products:**
   - Their reviews return 404 publicly, like the product.
   - New reviews can't be written for them.
6. **Privacy:** the public `authorName` is the customer's current `name`. Email is never exposed.

## 12. Concurrency and consistency

| Risk | Guard |
|---|---|
| Overselling | Product rows locked in id order during checkout; CHECK `stockQuantity >= 0` (D-09, D-17) |
| Double checkout of one cart | Cart row lock (D-16) |
| Double payment | Order row lock and status check |
| Pay vs expire vs cancel | Order row lock; first commit wins (§7.3) |
| Over-refund | Order row lock and Σ check |
| Over-return | Order row lock while computing `returnedQuantity` |
| Duplicate requests | Idempotency records (§5) |
| Lost update on product edit | Optional `If-Match: W/"<version>"` returns 412 `PRECONDITION_FAILED` on mismatch (D-33) |
| Stale rating aggregates | Updated in the same transaction as review writes |

Every multi-row operation runs in one database transaction at READ COMMITTED, with explicit row locks. Locks are always taken in this order: **cart → order → products (by id) → return**, to avoid deadlocks.

## 13. Authentication and accounts (D-22, D-29)

- **Registration:** `POST /auth/register` always creates a `CUSTOMER` and returns a token (auto-login). It is rate-limited to 5 per minute per IP.
- **Login responses:** emails are lowercased and trimmed. A wrong password, an unknown email and a **disabled** account all return the same `INVALID_CREDENTIALS`.
- **Disabled accounts:** the auth middleware checks `isActive` on **every request** with a cheap primary-key lookup. Disabling a user cuts off their existing tokens immediately, even though JWTs are stateless.
- **Role changes** apply on the next request, because the role is read from the DB, not just the token claim.
- **Changing a password** doesn't revoke existing tokens. They expire within an hour. This is accepted; see the open questions.
- **Self-protection:** an admin can't change their own role or disable themselves (409 `SELF_MODIFICATION`). This stops the store being locked out.
- **Operator lookups** through `/users` are restricted to `role=CUSTOMER`. Asking for staff returns 403, or 404 when fetching by id.

## 14. Errors

Every error uses the envelope in §2. The full list of codes:

| HTTP | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Bad or missing field, unknown field, bad query param, malformed JSON. `details: [{field, issue}]` |
| 401 | `INVALID_CREDENTIALS` | Login with a wrong email, wrong password or disabled account; wrong `currentPassword` |
| 401 | `UNAUTHENTICATED` | Token missing, malformed, expired or badly signed; account disabled or deleted |
| 403 | `FORBIDDEN` | The caller's role can never use this endpoint |
| 404 | `NOT_FOUND` | Unknown id, or a resource not visible to the caller |
| 409 | `EMAIL_TAKEN` / `SKU_TAKEN` | Unique field already in use |
| 409 | `INSUFFICIENT_STOCK` | Cart or checkout exceeds stock. `details: [{productId, requested, available}]` |
| 409 | `NEGATIVE_STOCK` | A manual adjustment would take stock below 0 |
| 422 | `PRODUCT_INACTIVE` | Adding or ordering an inactive product |
| 422 | `CART_EMPTY` | Checking out an empty cart |
| 429 | `RATE_LIMITED` | Rate limit hit |
| 500 | `INTERNAL` | Unexpected error. No internals are leaked |
| 409 | `SELF_MODIFICATION` | An admin changes their own role or status |
| 422 | `CUSTOMER_NOT_FOUND` | `customerId` isn't an active customer |
| 409 | `PRICE_CHANGED` | `expectedTotalCents` doesn't match |
| 409 | `INVALID_ORDER_STATE` | Transition not allowed. `details: [{status}]` |
| 409 | `ORDER_EXPIRED` | Paying an expired order |
| 422 | `REFUND_EXCEEDS_PAID` | Refund larger than the refundable amount |
| 409 | `INVALID_RETURN_STATE` | Return transition not allowed |
| 422 | `RETURN_WINDOW_CLOSED` | Past `RETURN_WINDOW_DAYS` |
| 422 | `RETURN_QUANTITY_EXCEEDED` | More than the returnable quantity |
| 403 | `NOT_VERIFIED_BUYER` | Reviewing without a fulfilled purchase |
| 409 | `ALREADY_REVIEWED` | Second review of the same product |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same key, different body |
| 409 | `IDEMPOTENCY_IN_PROGRESS` | Same key still processing |
| 412 | `PRECONDITION_FAILED` | `If-Match` mismatch |

**Status-code convention:**

- 400: the request is malformed.
- 409: it conflicts with the current state, and retrying later might work.
- 422: it is well-formed but breaks a business rule about the referenced data.

## 15. Data model

| Entity | Fields |
|---|---|
| **User** | `id`, `email` (unique, lowercased), `passwordHash`, `name`, `role` `CUSTOMER`\|`OPERATOR`\|`ADMIN`, `isActive`, `createdAt` |
| **Product** | `id`, `sku` (unique), `name`, `description?`, `priceCents` (≥0), `stockQuantity` (≥0, available to sell), `isActive`, `ratingSum`, `ratingCount`, `ratingAverage?` (1 decimal), `version`, `createdAt`, `updatedAt` |
| **InventoryAdjustment** | `id`, `productId`, `delta` (≠0), `reason` `INITIAL`\|`RESTOCK`\|`CORRECTION`\|`DAMAGE`\|`ORDER`\|`ORDER_RELEASE`\|`RETURN`, `note?`, `orderId?`, `returnId?`, `stockAfter` (≥0), `createdById?` (null for system actions), `createdAt` |
| **Cart** / **CartItem** | One cart per user. Items: `productId`, `quantity` 1–999, unique per cart |
| **Order** | `id`, `status`, `customerId`, `placedById`, `totalItems`, `totalCents`, `paidCents`, `refundedCents`, `expiresAt?`, `placedAt`, `paidAt?`, `fulfilledAt?`, `cancelledAt?`, `cancelReason?`. Index `(status, expiresAt)` for the sweeper |
| **OrderItem** | `id`, `orderId`, `productId`, snapshots of `sku`, `name`, `unitPriceCents`; `quantity`, `lineTotalCents`. `returnedQuantity` is computed |
| **Payment** | `id`, `orderId`, `provider`, `providerRef?`, `method`, `amountCents`, `status` `SUCCEEDED`\|`FAILED`, `failureCode?`, `createdById`, `createdAt` |
| **Refund** | `id`, `orderId`, `returnId?`, `paymentId`, `amountCents` (>0), `reason`, `source` `MANUAL`\|`RETURN`\|`CANCELLATION`, `status`, `providerRef?`, `createdById?`, `createdAt` |
| **Return** | `id`, `orderId`, `customerId`, `status`, `reason`, `comment?`, `decisionNote?`, `refundId?`, `createdAt`, `updatedAt` |
| **ReturnItem** | `id`, `returnId`, `orderItemId`, `quantity` (≥1), `restocked?` |
| **Review** | `id`, `productId`, `customerId`, `rating` 1–5, `title?`, `body?`, `status` `PUBLISHED`\|`HIDDEN`, `createdAt`, `updatedAt`. Unique `(productId, customerId)` |
| **IdempotencyRecord** | See §5.4 |

`ratingSum` and `ratingCount` are internal and let the average be updated exactly. The API exposes `ratingAverage` and `ratingCount`.

**Migrating Release 1 data:** orders with status `PLACED` become `FULFILLED`, with `paidCents = totalCents`, `customerId = placedById` and `fulfilledAt = placedAt`. Console users stay `OPERATOR`/`ADMIN`.

## 16. Configuration

All configuration comes from environment variables, validated at boot; the server refuses to start on invalid values. See [backend/.env.example](../backend/.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | (required) | Postgres connection string |
| `JWT_SECRET` | (required, ≥16 chars) | HS256 signing key |
| `JWT_EXPIRES_IN_SECONDS` | 3600 | Access-token lifetime |
| `RATE_LIMIT_GLOBAL_PER_MIN` / `RATE_LIMIT_LOGIN_PER_MIN` | 100 / 5 | Per IP |
| `ORDER_PAYMENT_TIMEOUT_MIN` | 15 | Payment deadline after placing |
| `ORDER_EXPIRY_SWEEP_SEC` | 60 | Sweeper interval |
| `RETURN_WINDOW_DAYS` | 30 | Days after fulfilment to request a return |
| `PAYMENT_PROVIDER` | `mock` | Only `mock` is supported |
| `IDEMPOTENCY_RETENTION_DAYS` | 30 | Purge age for idempotency records |
| `RATE_LIMIT_REGISTER_PER_MIN` | 5 | Per IP |

## 17. Test plan (acceptance)

The implementation is done when integration tests prove at least:

1. A customer can register, add to the cart, check out, pay (mock), see the order `PAID`, have it fulfilled, return one item, and get it refunded and restocked.
2. Expiry releases stock, through both the sweeper and lazy expiry. Paying after expiry returns `ORDER_EXPIRED` and creates no successful payment.
3. Concurrent pay and expire, and concurrent pay and cancel: exactly one outcome, and stock and money stay consistent.
4. Idempotency on all six endpoints:
   - Replay returns the same status and body with the header.
   - A different body returns 422.
   - A concurrent request returns 409 `IDEMPOTENCY_IN_PROGRESS` or a replay.
   - A 4xx frees the key.
5. Refunds can never exceed paid, including with concurrent requests.
6. Returns can never exceed purchased quantity, including with concurrent requests. Rejected returns free up quantity.
7. Only verified buyers can review, one review per product. Hidden reviews are excluded from ratings.
8. Disabling a user blocks their existing token immediately.
9. Operators can order for a customer, can't see other operators' orders, and can only look up customers.
