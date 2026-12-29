/**
 * Pure adjusted cost base (ACB) engine for a single security.
 *
 * Canadian CRA-style weighted-average ACB:
 *  - BUY increases position; cost adds at the cash paid, commission included
 *    (CRA requires it in the cost base). See `tradeCash`.
 *  - DRIP (`reinvestment`) is treated as BUY — new shares from a reinvested
 *    dividend add to position and add to total cost.
 *  - SELL removes qty at the prevailing per-unit ACB (NOT FIFO);
 *    the cash received (after the sell commission) minus removed-cost =
 *    realized gain. Sell fees reduce the gain, not the ACB. The `proceeds`
 *    field on AcbRealizedEvent is the net (after-fee) figure.
 *  - When the position closes (quantity drops to ~0) the per-unit ACB
 *    resets to zero, so the next BUY starts a fresh cost base.
 *  - SPLIT (forward or reverse) preserves totalCost; quantity is
 *    multiplied by `splitRatio` and per-unit ACB is recomputed.
 *  - Return of capital (`return_of_capital`) reduces totalCost (and
 *    per-unit ACB) without changing quantity. ROC that exceeds the cost
 *    base produces an immediate capital gain (CRA s.53(2)(a)(ii)).
 *  - `transfer_in` is buy-like (book cost added). `transfer_out` is
 *    sell-like at current ACB but produces NO realized event — an
 *    in-kind transfer is not a disposition under CRA rules. The
 *    ambiguous bare `transfer` activityType (used for cash CONT-like
 *    rows) stays a no-op.
 *  - `dividend_in_kind` (stock dividend) adds shares at zero incremental
 *    cost — total cost is preserved and per-unit ACB drops. Not taxable.
 *  - `spin_off` reduces the parent's total cost by `costBasisAllocationPct`
 *    (quantity unchanged, no disposition); the recipient security's
 *    allocated basis is injected onto its own stream by the caller.
 *  - `merger` closes the source position as a rollover (ITA s.85.1(1),
 *    s.87(4)): the shares received take over the old cost base, injected onto
 *    the recipient's own stream by the caller, so they realize nothing.
 *    `cashComponent` per share is a partial disposition whose cost is taken
 *    from the cost base first, as in s.86(1): only cash above the whole cost
 *    base is a gain, and a merger never realizes a loss. See the branch for
 *    what this does not cover.
 *  - `acb_adjustment` is a synthetic cost-base adjustment: amount is added
 *    to totalCost with no quantity change. Used by the tax builders to add
 *    a denied superficial loss back to the substituted shares' ACB
 *    (ITA s.53(1)(f)). Never produced by brokers/imports.
 *  - Other activity types (dividend, interest, fee, transfer, etc.) are
 *    no-ops in the ACB walk.
 *
 * Currency: inferred from the first activity. A mixed-currency stream
 * emits a warning but math is still in the inferred currency. Callers
 * that span multiple currencies should split first.
 *
 * Tolerance: a 1e-9 epsilon guards against floating-point dust on
 * position-close detection and the "sell exceeds position" check.
 */

/** Input row, projected from an InvestmentActivity. */
export type AcbActivity = {
  id: number;
  tradeDate: string;
  activityType: string;
  quantity: number | null;
  amount: number | null;
  currency: string;
  /** Trade commission, if the broker breaks it out. Already inside `amount`; see `tradeCash`. */
  fees?: number | null;
  /**
   * Stock-split ratio. Required for `activityType === 'split'`. 2 means
   * 2-for-1 (qty doubles, ACB/unit halves). 0.1 means 1-for-10 reverse
   * split. Total cost is preserved across the split.
   */
  splitRatio?: number | null;
  /**
   * Fraction (0, 1] of the parent's total cost base allocated to the
   * spun-off security. Required for `activityType === 'spin_off'`. The
   * parent keeps `(1 - pct)` of its basis; the remainder is added to the
   * recipient security's stream by the caller (this engine is
   * single-security and only reduces the parent here).
   */
  costBasisAllocationPct?: number | null;
  /**
   * Cash received per share in a `merger`, in addition to the new
   * security. Reduces the cost base that moves to the recipient; any cash
   * above the whole cost base is a realized gain. Optional — absent means
   * the full basis moves to the recipient and nothing is realized.
   */
  cashComponent?: number | null;
  /**
   * Security received in a `spin_off` / `merger`. Carried for the
   * coordination layer (the route writes a basis-injection activity onto
   * this security's stream); the single-security ACB math does not use it.
   */
  recipientSecurityId?: number | null;
};

