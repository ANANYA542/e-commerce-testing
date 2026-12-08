# Test Report: what each test checks

This report explains, in plain English, what every test in `backend/tests/` does and why it matters. The [decision log](../decision.md) (D-39 to D-53) records how the tests were planned.

**Total: 243 tests, all passing.** 217 integration tests, 9 end-to-end tests and 17 unit tests.
**Coverage:** the tests run 99.3% of the code's lines and 97.8% of its decision points (the "if this, else that" branches).

## Words used in this report

| Word | Meaning |
|---|---|
| **Integration test** | Starts the real app, sends it real web requests, and checks the answers and what was saved in a real database. |
| **End-to-end (E2E) test** | Starts the whole server as a separate program, exactly as it runs in real life, and uses it over the network like a real app or website would. It follows a full user journey from start to finish. |
| **Unit test** | Checks one small piece of code on its own, with no database and no web requests. Used here only for situations a real request can't create. |
| **Race** | Many requests arrive at the same moment, like two people clicking "buy" on the last item. A race test fires them together and checks that nothing breaks. |
| **Ledger** | The stock history. Every time stock goes up or down, a row is written saying by how much and why. |
| **Idempotency key** | A unique ID the app sends with a request. If the same request is sent twice (for example after a network glitch), the key makes sure it only happens once. |
| **Fake clock** | The test pretends time has moved forward (say 16 minutes or 31 days) so deadlines can be tested without waiting. |
| **404 / 403 / 401 / 409 / 422 / 400** | Error answers: not found / not allowed / not logged in / conflicts with the current state / breaks a business rule / badly formed request. |

---

## Integration tests

### 1. Sign-up, login and user management (`auth-users.test.ts`, 27 tests)

#### Basics

| Test | What it does | Why it matters |
|---|---|---|
| Health check needs no login | Calls `/health` without logging in and expects "ok". | Monitoring tools can check the server is alive. |
| Unknown address gives a clean error | Calls a page that doesn't exist. Checks the error has a code, a message and a request ID that matches the response header. | Every error looks the same, and support can trace it in the logs. |
| Request IDs are safe | Sends a normal request ID (kept) and one with strange characters (replaced). | Stops people injecting junk into the logs. |
| Broken or huge requests are rejected | Sends half-written JSON, then a request bigger than 100 kB. Both get a clear "validation error". | Bad input can't crash or overload the server. |
| Server doesn't announce its technology | Checks the `X-Powered-By` header is missing. | Gives attackers less information. |

#### Sign-up

| Test | What it does | Why it matters |
|---|---|---|
| Sign-up creates a customer | Signs up with messy input (capital letters, spaces). Checks the email is cleaned, the account is a customer, the user is logged in, and the password is never sent back. | The basic sign-up flow works safely. |
| Can't sign up as admin | Tries to sign up with `role: ADMIN`. It's refused and no user is created. | Nobody can give themselves staff powers. |
| Bad sign-up details are explained | Sends a bad email, an empty name and a short password. The error lists all three fields. | The app can show the user exactly what to fix. |
| Email used twice | Signs up twice with the same email in different capital letters. The second gets "email taken". | One account per email. |
| **Race:** 5 sign-ups with the same email at once | Fires 5 sign-ups together. Exactly 1 succeeds and 4 get "email taken". Only 1 user exists afterwards. | A double-click can't create duplicate accounts. |

#### Login

| Test | What it does | Why it matters |
|---|---|---|
| Login gives a proper token | Logs in and opens the token. Checks the signing method, user ID, role, and that it lasts exactly 1 hour. | Tokens are built the way the security design says. |
| All login failures look the same | Tries a wrong password, an unknown email and a disabled account. All three get the identical error. | Attackers can't use error messages to find out which emails have accounts. |
| Missing or extra login fields are refused | Sends a login with no password, then one with an unexpected field. | The app only accepts what it expects. |

#### Login checks on every request

