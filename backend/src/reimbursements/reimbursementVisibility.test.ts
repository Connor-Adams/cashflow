/**
 * Claims belong to the household, the transactions behind them do not: a claim
 * on the other member's private outlay is listed without its merchant, date and
 * amount, and the totals still count the repayment.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Contact, Reimbursement } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let app: Express;
let hh: TwoMemberHousehold;
let contactId: number;
let openId: number;
let repaidId: number;
let sharedId: number;

type Claim = {
  id: number;
  repaymentTransactionId: number | null;
  transaction: { merchant: string } | null;
  repaymentTransaction: { merchant: string } | null;
};

async function get<T>(who: 'alice' | 'bob' | 'root', url: string): Promise<T> {
  return (await hh[who].agent.get(url).expect(200)).body as T;
}

const assertHidden = (payload: unknown) => assert.ok(!JSON.stringify(payload).includes('Secret'), JSON.stringify(payload));

before(async () => {
  await sequelize.sync({ force: true });
  app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, bob } = hh;
  const card = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });
  contactId = (await Contact.create({ householdId, name: 'Friend' } as never)).id;

  const bobs = { householdId, accountId: card.id, createdByUserId: bob.userId, visibility: 'private', date: '2026-11-01' } as const;
  const outlay = await seedMemberTxn({ ...bobs, amount: -100, merchant: 'Secret Dinner' });
  const repaid = await seedMemberTxn({ ...bobs, amount: -50, merchant: 'Secret Taxi' });
  const repayment = await seedMemberTxn({ ...bobs, amount: 40, merchant: 'Secret E-Transfer' });
  const joint = await seedMemberTxn({ ...bobs, visibility: 'shared', amount: -30, merchant: 'Joint Lunch' });

  const claim = async (fields: Record<string, unknown>) =>
    (await Reimbursement.create({
      householdId, contactId, currency: 'CAD', status: 'expected', dueDate: '2026-11-20', createdByUserId: bob.userId, ...fields,
    } as never)).id;
  openId = await claim({ transactionId: outlay, amount: '100' });
  repaidId = await claim({ transactionId: repaid, amount: '50', status: 'received', repaymentTransactionId: repayment });
  sharedId = await claim({ transactionId: joint, amount: '30' });
});

test('claim lists hide the transactions the viewer cannot see', async () => {
  const { data } = await get<{ data: Claim[] }>('alice', '/api/reimbursements');
  assertHidden(data);
  const byId = new Map(data.map((c) => [c.id, c]));
  assert.equal(byId.size, 3);
  assert.equal(byId.get(sharedId)?.transaction?.merchant, 'Joint Lunch');
  assert.ok(byId.get(repaidId)?.repaymentTransactionId, 'still known to be repaid');

  assertHidden(await get('alice', '/api/reimbursements/overdue'));
  assertHidden(await get('alice', `/api/reimbursements/${openId}`));
  assertHidden(await get('alice', `/api/contacts/${contactId}`));
  const edited = await hh.alice.agent.put(`/api/reimbursements/${openId}`).send({ notes: 'asked' }).expect(200);
  assertHidden(edited.body);
});

test('the owner and a superadmin still see them', async () => {
  for (const who of ['bob', 'root'] as const) {
    const { data } = await get<{ data: Claim }>(who, `/api/reimbursements/${repaidId}`);
    assert.equal(data.transaction?.merchant, 'Secret Taxi');
    assert.equal(data.repaymentTransaction?.merchant, 'Secret E-Transfer');
  }
});

test('the summary counts what was really repaid, for every member', async () => {
  for (const who of ['alice', 'bob'] as const) {
    const { groups } = await get<{ groups: { outstanding: string; received: string }[] }>(who, '/api/reimbursements/summary');
    assert.deepEqual(groups.map((g) => [g.outstanding, g.received]), [['130.0000', '40.0000']]);
  }
});