/** Position state recorded after each buy/sell event. */
export type AcbLotState = {
  /** Trade date of the activity that produced this state (YYYY-MM-DD). */
  asOf: string;
  /** Running quantity after the event. */
  quantity: number;
  /** Running total cost (always non-negative, 0 when position is closed). */
  totalCost: number;
  /** totalCost / quantity, or 0 when quantity is 0. */
  acbPerUnit: number;
};

/**
 * Recorded for every SELL that resolves against a non-zero position, for return of
 * capital above the cost base, and for the cash part of a merger.
 */
export type AcbRealizedEvent = {
  activityId: number;
  tradeDate: string;
  qtySold: number;
  proceeds: number;
  acbPerUnitAtSale: number;
  costRemoved: number;
  realizedGain: number;
  currency: string;
};

export type AcbResult = {
  finalState: AcbLotState;
  timeline: AcbLotState[];
  realizedEvents: AcbRealizedEvent[];
  realizedTotal: number;
  currency: string;
  warnings: string[];
};

const EPS = 1e-9;

/**
 * The cash a buy or sell moved. Every importer stores the broker's net figure:
 * Questrade's net amount, the Wealthsimple export's net_cash_amount and OFX
 * TOTAL all have the commission inside, and `fees` only says how much of it was
 * commission. Adding `fees` here would charge it twice. Sources that report a
 * commission apart from the trade store it as its own `fee` activity.
 */
export function tradeCash(amount: number): number {
  return Math.abs(amount);
}

function zeroState(asOf: string): AcbLotState {
  return { asOf, quantity: 0, totalCost: 0, acbPerUnit: 0 };
}

/**
 * Stable sort the input by tradeDate ASC then id ASC. Activities not
 * sorted by the caller are accepted — engine sorts.
 */
function sortActivities(activities: AcbActivity[]): AcbActivity[] {
  return [...activities].sort((a, b) => {
    if (a.tradeDate < b.tradeDate) return -1;
    if (a.tradeDate > b.tradeDate) return 1;
    return a.id - b.id;
  });
}

