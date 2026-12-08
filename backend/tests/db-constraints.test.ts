// G-2 (D-17): the database itself must refuse invalid data, even if application code has a bug.
// Each test bypasses the app and writes straight to Postgres. A violation must be rejected by the
// named constraint; the boundary value must be accepted.
import { beforeEach, describe, expect, it } from 'vitest';
import { checkout, fulfilledOrder, makeProduct, makeUser, pay, prisma, resetDb } from './helpers.js';

beforeEach(resetDb);

/** Run raw SQL. Returns null if it succeeded, the CHECK constraint name, or `unique:<columns>` for a duplicate key. */
async function violated(sql: string, ...params: unknown[]): Promise<string | null> {
  try {
    await prisma.$executeRawUnsafe(sql, ...params);
    return null;
  } catch (err) {
    const msg = String((err as Error).message);
    const unique = /Key \((.+?)\)=\(.*\) already exists/.exec(msg); // 23505 names the key columns
    if (unique) return `unique:${unique[1]!.replaceAll('"', '')}`;
    const check = /constraint \\?"([^"\\]+)/.exec(msg); // 23514 names the CHECK constraint
    if (!check) throw err;
    return check[1]!;
  }
}

async function world() {
  const c = await makeUser('CUSTOMER');
  const admin = await makeUser('ADMIN');
  const p = await makeProduct({ stockQuantity: 10, priceCents: 1000 });
  const order = await fulfilledOrder(c, admin, [[p.id, 2]]);
  const cart = await prisma.cart.create({ data: { userId: admin.user.id } });
  return { c, admin, p, order, cart };
}

describe('CHECK constraints (D-17)', () => {
  it('Product: stock and price can be 0 but never negative; rating totals never negative', async () => {
    const { p } = await world();
    expect(await violated(`UPDATE "Product" SET "stockQuantity" = 0 WHERE id = $1`, p.id)).toBeNull();
    expect(await violated(`UPDATE "Product" SET "stockQuantity" = -1 WHERE id = $1`, p.id)).toBe('Product_stockQuantity_nonneg');
    expect(await violated(`UPDATE "Product" SET "priceCents" = 0 WHERE id = $1`, p.id)).toBeNull();
    expect(await violated(`UPDATE "Product" SET "priceCents" = -1 WHERE id = $1`, p.id)).toBe('Product_priceCents_nonneg');
    expect(await violated(`UPDATE "Product" SET "ratingCount" = -1 WHERE id = $1`, p.id)).toBe('Product_rating_valid');
    expect(await violated(`UPDATE "Product" SET "ratingSum" = -1 WHERE id = $1`, p.id)).toBe('Product_rating_valid');
  });

  it('CartItem: quantity 1–999 only', async () => {
    const { p, cart } = await world();
    expect(await violated(`INSERT INTO "CartItem" ("cartId","productId","quantity") VALUES ($1,$2,0)`, cart.id, p.id)).toBe('CartItem_quantity_range');
    expect(await violated(`INSERT INTO "CartItem" ("cartId","productId","quantity") VALUES ($1,$2,1000)`, cart.id, p.id)).toBe('CartItem_quantity_range');
    expect(await violated(`INSERT INTO "CartItem" ("cartId","productId","quantity") VALUES ($1,$2,999)`, cart.id, p.id)).toBeNull();
  });

  it('OrderItem and ReturnItem: quantity at least 1', async () => {
    const { order } = await world();
    const itemId = order.items[0].id;
    expect(await violated(`UPDATE "OrderItem" SET quantity = 0 WHERE id = $1`, itemId)).toBe('OrderItem_quantity_pos');
    const ret = await prisma.return.create({ data: { orderId: order.id, customerId: order.customerId, reason: 'OTHER' } });
    expect(await violated(`INSERT INTO "ReturnItem" ("returnId","orderItemId","quantity") VALUES ($1,$2,0)`, ret.id, itemId)).toBe('ReturnItem_quantity_pos');
  });

  it('InventoryAdjustment: delta never 0, stockAfter never negative', async () => {
    const { p, admin } = await world();
    const ins = `INSERT INTO "InventoryAdjustment" ("productId","delta","reason","stockAfter","createdById") VALUES ($1,$2,'CORRECTION',$3,$4)`;
    expect(await violated(ins, p.id, 0, 5, admin.user.id)).toBe('InventoryAdjustment_delta_nonzero');
    expect(await violated(ins, p.id, -1, -1, admin.user.id)).toBe('InventoryAdjustment_stockAfter_nonneg');
    expect(await violated(ins, p.id, -1, 0, admin.user.id)).toBeNull();
  });

  it('Order: refunded never exceeds paid, and neither is negative', async () => {
    const { order } = await world();
    expect(await violated(`UPDATE "Order" SET "refundedCents" = "paidCents" WHERE id = $1`, order.id)).toBeNull();
    expect(await violated(`UPDATE "Order" SET "refundedCents" = "paidCents" + 1 WHERE id = $1`, order.id)).toBe('Order_money_valid');
    expect(await violated(`UPDATE "Order" SET "paidCents" = -1, "refundedCents" = 0 WHERE id = $1`, order.id)).toBe('Order_money_valid');
  });

  it('Refund amount > 0; Payment amount >= 0', async () => {
    const { order } = await world();
    expect(await violated(`INSERT INTO "Refund" ("orderId","amountCents","reason","source","status") VALUES ($1,0,'x','MANUAL','SUCCEEDED')`, order.id)).toBe('Refund_amount_pos');
    expect(await violated(`UPDATE "Payment" SET "amountCents" = -1 WHERE "orderId" = $1`, order.id)).toBe('Payment_amount_nonneg');
  });

  it('Review: rating 1–5 only', async () => {
    const { c, p } = await world();
    const ins = `INSERT INTO "Review" ("productId","customerId","rating","updatedAt") VALUES ($1,$2,$3,now())`;
    expect(await violated(ins, p.id, c.user.id, 0)).toBe('Review_rating_range');
    expect(await violated(ins, p.id, c.user.id, 6)).toBe('Review_rating_range');
    expect(await violated(ins, p.id, c.user.id, 5)).toBeNull();
  });
});

