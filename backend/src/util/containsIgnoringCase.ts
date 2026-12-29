import { Op } from 'sequelize';
import { sequelize } from '../db';

/**
 * Column condition for "contains this text, whatever the case".
 *
 * Postgres `LIKE` is case-sensitive, so a plain `Op.like` finds "COSTCO" only
 * when the user types "COSTCO"; `ILIKE` is needed there. SQLite, which backs the
 * unit tests, has no `ILIKE` but its `LIKE` already ignores ASCII case. That
 * difference is why a missing `ILIKE` never fails a unit test on its own.
 *
 * `%` and `_` in the text are not escaped, so they act as wildcards.
 */
export function containsIgnoringCase(text: string): Record<symbol, string> {
  const op = sequelize.getDialect() === 'postgres' ? Op.iLike : Op.like;
  return { [op]: `%${text}%` };
}
