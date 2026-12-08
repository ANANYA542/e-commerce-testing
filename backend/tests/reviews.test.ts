import { beforeEach, describe, expect, it } from 'vitest';
import { api, checkout, fulfilledOrder, makeProduct, makeUser, pay, prisma, resetDb } from './helpers.js';

beforeEach(resetDb);

type Auth = Record<string, string>;
const post = (auth: Auth, productId: number, body: object) => api().post(`/api/v1/products/${productId}/reviews`).set(auth).send(body);
const patch = (auth: Auth, id: number, body: object) => api().patch(`/api/v1/reviews/${id}`).set(auth).send(body);
const del = (auth: Auth, id: number) => api().delete(`/api/v1/reviews/${id}`).set(auth);
const moderate = (auth: Auth, id: number, status: string) => api().post(`/api/v1/reviews/${id}/moderation`).set(auth).send({ status });
const listFor = (productId: number, q = '', auth: Auth = {}) => api().get(`/api/v1/products/${productId}/reviews${q}`).set(auth);

/** Stored rating must equal what the PUBLISHED reviews say (D-32). */
async function expectRatingConsistent(productId: number) {
  const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
  const agg = await prisma.review.aggregate({ where: { productId, status: 'PUBLISHED' }, _sum: { rating: true }, _count: true });
  expect(p.ratingCount).toBe(agg._count);
  expect(p.ratingSum).toBe(agg._sum.rating ?? 0);
  expect(p.ratingAverage).toBe(agg._count ? Math.round(((agg._sum.rating ?? 0) / agg._count) * 10) / 10 : null);
  return p;
}

async function buyer(admin: { auth: Auth }, productId: number) {
  const c = await makeUser('CUSTOMER');
  await fulfilledOrder(c, admin, [[productId, 1]]);
  return c;
}