export function computeAcb(activities: AcbActivity[]): AcbResult {
  const warnings: string[] = [];

  if (activities.length === 0) {
    return {
      finalState: zeroState(''),
      timeline: [],
      realizedEvents: [],
      realizedTotal: 0,
      currency: '',
      warnings,
    };
  }

  const sorted = sortActivities(activities);
  const currency = sorted[0].currency;
  for (const a of sorted) {
    if (a.currency && a.currency !== currency) {
      warnings.push(
        `Mixed currency detected: activity ${a.id} is ${a.currency}, expected ${currency}`
      );
      break;
    }
  }

  let state: AcbLotState = zeroState(sorted[0].tradeDate);
  const timeline: AcbLotState[] = [];
  const realizedEvents: AcbRealizedEvent[] = [];
  let realizedTotal = 0;

  for (const activity of sorted) {
    const type = activity.activityType;
    if (type === 'buy') {
      if (activity.quantity == null || activity.amount == null) {
        warnings.push(
          `BUY activity ${activity.id} on ${activity.tradeDate} missing quantity or amount; ignored`
        );
        continue;
      }
      const qty = activity.quantity;
      const cost = tradeCash(activity.amount);
      const newQuantity = state.quantity + qty;
      const newTotalCost = state.totalCost + cost;
      const newAcb = newQuantity > EPS ? newTotalCost / newQuantity : 0;
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'sell') {
      if (activity.quantity == null || activity.amount == null) {
        warnings.push(
          `SELL activity ${activity.id} on ${activity.tradeDate} missing quantity or amount; ignored`
        );
        continue;
      }
      let qtySold = activity.quantity;
      if (qtySold > state.quantity + EPS) {
        warnings.push(
          `SELL activity ${activity.id} on ${activity.tradeDate}: qty ${qtySold} exceeds position ${state.quantity}; clamped`
        );
        qtySold = state.quantity;
      }
      const proceeds = tradeCash(activity.amount);
      const acbAtSale = state.acbPerUnit;
      const costRemoved = qtySold * acbAtSale;
      const realizedGain = proceeds - costRemoved;
      realizedEvents.push({
        activityId: activity.id,
        tradeDate: activity.tradeDate,
        qtySold,
        proceeds,
        acbPerUnitAtSale: acbAtSale,
        costRemoved,
        realizedGain,
        currency: activity.currency || currency,
      });
      realizedTotal += realizedGain;

      let newQuantity = state.quantity - qtySold;
      let newTotalCost: number;
      let newAcb: number;
      if (newQuantity <= EPS) {
        // Position closed — reset per-unit ACB so the next BUY starts fresh.
        newQuantity = 0;
        newTotalCost = 0;
        newAcb = 0;
        warnings.push(
          `Position closed after activity ${activity.id} on ${activity.tradeDate}; ACB reset`
        );
      } else {
        // Preserve the prevailing per-unit cost across the partial sell.
        newAcb = acbAtSale;
        newTotalCost = newQuantity * newAcb;
      }
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'reinvestment') {
      // DRIP: a cash dividend that was automatically reinvested by buying
      // additional shares of the same security. CRA treats this identically
      // to a BUY — the reinvested amount is added to total cost and the
      // new shares are added to the position.
      if (activity.quantity == null || activity.amount == null) {
        warnings.push(
          `REINVESTMENT activity ${activity.id} on ${activity.tradeDate} missing quantity or amount; ignored`
        );
        continue;
      }
      const qty = activity.quantity;
      const cost = Math.abs(activity.amount);
      const newQuantity = state.quantity + qty;
      const newTotalCost = state.totalCost + cost;
      const newAcb = newQuantity > EPS ? newTotalCost / newQuantity : 0;
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'split') {
      // Stock split (or reverse split). Per CRA, splits are non-taxable
      // and preserve total cost — only quantity and per-unit ACB change.
      // ratio > 1 is a forward split (e.g. 2 = 2-for-1); ratio < 1 is a
      // reverse split (e.g. 0.1 = 1-for-10).
      const ratio = activity.splitRatio;
      if (ratio == null || ratio <= 0 || !Number.isFinite(ratio)) {
        warnings.push(
          `SPLIT activity ${activity.id} on ${activity.tradeDate} missing or invalid splitRatio; ignored`
        );
        continue;
      }
      if (state.quantity <= EPS) {
        warnings.push(
          `SPLIT activity ${activity.id} on ${activity.tradeDate} applied to zero position; ignored`
        );
        continue;
      }
      const newQuantity = state.quantity * ratio;
      const newAcb = newQuantity > EPS ? state.totalCost / newQuantity : 0;
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: state.totalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'return_of_capital') {
      // Return of capital (ROC) reduces ACB without changing quantity.
      // CRA s.53(2)(a)(ii): ROC distributions reduce the unit cost base;
      // if ROC would push ACB below zero, the excess is a deemed
      // immediate capital gain in the year it was paid.
      if (activity.amount == null) {
        warnings.push(
          `ROC activity ${activity.id} on ${activity.tradeDate} missing amount; ignored`
        );
        continue;
      }
      const rocAmount = Math.abs(activity.amount);
      const reduction = Math.min(rocAmount, state.totalCost);
      const immediateGain = rocAmount - reduction;
      const newTotalCost = state.totalCost - reduction;
      const newAcb = state.quantity > EPS ? newTotalCost / state.quantity : 0;
      if (immediateGain > EPS) {
        realizedEvents.push({
          activityId: activity.id,
          tradeDate: activity.tradeDate,
          qtySold: 0,
          proceeds: immediateGain,
          acbPerUnitAtSale: 0,
          costRemoved: 0,
          realizedGain: immediateGain,
          currency: activity.currency || currency,
        });
        realizedTotal += immediateGain;
        warnings.push(
          `ROC activity ${activity.id} on ${activity.tradeDate}: ROC ($${rocAmount}) exceeds cost base ($${state.totalCost.toFixed(2)}); $${immediateGain.toFixed(2)} treated as immediate capital gain`
        );
      }
      state = {
        asOf: activity.tradeDate,
        quantity: state.quantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'acb_adjustment') {
      // Cost-base adjustment with no quantity change. Used for the denied
      // superficial-loss addback (ITA s.53(1)(f)): callers inject a synthetic
      // row whose amount is ADDED to the pool's total cost so the substituted
      // (repurchased) shares carry the deferred loss. Works on a zero-quantity
      // pool too — a sell-all followed by a repurchase must not lose the
      // addback to the position-close reset.
      if (activity.amount == null) {
        warnings.push(
          `ACB_ADJUSTMENT activity ${activity.id} on ${activity.tradeDate} missing amount; ignored`
        );
        continue;
      }
      const newTotalCost = state.totalCost + activity.amount;
      state = {
        asOf: activity.tradeDate,
        quantity: state.quantity,
        totalCost: newTotalCost,
        acbPerUnit: state.quantity > EPS ? newTotalCost / state.quantity : 0,
      };
      timeline.push(state);
    } else if (type === 'transfer_in') {
      // In-kind transfer in (e.g. DTC delivery from another broker).
      // Treated as a BUY at the supplied book cost — the receiving
      // broker reports ACB on the transfer ticket. When amount is null
      // we fall back to zero-cost (better than crashing) but emit a
      // warning so the caller can manually correct it.
      if (activity.quantity == null) {
        warnings.push(
          `TRANSFER_IN activity ${activity.id} on ${activity.tradeDate} missing quantity; ignored`
        );
        continue;
      }
      const qty = activity.quantity;
      let cost: number;
      if (activity.amount == null) {
        warnings.push(
          `TRANSFER_IN activity ${activity.id} on ${activity.tradeDate} missing amount; treated as zero-cost`
        );
        cost = 0;
      } else {
        cost = Math.abs(activity.amount);
      }
      const newQuantity = state.quantity + qty;
      const newTotalCost = state.totalCost + cost;
      const newAcb = newQuantity > EPS ? newTotalCost / newQuantity : 0;
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'transfer_out') {
      // In-kind transfer out (e.g. DTC delivery to another broker).
      // CRA: this is NOT a disposition — beneficial ownership is
      // preserved across the transfer. We remove quantity at the
      // prevailing ACB but emit NO realized event.
      if (activity.quantity == null) {
        warnings.push(
          `TRANSFER_OUT activity ${activity.id} on ${activity.tradeDate} missing quantity; ignored`
        );
        continue;
      }
      let qty = activity.quantity;
      if (qty > state.quantity + EPS) {
        warnings.push(
          `TRANSFER_OUT activity ${activity.id} on ${activity.tradeDate}: qty ${qty} exceeds position ${state.quantity}; clamped`
        );
        qty = state.quantity;
      }
      const acbAtTransfer = state.acbPerUnit;
      let newQuantity = state.quantity - qty;
      let newTotalCost: number;
      let newAcb: number;
      if (newQuantity <= EPS) {
        newQuantity = 0;
        newTotalCost = 0;
        newAcb = 0;
        warnings.push(
          `Position closed after activity ${activity.id} on ${activity.tradeDate}; ACB reset`
        );
      } else {
        newAcb = acbAtTransfer;
        newTotalCost = newQuantity * newAcb;
      }
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'dividend_in_kind') {
      // Stock dividend (dividend in kind): the issuer distributes
      // additional shares instead of cash. CRA: no taxable income and no
      // additional cost — the existing cost base is simply spread over the
      // larger share count, lowering the per-unit ACB. Total cost is
      // preserved (like a split, but expressed as extra shares rather than
      // a ratio).
      if (activity.quantity == null || activity.quantity <= EPS) {
        warnings.push(
          `DIVIDEND_IN_KIND activity ${activity.id} on ${activity.tradeDate} missing or non-positive quantity; ignored`
        );
        continue;
      }
      const newQuantity = state.quantity + activity.quantity;
      const newAcb = newQuantity > EPS ? state.totalCost / newQuantity : 0;
      state = {
        asOf: activity.tradeDate,
        quantity: newQuantity,
        totalCost: state.totalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'spin_off') {
      // Spin-off (parent side): a fraction `costBasisAllocationPct` of the
      // parent's cost base is allocated to the newly issued security. The
      // parent keeps `(1 - pct)` of its basis; quantity is unchanged and
      // there is no disposition. The recipient security receives
      // `pct * old_basis` as a separate basis-injection activity written
      // onto its own stream by the caller (this engine is single-security).
      const pct = activity.costBasisAllocationPct;
      if (pct == null || pct <= 0 || pct > 1 || !Number.isFinite(pct)) {
        warnings.push(
          `SPIN_OFF activity ${activity.id} on ${activity.tradeDate} missing or out-of-range costBasisAllocationPct (expected (0, 1]); ignored`
        );
        continue;
      }
      const newTotalCost = state.totalCost * (1 - pct);
      const newAcb = state.quantity > EPS ? newTotalCost / state.quantity : 0;
      state = {
        asOf: activity.tradeDate,
        quantity: state.quantity,
        totalCost: newTotalCost,
        acbPerUnit: newAcb,
      };
      timeline.push(state);
    } else if (type === 'merger') {
      // Merger / acquisition (source side): a rollover. The shareholder is
      // deemed to dispose of the old shares at their cost base and to acquire
      // the new ones at that same cost (s.85.1(1), CRA Folio S4-F5-C1 ¶1.9;
      // s.87(4) for an amalgamation, Folio S4-F7-C1), so the share part has no
      // realized event. The caller writes the carried basis onto the acquiring
      // security's stream, as cost base minus cash, floored at zero; the cost
      // removed here is the other half of that same split.
      //
      // Cash uses up the cost base before it is a gain, as s.86(1) does by
      // reducing the cost of the new shares by the non-share consideration.
      // Two cases need facts this activity does not carry: an offer that names
      // the fraction of each share exchanged for cash, whose gain or loss is
      // measured on that fraction (S4-F5-C1 ¶1.7), and an exchange that does
      // not qualify for a rollover, which is a sale at fair market value.
      // https://www.canada.ca/en/revenue-agency/services/tax/technical-information/income-tax/income-tax-folios-index/series-4-businesses/series-4-businesses-folio-5-tax-deferred-rollovers/income-tax-folio-s4-f5-c1-share-share-exchange.html
      if (state.quantity <= EPS) {
        warnings.push(
          `MERGER activity ${activity.id} on ${activity.tradeDate} applied to zero position; ignored`
        );
        continue;
      }
      const perShareCash = Math.abs(activity.cashComponent ?? 0);
      const cashProceeds = perShareCash * state.quantity;
      if (cashProceeds > EPS) {
        const costRemoved = Math.min(cashProceeds, state.totalCost);
        const realizedGain = cashProceeds - costRemoved;
        realizedEvents.push({
          activityId: activity.id,
          tradeDate: activity.tradeDate,
          qtySold: state.quantity,
          proceeds: cashProceeds,
          // Per old share, the cost the cash used up — not the full per-unit
          // ACB, most of which moved to the new security.
          acbPerUnitAtSale: costRemoved / state.quantity,
          costRemoved,
          realizedGain,
          currency: activity.currency || currency,
        });
        realizedTotal += realizedGain;
      }
      state = {
        asOf: activity.tradeDate,
        quantity: 0,
        totalCost: 0,
        acbPerUnit: 0,
      };
      timeline.push(state);
    } else if (type === 'staking_reward') {
      // CRA: a staking reward is income at FMV on receipt, and that FMV
      // becomes the ACB cost base of the newly-received coins. Treat a
      // VALUED reward (quantity>0 AND amount>0) as a BUY at cost = FMV.
      // Unvalued rewards (amount null/0, e.g. pre-backfill) are ignored so
      // the engine degrades safely when a historical price is missing.
      if (
        activity.quantity != null &&
        activity.quantity > EPS &&
        activity.amount != null &&
        Math.abs(activity.amount) > EPS
      ) {
        const qty = activity.quantity;
        const cost = Math.abs(activity.amount);
        const newQuantity = state.quantity + qty;
        const newTotalCost = state.totalCost + cost;
        const newAcb = newQuantity > EPS ? newTotalCost / newQuantity : 0;
        state = {
          asOf: activity.tradeDate,
          quantity: newQuantity,
          totalCost: newTotalCost,
          acbPerUnit: newAcb,
        };
        timeline.push(state);
      }
    }
    // All other activity types (dividend, interest, fee, ambiguous
    // 'transfer' for cash CONT/withdrawals, other) are intentionally
    // ignored — they don't shift the weighted-average ACB. We do NOT
    // filter them out of the input (the caller may still want to see
    // them in their stream).
  }

  return {
    finalState: state,
    timeline,
    realizedEvents,
    realizedTotal,
    currency,
    warnings,
  };
}