| Test | What it does | Why it matters |
|---|---|---|
| Protected pages need login | Calls "my profile" without a token. Gets "not logged in". | Private pages stay private. |
| 8 kinds of fake or broken token are refused | Tries garbage, the wrong secret, expired, unsigned (`alg=none`), the wrong signing method, a made-up role, a bad user ID and a deleted user. All get "not logged in". | Covers the common ways people forge tokens. |
| Public pages work for guests, but a fake token still fails | Browses products with no token (works) and with a broken token (refused). | A bad token is never silently ignored. |
| Disabling a user locks them out at once | Disables a user who already has a valid token. Their next request fails. | A fired employee or banned customer is cut off immediately, not after the token expires. |
| Role changes apply at once | Demotes an operator (they lose access) and promotes a customer (they gain it), without new tokens. | Permissions come from the database, not from an old token. |

#### Profile

| Test | What it does | Why it matters |
|---|---|---|
| Edit my profile | Renames yourself (extra spaces are trimmed). Trying to change your role or email is refused. | Users can only change what they're allowed to. |
| Change password | A wrong current password is refused. A too-short new password is refused. After a successful change, the old password fails and the new one works. | Password changes are safe and actually take effect. |

#### User management

| Test | What it does | Why it matters |
|---|---|---|
| Customers can't manage users | A customer tries all four user-admin actions and gets "not allowed". A guest gets "not logged in". | Only staff see user data. |
| Operators only see customers | An operator lists users and sees only customers. Admin accounts show as "not found". Creating or editing users is refused. | Operators can help customers without seeing staff accounts. |
| Admin search and pages | Filters by role, searches by name or email (any capitals), and moves through pages. Bad filters are refused. | The admin user list works and can't be confused by bad input. |
| Admin views a user | Views a user (no password hash shown). Gets "not found" for a missing ID and an error for a non-number ID. | Basic lookup is safe. |
| Admin creates users | Creates a customer, an operator and an admin, and each can log in. A duplicate email is refused. A missing role is refused. | Staff accounts can be set up. |
| Admin edits users | Changes another user's name, role and active status. An empty edit, an edit to the email, or a missing user is refused. | User edits work and are limited to allowed fields. |
| Admins can't lock themselves out | An admin can't remove their own admin role or disable themselves. They can still rename themselves. They can disable *another* admin. | Prevents the system ending up with no admin. |

### 2. Products and stock (`products-inventory.test.ts`, 17 tests)

| Test | What it does | Why it matters |
|---|---|---|
| Admin adds a product | Creates a product with 7 in stock. Checks the details, version 1, an internal rating field kept hidden, and one stock-history row of "+7, initial". A product with 0 stock gets no history row. | New products start with a correct stock history. |
| Duplicate product code | Adds a second product with the same SKU (product code). It's refused and nothing is created. | Each product code is unique. |
| Bad product details are refused | Tries 8 bad inputs: lowercase or short code, negative or fractional price, negative stock, blank name, trying to set stock directly, missing price. | Bad data never gets into the catalogue. |
| Guests browse the shop | Searches by name and by code, filters to in-stock items, sorts by newest and by price, and pages through results. Hidden products never show. | The shop front works for everyone. |
| Seeing hidden products | Only admins can ask for hidden products. Operators and guests can't. Bad filters (unknown sort, "yes" instead of "true", and so on) are refused. | Inactive products stay hidden from shoppers. |
| Viewing one product | Gets a product with its version tag. Missing gives "not found". A hidden product is "not found" for everyone except admins. | Product pages behave correctly. |
| Editing a product, and edit clashes | Edits a product with its version tag. The version goes up each time. Sending an old version tag gets "changed since you read it" and the edit is blocked. Editing without a tag still works. | Two admins can't silently overwrite each other's price changes. |
| Things that can't be edited | Tries to edit stock, product code or version directly. All refused, stock unchanged. | Stock only changes through the stock history. |
| Sales don't change the version | Sells 2 and restocks 5. The version stays 1. | Busy products don't block admin edits. |
| Only admins can change products or stock | Customers and operators are refused on create, edit, stock change and history. Guests get "not logged in". | Only admins manage stock. |
| Stock up and down | Adds 5, removes 3, then removes the rest to exactly 0. Checks the stock history (newest first) shows each change with the stock left after it. | Every stock change is recorded correctly. |
| Can't go below zero | Removing more than is in stock is refused with the amount available. Reasons reserved for the system (orders, returns) and bad amounts are refused. Nothing changes. | Stock can never be negative or faked. |
| Stock changes need a key and run once | No key or a bad key is refused. Sending the same change twice with the same key only applies it once, and the second answer says "replayed". | Network retries can't double-count stock. |
| Reusing a key wrongly | The same key with different numbers is refused. Keys belong to one product and one user. A failed request doesn't use up the key, so the same key works once the problem is fixed. | Keys protect against accidents without blocking honest retries. |
| **Race:** 8 removals at once | 8 admins each remove 3 from a stock of 10, all together. Exactly 3 succeed, stock ends at 1, and the history adds up. | Stock can't go negative under pressure. |
| **Race:** same request 5 times at once | Sends one restock 5 times together with the same key. It applies once. | Retries during a slow response are safe. |
| **Race:** two admins edit together | Both edit with the same version tag at the same moment. One wins and the other is told to reload. | No lost edits. |

