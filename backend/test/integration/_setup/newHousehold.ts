import type { Express } from 'express';
import { testAgent } from './testServer.js';

/** Signs in the owner of a new household. Sign-up is by invite, and an invite joins an existing one. */
export async function signInToNewHousehold(app: Express, email: string) {
  // Loaded here, not at the top: each suite points the models at its own database first.
  const { Household, HouseholdMember, Session, User } = await import('../../../src/models');
  const { hashPassword, hashToken, randomToken } = await import('../../../src/auth/password.js');
  const password = await hashPassword('password123');
  const user = await User.create({
    email,
    displayName: email,
    globalRole: 'user',
    passwordHash: password.hash,
    passwordSalt: password.salt,
    passwordParams: password.params,
  });
  const household = await Household.create({ name: email });
  await HouseholdMember.create({ householdId: household.id, userId: user.id, role: 'owner' });
  const token = randomToken();
  await Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const agent = testAgent(app);
  agent.jar.setCookie(`cashflow_session=${token}; Path=/`);
  return agent;
}