describe('UNIQUE constraints', () => {
  it('one account per email, one product per SKU, one cart per user, one line per product, one review per customer', async () => {
    const { c, p, cart } = await world();
    expect(await violated(`INSERT INTO "User" (email,name,"passwordHash") VALUES ($1,'x','h')`, c.user.email)).toBe('unique:email');
    expect(await violated(`INSERT INTO "Product" (sku,name,"priceCents","updatedAt") VALUES ($1,'x',1,now())`, p.sku)).toBe('unique:sku');
    expect(await violated(`INSERT INTO "Cart" ("userId","updatedAt") VALUES ($1,now())`, cart.userId)).toBe('unique:userId');
    await prisma.cartItem.create({ data: { cartId: cart.id, productId: p.id, quantity: 1 } });
    expect(await violated(`INSERT INTO "CartItem" ("cartId","productId","quantity") VALUES ($1,$2,1)`, cart.id, p.id)).toBe('unique:cartId, productId');
    await prisma.review.create({ data: { productId: p.id, customerId: c.user.id, rating: 4 } });
    expect(await violated(`INSERT INTO "Review" ("productId","customerId","rating","updatedAt") VALUES ($1,$2,3,now())`, p.id, c.user.id)).toBe('unique:productId, customerId');
  });

  it('one idempotency record per user, scope and key', async () => {
    const { c } = await world();
    const ins = `INSERT INTO "IdempotencyRecord" ("userId",scope,key,"requestHash","lockedUntil") VALUES ($1,'POST /x','k','h',now())`;
    expect(await violated(ins, c.user.id)).toBeNull();
    expect(await violated(ins, c.user.id)).toBe('unique:userId, scope, key');
  });
});

describe('constraints protect against application bugs end to end', () => {
  it('a buggy direct decrement below zero inside a transaction rolls back the whole transaction', async () => {
    const c = await makeUser('CUSTOMER');
    const p = await makeProduct({ stockQuantity: 1 });
    const order = await checkout(c.auth, [[p.id, 1]]);
    await pay(c.auth, order.id);
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
        await tx.product.update({ where: { id: p.id }, data: { stockQuantity: { decrement: 5 } } });
      }),
    ).rejects.toThrow();
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).stockQuantity).toBe(0);
  });
});
