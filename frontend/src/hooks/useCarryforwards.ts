import { useCallback, useEffect, useState } from 'react';
import type { CarryforwardDto } from '@cashflow/shared';
import { deleteReq, getJson, postJson } from '@/lib/api';

/** The year-end balances the user can copy off a notice of assessment. */
export type OpeningBalanceKind = 'rrsp_room' | 'fhsa_room' | 'fhsa_lifetime_contribs';

export function useCarryforwards() {
  const [carryforwards, setCarryforwards] = useState<CarryforwardDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const d = await getJson<{ carryforwards: CarryforwardDto[] }>('/api/tax/carryforwards');
      setCarryforwards(d.carryforwards);
      setError(null);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const save = useCallback(async (
    asOfYear: number,
    balances: Partial<Record<OpeningBalanceKind, string>>,
  ) => {
    await postJson('/api/tax/carryforwards', { asOfYear, balances });
    await load();
  }, [load]);
  const remove = useCallback(async (asOfYear: number) => {
    await deleteReq(`/api/tax/carryforwards/${asOfYear}`);
    await load();
  }, [load]);
  return { carryforwards, error, save, remove };
}
