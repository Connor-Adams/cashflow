/**
 * Preview builders + applyProposal for the chat mutation tools.
 *
 * Mutation tools never touch live data. Each `build*Preview` function
 * persists a `ChatProposal` row with `status='pending'` and returns the
 * proposal id + a preview shape the UI can render. The user clicks Apply
 * in the UI, which hits `POST /api/chat/proposals/:id/apply` (Task 12)
 * and ultimately calls `applyProposal()` here. Both steps check every value
 * with `patches.ts` and `transactionFilter.ts`.
 *
 * Visibility scoping: every Transaction lookup mirrors
 * `visibleTransactionWhere` from `src/auth/scope.ts` — household-scoped
 * AND (shared OR createdByUserId === ctx.userId) — to prevent cross-member
 * private rows from being visible to the chat tools. Rules and proposals
 * are household-scoped only (no per-row visibility).
 */
import { Op, type WhereOptions } from 'sequelize';
import {
  ChatProposal,
  Transaction,
  Rule,
} from '../../models';
import type { ChatProposalStatus } from '../../models/ChatProposal';
import { sequelize } from '../../db';
import { getChatConfig } from '../../config/chat';
import { recomputeTransactionAmounts } from '../../import/calculateShares';
import { addAnd } from '../../util/addAnd';
import { deriveActionsFromScalars, preserveNonScalarActions } from '../../rules/actions';
import { scheduleRuleBackfill, type RuleReach } from '../../rules/backfill';
import { caseInsensitiveLikeOp } from './_common';
import { InvalidArgument } from './fields';
import { recordOutcome } from './history';
import {
  parseNewRule,
  parseRulePatch,
  parseTransactionPatch,
  type ParsedPatch,
  type RuleState,
} from './patches';
import { transactionWhere, visibleTransactions } from './transactionFilter';

/**
 * Maximum rows a single `propose_bulk_patch` may target. Settable via the
 * `CHAT_BULK_PATCH_LIMIT` env var so tests can exercise the filter_too_broad
 * branch without seeding 500+ rows.
 */
export function getBulkPatchLimit(): number {
  const raw = process.env.CHAT_BULK_PATCH_LIMIT;
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return 500;
}

export interface ProposalContext {
  userId: number;
  householdId: number;
  threadId: number;
  messageId: number;
}

export interface BuildResult {
  proposal_id: number;
  preview: Record<string, unknown>;
}
export interface BuildError {
  error: string;
}
export type BuildReturn = BuildResult | BuildError;

/**
 * A builder that throws InvalidArgument for a value the model got wrong. The
 * message goes back as the tool result, so the model can correct the call.
 */
function reportingInvalid<A extends unknown[]>(
  build: (...args: A) => Promise<BuildResult>,
): (...args: A) => Promise<BuildReturn> {
  return async (...args) => {
    try {
      return await build(...args);
    } catch (e) {
      if (e instanceof InvalidArgument) return { error: e.message };
      throw e;
    }
  };
}

/** Tell the model, and through it the user, when Apply will add a category. */
function categoryNote({ createsCategory }: ParsedPatch): Record<string, unknown> {
  return createsCategory ? { creates_category: createsCategory } : {};
}

function expiresAt(): Date {
  const hours = getChatConfig().proposalExpiryHours;
  return new Date(Date.now() + hours * 3600 * 1000);
}

// ============================================================================
// transaction_edit
// ============================================================================
export const buildTransactionEditPreview = reportingInvalid(async (
  transactionId: number,
  patch: unknown,
  ctx: ProposalContext
) => {
  const parsed = await parseTransactionPatch(patch, ctx);
  const txn = await Transaction.findOne({
    where: { id: transactionId, ...visibleTransactions(ctx) },
  });
  if (!txn) throw new InvalidArgument(`transaction ${transactionId} not visible to user`);
  const before = txn.toJSON();
  const preview = { before, after: { ...before, ...parsed.attributes }, ...categoryNote(parsed) };
  const proposal = await ChatProposal.create({
    threadId: ctx.threadId,
    messageId: ctx.messageId,
    kind: 'transaction_edit',
    payload: { transaction_id: transactionId, patch: parsed.patch },
    preview,
    status: 'pending',
    expiresAt: expiresAt(),
    appliedAt: null,
    appliedResult: null,
  });
  return { proposal_id: proposal.id, preview };
});

