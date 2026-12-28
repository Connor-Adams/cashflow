import { loadCategoryTree } from './rollup';
import { normalizeCategoryName } from './normalizeName';
import { categoryLeafSegment } from './path';

/** A category together with everything nested under it. */
export interface CategoryScope {
  ids: number[];
  names: string[];
}

/**
 * Resolve what a user picked in a category filter to that category plus its
 * descendants, the same subtree a budget on it covers.
 *
 * The picker offers full paths ("Food / Groceries") while rows store the leaf
 * name, so the value is matched as a whole name first and then by its last
 * segment. Names are unique per household, which is why the segments before the
 * leaf are only a hint: a saved filter keeps working after its category moves
 * under another parent.
 *
 * Read-only: unlike `resolveCategoryPath` it never creates a category. Null when
 * nothing in the household has that name.
 */
export async function resolveCategoryScope(
  householdId: number,
  input: string,
): Promise<CategoryScope | null> {
  const tree = await loadCategoryTree(householdId);
  const idsNamed = (name: string | null): number[] => {
    if (!name) return [];
    const key = normalizeCategoryName(name);
    return [...tree.nameById].filter(([, n]) => normalizeCategoryName(n) === key).map(([id]) => id);
  };
  const whole = idsNamed(input.trim());
  const ids = new Set(whole.length > 0 ? whole : idsNamed(categoryLeafSegment(input)));
  if (ids.size === 0) return null;

  // A Set iterates over members added during the walk, so this reaches every
  // level, and a parent cycle cannot loop because ids are only added once.
  for (const id of ids) {
    for (const [childId, parentId] of tree.parentById) {
      if (parentId === id) ids.add(childId);
    }
  }
  return { ids: [...ids], names: [...ids].map((id) => tree.nameById.get(id) ?? '') };
}