### 3. Cart and checkout (`cart-checkout.test.ts`, 23 tests)

| Test | What it does | Why it matters |
|---|---|---|
| Cart basics | The cart starts empty. Adding 2 then 3 of the same item gives one line of 5. When the price changes, the cart total updates. | The cart shows today's price. |
| Changing the cart | Changes a quantity, removes a line, empties the cart. Removing something not in the cart gives "not found". Emptying a cart that doesn't exist yet is fine. | Basic cart actions work. |
| Cart limits | Quantities of 0, negative, fractional or over 999 are refused, including when two adds together would pass 999. Missing products get "not found" and hidden ones "not available". | The cart can't hold silly amounts. |
| Cart checks stock but doesn't hold it | Adding more than is in stock is refused. Stock isn't reserved, so another customer can still buy it. | Abandoned carts don't lock up stock. |
| Cart warns about problems | One item runs low and another gets hidden after being added. Both lines are flagged and checkout is disabled. | Customers see the problem before paying. |
| Carts are private | Guests can't use a cart. One user can't see or change another's cart. | Privacy. |
| Successful checkout | Buys 2 kinds of item. Checks the order is "waiting for payment" with a 15-minute deadline, the totals, the stock taken (including the very last unit), a stock-history row per item, saved copies of name and price, and an emptied cart. | The main buying flow is right in every detail. |
| Order keeps the old price | After ordering, the product is renamed and repriced. The order still shows the original name and price. | Order history never changes. |
| Empty cart can't check out | Checkout with no cart, and with an emptied cart, gives "cart empty". | No empty orders. |
| Hidden product blocks checkout | One item became hidden. Checkout is refused, naming that item, and nothing changes. | Can't buy withdrawn products. |
| Not enough stock | Two items are short. The error lists both with how many are available. Stock, history and cart are untouched. | The customer can fix all problems at once, and a failure changes nothing. |
| Price changed while shopping | The app says it expects a total of 999 but the real total is 1000. Checkout is refused, showing both numbers. With the right total it works. | Customers are never charged a price they didn't see. |
| Ordering for someone else: rules | A customer can't order for someone else. Staff must say who the customer is, and it must be an active customer (not an admin, a disabled account or a missing one). | Phone orders go to the right person. |
| Ordering for someone else: how it works | An operator fills their own cart and orders for a customer. The order belongs to the customer, records who placed it, and the customer's own cart is untouched. | Phone orders don't mess with the customer's shopping. |
| Checkout runs only once | Sending the same checkout twice with the same key gives back the same order. Only 1 order exists and stock is taken once. The same key with different details is refused. | A double-click or retry can't create two orders. |
| Who can see which orders | Customers see their own. Operators see the ones they placed. Admins see all. Everyone else gets "not found". Filters work. | Order privacy. |
| **Race:** 6 buyers, stock for 2 | 6 customers check out 2 each from a stock of 5, all at once. Exactly 2 succeed and stock ends at 1. | **No overselling.** |
| **Race:** carts in opposite order | Half the shoppers have A then B, the other half B then A, all checking out at once. All succeed with no freeze. | Rules out a "deadlock" where requests wait for each other forever. |
| **Race:** same person, two checkouts | One user clicks checkout 3 times quickly (different keys). Only 1 order is made. | One cart, one order. |
| **Race:** same checkout retried at once | The same checkout is sent 5 times together with one key. One order. The others get the same order back or "please wait", never "cart empty". | Retries during a slow checkout are safe. |
| **Race:** checkout vs admin removing stock | Shoppers buy while an admin removes damaged stock at the same moment. Stock never goes negative and the history adds up. | Customer and admin activity can't corrupt stock. |
| **Race:** adding to cart 5 times at once | (This test **found bug B-1**, now fixed.) 5 quick "add 1" clicks give a cart line of exactly 5, with no errors. | Fast clicking never loses items or crashes. |
| **Race:** fast adds can't overfill a line | 6 quick "add 2" clicks on a stock of 7 end at 6. Quick adds of 400 stop at 800, never past 999. | Limits still hold under fast clicking. |

