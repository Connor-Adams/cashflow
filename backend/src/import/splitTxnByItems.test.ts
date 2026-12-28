import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitTxnByItems, type AllocatorInput } from './splitTxnByItems';

function input(overrides: Partial<AllocatorInput>): AllocatorInput {
  return {
    txn: {
      id: 1,
      amount: '-100.00',
      currency: 'CAD',
      finalCategory: 'Shopping',
      finalBusiness: false,
      finalSplitType: 'me',
      businessAmount: '0',
    },
    links: [],
    ordersById: new Map(),
    itemsByOrder: new Map(),
    ...overrides,
  };
}

test('splitTxnByItems: returns single bucket when no links exist', () => {
  const out = splitTxnByItems(input({}));
  assert.deepStrictEqual(out, [
    {
      category: 'Shopping',
      amount: -100,
      businessAmount: 0,
      currency: 'CAD',
      categoryId: null,
    },
  ]);
});

test('splitTxnByItems: allocates items by totalPrice and prorates tax', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '90.00',
        tax: '10.00',
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '60.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Groceries',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
        {
          id: 2,
          totalPrice: '30.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Household',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  assert.equal(out.length, 2);
  const groceries = out.find((a) => a.category === 'Groceries');
  const household = out.find((a) => a.category === 'Household');
  assert.ok(Math.abs((groceries?.amount ?? 0) - -66.67) < 0.05, `got ${groceries?.amount}, want ~-66.67`);
  assert.ok(Math.abs((household?.amount ?? 0) - -33.33) < 0.05, `got ${household?.amount}, want ~-33.33`);
  assert.ok(Math.abs(out.reduce((s, a) => s + a.amount, 0) - -100) < 0.05, `sum not ~-100`);
});

test('splitTxnByItems: uses categoryOverride > inferredCategory > txn.category', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '50.00',
        tax: null,
        shipping: null,
        total: '50.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '20.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Groceries',
          categoryOverride: 'Household',
          businessUsePercent: null,
          businessUseOverride: null,
        },
        {
          id: 2,
          totalPrice: '15.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Snacks',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
        {
          id: 3,
          totalPrice: '15.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: null,
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      txn: {
        id: 1,
        amount: '-50.00',
        currency: 'CAD',
        finalCategory: 'Shopping',
        finalBusiness: false,
        finalSplitType: 'me',
        businessAmount: '0',
      },
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  const cats = new Set(out.map((a) => a.category));
  assert.equal(cats.has('Household'), true);
  assert.equal(cats.has('Snacks'), true);
  assert.equal(cats.has('Shopping'), true);
});

test('splitTxnByItems: scales allocations by linkedAmount for split-tender', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '100.00',
        tax: null,
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '100.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Groceries',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      txn: {
        id: 1,
        amount: '-60.00',
        currency: 'CAD',
        finalCategory: 'Shopping',
        finalBusiness: false,
        finalSplitType: 'me',
        businessAmount: '0',
      },
      links: [{ externalOrderId: 10, linkedAmount: '60.00' }],
      ordersById,
      itemsByOrder,
    }),
  );
  assert.equal(out.length, 1);
  assert.ok(Math.abs(out[0].amount - -60) < 0.05, `got ${out[0].amount}, want ~-60`);
  assert.equal(out[0].category, 'Groceries');
});

test('splitTxnByItems: lumps drift into a txn.category bucket', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '95.00',
        tax: null,
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '95.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Groceries',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  assert.ok(Math.abs(out.reduce((s, a) => s + a.amount, 0) - -100) < 0.05, `sum not ~-100`);
  assert.ok(Math.abs((out.find((a) => a.category === 'Shopping')?.amount ?? 0) - -5) < 0.05, `drift bucket not ~-5`);
  assert.ok(Math.abs((out.find((a) => a.category === 'Groceries')?.amount ?? 0) - -95) < 0.05, `groceries not ~-95`);
});

