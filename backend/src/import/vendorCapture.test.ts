import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import fs from 'fs';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.join(__dirname, '..', '..');
const dbPath = path.join(backendRoot, 'data', 'test-vendor-capture.sqlite');

let models: typeof import('../models/index.js');
let vendorCapture: typeof import('./vendorCapture.js');

before(async () => {
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  process.env.DATABASE_PATH = dbPath;
  process.env.NODE_ENV = 'test';
  execFileSync('yarn', ['run', 'sequelize-cli', 'db:migrate'], {
    cwd: backendRoot,
    env: { ...process.env, DATABASE_PATH: dbPath, NODE_ENV: 'development', GH_PACKAGES_TOKEN: 'dummy' },
    stdio: 'pipe',
  });
  models = await import('../models/index.js');
  vendorCapture = await import('./vendorCapture.js');
});

after(async () => {
  await models?.sequelize.close();
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
});

async function makeHouseholdAndUser() {
  const user = await models.User.create({
    email: `vc-${Date.now()}-${Math.random()}@example.com`,
    displayName: 'VC user',
    passwordHash: 'x',
    passwordSalt: 'x',
    passwordParams: 'x',
  } as never);
  const household = await models.Household.create({ name: 'VC household' } as never);
  await models.HouseholdMember.create({
    userId: user.id,
    householdId: household.id,
    role: 'owner',
  } as never);
  return { user, household };
}

beforeEach(async () => {
  await models.ExternalOrderItem.destroy({ where: {} });
  await models.ExternalOrder.destroy({ where: {} });
});

test('captureOrders inserts new orders with items', async () => {
  const { user, household } = await makeHouseholdAndUser();
  const result = await vendorCapture.captureOrders({
    householdId: household.id,
    userId: user.id,
    vendor: 'amazon',
    source: 'bookmarklet-amazon-v1',
    orders: [
      {
        vendorOrderId: '112-1111111-1111111',
        orderDate: '2026-05-10',
        total: 25.99,
        currency: 'CAD',
        paymentLast4: '4321',
        items: [{ title: 'USB-C cable', totalPrice: 12.99 }, { title: 'Adapter', totalPrice: 13.00 }],
      },
    ],
  });
  assert.equal(result.created, 1);
  assert.equal(result.updated, 0);
  assert.equal(result.skipped, 0);

  const orders = await models.ExternalOrder.findAll({ include: [{ model: models.ExternalOrderItem, as: 'items' }] });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].vendor, 'amazon');
  assert.equal(orders[0].vendorOrderId, '112-1111111-1111111');
  assert.equal(Number(orders[0].total), 25.99);
  const items = (orders[0] as unknown as { items: unknown[] }).items;
  assert.equal(items.length, 2);
});

test('captureOrders is idempotent on identical payload', async () => {
  const { user, household } = await makeHouseholdAndUser();
  const payload = {
    householdId: household.id,
    userId: user.id,
    vendor: 'amazon',
    source: 'bookmarklet-amazon-v1',
    orders: [
      {
        vendorOrderId: 'O-1',
        orderDate: '2026-05-10',
        total: 9.99,
        currency: 'CAD',
        paymentLast4: null,
        items: [{ title: 'X', totalPrice: 9.99 }],
      },
    ],
  } as const;
  await vendorCapture.captureOrders({ ...payload });
  const second = await vendorCapture.captureOrders({ ...payload });
  assert.equal(second.created, 0);
  assert.equal(second.skipped, 1);
  const count = await models.ExternalOrder.count();
  assert.equal(count, 1);
});