### 4. Paying, deadlines, cancelling and shipping (`order-lifecycle.test.ts`, 23 tests)

| Test | What it does | Why it matters |
|---|---|---|
| Successful payment | Pays an order. It becomes "paid" with the amount and time, the deadline is cleared, and the payment shows in the order's payment list. | The main payment flow works. |
| Declined card | A declined payment is recorded as failed and the order can still be paid. A second try with a new key succeeds. Both attempts are listed. | Customers can retry after a decline. |
| Can't pay twice, can't change the amount | Paying an already paid or cancelled order is refused. Sending your own amount is refused. | No double charges, and nobody can choose their own price. |
| Who can pay | The owner, the operator who placed it, and admins can pay. Strangers and other operators get "not found". | Nobody pays, or peeks at, someone else's order. |
| Bad payment requests | Missing method, unknown method, unknown outcome, extra fields or a missing key are all refused, and no payment is made. | Only well-formed payments go through. |
| Payment retry doesn't charge twice | The same payment sent twice with one key gives back the same payment. The same key with a different outcome is refused. Only 1 payment exists. | Network retries never double-charge. |
| Still payable 1 ms before the deadline | Fake clock moves to just before the 15 minutes run out. Payment works. | The deadline isn't cut short. |
| At the deadline the order expires | Fake clock moves past 15 minutes. Viewing the order shows "expired", stock comes back (recorded as a system action), and paying is refused with no charge. | Unpaid orders return their stock and can't be paid late. |
| Paying a late order nobody looked at | Past the deadline, paying straight away is refused, and the order is saved as expired with stock returned. | The expiry is saved even though the payment failed. |
| Late orders never show as waiting | Past the deadline, order lists show "expired" and nothing shows as "waiting for payment". Cancelling or shipping it is refused because it expired. | What customers see always matches the rules. |
| Background cleaner expires late orders | Creates 120 late orders (more than one batch of 100) plus one fresh order. The cleaner expires all 120 once, a second run finds nothing, and the fresh order and stock are right. | Stock comes back even if nobody looks at the order. |
| Cancel an unpaid order | Cancel with a reason gives "cancelled", stock back, and no refund. Cancelling again changes nothing and stock isn't returned twice. | Cancelling is safe to repeat. |
| Cancel a paid order | Stock comes back and the full amount is refunded automatically. | Customers get their money back. |
| Who can cancel | Owner, admin and the placing operator can. Strangers and other operators get "not found". Reasons over 500 characters are refused. | Only the right people can cancel. |
| Shipping ("fulfil") rules | Customers can't mark an order as shipped. Unpaid orders can't be shipped. Paid orders can. Doing it twice is harmless (same time kept). Shipped orders can't be cancelled. | Shipping follows the correct order of steps. |
| Who can ship | Operators can ship only orders they placed. Cancelled orders can't be shipped. | Staff stay within their own orders. |
| **Race:** pay vs deadline cleaner | 5 times, a payment and the cleaner run at the exact deadline. Each order ends either paid or expired, never both or stuck, and stock adds up. | Clean handling of a last-second payment. |
| **Race:** pay vs cancel | 5 times, paying and cancelling happen together. Stock is returned at most once, and if a paid order got cancelled, it's fully refunded. | No money or stock lost in a tie. |
| **Race:** 4 payments at once | 4 payments with different keys. Exactly 1 charge. | No double charges from fast clicking. |
| **Race:** 3 cancels at once | Customer twice plus admin cancel together. Stock is returned exactly once. | Stock isn't counted twice. |
| **Race:** cancel vs ship | Exactly one wins. If cancelled: refunded and stock back. If shipped: no refund. | Can't end up both shipped and refunded. |
| **Race:** cancel vs cleaner vs viewing | On a late order, all three happen together. The order is expired and stock is returned exactly once. | Three different paths can't double-return stock. |