describe('writing reviews', () => {
  it('a verified buyer reviews; it is published at once and the product rating updates', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const c = await buyer(admin, p.id);
    const res = await post(c.auth, p.id, { rating: 4, title: 'Nice', body: 'Works well' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ productId: p.id, customerId: c.user.id, authorName: 'CUSTOMER user', rating: 4, title: 'Nice', status: 'PUBLISHED' });
    const product = (await api().get(`/api/v1/products/${p.id}`)).body;
    expect(product).toMatchObject({ ratingCount: 1, ratingAverage: 4 });
    expect(product.version).toBe(1); // ratings are not edits (D-38)
  });

  it('NOT_VERIFIED_BUYER without a FULFILLED order containing the product; staff cannot review', async () => {
    const admin = await makeUser('ADMIN');
    const op = await makeUser('OPERATOR');
    const p = await makeProduct({ stockQuantity: 50 });
    const other = await makeProduct({ stockQuantity: 50 });
    const c = await makeUser('CUSTOMER');

    expect((await post(c.auth, p.id, { rating: 5 })).body.error.code).toBe('NOT_VERIFIED_BUYER');
    const o = await checkout(c.auth, [[p.id, 1]]);
    await pay(c.auth, o.id); // PAID but not received yet
    const notYet = await post(c.auth, p.id, { rating: 5 });
    expect(notYet.status).toBe(403);
    expect(notYet.body.error.code).toBe('NOT_VERIFIED_BUYER');
    await fulfilledOrder(c, admin, [[other.id, 1]]); // received a different product
    expect((await post(c.auth, p.id, { rating: 5 })).body.error.code).toBe('NOT_VERIFIED_BUYER');

    // An order placed by an operator on the customer's behalf counts.
    const op2 = await makeUser('OPERATOR');
    const placed = await checkout(op2.auth, [[p.id, 1]], { customerId: c.user.id });
    await pay(op2.auth, placed.id);
    await api().post(`/api/v1/orders/${placed.id}/fulfil`).set(admin.auth);
    expect((await post(c.auth, p.id, { rating: 5 })).status).toBe(201);

    expect((await post(op.auth, p.id, { rating: 5 })).status).toBe(403);
    expect((await post(admin.auth, p.id, { rating: 5 })).status).toBe(403);
    expect((await api().post(`/api/v1/products/${p.id}/reviews`).send({ rating: 5 })).status).toBe(401);
  });

  it('one review per product (ALREADY_REVIEWED); validation; inactive or missing product is 404', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const c = await buyer(admin, p.id);
    for (const body of [{ rating: 0 }, { rating: 6 }, { rating: 4.5 }, {}, { rating: 5, title: 'x'.repeat(121) }, { rating: 5, status: 'HIDDEN' }]) {
      expect((await post(c.auth, p.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    await post(c.auth, p.id, { rating: 5 });
    const dup = await post(c.auth, p.id, { rating: 1 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('ALREADY_REVIEWED');
    expect((await post(c.auth, 999999, { rating: 5 })).status).toBe(404);

    await prisma.product.update({ where: { id: p.id }, data: { isActive: false } });
    const c2 = await makeUser('CUSTOMER');
    expect((await post(c2.auth, p.id, { rating: 5 })).status).toBe(404);
    await expectRatingConsistent(p.id);
  });
});

describe('reading reviews', () => {
  it('guests see published reviews only, sorted and paged; inactive product is 404 except for admins', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const ids: number[] = [];
    for (const rating of [3, 5, 1]) {
      const c = await buyer(admin, p.id);
      ids.push((await post(c.auth, p.id, { rating })).body.id);
    }
    await moderate(admin.auth, ids[2]!, 'HIDDEN');

    const all = await listFor(p.id);
    expect(all.status).toBe(200);
    expect(all.body.data.map((r: { id: number }) => r.id)).toEqual([ids[1], ids[0]]); // newest first, hidden excluded
    expect(all.body.meta.total).toBe(2);
    expect((await listFor(p.id, '?sort=rating_asc')).body.data.map((r: { rating: number }) => r.rating)).toEqual([3, 5]);
    expect((await listFor(p.id, '?sort=rating_desc&pageSize=1')).body.data.map((r: { rating: number }) => r.rating)).toEqual([5]);
    expect((await listFor(p.id, '?sort=best')).status).toBe(400);

    await prisma.product.update({ where: { id: p.id }, data: { isActive: false } });
    expect((await listFor(p.id)).status).toBe(404);
    expect((await listFor(p.id, '', admin.auth)).status).toBe(200);
    expect((await listFor(999999)).status).toBe(404);
  });

  it('rating average is rounded to one decimal; product filters and sort use it', async () => {
    const admin = await makeUser('ADMIN');
    const good = await makeProduct({ stockQuantity: 50 });
    const bad = await makeProduct({ stockQuantity: 50 });
    await makeProduct(); // unrated: sorts last
    for (const rating of [5, 4, 4]) await post((await buyer(admin, good.id)).auth, good.id, { rating });
    await post((await buyer(admin, bad.id)).auth, bad.id, { rating: 2 });

    expect((await expectRatingConsistent(good.id)).ratingAverage).toBe(4.3);
    const sorted = (await api().get('/api/v1/products?sort=rating')).body.data.map((x: { id: number }) => x.id);
    expect(sorted.slice(0, 2)).toEqual([good.id, bad.id]);
    expect((await api().get('/api/v1/products?minRating=4')).body.data.map((x: { id: number }) => x.id)).toEqual([good.id]);
  });
});

describe('editing and deleting', () => {
  it('authors edit their own review; a rating change moves the aggregate; others get 404', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const c = await buyer(admin, p.id);
    const other = await makeUser('CUSTOMER');
    const r = (await post(c.auth, p.id, { rating: 2, title: 'meh' })).body;

    const res = await patch(c.auth, r.id, { rating: 5, title: null });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rating: 5, title: null });
    expect((await expectRatingConsistent(p.id)).ratingAverage).toBe(5);

    expect((await patch(other.auth, r.id, { rating: 1 })).status).toBe(404);
    expect((await patch(admin.auth, r.id, { rating: 1 })).status).toBe(404); // admins moderate, they don't edit
    expect((await patch(c.auth, r.id, {})).status).toBe(400);
    expect((await patch(c.auth, r.id, { status: 'PUBLISHED' })).status).toBe(400);
    expect((await patch(c.auth, 999999, { rating: 1 })).status).toBe(404);
  });

  it('editing a hidden review does not touch the aggregate; it stays hidden', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const c = await buyer(admin, p.id);
    const r = (await post(c.auth, p.id, { rating: 1 })).body;
    await moderate(admin.auth, r.id, 'HIDDEN');
    const res = await patch(c.auth, r.id, { rating: 5 });
    expect(res.body.status).toBe('HIDDEN');
    expect((await expectRatingConsistent(p.id)).ratingCount).toBe(0);
    await moderate(admin.auth, r.id, 'PUBLISHED');
    expect((await expectRatingConsistent(p.id)).ratingAverage).toBe(5);
  });

  it('delete: the author or an admin; others 404; published removal updates the aggregate', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const c1 = await buyer(admin, p.id);
    const c2 = await buyer(admin, p.id);
    const r1 = (await post(c1.auth, p.id, { rating: 5 })).body;
    const r2 = (await post(c2.auth, p.id, { rating: 3 })).body;

    expect((await del(c2.auth, r1.id)).status).toBe(404);
    expect((await del(c1.auth, r1.id)).status).toBe(204);
    expect((await expectRatingConsistent(p.id)).ratingAverage).toBe(3);
    await moderate(admin.auth, r2.id, 'HIDDEN');
    expect((await del(admin.auth, r2.id)).status).toBe(204);
    const final = await expectRatingConsistent(p.id);
    expect(final).toMatchObject({ ratingCount: 0, ratingAverage: null });
    expect((await del(admin.auth, r2.id)).status).toBe(404);
    // After deleting, the customer may review again.
    expect((await post(c1.auth, p.id, { rating: 4 })).status).toBe(201);
  });
});

