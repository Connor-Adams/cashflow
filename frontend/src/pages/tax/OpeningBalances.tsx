import { useState } from 'react';
import {
  Button, Input, Label, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@connor-adams/designsystem';
import type { CarryforwardDto } from '@cashflow/shared';
import { useToast } from '@/components/ui/toast';
import { useCarryforwards, type OpeningBalanceKind } from '../../hooks/useCarryforwards';
import { fmtCurrency } from './util/format';

const COLUMNS: { kind: OpeningBalanceKind; heading: string; label: (noticeYear: number) => string }[] = [
  { kind: 'rrsp_room', heading: 'RRSP room', label: (y) => `RRSP deduction limit for ${y + 1}` },
  { kind: 'fhsa_room', heading: 'FHSA room', label: (y) => `FHSA participation room for ${y + 1}` },
  {
    kind: 'fhsa_lifetime_contribs',
    heading: 'FHSA contributed',
    label: (y) => `FHSA contributions to the end of ${y}`,
  },
];

const BLANK: Record<OpeningBalanceKind, string> = {
  rrsp_room: '', fhsa_room: '', fhsa_lifetime_contribs: '',
};

/** Latest year first, each with the balances this screen shows. */
function byYear(rows: CarryforwardDto[]): [number, CarryforwardDto[]][] {
  const years = new Map<number, CarryforwardDto[]>();
  for (const row of rows) {
    if (!COLUMNS.some((c) => c.kind === row.kind)) continue;
    years.set(row.asOfYear, [...(years.get(row.asOfYear) ?? []), row]);
  }
  return [...years].sort(([a], [b]) => b - a);
}

/**
 * Contribution room from before the imported history, copied off a CRA notice of
 * assessment. The notice for a year sets the limits for the next one.
 */
export function OpeningBalances({ year }: { year: number }) {
  const { carryforwards, error, save, remove } = useCarryforwards();
  const { showToast } = useToast();
  // The return being looked at opens on the balances from the year before it.
  const [noticeYear, setNoticeYear] = useState(
    String(Math.min(year, new Date().getFullYear()) - 1),
  );
  const [amounts, setAmounts] = useState(BLANK);
  const [saving, setSaving] = useState(false);

  /** Returns whether it worked, so a failed save can leave the form as typed. */
  const run = async (failure: string, action: () => Promise<void>): Promise<boolean> => {
    setSaving(true);
    try {
      await action();
      return true;
    } catch (err) {
      showToast({
        variant: 'destructive',
        title: failure,
        description: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const typed = Object.fromEntries(
      Object.entries(amounts).filter(([, amount]) => amount.trim() !== ''),
    );
    const saved = await run('Failed to save balances', () => save(Number(noticeYear), typed));
    if (saved) setAmounts(BLANK);
  };

  const years = byYear(carryforwards);

  return (
    <section className="mb-8 flex flex-col gap-3">
      <h2 id="opening-balances">Contribution room</h2>
      <p className="muted">
        Copy these from your latest notice of assessment. Room from before your imported history is
        not counted until you do. Leave a box blank to skip it.
      </p>
      <form onSubmit={handleSubmit} className="flex flex-wrap items-end gap-3">
        <div className="w-32">
          <Label htmlFor="opening-year">Notice for tax year</Label>
          <Input
            id="opening-year"
            type="number"
            required
            value={noticeYear}
            onChange={(e) => setNoticeYear(e.target.value)}
          />
        </div>
        {COLUMNS.map(({ kind, label }) => (
          <div key={kind} className="w-64">
            <Label htmlFor={`opening-${kind}`}>{label(Number(noticeYear))}</Label>
            <Input
              id={`opening-${kind}`}
              type="text"
              inputMode="decimal"
              value={amounts[kind]}
              onChange={(e) => setAmounts((prev) => ({ ...prev, [kind]: e.target.value }))}
            />
          </div>
        ))}
        <Button type="submit" disabled={saving}>Save balances</Button>
      </form>
      {error && <p className="error">Failed to load balances: {error}</p>}
      {years.length > 0 && (
        <Table aria-labelledby="opening-balances">
          <TableHeader>
            <TableRow>
              <TableHead>End of</TableHead>
              {COLUMNS.map((c) => (
                <TableHead key={c.kind} className="text-right">{c.heading}</TableHead>
              ))}
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {years.map(([asOfYear, rows]) => (
              <TableRow key={asOfYear}>
                <TableCell>{asOfYear}</TableCell>
                {COLUMNS.map((c) => (
                  <BalanceCell key={c.kind} row={rows.find((r) => r.kind === c.kind)} />
                ))}
                <TableCell className="text-right">
                  {rows.some((r) => r.source === 'entered') && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={saving}
                      aria-label={`Remove the balances entered for ${asOfYear}`}
                      onClick={() => void run('Failed to remove balances', () => remove(asOfYear))}
                    >
                      Remove
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

function BalanceCell({ row }: { row: CarryforwardDto | undefined }) {
  return (
    <TableCell className="text-right">
      {fmtCurrency(row?.amount)}
      {row && (
        <span className="muted ml-1">{row.source === 'entered' ? 'entered' : 'calculated'}</span>
      )}
    </TableCell>
  );
}
