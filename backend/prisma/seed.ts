import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password || password.length < 8) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (min 8 chars) to seed the first admin');
  }

  const admin = await prisma.user.upsert({
    where: { email },
    update: {},
    create: { email, name: 'Admin', role: 'ADMIN', passwordHash: await bcrypt.hash(password, 12) },
  });
  console.log(`Admin ready: ${admin.email}`);

  if ((await prisma.product.count()) === 0) {
    const samples = [
      { sku: 'MUG-001', name: 'Ceramic Mug', priceCents: 1200, stock: 50 },
      { sku: 'TEE-BLK-M', name: 'Black T-Shirt (M)', priceCents: 2000, stock: 25 },
      { sku: 'NOTE-A5', name: 'A5 Notebook', priceCents: 650, stock: 100 },
    ];
    for (const s of samples) {
      await prisma.product.create({
        data: {
          sku: s.sku, name: s.name, priceCents: s.priceCents, stockQuantity: s.stock,
          adjustments: { create: { delta: s.stock, reason: 'INITIAL', stockAfter: s.stock, createdById: admin.id } },
        },
      });
    }
    console.log(`Seeded ${samples.length} sample products`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