test('captureOrders replaces items when new payload has more items', async () => {
  const { user, household } = await makeHouseholdAndUser();
  const base = {
    householdId: household.id,
    userId: user.id,
    vendor: 'amazon' as const,
    source: 'bookmarklet-amazon-v1',
  };
  await vendorCapture.captureOrders({
    ...base,
    orders: [
      { vendorOrderId: 'O-2', orderDate: '2026-05-10', total: 30, currency: 'CAD', paymentLast4: null, items: [{ title: 'A' }] },
    ],
  });
  const result = await vendorCapture.captureOrders({
    ...base,
    orders: [
      {
        vendorOrderId: 'O-2',
        orderDate: '2026-05-10',
        total: 30,
        currency: 'CAD',
        paymentLast4: null,
        items: [{ title: 'A' }, { title: 'B' }, { title: 'C' }],
      },
    ],
  });
  assert.equal(result.updated, 1);
  const order = await models.ExternalOrder.findOne({ include: [{ model: models.ExternalOrderItem, as: 'items' }] });
  const items = (order as unknown as { items: { title: string }[] }).items;
  assert.equal(items.length, 3);
  const titles = items.map((it) => it.title).sort();
  assert.deepEqual(titles, ['A', 'B', 'C']);
});

test('captureOrders keeps existing items when new payload has fewer', async () => {
  const { user, household } = await makeHouseholdAndUser();
  const base = {
    householdId: household.id,
    userId: user.id,
    vendor: 'amazon' as const,
    source: 'bookmarklet-amazon-v1',
  };
  await vendorCapture.captureOrders({
    ...base,
    orders: [
      {
        vendorOrderId: 'O-3',
        orderDate: '2026-05-10',
        total: 30,
        currency: 'CAD',
        paymentLast4: null,
        items: [{ title: 'A' }, { title: 'B' }],
      },
    ],
  });
  const result = await vendorCapture.captureOrders({
    ...base,
    orders: [
      {
        vendorOrderId: 'O-3',
        orderDate: '2026-05-10',
        total: 31, // header updated
        currency: 'CAD',
        paymentLast4: null,
        items: [{ title: 'A' }],
      },
    ],
  });
  assert.equal(result.updated, 1);
  const order = await models.ExternalOrder.findOne({ include: [{ model: models.ExternalOrderItem, as: 'items' }] });
  assert.equal(Number(order!.total), 31);
  const items = (order as unknown as { items: { title: string }[] }).items;
  assert.equal(items.length, 2, 'fuller prior capture must be preserved');
});

test('captureOrders rejects empty vendor', async () => {
  const { user, household } = await makeHouseholdAndUser();
  await assert.rejects(() =>
    vendorCapture.captureOrders({
      householdId: household.id,
      userId: user.id,
      vendor: '',
      source: 'bookmarklet-amazon-v1',
      orders: [],
    } as never),
  );
});

// Regression (docs/superpowers/specs/2026-09-11-account-card-identifiers-design.md,
// Part 5): ExternalOrder is paranoid, and external_orders_household_dedupe_unique
// is a plain UNIQUE index on (household_id, dedupe_key) that a soft-deleted row
// still occupies. Re-capturing an order whose row was soft-deleted (e.g. by
// mergeDuplicateAmazonOrders) must restore it, not crash on the unique index.
test('captureOrders restores a soft-deleted order instead of colliding with the unique dedupe index', async () => {
  const { user, household } = await makeHouseholdAndUser();
  const payload = {
    householdId: household.id,
    userId: user.id,
    vendor: 'amazon',
    source: 'bookmarklet-amazon-v1',
    orders: [
      {
        vendorOrderId: 'O-SOFT-DELETED-1',
        orderDate: '2026-05-10',
        total: 12.34,
        currency: 'CAD',
        paymentLast4: null,
        items: [{ title: 'Widget', totalPrice: 12.34 }],
      },
    ],
  } as const;

  const first = await vendorCapture.captureOrders({ ...payload });
  assert.equal(first.created, 1);
  const orderId = first.orders[0]!.externalOrderId;

  const row = await models.ExternalOrder.findByPk(orderId);
  await row!.destroy(); // simulate mergeDuplicateAmazonOrders soft-deleting it

  await assert.doesNotReject(
    vendorCapture.captureOrders({ ...payload }),
    'must not throw a unique-constraint error on the (household_id, dedupe_key) index',
  );

  const restored = await models.ExternalOrder.findByPk(orderId);
  assert.ok(restored, 'the row must be visible again under a normal query');
  assert.equal(await models.ExternalOrder.count({ where: { householdId: household.id } }), 1);
});