test('splitTxnByItems: applies businessUseOverride to businessAmount per allocation', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '100.00',
        tax: null,
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '100.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Office',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: '50.00',
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  assert.ok(Math.abs(out[0].businessAmount - -50) < 0.05, `got ${out[0].businessAmount}, want ~-50`);
});

test('splitTxnByItems: falls back to txn-level business fraction when items carry no business pct', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '95.00',
        tax: null,
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '95.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Office',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      txn: {
        id: 1,
        amount: '-100.00',
        currency: 'CAD',
        finalCategory: 'Shopping',
        finalBusiness: true,
        finalSplitType: 'me',
        businessAmount: '-100.00',
      },
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  // Itemizing a fully-business txn must not shift its spend to personal: the
  // item allocation AND the drift bucket both keep the txn business fraction.
  const office = out.find((a) => a.category === 'Office');
  const drift = out.find((a) => a.category === 'Shopping');
  assert.ok(Math.abs((office?.businessAmount ?? 0) - -95) < 0.05, `office biz ${office?.businessAmount}, want ~-95`);
  assert.ok(Math.abs((drift?.businessAmount ?? 0) - -5) < 0.05, `drift biz ${drift?.businessAmount}, want ~-5`);
  const bizSum = out.reduce((s, a) => s + a.businessAmount, 0);
  assert.ok(Math.abs(bizSum - -100) < 0.05, `business sum ${bizSum}, want ~-100`);
});

test('splitTxnByItems: explicit item business pct beats the txn-level fallback', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '100.00',
        tax: null,
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '100.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Office',
          categoryOverride: null,
          businessUsePercent: '0.00',
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      txn: {
        id: 1,
        amount: '-100.00',
        currency: 'CAD',
        finalCategory: 'Shopping',
        finalBusiness: true,
        finalSplitType: 'me',
        businessAmount: '-100.00',
      },
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  // An explicit per-item 0% is finer-grained knowledge than the txn flag.
  assert.equal(out[0].category, 'Office');
  assert.ok(Math.abs(out[0].businessAmount) < 0.005, `got ${out[0].businessAmount}, want 0`);
});

test('splitTxnByItems: cross-currency links are not allocated as txn-currency amounts', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '100.00',
        tax: null,
        shipping: null,
        total: '100.00',
        currency: 'USD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '100.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Electronics',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      txn: {
        id: 1,
        amount: '-137.00',
        currency: 'CAD',
        finalCategory: 'Shopping',
        finalBusiness: false,
        finalSplitType: 'me',
        businessAmount: '0',
      },
      links: [{ externalOrderId: 10, linkedAmount: null }],
      ordersById,
      itemsByOrder,
    }),
  );
  // A USD order's item prices are not CAD amounts: itemizing would book
  // CAD -100 to Electronics and a phantom CAD -37 drift row. Fall back to the
  // txn's own category instead.
  assert.deepStrictEqual(out, [
    {
      category: 'Shopping',
      amount: -137,
      businessAmount: 0,
      currency: 'CAD',
      categoryId: null,
    },
  ]);
});

