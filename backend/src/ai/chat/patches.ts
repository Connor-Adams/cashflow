/**
 * What the chat assistant may write to a transaction or a rule: the fields, and
 * the checks across fields. The proposal builders and applyProposal both go
 * through here. The two field lists are allowlists: a name outside them, such as
 * household_id or created_by_user_id, is refused.
 */
import type { Transaction as SqlTransaction } from 'sequelize';
import { normalizeCategoryName } from '../../categories/normalizeName';
import { Category } from '../../models';
import { validateUserPattern } from '../../util/safeRegex';
import {
  InvalidArgument,
  asObject,
  categoryName,
  date,
  flag,
  fraction,
  givenValues,
  nullable,
  oneOf,
  parseFields,
  splitType,
  text,
  wholeNumber,
  type Field,
} from './fields';

/** `attribute` is the model attribute the field writes. */
type PatchField = Field & { attribute: string };

export const TRANSACTION_PATCH: Record<string, PatchField> = {
  split_override: { attribute: 'splitOverride', ...nullable(splitType('business_override')) },
  pct_me_override: { attribute: 'pctMeOverride', ...nullable(fraction("The user's")) },
  pct_partner_override: { attribute: 'pctPartnerOverride', ...nullable(fraction("The partner's")) },
  category_override: { attribute: 'categoryOverride', ...nullable(categoryName()) },
  business_override: {
    attribute: 'businessOverride',
    ...nullable(flag('Whether this is a business expense.')),
  },
  notes: { attribute: 'notes', ...nullable(text(10_000)) },
  review_flag: { attribute: 'reviewFlag', ...flag() },
};

export const RULE_PATCH: Record<string, PatchField> = {
  merchant_pattern: { attribute: 'merchantPattern', ...text(512) },
  match_kind: { attribute: 'matchKind', ...oneOf(['substring', 'regex']) },
  priority: { attribute: 'priority', ...wholeNumber('The rule with the highest priority wins.') },
  category: { attribute: 'category', ...nullable(categoryName()) },
  is_business: {
    attribute: 'isBusiness',
    ...flag('Mark matching transactions as business expenses.'),
  },
  split_type: { attribute: 'splitType', ...splitType('is_business') },
  pct_me: { attribute: 'pctMe', ...nullable(fraction("The user's")) },
  pct_partner: { attribute: 'pctPartner', ...nullable(fraction("The partner's")) },
  effective_from: { attribute: 'effectiveFrom', ...nullable(date('first day the rule applies')) },
  effective_to: { attribute: 'effectiveTo', ...nullable(date('first day the rule no longer applies')) },
};

export interface ParsedPatch {
  /** The checked patch, under the names the model uses. This is what gets stored. */
  patch: Record<string, unknown>;
  /** The same values under the model attributes. */
  attributes: Record<string, unknown>;
  /** The category this would add to the household, when none has that name yet. */
  createsCategory?: string;
}

interface Scope {
  householdId: number;
  transaction?: SqlTransaction;
}

export async function parseTransactionPatch(input: unknown, scope: Scope): Promise<ParsedPatch> {
  const patch = parsePatch(asObject(input, 'patch'), TRANSACTION_PATCH, 'patch whitelist');
  completeSplit(patch, 'split_override', 'pct_me_override', 'pct_partner_override');
  return finishPatch(patch, TRANSACTION_PATCH, 'category_override', scope);
}

/** The part of a rule that is checked as a whole. */
export interface RuleState {
  merchantPattern: string;
  matchKind: string;
  effectiveFrom: string | null;
  effectiveTo: string | null;
}

export async function parseRulePatch(
  input: unknown,
  current: RuleState,
  scope: Scope,
): Promise<ParsedPatch> {
  const patch = parsePatch(asObject(input, 'patch'), RULE_PATCH, 'rule patch whitelist');
  return finishRule(patch, current, scope);
}

