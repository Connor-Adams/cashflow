/**
 * The forecast and safe-to-spend answer "how much money do I have", for the
 * member who asks: they count the accounts that member can see, like net worth
 * does, and never name the other member's private merchants or cards.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, LiabilityAccount } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);

let app: Express;
let hh: TwoMemberHousehold;
let bobBankId: number;

type ForecastBody = { openingBalance: number; events: { sourceName: string }[] };

async function forecast(member: 'alice' | 'bob' | 'root'): Promise<ForecastBody> {
  const res = await hh[member].agent.get('/api/forecast?currency=CAD').expect(200);
  return res.body as ForecastBody;
}

const names = (body: ForecastBody): string[] => [...new Set(body.events.map((e) => e.sourceName))].sort();

before(async () => {
  await sequelize.sync({ force: true });
  app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, alice, bob } = hh;

  const bank = { accountType: 'checking', visibility: 'private' } as const;
  const aliceBank = await seedMemberAccount(householdId, alice.userId, { name: 'Alice bank', ...bank });
  const bobBank = await seedMemberAccount(householdId, bob.userId, { name: 'Bob bank', ...bank });
  bobBankId = bobBank.id;

  const alices = { householdId, accountId: aliceBank.id, createdByUserId: alice.userId, visibility: 'private' } as const;
  const bobs = { householdId, accountId: bobBank.id, createdByUserId: bob.userId, visibility: 'private' } as const;
  for (const n of [75, 45, 15]) {
    await seedMemberTxn({ ...alices, date: daysAgo(n), amount: -20, merchant: 'Alice Gym' });
    await seedMemberTxn({ ...bobs, date: daysAgo(n), amount: -90, merchant: 'Bob Therapist' });
    await seedMemberTxn({
      ...bobs, date: daysAgo(n), amount: 4000, merchant: 'Bob Employer', overrides: { txnType: 'income' },
    });
  }
  await seedMemberTxn({ ...alices, date: daysAgo(80), amount: 1060, merchant: 'Alice opening' });

  const bobCard = await seedMemberAccount(householdId, bob.userId, { name: 'Bob secret card', visibility: 'private' });
  await LiabilityAccount.create({
    accountId: bobCard.id, householdId, statementBalance: '500', statementDate: daysAgo(90), interestRate: '19.99',
  } as never);
});

describe('forecast', () => {
  test("projects only the viewer's streams, from the balance they can see", async () => {
    const body = await forecast('alice');
    assert.deepEqual(names(body), ['Alice Gym']);
    assert.equal(body.openingBalance, 1000);
  });

  test('each member gets their own, and a superadmin gets all of it', async () => {
    assert.deepEqual(names(await forecast('bob')), ['Bob Employer', 'Bob Therapist']);
    const root = await forecast('root');
    assert.deepEqual(names(root), ['Alice Gym', 'Bob Employer', 'Bob Therapist']);
    assert.equal(root.openingBalance, 1000 + 3 * 3910);
  });

  test("refuses to forecast another member's private account", async () => {
    await hh.alice.agent.get(`/api/forecast?accountId=${bobBankId}`).expect(404);
    await hh.bob.agent.get(`/api/forecast?accountId=${bobBankId}`).expect(200);
  });
});

describe('safe-to-spend', () => {
  type SafeToSpend = {
    breakdown: {
      currentCash: number;
      recurringIncome: number;
      expectedCreditCardPayments: number;
      staleCreditCardStatements: string[];
    };
    surplus: { payoffVsInvest: unknown };
  };
  const load = async (member: 'alice' | 'bob' | 'root'): Promise<SafeToSpend> =>
    (await hh[member].agent.get('/api/forecast/safe-to-spend').expect(200)).body as SafeToSpend;

  test("counts the viewer's cash and names none of the other member's cards", async () => {
    const { breakdown, surplus } = await load('alice');
    assert.equal(breakdown.currentCash, 1000);
    assert.equal(breakdown.recurringIncome, 0);
    assert.equal(breakdown.expectedCreditCardPayments, 0);
    assert.deepEqual(breakdown.staleCreditCardStatements, []);
    assert.equal(surplus.payoffVsInvest, null, "Bob's card debt is not Alice's to weigh");
  });

  test('the owner and a superadmin still see the stale card', async () => {
    for (const member of ['bob', 'root'] as const) {
      const { breakdown } = await load(member);
      assert.deepEqual(breakdown.staleCreditCardStatements, ['Bob secret card']);
      assert.equal(breakdown.expectedCreditCardPayments, 500);
    }
  });
});
