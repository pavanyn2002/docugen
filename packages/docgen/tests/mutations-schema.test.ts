import { mutationSuite } from './helpers/mutations.js';

const SCHEMA = 'prisma/schema.prisma';
const SERVER = 'src/server.ts';

mutationSuite('a Prisma orders service', {
  'package.json': JSON.stringify({ name: 'orders', private: true, dependencies: { express: '4.19.2', '@prisma/client': '5.0.0', 'node-cron': '3.0.0' } }),
  [SCHEMA]: `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model Customer {
  id     Int     @id @default(autoincrement())
  email  String  @unique
  phone  String?
  orders Order[]
}

model Order {
  id         Int      @id @default(autoincrement())
  total      Int
  status     Status   @default(OPEN)
  customerId Int
  customer   Customer @relation(fields: [customerId], references: [id])
}

enum Status {
  OPEN
  PAID
  VOID
}
`,
  '.env.example': 'DATABASE_URL=\nPAGE_SIZE=20\n',
  [SERVER]: `import express from 'express';
import cron from 'node-cron';
import { PrismaClient } from '@prisma/client';

const db = new PrismaClient();
const app = express();
const PAGE_SIZE = Number(process.env.PAGE_SIZE ?? 20);

app.get('/orders', async (_req, res) => {
  res.json(await db.order.findMany({ take: PAGE_SIZE, orderBy: { id: 'desc' } }));
});

cron.schedule('0 3 * * *', async () => {
  await db.order.updateMany({ where: { status: 'OPEN' }, data: { status: 'VOID' } });
});

app.listen(process.env.PORT ?? 3000);
`,
}, [
  { surface: 'api-orders', text: 'Orders are listed newest first.', file: SERVER, line: 10 },
], [
  { name: 'a column is dropped', edit: [[SCHEMA, '  phone  String?\n', '']], reports: ['breaking'] },
  { name: 'an optional column becomes required', edit: [[SCHEMA, 'phone  String?', 'phone  String']], reports: ['breaking'] },
  { name: 'a column changes type', edit: [[SCHEMA, 'total      Int', 'total      Float']], reports: ['breaking'] },
  { name: 'a column is added', edit: [[SCHEMA, '  phone  String?\n', '  phone  String?\n  notes  String?\n']], reports: ['additive'] },
  { name: 'a table is added', edit: [[SCHEMA, 'enum Status', 'model Refund {\n  id Int @id\n}\n\nenum Status']], reports: ['additive'] },
  { name: 'the sort order is reversed', edit: [[SERVER, "id: 'desc'", "id: 'asc'"]], reports: ['behaviour'], outdates: ['Orders are listed newest first.'] },
  { name: 'the job runs at another time', edit: [[SERVER, '0 3 * * *', '0 5 * * *']], reports: ['info', 'behaviour', 'breaking'] },
  { name: 'the job touches other orders', edit: [[SERVER, "where: { status: 'OPEN' }", "where: { status: 'PAID' }"]], reports: ['behaviour'] },
  { name: 'a new environment variable is read', edit: [[SERVER, "app.listen(process.env.PORT ?? 3000);", "app.listen(process.env.PORT ?? 3000, process.env.HOST);"]], reports: ['additive', 'info'] },
  { name: 'the schema is re-aligned', edit: [[SCHEMA, '  id     Int     @id @default(autoincrement())\n  email  String  @unique', '  id Int @id @default(autoincrement())\n  email String @unique']], reports: 'nothing' },
  { name: 'the schema gets a comment', edit: [[SCHEMA, 'model Order {', '// One purchase.\nmodel Order {']], reports: 'nothing' },
  { name: 'handlers get comments', edit: [[SERVER, 'cron.schedule', '// Every night.\ncron.schedule']], reports: 'nothing' },
]);
