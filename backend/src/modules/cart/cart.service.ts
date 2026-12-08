import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { AppError, insufficientStock, notFound } from '../../lib/errors.js';

export const MAX_LINE_QTY = 999;

const cartInclude = {
  items: { include: { product: true }, orderBy: { id: 'asc' } },
} satisfies Prisma.CartInclude;
type CartWithItems = Prisma.CartGetPayload<{ include: typeof cartInclude }>;

/** Live prices and stock on every read; the cart never holds stock (D-07). */
function toCartDto(cart: CartWithItems | null) {
  const items = (cart?.items ?? []).map(({ product, quantity }) => ({
    productId: product.id,
    sku: product.sku,
    name: product.name,
    unitPriceCents: product.priceCents,
    quantity,
    lineTotalCents: product.priceCents * quantity,
    availableStock: product.stockQuantity,
    isAvailable: product.isActive && quantity <= product.stockQuantity,
  }));
  return {
    items,
    totalItems: items.reduce((n, i) => n + i.quantity, 0),
    totalCents: items.reduce((n, i) => n + i.lineTotalCents, 0),
    canCheckout: items.length > 0 && items.every((i) => i.isAvailable),
    updatedAt: cart?.updatedAt ?? null,
  };
}

const loadCart = (userId: number) => prisma.cart.findUnique({ where: { userId }, include: cartInclude });

export async function getCart(userId: number) {
  return toCartDto(await loadCart(userId));
}

export async function addItem(userId: number, productId: number, quantity: number) {
  const product = await prisma.product.findUnique({ where: { id: productId } });
  if (!product) throw notFound('Product');
  if (!product.isActive) throw new AppError('PRODUCT_INACTIVE', 'Product is not available', [{ productId }]);

  // D-52: each write is one atomic INSERT … ON CONFLICT statement, so concurrent adds can't
  // collide on the unique keys (500) or lose units (read-then-write). The checks run on the
  // merged quantity inside the same transaction; throwing rolls the add back.
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    const [cart] = await tx.$queryRaw<{ id: number }[]>`
      INSERT INTO "Cart" ("userId", "updatedAt") VALUES (${userId}, ${now})
      ON CONFLICT ("userId") DO UPDATE SET "updatedAt" = EXCLUDED."updatedAt"
      RETURNING "id"`;
    // The WHERE keeps the merged total within the CHECK constraint (1–999); no row back means it would exceed it.
    const [line] = await tx.$queryRaw<{ quantity: number }[]>`
      INSERT INTO "CartItem" ("cartId", "productId", "quantity") VALUES (${cart!.id}, ${productId}, ${quantity})
      ON CONFLICT ("cartId", "productId") DO UPDATE SET "quantity" = "CartItem"."quantity" + EXCLUDED."quantity"
      WHERE "CartItem"."quantity" + EXCLUDED."quantity" <= ${MAX_LINE_QTY}
      RETURNING "quantity"`;
    if (!line) {
      throw new AppError('VALIDATION_ERROR', 'Request validation failed', [
        { field: 'quantity', issue: `Total quantity in cart for this product cannot exceed ${MAX_LINE_QTY}` },
      ]);
    }
    if (line.quantity > product.stockQuantity) {
      throw insufficientStock([{ productId, requested: line.quantity, available: product.stockQuantity }]);
    }
  });
  return getCart(userId);
}

async function findLine(userId: number, productId: number) {
  const cart = await prisma.cart.findUnique({ where: { userId } });
  const line = cart && (await prisma.cartItem.findUnique({ where: { cartId_productId: { cartId: cart.id, productId } }, include: { product: true } }));
  if (!cart || !line) throw notFound('Product in cart');
  return { cart, line };
}

export async function updateItem(userId: number, productId: number, quantity: number) {
  const { cart, line } = await findLine(userId, productId);
  if (quantity > line.product.stockQuantity) {
    throw insufficientStock([{ productId, requested: quantity, available: line.product.stockQuantity }]);
  }
  await prisma.$transaction([
    prisma.cartItem.update({ where: { id: line.id }, data: { quantity } }),
    prisma.cart.update({ where: { id: cart.id }, data: { updatedAt: new Date() } }),
  ]);
  return getCart(userId);
}

export async function removeItem(userId: number, productId: number) {
  const { cart, line } = await findLine(userId, productId);
  await prisma.$transaction([
    prisma.cartItem.delete({ where: { id: line.id } }),
    prisma.cart.update({ where: { id: cart.id }, data: { updatedAt: new Date() } }),
  ]);
  return getCart(userId);
}

export async function clearCart(userId: number) {
  const cart = await prisma.cart.findUnique({ where: { userId } });
  if (!cart) return;
  await prisma.$transaction([
    prisma.cartItem.deleteMany({ where: { cartId: cart.id } }),
    prisma.cart.update({ where: { id: cart.id }, data: { updatedAt: new Date() } }),
  ]);
}