// ============================================================================
// bulk_patch
// ============================================================================
export const buildBulkPatchPreview = reportingInvalid(async (
  filter: Record<string, unknown>,
  patch: unknown,
  ctx: ProposalContext
) => {
  const parsed = await parseTransactionPatch(patch, ctx);
  const where = transactionWhere(filter, ctx);
  const matchedCount = await Transaction.count({ where });
  const limit = getBulkPatchLimit();
  if (matchedCount > limit) {
    throw new InvalidArgument(
      `filter_too_broad: ${matchedCount} rows match; reduce the scope (max ${limit}).`,
    );
  }
  const sample = await Transaction.findAll({
    where,
    order: [
      ['date', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: 10,
  });
  const sampleWithDiff = sample.map((r) => {
    const before = r.toJSON();
    return { before, after: { ...before, ...parsed.attributes } };
  });
  const preview = {
    matched_count: matchedCount,
    filter_summary: summarizeFilter(filter),
    sample: sampleWithDiff,
    ...categoryNote(parsed),
  };
  const proposal = await ChatProposal.create({
    threadId: ctx.threadId,
    messageId: ctx.messageId,
    kind: 'bulk_patch',
    payload: { filter, patch: parsed.patch },
    preview,
    status: 'pending',
    expiresAt: expiresAt(),
    appliedAt: null,
    appliedResult: null,
  });
  return { proposal_id: proposal.id, preview };
});

function summarizeFilter(filter: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(filter)) {
    if (v != null) parts.push(`${k}=${JSON.stringify(v)}`);
  }
  return parts.join(', ');
}

// ============================================================================
// rule_create / update / delete
// ============================================================================

/**
 * How many EXISTING transactions a rule matches in its effective window.
 * Visibility-scoped so a member can't probe the existence of cross-member
 * private rows via the would_affect count. Null for a regex, which SQL LIKE
 * cannot answer: the card then leaves the line out.
 */
async function countRuleMatches(rule: RuleState, ctx: ProposalContext): Promise<number | null> {
  if (rule.matchKind === 'regex') return null;
  const and: WhereOptions[] = [
    { merchantClean: { [caseInsensitiveLikeOp()]: `%${rule.merchantPattern}%` } },
  ];
  if (rule.effectiveFrom != null) and.push({ date: { [Op.gte]: rule.effectiveFrom } });
  if (rule.effectiveTo != null) and.push({ date: { [Op.lt]: rule.effectiveTo } });
  const where = visibleTransactions(ctx);
  addAnd(where, ...and);
  return Transaction.count({ where: where as WhereOptions });
}

function findRule(
  id: number,
  ctx: ProposalContext,
  transaction?: import('sequelize').Transaction,
): Promise<Rule | null> {
  return Rule.findOne({ where: { id, householdId: ctx.householdId }, transaction });
}

export const buildRuleCreatePreview = reportingInvalid(async (
  body: unknown,
  ctx: ProposalContext
) => {
  const parsed = await parseNewRule(body, ctx);
  const rule = Rule.build(parsed.attributes as never);
  const preview = {
    rule_preview: parsed.patch,
    would_affect_existing_count: await countRuleMatches(rule, ctx),
    ...categoryNote(parsed),
  };
  const proposal = await ChatProposal.create({
    threadId: ctx.threadId,
    messageId: ctx.messageId,
    kind: 'rule_create',
    payload: parsed.patch,
    preview,
    status: 'pending',
    expiresAt: expiresAt(),
    appliedAt: null,
    appliedResult: null,
  });
  return { proposal_id: proposal.id, preview };
});

export const buildRuleUpdatePreview = reportingInvalid(async (
  ruleId: number,
  patch: unknown,
  ctx: ProposalContext
) => {
  const rule = await findRule(ruleId, ctx);
  if (!rule) throw new InvalidArgument(`rule ${ruleId} not visible to user`);
  const parsed = await parseRulePatch(patch, rule, ctx);
  const before = rule.toJSON();
  const after = { ...before, ...parsed.attributes };
  const preview = {
    before,
    after,
    would_affect_existing_count: await countRuleMatches(after, ctx),
    ...categoryNote(parsed),
  };
  const proposal = await ChatProposal.create({
    threadId: ctx.threadId,
    messageId: ctx.messageId,
    kind: 'rule_update',
    payload: { rule_id: ruleId, patch: parsed.patch },
    preview,
    status: 'pending',
    expiresAt: expiresAt(),
    appliedAt: null,
    appliedResult: null,
  });
  return { proposal_id: proposal.id, preview };
});

export const buildRuleDeletePreview = reportingInvalid(async (
  ruleId: number,
  ctx: ProposalContext
) => {
  const rule = await findRule(ruleId, ctx);
  if (!rule) throw new InvalidArgument(`rule ${ruleId} not visible to user`);
  const preview = { rule_summary: rule.toJSON() };
  const proposal = await ChatProposal.create({
    threadId: ctx.threadId,
    messageId: ctx.messageId,
    kind: 'rule_delete',
    payload: { rule_id: ruleId },
    preview,
    status: 'pending',
    expiresAt: expiresAt(),
    appliedAt: null,
    appliedResult: null,
  });
  return { proposal_id: proposal.id, preview };
});

// ============================================================================
// applyProposal — used by /api/chat/proposals/:id/apply (Task 12)
// ============================================================================
export interface ApplyResult {
  ok: true;
  status: ChatProposalStatus;
  result: Record<string, unknown>;
}
export interface ApplyError {
  ok: false;
  code: 'not_pending' | 'expired' | 'count_drifted' | 'not_found' | 'invalid';
  message: string;
  extra?: Record<string, unknown>;
}

export async function applyProposal(
  proposalId: number,
  ctx: ProposalContext
): Promise<ApplyResult | ApplyError> {
  /** What the rules this changes matched, before and after. */
  const reaches: RuleReach[] = [];
  try {
    const outcome = await applyPending(proposalId, ctx, reaches);
    for (const reach of reaches) scheduleRuleBackfill(ctx.householdId, reach, 'chat-rule');
    return outcome;
  } catch (e) {
    // Every value is checked again before it is written: the proposal may have
    // been stored by an older version that let anything through. The SQL
    // transaction has rolled back, so the proposal is still pending.
    if (e instanceof InvalidArgument) {
      return { ok: false, code: 'invalid', message: e.message };
    }
    throw e;
  }
}

function applyPending(
  proposalId: number,
  ctx: ProposalContext,
  reaches: RuleReach[],
): Promise<ApplyResult | ApplyError> {
  return sequelize.transaction(async (t) => {
    // Row-level lock on the proposal so two concurrent applies serialize.
    // Without this, both txns read status='pending', both apply, and we end
    // up with duplicate role=tool messages (and possibly double-mutation for
    // non-idempotent kinds). SQLite implicitly serializes via WAL, but
    // Postgres needs the explicit FOR UPDATE.
    const proposal = await ChatProposal.findOne({
      where: { id: proposalId, threadId: ctx.threadId },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!proposal) {
      return {
        ok: false as const,
        code: 'not_found',
        message: 'proposal not found in this thread',
      };
    }
    // Only `pending` proposals may be auto-expired. An already-`applied` or
    // `rejected` proposal whose expiresAt is in the past must NOT be rewritten
    // to `expired` — that would silently downgrade a successful apply.
    if (
      proposal.status === 'pending' &&
      proposal.expiresAt.getTime() < Date.now()
    ) {
      proposal.set('status', 'expired');
      await proposal.save({ transaction: t });
      return { ok: false as const, code: 'expired', message: 'proposal expired' };
    }
    if (proposal.status === 'expired') {
      return { ok: false as const, code: 'expired', message: 'proposal expired' };
    }
    if (proposal.status !== 'pending') {
      return {
        ok: false as const,
        code: 'not_pending',
        message: `proposal status is "${proposal.status}"`,
      };
    }

    let result: Record<string, unknown>;
    switch (proposal.kind) {
      case 'transaction_edit':
        result = await applyTransactionEdit(proposal, ctx, t);
        break;
      case 'bulk_patch': {
        const driftCheck = await checkBulkDrift(proposal, ctx, t);
        if ('code' in driftCheck && driftCheck.code === 'count_drifted') {
          return driftCheck;
        }
        result = await applyBulkPatch(proposal, ctx, t);
        break;
      }
      case 'rule_create':
        result = await applyRuleCreate(proposal, ctx, t, reaches);
        break;
      case 'rule_update':
        result = await applyRuleUpdate(proposal, ctx, t, reaches);
        break;
      case 'rule_delete':
        result = await applyRuleDelete(proposal, ctx, t, reaches);
        break;
      default:
        return {
          ok: false as const,
          code: 'not_pending',
          message: `unknown kind: ${proposal.kind as string}`,
        };
    }

    proposal.set('status', 'applied');
    proposal.set('appliedAt', new Date());
    proposal.set('appliedResult', result);
    await proposal.save({ transaction: t });

    // The thread shows what happened, and the model hears it on the next turn.
    await recordOutcome(proposal, 'apply', { applied: proposal.kind, result }, t);

    return { ok: true as const, status: 'applied', result };
  });
}

async function applyTransactionEdit(
  proposal: ChatProposal,
  ctx: ProposalContext,
  t: import('sequelize').Transaction
): Promise<Record<string, unknown>> {
  const payload = proposal.payload as {
    transaction_id: number;
    patch: Record<string, unknown>;
  };
  const { attributes } = await parseTransactionPatch(payload.patch, { ...ctx, transaction: t });
  const txn = await Transaction.findOne({
    where: { id: payload.transaction_id, ...visibleTransactions(ctx) },
    transaction: t,
  });
  if (!txn) throw new Error(`transaction ${payload.transaction_id} disappeared`);
  txn.set(attributes);
  // Override columns drive finals: recompute final_* + *_share_amount so
  // get_summary and the UI reflect the edit immediately. Without this the
  // row's categoryOverride changes but finalCategory stays stale.
  recomputeTransactionAmounts(txn);
  await txn.save({ transaction: t });
  return { updated_id: payload.transaction_id };
}

async function checkBulkDrift(
  proposal: ChatProposal,
  ctx: ProposalContext,
  t: import('sequelize').Transaction
): Promise<ApplyError | { code: 'ok' }> {
  const payload = proposal.payload as { filter: Record<string, unknown> };
  const where = transactionWhere(payload.filter, ctx);
  const currentCount = await Transaction.count({ where, transaction: t });
  const previewCount =
    (proposal.preview as { matched_count?: number }).matched_count ?? 0;
  const drift = getChatConfig().proposalDriftPct;
  const denom = Math.max(previewCount, 1);
  const observed = Math.abs(currentCount - previewCount) / denom;
  if (observed > drift) {
    return {
      ok: false,
      code: 'count_drifted',
      message: `matched count drifted from ${previewCount} to ${currentCount}`,
      extra: { preview_count: previewCount, current_count: currentCount },
    };
  }
  return { code: 'ok' };
}

async function applyBulkPatch(
  proposal: ChatProposal,
  ctx: ProposalContext,
  t: import('sequelize').Transaction
): Promise<Record<string, unknown>> {
  const payload = proposal.payload as {
    filter: Record<string, unknown>;
    patch: Record<string, unknown>;
  };
  const where = transactionWhere(payload.filter, ctx);
  const { attributes } = await parseTransactionPatch(payload.patch, { ...ctx, transaction: t });
  const matched = await Transaction.findAll({ where, transaction: t });
  for (const txn of matched) {
    txn.set(attributes);
    // Same reason as applyTransactionEdit: keep finals + share columns in
    // sync with the override columns we just mutated.
    recomputeTransactionAmounts(txn);
    await txn.save({ transaction: t });
  }
  return { updated_count: matched.length, ids: matched.map((m) => m.id) };
}

async function applyRuleCreate(
  proposal: ChatProposal,
  ctx: ProposalContext,
  t: import('sequelize').Transaction,
  reaches: RuleReach[],
): Promise<Record<string, unknown>> {
  const { attributes } = await parseNewRule(proposal.payload, { ...ctx, transaction: t });
  const rule = Rule.build({
    ...attributes,
    householdId: ctx.householdId,
    createdByUserId: ctx.userId,
  } as never);
  syncRuleActions(rule);
  await rule.save({ transaction: t });
  reaches.push(ruleReach(rule));
  return { rule_id: rule.id };
}

function ruleReach(rule: Rule): RuleReach {
  const { merchantPattern, matchKind, effectiveFrom, effectiveTo } = rule;
  return { merchantPattern, matchKind, effectiveFrom, effectiveTo };
}

/**
 * Rebuild the actions that mirror the rule's columns and keep the others, as
 * PATCH /api/rules/:id does. Rule export reads the actions, not the columns.
 */
function syncRuleActions(rule: Rule): void {
  const effects = {
    category: rule.category ?? null,
    isBusiness: Boolean(rule.isBusiness),
    splitType: rule.splitType || 'me',
    pctMe: rule.pctMe != null ? String(rule.pctMe) : null,
    pctPartner: rule.pctPartner != null ? String(rule.pctPartner) : null,
  };
  rule.set('actions', [
    ...deriveActionsFromScalars(effects),
    ...preserveNonScalarActions(rule.actions ?? []),
  ]);
}

async function applyRuleUpdate(
  proposal: ChatProposal,
  ctx: ProposalContext,
  t: import('sequelize').Transaction,
  reaches: RuleReach[],
): Promise<Record<string, unknown>> {
  const payload = proposal.payload as {
    rule_id: number;
    patch: Record<string, unknown>;
  };
  const rule = await findRule(payload.rule_id, ctx, t);
  if (!rule) throw new Error(`rule ${payload.rule_id} disappeared`);
  const { attributes } = await parseRulePatch(payload.patch, rule, { ...ctx, transaction: t });
  reaches.push(ruleReach(rule));
  rule.set(attributes);
  syncRuleActions(rule);
  await rule.save({ transaction: t });
  reaches.push(ruleReach(rule));
  return { rule_id: payload.rule_id };
}

async function applyRuleDelete(
  proposal: ChatProposal,
  ctx: ProposalContext,
  t: import('sequelize').Transaction,
  reaches: RuleReach[],
): Promise<Record<string, unknown>> {
  const payload = proposal.payload as { rule_id: number };
  const rule = await findRule(payload.rule_id, ctx, t);
  if (!rule) throw new Error(`rule ${payload.rule_id} disappeared`);
  await rule.destroy({ transaction: t });
  reaches.push(ruleReach(rule));
  return { deleted_rule_id: payload.rule_id };
}
