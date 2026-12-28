/**
 * What the weekly digest may contain, read back through the real
 * `buildDigestForUser` and email template:
 *
 *  - only transactions its recipient can see in the app (the digest is an
 *    email, so anything it repeats has left the app for good);
 *  - each budget against its own category, scope and period, the way the
 *    budgets page computes it.
 *
 * The insight rollup has its own file, `digestInsightVisibility.test.ts`.
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sequelize, BudgetTarget, Category } from '../models';
import { buildDigestForUser } from './digest';
import { renderWeeklyDigest } from './templates/weeklyDigest';
import { resetTestDb } from '../../test/helpers/resetTestDb';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

/** A Monday; the reporting week is Mon 2026-05-11 to Sun 2026-05-17. */
const AS_OF = new Date('2026-05-18T09:00:00Z');

let hh: TwoMemberHousehold;
let accountId = 0;

beforeEach(async () => {
  await resetTestDb(sequelize);
  hh = await seedTwoMemberHousehold();
  accountId = await seedMemberAccount({
    householdId: hh.householdId,
    ownerUserId: hh.bob.userId,
    visibility: 'private',
    name: 'Bob card',
  });
});

const spend = (args: {
  by: 'alice' | 'bob';
  visibility: 'shared' | 'private';
  amount: number;
  category: string;
  date?: string;
  merchant?: string;
  overrides?: Record<string, unknown>;
}) =>
  seedMemberTxn({
    householdId: hh.householdId,
    accountId,
    createdByUserId: hh[args.by].userId,
    visibility: args.visibility,
    date: args.date ?? '2026-05-13',
    amount: args.amount,
    category: args.category,
    merchant: args.merchant,
    overrides: args.overrides,
  });

test("the digest leaves out the other member's private transactions", async () => {
  await spend({ by: 'bob', visibility: 'shared', amount: -100, category: 'Groceries', merchant: 'Market' });
  const secret = {
    by: 'bob',
    visibility: 'private',
    category: 'Gifts',
    merchant: 'Secret Jeweller',
    overrides: { reviewFlag: true },
  } as const;
  await spend({ ...secret, amount: -5000 });
  await spend({ ...secret, amount: -700, date: '2026-05-06' });

  const alices = await buildDigestForUser(hh.alice.userId, AS_OF);
  assert.ok(alices);
  assert.equal(alices.totalSpend, 100);
  assert.equal(alices.priorTotalSpend, 0);
  assert.equal(alices.biggestTransaction?.merchant, 'Market');
  assert.deepEqual(alices.categoryDeltas.map((c) => c.category), ['Groceries']);
  assert.equal(alices.pendingCount, 0);
  const email = renderWeeklyDigest(alices);
  assert.doesNotMatch(JSON.stringify(email), /Secret Jeweller|Gifts|5000|5100/);

  const bobs = await buildDigestForUser(hh.bob.userId, AS_OF);
  assert.ok(bobs);
  assert.equal(bobs.totalSpend, 5100, 'his own private spend stays in his digest');
  assert.equal(bobs.pendingCount, 2);
});

test('a member with nothing visible gets no digest', async () => {
  await spend({ by: 'bob', visibility: 'private', amount: -5000, category: 'Gifts' });
  assert.equal(await buildDigestForUser(hh.alice.userId, AS_OF), null);
});

async function budget(fields: {
  category: string | null;
  categoryId?: number;
  amount: number;
  period?: 'weekly' | 'monthly' | 'annual';
  scope?: 'household' | 'personal' | 'partner' | 'business';
}): Promise<void> {
  await BudgetTarget.create({
    householdId: hh.householdId,
    category: fields.category,
    // An explicit null id would clear the name, so pass it only when given.
    ...(fields.categoryId ? { categoryId: fields.categoryId } : {}),
    currency: 'CAD',
    amount: fields.amount.toFixed(4),
    period: fields.period ?? 'monthly',
    scope: fields.scope ?? 'household',
  } as never);
}

/** name → [spent, amount] as the digest reports them to `userId`. */
async function budgetsFor(userId: number): Promise<Record<string, [number, number]>> {
  const digest = await buildDigestForUser(userId, AS_OF);
  assert.ok(digest);
  return Object.fromEntries(digest.budgets.map((b) => [b.name, [b.spent, b.amount]]));
}

test('each budget is compared with its own category over its own period', async () => {
  await budget({ category: 'Groceries', amount: 800 });
  await budget({ category: 'Dining', amount: 300 });
  await budget({ category: 'Travel', amount: 6000, period: 'annual' });
  await budget({ category: 'Coffee', amount: 40, period: 'weekly' });
  await budget({ category: null, amount: 9000 });

  const shared = { by: 'bob', visibility: 'shared' } as const;
  await spend({ ...shared, amount: -120, category: 'Groceries' });
  await spend({ ...shared, amount: -7400, category: 'Renovation' });
  await spend({ ...shared, amount: -900, category: 'Travel', date: '2026-02-10' });
  await spend({ ...shared, amount: -10, category: 'Coffee' });
  await spend({ ...shared, amount: -25, category: 'Coffee', date: '2026-05-05' });

  assert.deepEqual(await budgetsFor(hh.alice.userId), {
    Groceries: [120, 800],
    Dining: [0, 300],
    Travel: [900, 6000],
    Coffee: [10, 40],
    Total: [7555, 9000],
  });
});

test('a budget on a parent category includes its subcategories', async () => {
  const { householdId } = hh;
  const dining = await Category.create({ householdId, name: 'Dining', parentId: null } as never);
  const takeout = await Category.create({ householdId, name: 'Takeout', parentId: dining.id } as never);
  await budget({ category: 'Dining', categoryId: dining.id, amount: 300 });
  await spend({ by: 'bob', visibility: 'shared', amount: -1000, category: 'Renovation' });
  await spend({
    by: 'bob',
    visibility: 'shared',
    amount: -45,
    category: 'Takeout',
    overrides: { finalCategoryId: takeout.id },
  });
  assert.deepEqual(await budgetsFor(hh.alice.userId), { Dining: [45, 300] });
});

test("a personal budget never counts the other member's private spending", async () => {
  await budget({ category: 'Gifts', amount: 100, scope: 'personal' });
  await spend({ by: 'bob', visibility: 'private', amount: -5000, category: 'Gifts' });
  await spend({ by: 'alice', visibility: 'private', amount: -30, category: 'Gifts' });

  assert.deepEqual(await budgetsFor(hh.alice.userId), { Gifts: [30, 100] });
  assert.deepEqual(await budgetsFor(hh.bob.userId), { Gifts: [5000, 100] });
});

test('the email says which budgets are not monthly', async () => {
  await budget({ category: 'Groceries', amount: 800 });
  await budget({ category: 'Travel', amount: 6000, period: 'annual' });
  await spend({ by: 'bob', visibility: 'shared', amount: -120, category: 'Groceries' });

  const digest = await buildDigestForUser(hh.alice.userId, AS_OF);
  const { text, html } = renderWeeklyDigest(digest!);
  assert.match(text, /^ {2}Groceries: CAD 120\.00 of CAD 800\.00/m);
  assert.match(text, /^ {2}Travel \(annual\): CAD 0\.00 of CAD 6000\.00/m);
  assert.match(html, /Travel \(annual\)/);
});