describe('moderation', () => {
  it('admins hide and re-publish; repeating is a no-op; ratings follow; non-admins 403', async () => {
    const admin = await makeUser('ADMIN');
    const op = await makeUser('OPERATOR');
    const p = await makeProduct({ stockQuantity: 50 });
    const c = await buyer(admin, p.id);
    const r = (await post(c.auth, p.id, { rating: 4 })).body;

    expect((await moderate(c.auth, r.id, 'HIDDEN')).status).toBe(403);
    expect((await moderate(op.auth, r.id, 'HIDDEN')).status).toBe(403);
    expect((await moderate(admin.auth, r.id, 'DELETED')).status).toBe(400);
    expect((await moderate(admin.auth, 999999, 'HIDDEN')).status).toBe(404);

    expect((await moderate(admin.auth, r.id, 'HIDDEN')).body.status).toBe('HIDDEN');
    expect((await moderate(admin.auth, r.id, 'HIDDEN')).status).toBe(200);
    expect((await expectRatingConsistent(p.id)).ratingCount).toBe(0);
    expect((await moderate(admin.auth, r.id, 'PUBLISHED')).body.status).toBe('PUBLISHED');
    expect((await moderate(admin.auth, r.id, 'PUBLISHED')).status).toBe(200);
    expect((await expectRatingConsistent(p.id)).ratingCount).toBe(1);
  });

  it('GET /reviews: admin only, filter by status and product', async () => {
    const admin = await makeUser('ADMIN');
    const c0 = await makeUser('CUSTOMER');
    const a = await makeProduct({ stockQuantity: 50 });
    const b = await makeProduct({ stockQuantity: 50 });
    const ra = (await post((await buyer(admin, a.id)).auth, a.id, { rating: 5 })).body;
    await post((await buyer(admin, b.id)).auth, b.id, { rating: 2 });
    await moderate(admin.auth, ra.id, 'HIDDEN');

    expect((await api().get('/api/v1/reviews').set(admin.auth)).body.meta.total).toBe(2);
    expect((await api().get('/api/v1/reviews?status=HIDDEN').set(admin.auth)).body.data.map((r: { id: number }) => r.id)).toEqual([ra.id]);
    expect((await api().get(`/api/v1/reviews?productId=${b.id}`).set(admin.auth)).body.meta.total).toBe(1);
    expect((await api().get('/api/v1/reviews?status=GONE').set(admin.auth)).status).toBe(400);
    expect((await api().get('/api/v1/reviews').set(c0.auth)).status).toBe(403);
  });
});

describe('review races', () => {
  it('concurrent duplicate reviews by one customer: exactly one is created', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const c = await buyer(admin, p.id);
    const results = await Promise.all(Array.from({ length: 4 }, () => post(c.auth, p.id, { rating: 5 })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'ALREADY_REVIEWED')).toBe(true);
    expect((await expectRatingConsistent(p.id)).ratingCount).toBe(1);
  });

  it('many customers reviewing at once keep the stored rating exact', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const buyers = [];
    for (let i = 0; i < 8; i++) buyers.push(await buyer(admin, p.id));
    const results = await Promise.all(buyers.map((b, i) => post(b.auth, p.id, { rating: (i % 5) + 1 })));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect((await expectRatingConsistent(p.id)).ratingCount).toBe(8);
  });

  it('concurrent edits, hides and deletes keep the stored rating exact', async () => {
    const admin = await makeUser('ADMIN');
    const p = await makeProduct({ stockQuantity: 50 });
    const reviews: { auth: Auth; id: number }[] = [];
    for (let i = 0; i < 6; i++) {
      const c = await buyer(admin, p.id);
      reviews.push({ auth: c.auth, id: (await post(c.auth, p.id, { rating: 3 })).body.id });
    }
    await Promise.all(reviews.flatMap((r, i) => [
      patch(r.auth, r.id, { rating: (i % 5) + 1 }),
      i % 2 ? moderate(admin.auth, r.id, 'HIDDEN') : moderate(admin.auth, r.id, 'PUBLISHED'),
      i % 3 === 0 ? del(r.auth, r.id) : Promise.resolve(null),
    ]));
    await expectRatingConsistent(p.id);
  });
});