// ── Capturing an order the user has already worked on ──────────────────────

type Capture = Parameters<typeof vendorCapture.captureOrders>[0]['orders'][number];

/** Captures one order, and returns a function that captures it again with changes. */
async function capturedOrder(vendorOrderId: string, items: Capture['items']) {
  const { user, household } = await makeHouseholdAndUser();
  const order: Capture = { vendorOrderId, orderDate: '2026-05-10', total: 100, currency: 'CAD', paymentLast4: null, items };
  const recapture = (changes: Partial<Capture> = {}) =>
    vendorCapture.captureOrders({
      householdId: household.id, userId: user.id, vendor: 'amazon', source: 'bookmarklet-amazon-v1',
      orders: [{ ...order, ...changes }],
    });
  const first = await recapture();
  const id = first.orders[0].externalOrderId;
  return {
    recapture,
    row: async () => (await models.ExternalOrder.findByPk(id))!,
    items: () => models.ExternalOrderItem.findAll({ where: { externalOrderId: id }, order: [['id', 'ASC']] }),
  };
}

test('re-capturing an unchanged order keeps the item overrides and the known card digits', async () => {
  const order = await capturedOrder('O-KEEP-1', [{ title: 'Desk lamp', totalPrice: 100 }]);
  const [item] = await order.items();
  await item.update({ categoryOverride: 'Office', businessUseOverride: '100' });
  // What merging in the email copy of the order does.
  await (await order.row()).update({ paymentLast4: '4321' });

  const result = await order.recapture();

  assert.deepEqual([result.updated, result.skipped], [0, 1]);
  assert.equal((await order.row()).paymentLast4, '4321');
  const [after] = await order.items();
  assert.equal(after.id, item.id);
  assert.equal(after.categoryOverride, 'Office');
  assert.ok(after.categoryOverrideId);
  assert.equal(Number(after.businessUseOverride), 100);
});

test('re-capturing a changed order updates its items in place', async () => {
  const order = await capturedOrder('O-KEEP-2', [{ title: 'Desk lamp' }, { title: 'Old bulb', totalPrice: 5 }]);
  const [lamp] = await order.items();
  await lamp.update({ categoryOverride: 'Office', inferredCategory: 'Home', displayName: 'Lamp' });
  await (await order.row()).update({ paymentLast4: '4321', rawPayload: { gmailMessageId: 'msg-1', items: [] } });

  const result = await order.recapture({
    total: 120,
    items: [{ title: 'LED bulb', totalPrice: 20 }, { title: 'Desk Lamp ', totalPrice: 100 }],
  });

  assert.equal(result.updated, 1);
  const row = await order.row();
  assert.equal(Number(row.total), 120);
  assert.equal(row.paymentLast4, '4321');
  assert.equal((row.rawPayload as { gmailMessageId?: string }).gmailMessageId, 'msg-1', 'the way back to the email survives');
  const items = await order.items();
  assert.deepEqual(items.map((i) => [i.title, Number(i.totalPrice)]), [['Desk lamp', 100], ['LED bulb', 20]]);
  assert.equal(items[0].id, lamp.id);
  assert.deepEqual(
    [items[0].categoryOverride, items[0].inferredCategory, items[0].displayName],
    ['Office', 'Home', 'Lamp'],
  );
});

test('a capture without prices leaves the known prices alone', async () => {
  const order = await capturedOrder('O-KEEP-3', [{ title: 'Desk lamp', unitPrice: 100, totalPrice: 100 }]);
  const result = await order.recapture({ paymentLast4: '4321', items: [{ title: 'Desk lamp' }] });
  assert.equal(result.updated, 1);
  assert.equal((await order.row()).paymentLast4, '4321', 'newly seen digits are stored');
  const [item] = await order.items();
  assert.deepEqual([Number(item.unitPrice), Number(item.totalPrice)], [100, 100]);
});
