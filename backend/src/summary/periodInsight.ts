// backend/src/summary/periodInsight.ts
import { findCancelledTransferIds } from '../contacts/cancelPairing';
import { resolveLedgerRole } from '../contacts/counterpartyRole';
import { num } from '../util/numbers';
import { classifyFlow, countsTowardNetSpend } from './classifyTransactionFlow';

export type OwedBackRow = {
  id: number;
  currency: string;
  amount: string;
  partnerShareAmount?: string | null;
  /** Flow-classification inputs — the same fields the dashboard headline
   *  classifies on, so partner share is only counted on rows that count
   *  toward netSpend. */
  txnType?: string | null;
  accountType?: string | null;
  merchantRaw?: string | null;
  merchantClean?: string | null;
  finalCategory?: string | null;
  counterpartyRole?: string | null;
};

export type OwedBackTotals = {
  owedBack: number;
  reimbursable: number;
  partnerShare: number;
};

export function computeOwedBack(
  rows: OwedBackRow[],
  reimbursableByTxnId: Map<number, number>,
): Map<string, OwedBackTotals> {
  const out = new Map<string, OwedBackTotals>();
  for (const r of rows) {
    const acc =
      out.get(r.currency) ?? { owedBack: 0, reimbursable: 0, partnerShare: 0 };
    const reimb = reimbursableByTxnId.get(r.id);
    if (reimb != null && reimb > 0) {
      acc.reimbursable += reimb;
      acc.owedBack += reimb;
    } else {
      // Partner share carries the row's sign (calculateShares splits the
      // signed amount): −50 on a −100 purchase, +50 on its +100 refund. Owed
      // back is the NEGATED share so a refund un-owes what the purchase owed —
      // a fully refunded shared purchase nets to 0, matching its netSpend.
      // Only rows that count toward headline netSpend (spend / credit) carry
      // an owed share: a transfer, statement payment, income or unsignaled
      // deposit isn't in netSpend, so subtracting its share from realCost
      // would understate it.
      const ps = num(r.partnerShareAmount) ?? 0;
      const amount = num(r.amount) ?? 0;
      if (ps !== 0) {
        const flow = classifyFlow({
          amount,
          txnType: r.txnType,
          accountType: r.accountType,
          merchantRaw: r.merchantRaw,
          merchantClean: r.merchantClean,
          category: r.finalCategory,
          counterpartyRole: r.counterpartyRole,
        });
        if (countsTowardNetSpend(flow)) {
          acc.partnerShare -= ps;
          acc.owedBack -= ps;
        }
      }
    }
    out.set(r.currency, acc);
  }
  return out;
}

export function realCostOf(netSpend: number, owedBack: number): number {
  return netSpend - owedBack;
}

export type PeerLendingRow = {
  id: number;
  currency: string;
  amount: string | number;
  counterpartyContactId?: number | null;
  counterpartyRole?: string | null;
  merchantRaw?: string | null;
};

export type PeerLendingContact = { isPartner: boolean; loanDefault: boolean };

export type PeerLendingTotals = { lent: number; received: number };

/**
 * Per-currency peer-lending split for one window: money LENT to people vs
 * RECEIVED back. What counts is what the People ledger counts, by the same
 * functions: a row tagged loan/repayment, or an untagged row of a contact whose
 * transfers are lending by default, less cancelled e-transfers. Being linked to
 * a contact is not enough, since clients and the owner's own company are
 * contacts too. Partner contacts are shared-life money, not loans.
 * Period-scoped: caller passes only the window's rows.
 */
export function computePeerLending(
  rows: PeerLendingRow[],
  contacts: ReadonlyMap<number, PeerLendingContact>,
): Map<string, PeerLendingTotals> {
  const linked = rows.flatMap((r) => {
    const contact = r.counterpartyContactId == null ? undefined : contacts.get(r.counterpartyContactId);
    return contact == null || contact.isPartner ? [] : [{ ...r, loanDefault: contact.loanDefault }];
  });
  const cancelled = findCancelledTransferIds(
    linked.map((r) => ({ id: r.id, merchantText: r.merchantRaw ?? null })),
  );
  const out = new Map<string, PeerLendingTotals>();
  for (const r of linked) {
    if (cancelled.has(r.id)) continue;
    const amount = Number(r.amount);
    const { effect } = resolveLedgerRole({
      role: r.counterpartyRole ?? null, amount, loanDefault: r.loanDefault,
    });
    if (effect === 'none') continue;
    const acc = out.get(r.currency) ?? { lent: 0, received: 0 };
    if (effect === 'loan') acc.lent += -amount;
    else acc.received += amount;
    out.set(r.currency, acc);
  }
  return out;
}
