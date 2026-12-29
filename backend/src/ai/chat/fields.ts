/**
 * The arguments of the chat tools. Each field has the schema the model is shown
 * next to the check its value must pass, so what a tool offers and what it
 * accepts cannot drift apart. The schema alone is not enough: the model does not
 * always follow it, and a stored proposal is read back long after it was sent.
 */
import { categoryLeafSegment } from '../../categories/path';
import { parseIsoOrNull } from '../../reimbursements/serialize';
import { SPLIT_TYPES } from '../../rules/actions';

/** A value the model has to correct. The message is what it gets to read. */
export class InvalidArgument extends Error {}

export interface Field {
  schema: Record<string, unknown>;
  /** The value to use, or an InvalidArgument that names the field. */
  parse(value: unknown, name: string): unknown;
}

function field(
  schema: Record<string, unknown>,
  expected: string,
  read: (value: unknown) => unknown,
): Field {
  return {
    schema,
    parse(value, name) {
      const parsed = read(value);
      if (parsed === undefined) throw new InvalidArgument(`${name} must be ${expected}`);
      return parsed;
    },
  };
}

/** `null` clears the field; everything else goes through the field's own check. */
export function nullable(inner: Field): Field {
  const { description } = inner.schema;
  return {
    schema: { ...inner.schema, description: [description, 'null clears it.'].filter(Boolean).join(' ') },
    parse: (value, name) => (value === null ? null : inner.parse(value, name)),
  };
}

export function oneOf(values: readonly string[], hint = ''): Field {
  return field(
    { type: 'string', enum: [...values], ...(hint ? { description: hint } : {}) },
    `one of: ${values.join(', ')}.${hint ? ` ${hint}` : ''}`,
    (v) => (typeof v === 'string' && values.includes(v) ? v : undefined),
  );
}

/** `businessField` is the flag that says what people mean by a "business split". */
export function splitType(businessField: string): Field {
  return oneOf(
    SPLIT_TYPES,
    `Who carries the cost. A business expense is not a split type: use ${businessField} for that.`,
  );
}

export function flag(description?: string): Field {
  return field(
    { type: 'boolean', ...(description ? { description } : {}) },
    'true or false',
    (v) => (typeof v === 'boolean' ? v : undefined),
  );
}

export function decimal(description: string): Field {
  return field({ type: 'number', description }, 'a number', (v) =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined,
  );
}

const MAX_INTEGER = 2_147_483_647;

export function wholeNumber(description?: string): Field {
  return field(
    { type: 'integer', ...(description ? { description } : {}) },
    'a whole number',
    (v) => (Number.isInteger(v) && Math.abs(v as number) <= MAX_INTEGER ? v : undefined),
  );
}

export function fraction(whose: string): Field {
  return field(
    {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: `${whose} share of a shared split as a fraction (0.7 for 70%). The other share is filled in.`,
    },
    'a number from 0 to 1 (0.7 for 70%)',
    (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : undefined),
  );
}

export function date(description: string): Field {
  return field(
    { type: 'string', description: `YYYY-MM-DD, ${description}` },
    'a calendar date written YYYY-MM-DD',
    (v) => (typeof v === 'string' && v.length === 10 ? parseIsoOrNull(v) : undefined),
  );
}

export function text(maxLength: number, description?: string): Field {
  return field(
    { type: 'string', ...(description ? { description } : {}) },
    `text of 1 to ${maxLength} characters`,
    (v) => (typeof v === 'string' && v.trim() !== '' && v.length <= maxLength ? v : undefined),
  );
}

/** The column holds one name, so a path ("Food / Coffee") is reduced to its last part. */
export function categoryName(): Field {
  return field(
    { type: 'string', description: 'A category name, as get_categories lists them.' },
    'a category name of 1 to 128 characters',
    (v) => {
      const name = typeof v === 'string' ? categoryLeafSegment(v) : null;
      return name != null && name.length <= 128 ? name : undefined;
    },
  );
}

/** The `properties` of a tool's JSON schema. */
export function schemaOf(fields: Record<string, Field>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, f.schema]));
}

/** Check every value of `input`. A name that is not a field is refused, never ignored. */
export function parseFields(
  input: Record<string, unknown>,
  fields: Record<string, Field>,
  unknownField: (name: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(fields, name)) throw new InvalidArgument(unknownField(name));
    out[name] = fields[name].parse(value, name);
  }
  return out;
}

/** `input` as an object without its nulls: the model sends null for "not given". */
export function givenValues(input: unknown, name: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(asObject(input, name)).filter(([, v]) => v != null));
}

export function asObject(input: unknown, name: string): Record<string, unknown> {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidArgument(`${name} must be an object`);
  }
  return input as Record<string, unknown>;
}
