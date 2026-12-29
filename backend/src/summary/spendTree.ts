import { normalizeCategoryName } from '../categories/normalizeName';
import { buildRollupRowsByCurrency, type CategoryTree, type RollupRow } from '../categories/rollup';
import { netSpendByCurrencyCategory } from './categorySpend';

const UNCATEGORIZED = 'Uncategorized';
/** Row id for spend with no category. Real category ids start at 1. */
export const UNCATEGORIZED_ID = 0;

type CategoryPoint = {
  currency: string;
  category: string | null;
  categoryId: number | null;
  sumAmount: number;
};

/**
 * Finds the category a row belongs to: by its id, else by its name. Rows exist
 * that carry only the name (written before the id column was kept in step), and
 * going by id alone dropped their spend out of every category total. A name is
 * unique in a household, so the match is exact. Null when neither resolves.
 */
export function categoryIdResolver(
  tree: CategoryTree,
): (id: number | null, name: string | null) => number | null {
  const idByName = new Map([...tree.nameById].map(([id, name]) => [normalizeCategoryName(name), id]));
  return (id, name) => {
    if (id != null && tree.parentById.has(id)) return id;
    return name ? idByName.get(normalizeCategoryName(name)) ?? null : null;
  };
}

function withUncategorized(tree: CategoryTree): CategoryTree {
  return {
    parentById: new Map([...tree.parentById, [UNCATEGORIZED_ID, null]]),
    nameById: new Map([...tree.nameById, [UNCATEGORIZED_ID, UNCATEGORIZED]]),
    depthById: new Map([...tree.depthById, [UNCATEGORIZED_ID, 0]]),
    pathById: new Map([...tree.pathById, [UNCATEGORIZED_ID, UNCATEGORIZED]]),
  };
}

/**
 * The category tree behind a spend headline. Every point lands somewhere, what
 * has no category under "Uncategorized", so the top level adds up to netSpend.
 */
export function spendTreeRows(points: readonly CategoryPoint[], tree: CategoryTree): RollupRow[] {
  const resolve = categoryIdResolver(tree);
  const ownUncategorized = resolve(null, UNCATEGORIZED);
  const fallbackId = ownUncategorized ?? UNCATEGORIZED_ID;
  return buildRollupRowsByCurrency(
    netSpendByCurrencyCategory(
      points.map((p) => ({ ...p, categoryId: resolve(p.categoryId, p.category) ?? fallbackId })),
    ),
    ownUncategorized == null ? withUncategorized(tree) : tree,
  );
}
