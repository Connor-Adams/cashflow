/** A receipt's file name is as private as the transaction it is attached to. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, AuditLog } from '../models';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

let hh: TwoMemberHousehold;

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, bob } = hh;
  const card = await seedMemberAccount(householdId, bob.userId, { name: 'Bob card', visibility: 'private' });
  for (const [visibility, name] of [['private', 'clinic.pdf'], ['shared', 'grocer.pdf']] as const) {
    const transactionId = await seedMemberTxn({
      householdId, accountId: card.id, createdByUserId: bob.userId, visibility, date: '2026-11-01', amount: -90,
    });
    await AuditLog.create({
      householdId, actorUserId: bob.userId, action: 'receipt.attached', entityType: 'receipt', entityId: transactionId,
      summary: `Attached receipt "${name}" to transaction #${transactionId}`, metadata: { transactionId },
    } as never);
  }
});

test("the audit log leaves out receipts on the other member's private transactions", async () => {
  const receipts = async (who: 'alice' | 'bob' | 'root') =>
    ((await hh[who].agent.get('/api/audit-log?entityType=receipt').expect(200)).body.items as { summary: string }[])
      .map((r) => r.summary.split('"')[1]).sort();
  assert.deepEqual(await receipts('alice'), ['grocer.pdf']);
  assert.deepEqual(await receipts('bob'), ['clinic.pdf', 'grocer.pdf']);
  assert.deepEqual(await receipts('root'), ['clinic.pdf', 'grocer.pdf']);
});