### 5. Refunds (`refunds.test.ts`, 10 tests)

| Test | What it does | Why it matters |
|---|---|---|
| Partial then full refund | Refunds 500 of 2000, then the remaining 1500. The money status moves "paid", then "partly refunded", then "refunded". The order status and stock never change. Each refund is linked to the payment, and internal fields are hidden. | Money and shipping status are tracked separately, as designed. |
| Can't refund more than was paid | Asking for 2001 of 2000 is refused, showing how much is left. After a full refund, even 1 cent more is refused. | You can never refund more than you took. |
| Refund after shipping, not before payment | Shipped orders can be refunded and stay "shipped". Unpaid or cancelled-unpaid orders are refused. Missing orders give "not found". | Refunds only happen where money was taken. |
| Refunding old orders | An order from the old system with no payment record can still be refunded. | Old customers aren't left out. |
| Cancel after a partial refund | After refunding 700, cancelling refunds only the remaining 1300. | No over-refund on cancel. |
| Cancel after a full refund | Nothing is left to refund, so no empty refund is created, but stock still comes back. | No junk refund records. |
| Only admins refund | Customers and operators are refused. Guests aren't logged in. Viewing refunds follows who can see the order. | Only admins move money back. |
| Bad refund requests, and retries | 0, fractional, missing or blank reasons, and setting the source are refused. A key is required. The same refund sent twice only refunds once. | Clean input, and retries are safe. |
| **Race:** 6 refunds at once | 6 refunds of 700 on a 2000 order, all together. Exactly 2 succeed (1400 total). | Can't over-refund by clicking fast. |
| **Race:** refund vs cancel | 4 times, a 1500 refund and a cancel happen together. The total refunded is always exactly 2000. | Cancel and refund together can't over-refund. |

### 6. Returns (`returns.test.ts`, 16 tests)