test('splitTxnByItems: multi-item + linkedAmount split-tender allocates correctly', () => {
  const ordersById = new Map([
    [
      10,
      {
        id: 10,
        subtotal: '90.00',
        tax: '10.00',
        shipping: null,
        total: '100.00',
        currency: 'CAD',
      },
    ],
  ]);
  const itemsByOrder = new Map([
    [
      10,
      [
        {
          id: 1,
          totalPrice: '60.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Groceries',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
        {
          id: 2,
          totalPrice: '30.00',
          unitPrice: null,
          quantity: 1,
          inferredCategory: 'Household',
          categoryOverride: null,
          businessUsePercent: null,
          businessUseOverride: null,
        },
      ],
    ],
  ]);
  const out = splitTxnByItems(
    input({
      txn: {
        id: 1,
        amount: '-60.00',
        currency: 'CAD',
        finalCategory: 'Shopping',
        finalBusiness: false,
        finalSplitType: 'me',
        businessAmount: '0',
      },
      links: [{ externalOrderId: 10, linkedAmount: '60.00' }],
      ordersById,
      itemsByOrder,
    }),
  );
  // share = 60/100 = 0.6
  // Groceries: 60 * 0.6 + (10 * 0.6) * (60/90) = 36 + 4 = 40
  // Household: 30 * 0.6 + (10 * 0.6) * (30/90) = 18 + 2 = 20
  // Total = 60, no drift.
  const sum = out.reduce((s, a) => s + a.amount, 0);
  assert.ok(Math.abs(sum - (-60)) < 0.05, `sum should be -60, got ${sum}`);
  const groceries = out.find((a) => a.category === 'Groceries');
  const household = out.find((a) => a.category === 'Household');
  assert.ok(groceries != null, 'Groceries allocation present');
  assert.ok(household != null, 'Household allocation present');
  assert.ok(Math.abs(groceries!.amount - (-40)) < 0.05, `Groceries should be -40, got ${groceries!.amount}`);
  assert.ok(Math.abs(household!.amount - (-20)) < 0.05, `Household should be -20, got ${household!.amount}`);
  // Importantly: NO drift bucket under 'Shopping' since math is exact.
  const shopping = out.find((a) => a.category === 'Shopping');
  assert.equal(shopping, undefined, 'no drift bucket should be created when allocation is exact');
});

// ── Item lines worth more than the order or the charge ─────────────────────

const orderOf = (id: number, total: string | null, tax: string | null = null) => ({
  id, subtotal: null, tax, shipping: null, total, currency: 'CAD',
});
const itemOf = (id: number, totalPrice: string, inferredCategory: string) => ({
  id, totalPrice, unitPrice: null, quantity: 1, inferredCategory,
  categoryOverride: null, businessUsePercent: null, businessUseOverride: null,
});
const charge = (amount: string) => ({
  id: 1, amount, currency: 'CAD', finalCategory: 'Shopping',
  finalBusiness: false, finalSplitType: 'me', businessAmount: '0',
});
const cents = (out: { category: string | null; amount: number }[]) =>
  Object.fromEntries(out.map((a) => [a.category, Math.round(a.amount * 100) / 100]));

test('splitTxnByItems: a product stored twice never allocates more than the charge', () => {
  const out = splitTxnByItems({
    txn: charge('-113.00'),
    links: [{ externalOrderId: 10, linkedAmount: null }],
    ordersById: new Map([[10, orderOf(10, '113.00', '13.00')]]),
    itemsByOrder: new Map([[10, [itemOf(1, '100.00', 'Electronics'), itemOf(2, '100.00', 'Electronics')]]]),
  });
  assert.deepEqual(cents(out), { Electronics: -113 }, 'no offsetting row in the charge\'s own category');
});

test('splitTxnByItems: an order whose items exceed its total does not eat into another order', () => {
  const out = splitTxnByItems({
    txn: charge('-150.00'),
    links: [{ externalOrderId: 10, linkedAmount: null }, { externalOrderId: 11, linkedAmount: null }],
    ordersById: new Map([[10, orderOf(10, '100.00')], [11, orderOf(11, '50.00')]]),
    itemsByOrder: new Map([
      [10, [itemOf(1, '100.00', 'Electronics'), itemOf(2, '100.00', 'Office')]],
      [11, [itemOf(3, '50.00', 'Groceries')]],
    ]),
  });
  assert.deepEqual(cents(out), { Electronics: -50, Office: -50, Groceries: -50 });
});

test('splitTxnByItems: a charge for part of an order takes its share of every item', () => {
  // One of two shipments: the link carries no amount of its own.
  const out = splitTxnByItems({
    txn: charge('-60.00'),
    links: [{ externalOrderId: 10, linkedAmount: null }],
    ordersById: new Map([[10, orderOf(10, '100.00')]]),
    itemsByOrder: new Map([[10, [itemOf(1, '75.00', 'Electronics'), itemOf(2, '25.00', 'Groceries')]]]),
  });
  assert.deepEqual(cents(out), { Electronics: -45, Groceries: -15 });
});