/** A new rule. A null is a field left out, not a value to clear. */
export async function parseNewRule(input: unknown, scope: Scope): Promise<ParsedPatch> {
  const given = givenValues(input, 'rule');
  if (typeof given.merchant_pattern !== 'string' || given.merchant_pattern.trim() === '') {
    throw new InvalidArgument('merchant_pattern is required');
  }
  const patch = parsePatch(given, RULE_PATCH, 'rule patch whitelist');
  return finishRule(
    patch,
    { merchantPattern: '', matchKind: 'substring', effectiveFrom: null, effectiveTo: null },
    scope,
  );
}

function parsePatch(
  input: Record<string, unknown>,
  fields: Record<string, PatchField>,
  listName: string,
): Record<string, unknown> {
  const names = Object.keys(fields).join(', ');
  if (Object.keys(input).length === 0) {
    throw new InvalidArgument(`patch must include at least one whitelisted field: ${names}`);
  }
  return parseFields(input, fields, (name) => `field "${name}" is not in the ${listName}: ${names}`);
}

async function finishRule(
  patch: Record<string, unknown>,
  current: RuleState,
  scope: Scope,
): Promise<ParsedPatch> {
  completeSplit(patch, 'split_type', 'pct_me', 'pct_partner');
  const parsed = await finishPatch(patch, RULE_PATCH, 'category', scope);
  // Named one by one: `current` can be a model instance, which does not spread.
  const { merchantPattern, matchKind, effectiveFrom, effectiveTo } = current;
  const rule: RuleState = {
    merchantPattern,
    matchKind,
    effectiveFrom,
    effectiveTo,
    ...parsed.attributes,
  };
  if (rule.matchKind === 'regex') {
    const checked = validateUserPattern(rule.merchantPattern, 'i');
    if (!checked.ok) throw new InvalidArgument(`merchant_pattern: ${checked.message}`);
  }
  if (rule.effectiveFrom != null && rule.effectiveTo != null && rule.effectiveFrom >= rule.effectiveTo) {
    throw new InvalidArgument('effective_from must be before effective_to');
  }
  return parsed;
}

/**
 * Store both percentages or neither. One alone would be weighed against whatever
 * the row already holds for the other side, which gives a split nobody asked for.
 */
function completeSplit(patch: Record<string, unknown>, split: string, me: string, partner: string): void {
  if (!(me in patch) && !(partner in patch)) return;
  const mine = (patch[me] ?? null) as number | null;
  const theirs = (patch[partner] ?? null) as number | null;
  if (mine == null && theirs == null) {
    patch[me] = null;
    patch[partner] = null;
    return;
  }
  if (patch[split] !== 'shared') {
    throw new InvalidArgument(
      `${me} and ${partner} only apply to a shared split: send ${split} "shared" with them`,
    );
  }
  if (mine != null && theirs != null && Math.abs(mine + theirs - 1) > 1e-6) {
    throw new InvalidArgument(`${me} and ${partner} must add up to 1, not ${toColumnScale(mine + theirs)}`);
  }
  patch[me] = toColumnScale(mine ?? 1 - (theirs as number));
  patch[partner] = toColumnScale(1 - (patch[me] as number));
}

/** The percentage columns are DECIMAL(5,4). */
function toColumnScale(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Use the household's own spelling of the category, and note when there is none. */
async function finishPatch(
  patch: Record<string, unknown>,
  fields: Record<string, PatchField>,
  categoryField: string,
  { householdId, transaction }: Scope,
): Promise<ParsedPatch> {
  let createsCategory: string | undefined;
  const name = patch[categoryField];
  if (typeof name === 'string') {
    const existing = await Category.findOne({
      where: { householdId, nameKey: normalizeCategoryName(name) },
      order: [['id', 'ASC']],
      transaction,
    });
    if (existing) patch[categoryField] = existing.name;
    else createsCategory = name;
  }
  const attributes = Object.fromEntries(
    Object.entries(patch).map(([field, value]) => [fields[field].attribute, value]),
  );
  return { patch, attributes, createsCategory };
}