| Test | What it does | Why it matters |
|---|---|---|
| Full return journey | Customer asks to return 2 of item A and 1 of item B. Admin approves and receives them, putting A back on the shelf but not the damaged B. The refund of 2500 is automatic. Stock, history and money all match, and the order stays "shipped". | The whole returns flow works end to end. |
| Receiving twice doesn't double up | The same "received" action is sent twice with one key, then again with a new key. Stock goes back once and one refund is made. | Retries can't double-refund. |
| Refund limited to what's left | After a big manual refund, a return only gets what's left (500 instead of 1000). When nothing is left, there's no refund, but the return still completes. | Returns can't over-refund either. |
| Who can ask for a return | Admins and operators can't ask. Strangers get "not found". A paid but not yet shipped order is refused. | Only the buyer, after delivery. |
| 30-day return window | Fake clock: at exactly 30 days a return is accepted. 1 millisecond later it's refused, with the end date shown. | The window is exact. |
| Bad return requests | Duplicate lines, items from another order, empty lists, zero quantity, unknown reasons and a missing key are all refused. Nothing is created. | Clean return requests only. |
| Can't return more than you bought | Returning 2 of 3, then 2 more, is refused ("only 1 left"). A rejected or cancelled return frees the items again. A completed return keeps them used up. | Each item can only be returned once. |
| Customer withdrawing a return | A customer can cancel only while it's waiting for a decision. Cancelling twice is harmless. Staff can't cancel it for them. Once approved, it can't be withdrawn. | Clear rules for changing your mind. |
| Approve and reject | Only admins decide. Rejecting needs a reason. Approving twice is harmless, but switching decision is refused. A rejected return can't be received. | Decisions are final and clear. |
| Receiving rules | Can't receive before approval. Must list every returned item exactly once. Only admins. | Nothing is skipped or counted twice. |
| Who can see returns | Customers see their own. Admins see all. Operators can't use returns. Status filter works. Strangers get "not found". | Return privacy. |
| **Race:** 5 return requests at once | 5 requests to return 2 of 3. Only 1 is accepted. | Can't return more than bought by clicking fast. |
| **Race:** receiving the same return 3 times at once | One refund, one restock. | No double refund. |
| **Race:** approve vs withdraw | Exactly one wins, and the final state matches the winner. | Clean outcome. |
| **Race:** receive vs manual refund | 3 times. The total refunded never exceeds what was paid. | Money stays correct. |

### 7. Reviews (`reviews.test.ts`, 13 tests)

