# E-commerce API

Backend for an online store and its order console. Customers register, browse, buy, pay (mock provider), return items and write reviews. Operators place orders on behalf of customers. Admins manage products, stock, refunds, returns and reviews.

## Documents

- [docs/openapi.yaml](docs/openapi.yaml): the contract (routes, schemas, responses, security).
- [docs/backend-spec.md](docs/backend-spec.md): conventions, business rules, idempotency, order lifecycle, payments, refunds, returns and reviews.
- [decision.md](decision.md): every decision and its rationale.
- [test.md](test.md): every test, what a pass and a failure mean, speed budgets, and the tests still missing.
- [docs/test-report.md](docs/test-report.md): plain-English explanation of each test.

## Run it locally

Requires Node 22 and Docker.

```sh
docker compose up -d db          # Postgres on localhost:5433 (creates shop + shop_test)
cd backend
cp .env.example .env             # then change JWT_SECRET and ADMIN_PASSWORD
npm install
npm run db:deploy                # apply migrations
npm run db:seed                  # first admin + 3 sample products
npm run dev                      # http://localhost:4000/api/v1
```

Try the customer flow:

```sh
B=http://localhost:4000/api/v1; J='content-type: application/json'
T=$(curl -s $B/auth/register -H "$J" -d '{"email":"me@example.com","name":"Me","password":"longenough"}' | jq -r .accessToken)
curl -s $B/products                                   # public catalog
curl -s $B/cart/items -H "Authorization: Bearer $T" -H "$J" -d '{"productId":1,"quantity":2}'
ORDER=$(curl -s -X POST $B/orders -H "Authorization: Bearer $T" -H "$J" -H "Idempotency-Key: $(uuidgen)" -d '{}' | jq .id)
curl -s -X POST $B/orders/$ORDER/payments -H "Authorization: Bearer $T" -H "$J" \
  -H "Idempotency-Key: $(uuidgen)" -d '{"method":"MOCK_CARD","mockOutcome":"SUCCEED"}'
```

Unpaid orders expire after 15 minutes. A background sweeper in the server returns their stock.

## Scripts (in `backend/`)

| Script | What it does |
|---|---|
| `npm run dev` | Start with reload |
| `npm run build` / `npm start` | Compile to `dist/` and run |
| `npm run typecheck` | TypeScript check |
| `npm test` | Integration, end-to-end and unit tests against `shop_test` |
| `npm run test:coverage` | Same, plus the coverage gate CI enforces |
| `npm run db:migrate` | Create a new migration (dev) |
| `npm run db:deploy` | Apply migrations |
| `npm run db:seed` | Seed admin and sample products |

## Layout

```text
.
├── .github/workflows/ci.yml   # spec lint, markdown lint, backend typecheck/build/test
├── docs/                      # spec
├── decision.md
├── docker-compose.yml
└── backend/
    ├── prisma/                # schema, migrations, seed
    ├── src/
    │   ├── app.ts / server.ts
    │   ├── jobs/              # sweeper: order expiry, idempotency purge
    │   ├── config/            # env validation
    │   ├── lib/               # prisma, errors, auth, validation, idempotency, payments provider
    │   ├── middleware/        # auth, requestId, rate limit, error handler
    │   └── modules/           # auth, users, products, inventory, cart, orders,
    │                          # payments, refunds, returns, reviews
    └── tests/                 # integration (real Postgres), e2e/ (real server), unit/
```
