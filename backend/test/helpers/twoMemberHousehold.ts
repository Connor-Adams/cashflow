/**
 * One household, two plain members, and rows only one of them may see.
 *
 * Alice is the VIEWER in every privacy test: a plain, non-superadmin member.
 * Bob is the other member, and owns the private rows. `root` is a superadmin in
 * the same household, for the "superadmin sees everything" control.
 *
 * Seeding goes through the models directly (no register/invite round trip), so
 * this works under the per-PID SQLite unit DB as well as Postgres.
 */
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';

export type MemberSession = {
  userId: number;
  agent: ReturnType<typeof request.agent>;
};

export type TwoMemberHousehold = {
  householdId: number;
  alice: MemberSession;
  bob: MemberSession;
  root: MemberSession;
};

async function addMember(
  app: Express,
  householdId: number,
  name: string,
  globalRole: 'user' | 'superadmin',
): Promise<MemberSession> {
  const models = await import('../../src/models');
  const { hashToken } = await import('../../src/auth/password');
  // The session is minted below, so the password is never used to sign in.
  const user = await models.User.create({
    email: `${name}-${crypto.randomUUID()}@example.com`,
    displayName: name,
    globalRole,
    passwordHash: 'unused',
    passwordSalt: 'unused',
    passwordParams: '{}',
  } as never);
  await models.HouseholdMember.create({ householdId, userId: user.id, role: 'member' } as never);
  const token = crypto.randomBytes(32).toString('hex');
  await models.Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  } as never);
  const agent = request.agent(app);
  agent.jar.setCookie(`cashflow_session=${token}; Path=/`);
  return { userId: user.id, agent };
}

export async function seedTwoMemberHousehold(app: Express): Promise<TwoMemberHousehold> {
  const { Household } = await import('../../src/models');
  const household = await Household.create({ name: 'Two members' } as never);
  return {
    householdId: household.id,
    alice: await addMember(app, household.id, 'alice', 'user'),
    bob: await addMember(app, household.id, 'bob', 'user'),
    root: await addMember(app, household.id, 'root', 'superadmin'),
  };
}

/** Create an account owned by `ownerUserId`. */
export async function seedMemberAccount(
  householdId: number,
  ownerUserId: number,
  fields: { name: string; visibility: 'shared' | 'private'; accountType?: string; taxStatus?: string },
) {
  const { Account } = await import('../../src/models');
  return Account.create({
    householdId,
    ownerUserId,
    owner: 'me',
    accountType: 'credit_card',
    defaultCurrency: 'CAD',
    shortCode: fields.name.replace(/\W+/g, '-').toLowerCase(),
    ...fields,
  } as never);
}

/** The Transaction columns every seeded row needs; override per case. */
export function memberTransaction(fields: Record<string, unknown>): Record<string, unknown> {
  const fingerprint = crypto.randomUUID();
  const merchant = String(fields.merchantClean ?? 'Merchant');
  return {
    importBatch: 'member-visibility',
    date: '2026-11-10',
    amount: '-10.0000',
    currency: 'CAD',
    merchantRaw: merchant,
    merchantClean: merchant,
    sourceRowFingerprint: fingerprint,
    sourceIdentityFingerprint: fingerprint,
    txnType: 'purchase',
    finalSplitType: 'me',
    finalBusiness: false,
    reviewFlag: false,
    ...fields,
  };
}