| Test | What it does | Why it matters |
|---|---|---|
| A buyer writes a review | After receiving the product, the customer reviews it. It's shown at once and the product's star rating updates (the product version doesn't change). | The main review flow works. |
| Only real buyers can review | No order, a paid but not yet delivered order, or a different product: all refused. An order placed for them by an operator does count. Staff can't review. | Stops fake reviews. |
| One review each, sensible input | Bad stars (0, 6, 4.5), a too-long title and setting your own status are refused. A second review is refused. Hidden or missing products give "not found". | Clean reviews, one per customer. |
| Reading reviews | Guests see only visible reviews, sorted and paged. Hidden products' reviews are "not found" except for admins. | The review page works and hides what it should. |
| Star average | Ratings of 5, 4, 4 average to 4.3 (one decimal). "Sort by rating" puts unrated products last. "At least 4 stars" filters correctly. | Ratings are right and usable. |
| Editing your review | The author changes the stars and the average updates. Others (even admins) get "not found". An empty or bad edit is refused. | Only authors edit, and ratings follow. |
| Editing a hidden review | Changing a hidden review's stars doesn't affect the average. It stays hidden until re-shown. | Hidden reviews never count. |
| Deleting | The author or an admin can delete. Others get "not found". The average updates. After deleting, the customer may review again. | Deletion keeps ratings right. |
| Admins hide and show | Hide, then show again. Doing it twice is harmless and ratings follow. Non-admins are refused. | Moderation works. |
| Admin list of reviews | Only admins can list all reviews. Filter by hidden or visible, and by product. | Admins can find reviews to check. |
| **Race:** 4 reviews from one person at once | Only 1 is created. | No duplicate reviews. |
| **Race:** 8 customers review at once | The stored average exactly matches the reviews. | Ratings stay correct when busy. |
| **Race:** edits, hides and deletes at once | The stored average still exactly matches the visible reviews. | Ratings never drift. |

### 8. Retry protection and the background cleaner (`idempotency-sweeper.test.ts`, 8 tests)

| Test | What it does | Why it matters |
|---|---|---|
| Request still running | While a request is mid-way, a retry is told "please wait". A retry with different details is refused. | No overlap and no mix-ups. |
| Crashed request is taken over | A request stuck from a crashed server is picked up and completed by the next try. | A crash doesn't block the key forever. |
| "Please wait" lasts 60 seconds | Fake clock: blocked at first, allowed after 61 seconds. | Stuck requests clear by themselves. |
| Failures leave nothing behind | A failed request leaves no record. | Honest retries work after a failure. |
| Keys are per action | The same key used for checkout and then payment counts as two separate requests. | Keys don't clash across actions. |
| Keys last 30 days | Fake clock: at day 29 the request is still replayed. At day 31 the same key is treated as new. | Retention matches the design. |
| Old records are cleaned up | Records older than 30 days are deleted and newer ones are kept. | The database doesn't grow forever. |
| Background cleaner on start | Starting the cleaner immediately expires a late order (returning stock) and removes old retry records. | The real background job works. |

---

### 8a. The database's own safety rules (`db-constraints.test.ts`, 10 tests)

Writes bad data straight into the database (negative stock, a cart quantity of 0 or 1000, a duplicate email and so on) and checks that the database itself refuses it. This is the last line of defence if the app code ever has a bug.

### 8b. Retry protection on every endpoint (`idempotency-endpoints.test.ts`, 25 tests)

For each of the six "do something" actions (checkout, pay, refund, request a return, receive a return, adjust stock), it checks four things: sending the same request again gives the same answer, the same key with a different body is refused, five copies sent at once only act once, and a rejected request doesn't use up the key. It also checks that retrying a declined payment doesn't charge again.

### 8c. Who can do what, and does the API match its documentation (`permissions-contract.test.ts`, 45 tests)

Tries every one of the 43 API actions as a guest, a customer, an operator and an admin, and checks that each person is let in or kept out exactly as the spec says. It also fails if someone adds a new action without adding it to this table.

Separately, every answer the server gives during **all** the integration tests is checked against `docs/openapi.yaml`. If the code and the documentation disagree, the test fails. This check found 8 error answers the documentation was missing, and they have now been added. A small test also proves the checker really does catch mistakes.

Also added: three background cleaners running at once never release the same order twice, and receiving a return while customers are buying the same product keeps the stock records correct.

## End-to-end tests

### 9. Full journeys against the running server (`e2e/journeys.e2e.test.ts`, 9 tests: the 8 journeys, plus a check that running the seed script twice creates no duplicates)

Before these tests run, the real seed script creates the first admin and three sample products (mug, T-shirt, notebook). Then the real server starts on its own, with its background cleaner running every second.

| Test | What it does | Why it matters |
|---|---|---|
| Customer buys and reviews | A guest sees the 3 sample products. Ann signs up, puts 2 mugs in her cart, checks out (a retry with the same key gives back the same order), has her card declined, pays successfully, the admin ships it, and Ann leaves a 5-star review that everyone can see. | The main shopping journey works from start to finish on the real server. |
| Unpaid order expires by itself | Bob orders 3 notebooks and doesn't pay. The deadline is moved into the past, and the test **waits for the server's own background cleaner**, without touching the order through the website. Stock returns to 100 and paying is refused. | Proves the real background job runs inside the real server. |
| Phone order | The admin creates an operator account. The operator logs in, finds the customer Cara by email, and places an order for her. Cara sees it in her orders and pays, and the operator sees it as paid. | Staff and customer accounts work together. |
| Return and refund | Dan buys 2 T-shirts, pays, and receives them. He returns 1 as damaged, the admin approves and receives it (not restocked), and £20 is refunded automatically. The order shows "partly refunded". | The whole returns journey works on the real server. |
| Cancel a paid order | Eve pays for a mug, then cancels. She gets all the money back and the mug goes back in stock. | Cancel and refund work together. |
| Running the shop | The admin adds a cap, edits its price, and is blocked by an out-of-date edit. They restock with a retry that only counts once, see the stock history, and ban a customer, whose token and login both stop working at once. | The everyday admin tasks work end to end. |
| Errors look right to a real client | An unknown address and a broken request both give the standard error format with a request ID. | Apps get consistent errors over the network. |
| Clean shutdown | Sends the server the "please stop" signal. It stops the cleaner, closes connections and exits, and stops answering. | Deployments and restarts don't cut requests off badly or leave things hanging. |

---

## Unit tests

Most rules are tested through real requests (sections 1–9). Unit tests are kept **only** for situations a real request can't create, like a database failing at exactly the wrong moment or the server starting with broken settings. (Earlier there were 112 unit tests. 95 were removed because integration tests already checked the same things. See D-55 in the decision log.)

### 10. Rare timing problems in retry protection (`unit/idempotency.unit.test.ts`, 6 tests)

These use a pretend database to create rare situations on purpose.

| Test | What it checks | Why it matters |
|---|---|---|
| Database outage | An unexpected database error is passed on, not hidden. | Real problems surface. |
| Record vanishes mid-way | If the record disappears between two steps, it tries again and succeeds. | A rare timing gap is handled. |
| Gives up after 3 tries | After 3 failed attempts it says "please wait" instead of looping forever. | No endless loops. |
| Two servers grab a stuck request | The one that loses is told "please wait". | Only one server finishes the job. |
| Replay with no saved status | Old records with no saved status replay as a normal success. | Handles older data. |
| Nothing to send back | Saves "nothing" correctly. | No crash on empty answers. |

### 11. Wiring mistakes, crashes and settings (`unit/edge-cases.unit.test.ts`, 8 tests)

| Test | What it checks | Why it matters |
|---|---|---|
| Role guard with no user | Refuses if a route forgot to check login first. | Safe even if a route is wired up wrongly. |
| Current user missing | Errors cleanly if nobody is logged in. | No crashes from a missing user. |
| Odd request encodings | Unsupported text encodings give a clear "validation error". | Friendly messages, not crashes. |
| Unexpected crashes | 4 kinds of unknown error give a plain "something went wrong", are logged, and **never show the internal message** (for example a leaked password). | No secrets leak in errors. |
| Text-only token | A correctly signed token that holds plain text instead of user details is refused. | Closes a rare forgery gap. |
| "Already exists" detection | Correctly reads 5 unusual shapes of database "duplicate" error. | Duplicates give friendly errors, not crashes. |
| Broken settings | With a bad setting (secret too short), the server refuses to start and says which setting is wrong. | Misconfiguration is caught at startup. |
| Default settings | Missing settings get safe defaults (15-minute deadline, 30-day returns). | Sensible defaults. |

### 12. Background cleaner timing (`unit/sweeper.unit.test.ts`, 3 tests)

| Test | What it checks | Why it matters |
|---|---|---|
| Timing and stop | Runs at start, then every 60 seconds (not 59.999). Stopping it stops it. | Runs on schedule. |
| No overlap | If a run is slow, the next runs are skipped until it finishes. | Two cleaners never fight. |
| Survives errors | A failed run is logged and the next one still happens. | One bad run doesn't stop cleaning forever. |

---

## What the tests found

| Bug | What was wrong | Status |
|---|---|---|
| B-1 | Clicking "add to cart" several times quickly could crash (error 500) and lose items. | **Fixed** (D-52). A test now guards against it coming back. |
| Flaky test | The "still payable 1 ms before the deadline" test sometimes failed. The test, not the app, was wrong: it read the clock twice, and the millisecond in between pushed the fake time onto the deadline. | **Fixed** in the test. It now sets an exact time. |
| Dead code | Two unused functions (`assertOrderVisible`, `isStaff`) were found. | **Removed.** |
| Docs drift | The API documentation was missing 8 kinds of error answer that the server really gives. | **Fixed** in `docs/openapi.yaml`. |
| Open rule | Two admins could disable each other at the same moment and lock everyone out. | Not a bug in the code. A business rule still to be decided (see open questions in the decision log). |

## Not tested yet, on purpose

- Rate limiting (too many requests per minute), load and speed tests, and security header checks. These are deferred (D-45).
- Code that only matters with a real payment provider (none exists yet).
