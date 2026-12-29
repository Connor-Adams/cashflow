import type { Decimal } from '../util/decimal';

export type SlipBoxes = Record<string, Decimal>;

export type SlipFact = {
  slipId: number;
  slipType: 'T4' | 'T5' | 'T3' | 'T4A' | 'T5008';
  issuer: string;
  boxes: SlipBoxes;
};

export type IncomeItem = {
  source: string;
  amount: Decimal;
  cadAmount: Decimal;
};

/**
 * One row of a corporation's active business income. Revenue and expenses both
 * ride in `CorpTaxYearFacts.activeBusinessIncome` as signed amounts; `side`
 * keeps them apart for the one rule that treats them differently — ITA
 * s.18(1)(p), which denies a personal services business its expenses but not
 * its revenue. A refund nets against expenses, so it is an 'expense' row with a
 * positive amount. Untagged rows (scenario overrides, projections from older
 * snapshots, hand-built facts) fall back to their sign.
 */
export type BusinessIncomeItem = IncomeItem & {
  side?: 'revenue' | 'expense';
};

export type CapGainEvent = {
  source: string;
  securityId: number;
  proceeds: Decimal;
  acb: Decimal;
  outlays: Decimal;
  date: string;
  superficialLossDenied?: Decimal;
  /**
   * Corporations only: the part of this disposition's loss that ITA s.40(3.4)(a)
   * deems nil because s.40(3.3) applied (identical property acquired in the
   * 61-day window and still owned at its end). Suspended, not extinguished — it
   * comes back as a separate event dated when s.40(3.4)(b) recognizes it.
   */
  stopLossSuspended?: Decimal;
  /**
   * Set on the synthetic event that recognizes a previously suspended loss under
   * s.40(3.4)(b): the date of the original disposition whose loss was suspended.
   */
  stopLossReleasedFrom?: string;
};

/**
 * One capital loss a corporation's s.40(3.4) stop-loss rule suspended, reported
 * on the facts so the suspension is visible rather than buried in a smaller gain.
 */
export type SuspendedCapitalLoss = {
  securityId: number;
  /** Date of the disposition whose loss s.40(3.4)(a) deemed nil. */
  dispositionDate: string;
  amount: Decimal;
  /**
   * When s.40(3.4)(b)(i) deems the loss realized (the day this corporation's
   * position went to zero and stayed there for 30 days), or null if it is still
   * suspended at the end of the fiscal period.
   */
  releasedOn: string | null;
};

export type RrspContrib = {
  source: string;
  amount: Decimal;
  date: string;
};

export type PersonalCarryforwards = {
  netCapitalLoss: Decimal;
  rrspRoom: Decimal;
  nonCapLoss: Decimal;
  instalmentsPaid: Decimal;
  /** Cumulative FHSA contributions across all years (tracks $40k lifetime cap). */
  fhsaLifetimeContributions: Decimal;
  /**
   * FHSA participation room carried in, which the roll accumulates. CRA lets up to
   * one year's unused room carry forward, so this can legitimately exceed the
   * annual limit — a contributor who skipped a year has two years available.
   */
  fhsaRoom: Decimal;
  /** Set when the room is on record, so that a zero means none is left. */
  fhsaRoomKnown?: boolean;
};

export type CorpFiscalYear = {
  startDate: string;   // 'YYYY-MM-DD'
  endDate: string;     // 'YYYY-MM-DD'
};

export type CorpDividendPaid = {
  source: string;
  date: string;
  amount: Decimal;
  /** A capital dividend is tax-free to the recipient and is paid from the CDA. */
  kind: 'eligible' | 'non_eligible' | 'capital';
  /**
   * The recipient is already settled: their own return reports it (the other leg
   * of the transfer is classified on a personal entity), or an ownerComp lever
   * routes it to them. A household plan sends only the unattributed rest to the
   * corporation's linked owner. The T2 ignores this.
   */
  attributed?: boolean;
};

export type CorpCarryforwards = {
  grip: Decimal;          // General Rate Income Pool balance start of year
  cda: Decimal;           // Capital Dividend Account balance start of year
  erdtoh: Decimal;        // Eligible Refundable Dividend Tax On Hand start of year
  nerdtoh: Decimal;       // Non-Eligible RDTOH start of year
  nonCapLoss: Decimal;
  netCapitalLoss: Decimal;
};

export type CorpTaxYearFacts = {
  fiscalYear: CorpFiscalYear;
  jurisdiction: 'CA-ON';
  activeBusinessIncome: BusinessIncomeItem[];   // revenue - expenses, net
  investmentIncome: {
    interest: IncomeItem[];
    eligibleDividends: IncomeItem[];
    nonEligibleDividends: IncomeItem[];
    rentNet: IncomeItem[];
  };
  capitalGainEvents: CapGainEvent[];
  dividendsPaid: CorpDividendPaid[];
  /**
   * T4 box 14 from corp to its shareholders. Not in `activeBusinessIncome`;
   * buildT2 deducts it as its own line.
   */
  salaryPaid: Decimal;
  carryforwards: CorpCarryforwards;
  /**
   * The corporation's active business this year is a personal services business
   * (ITA s.125(7)): an incorporated employee doing work that would otherwise be
   * employment. Set per entity per tax year (Entity.personalServicesBusinessYears)
   * because the status turns on each year's facts.
   *
   * When true, buildT2 treats ALL active business income as PSB income: no small
   * business deduction (s.125(1) only reaches income from an "active business",
   * which s.125(7) defines to exclude a PSB), no general rate reduction
   * (s.123.4(1) "full rate taxable income" excludes it), the 5% additional tax
   * (s.123.5), and expenses other than the incorporated employee's remuneration
   * denied (s.18(1)(p)). Absent/false → ordinary active business income.
   */
  personalServicesBusiness?: boolean;
  /**
   * s.40(3.4) suspended capital losses that matter to this period: suspended by
   * a disposition in it, recognized in it, or still suspended at its end.
   * Optional: scenario projections and hand-built facts carry none.
   */
  suspendedCapitalLosses?: SuspendedCapitalLoss[];
  /**
   * Caveats raised while ASSEMBLING these facts (as opposed to while computing
   * the return). buildT2 seeds its own `warnings` from this so a shaky input —
   * e.g. a receipt counted as revenue that names no external payer — is visible
   * on the return itself rather than only in the builder.
   */
  factWarnings?: string[];
  /**
   * P11b: Associated-group AAII total. When present, used in place of per-corp
   * AAII for the SBD grind so all corps in an associated group share the
   * $500k SBD limit / $50k AAII threshold under s.125(5.1).
   * Injected by `computeHouseholdPlan` via `computeGroupAaii` rollup.
   */
  groupAaii?: Decimal;
  /**
   * P11b T6: GRIP designation flowing in from intercorp eligible dividends
   * received this year. Injected by `computeHouseholdPlan` from
   * `intercorpRouter`'s `CorpReceivedDivs.gripBoost`
   * (Σ eligible × ownership%/100 across received transfers). Engine adds this
   * to `gripEnding` in `buildT2`, on top of the existing growth from the corp's
   * own general-rate income.
   */
  openingGripBoost?: Decimal;
};

export type CorpTaxReturn = {
  fiscalYear: CorpFiscalYear;
  lines: TaxLine[];
  totals: {
    /** After salary paid, except in a PSB year (see personalServicesBusinessIncome). */
    activeBusinessIncome: Decimal;
    sbdEligibleIncome: Decimal;   // post-AAII grind
    generalRateIncome: Decimal;
    /** Personal services business income (T2 line 432); zero unless facts.personalServicesBusiness. */
    personalServicesBusinessIncome: Decimal;
    aii: Decimal;                  // adjusted aggregate investment income
    taxableIncome: Decimal;
    federalTax: Decimal;
    provincialTax: Decimal;
    refundableTaxOnAii: Decimal;
    dividendRefund: Decimal;
    netTaxPayable: Decimal;
    gripEnding: Decimal;
    cdaEnding: Decimal;
    /** Non-capital losses left for next year: opening − used + this year's loss. */
    nonCapLossEnding: Decimal;
    /** Net capital losses (at the inclusion rate) left for next year. */
    netCapitalLossEnding: Decimal;
    erdtohEnding: Decimal;
    nerdtohEnding: Decimal;
  };
  warnings: string[];
};

export type TaxYearFacts = {
  year: number;
  jurisdiction: 'CA-ON';
  employmentIncome: IncomeItem[];
  /**
   * Plan-scoped salary additions (e.g. household-plan routed ownerComp salary).
   * Unlike `employmentIncome` actuals — which buildT1 IGNORES whenever T4 slips
   * exist (slip-preference dedup) — these are always added on top of L10100.
   */
  employmentIncomeAdditions?: IncomeItem[];
  /** CPP/QPP retirement benefits (L11400). Not pensionable/insurable earnings. */
  cppBenefits?: Decimal;
  /**
   * OAS pension (L11300). Not pensionable/insurable earnings. Also caps the
   * L23500 social-benefits repayment: the recovery tax cannot exceed OAS
   * actually received (absent/zero → no clawback).
   */
  oasBenefits?: Decimal;
  selfEmploymentIncome: IncomeItem[];
  selfEmploymentExpenses: IncomeItem[];
  interestIncome: IncomeItem[];
  eligibleDividends: IncomeItem[];
  nonEligibleDividends: IncomeItem[];
  capitalGainEvents: CapGainEvent[];
  rrspContribs: RrspContrib[];
  slips: SlipFact[];
  /**
   * Warnings `computeAcb` raised while pricing this year's dispositions — clamped
   * sells, zero-cost `transfer_in`, mixed currency.
   *
   * Carried on the facts because `buildPersonalFacts` is the only place the ACB walk
   * runs, over FULL history, and it previously discarded them. The completeness gate
   * reads them from here rather than re-running that walk, which would mean
   * duplicating ~60 lines of input assembly for a diagnostic.
   *
   * Optional: the corp builder does not produce them, and every existing test
   * constructs facts without them.
   */
  acbWarnings?: string[];
  /**
   * Caveats raised while assembling the facts — a missing FX rate, an
   * unparseable slip box. buildT1 seeds its warnings from these, as buildT2 does
   * from the corp facts' own `factWarnings`.
   */
  factWarnings?: string[];
  carryforwards: PersonalCarryforwards;
  donations: IncomeItem[];
  fhsaContribs: RrspContrib[]; // reuse shape
  disabilityCredit?: { selfEligible: boolean; transferredFromDependent?: Decimal };
  caregiverDependents?: Array<{ name: string; netIncome: Decimal; eligibleAmount: Decimal }>;
  tuitionFees?: Decimal;
  pensionIncome?: Decimal; // sum of L11500 + L11600 pension lines, before 65 vs 65+ split
  spouse?: {
    netIncome: Decimal;
  };
  /** P10: pension-split synthetic field. Stamped by override key, read by spouseRouter. */
  pensionSplit?: { transferAmount: Decimal };
  ageAtYearEnd: number;
  rentalIncome: IncomeItem[];
  rentalExpenses: IncomeItem[];
  medicalExpenses: IncomeItem[];
};

export type TaxLine = {
  code: string;
  label: string;
  amount: Decimal;
  inputs: { source: string; amount: Decimal }[];
  formula?: string;
};

export type TaxReturn = {
  year: number;
  lines: TaxLine[];
  totals: {
    totalIncome: Decimal;
    netIncome: Decimal;
    taxableIncome: Decimal;
    federalTax: Decimal;
    provincialTax: Decimal;
    cppContrib: Decimal;
    eiPremium: Decimal;
    totalPayable: Decimal;
    /**
     * Payable less tax withheld at source, and NOT less instalments — the quantity
     * the CRA instalment-threshold test is defined on. Signed: a negative is a
     * refund, and on a rising-income year the sign is what the two-year test reads.
     */
    netTaxOwing: Decimal;
    refundOrOwing: Decimal;
  };
  warnings: string[];
};

export type Bracket = {
  upTo: Decimal | null;
  rate: Decimal;
};

/**
 * Where a rate table's numbers came from.
 *
 * `published` means every indexed value was taken from CRA / Service Canada /
 * Ontario after they announced it. `projected` means the table was derived by
 * indexing a prior year — fine for scenario planning, wrong for a return. A field
 * rather than a comment because the 2026 table once carried a "VERIFIED" header
 * over a projection and was served anyway; a header cannot be enforced.
 */
export type RateProvenance = 'published' | 'projected';

export type RateTable = {
  /** Whether these numbers were published or projected. See RateProvenance. */
  provenance: RateProvenance;
  year: number;
  federalBrackets: Bracket[];
  provincialBrackets: Bracket[];
  basicPersonalAmountFederal: Decimal;
  bpaFederalPhaseoutStart: Decimal;
  bpaFederalPhaseoutEnd: Decimal;
  bpaFederalMin: Decimal;
  basicPersonalAmountOntario: Decimal;
  spousalAmountFederal: Decimal;
  spousalAmountOntario: Decimal;
  ageAmountFederal: Decimal;
  ageAmountOntario: Decimal;
  ageAmountAge: number;
  ageAmountFederalThreshold: Decimal;
  ageAmountOntarioThreshold: Decimal;
  ageAmountFederalClawbackRate: Decimal;
  ageAmountOntarioClawbackRate: Decimal;
  employmentAmountFederal: Decimal;
  dividendGrossUpEligible: Decimal;
  dividendGrossUpNonEligible: Decimal;
  dtcFederalEligible: Decimal;
  dtcFederalNonEligible: Decimal;
  dtcOntarioEligible: Decimal;
  dtcOntarioNonEligible: Decimal;
  cpp: {
    ympe: Decimal;
    yampe: Decimal;
    basicExemption: Decimal;
    /** Total first-tier employee rate: base plus first additional. */
    employeeRate: Decimal;
    /**
     * The base part of `employeeRate`, the only part credited on L30800/L31000. The
     * rest is enhanced CPP, which is deducted. Per year because the base rate moved:
     * 4.95% through 2026, 4.75% from 2027.
     */
    baseRate: Decimal;
    cpp2Rate: Decimal;
  };
  ei: {
    maxInsurable: Decimal;
    employeeRate: Decimal;
  };
  capitalGainsInclusion: Decimal;
  capitalGainsInclusionHigh?: Decimal;
  capitalGainsInclusionThreshold?: Decimal;
  onSurtaxBands?: Array<{ threshold: Decimal; rate: Decimal }>;
  ontarioHealthPremium: Array<{ upTo: Decimal | null; flat: Decimal; marginalRate: Decimal }>;
  donationLowRate: Decimal;
  donationHighRateThreshold: Decimal;
  donationHighRateFederal: Decimal;
  donationLowRateOntario: Decimal;
  donationHighRateOntario: Decimal;
  medicalThresholdPercent: Decimal;
  medicalThresholdCap: Decimal;
  rrspAnnualLimit: Decimal;
  fhsaLifetimeLimit: Decimal;
  dtcBaseFederal: Decimal;            // 2024: $9,872
  dtcSupplementFederal: Decimal;      // for under-18 dependents: $5,758 (2024)
  dtcSupplementThreshold: Decimal;    // child care exp threshold ($3,373 in 2024)
  dtcBaseOntario: Decimal;            // 2024: $9,586
  caregiverAmountFederalInfirmAdult: Decimal; // L30450 base
  caregiverThresholdFederal: Decimal;          // reduction threshold ($18,783 in 2024)
  pensionIncomeAmountCap: Decimal;             // $2,000 federal
  pensionIncomeAmountCapOntario: Decimal;      // $1,641 ON 2024
  oasClawbackThreshold: Decimal;               // $90,997 (2024)
  oasClawbackRate: Decimal;                    // 0.15
  fhsaAnnualLimit: Decimal;                    // $8,000
  amtRate: Decimal;
  amtExemption: Decimal;
  amtCapGainsInclusion: Decimal;
  amtNonRefCreditFraction: Decimal;
  amtDtcFraction: Decimal;
  sources: { name: string; url: string }[];

  // Phase 3 — Corp T2

  corpAbiSbdRateFederal: Decimal;       // 9% federal SBD rate
  corpAbiSbdRateOntario: Decimal;       // ON SBD rate (3.2% to 2026-06-30, 2.2% after)
  /**
   * A legislated change to the Ontario SBD rate that lands inside a taxation
   * year this table can price. `corpAbiSbdRateOntario` covers the days before
   * `effective`, `rate` the days on or after it; buildT2 weights the two by days
   * (Taxation Act, 2007 s.31(4)). Absent when no change falls in reach.
   */
  corpAbiSbdRateOntarioChange?: { effective: string; rate: Decimal };
  corpGeneralRateFederal: Decimal;      // 15% federal general
  corpGeneralRateOntario: Decimal;      // 11.5% ON general
  corpPsbRateFederal: Decimal;          // 33% federal on PSB income: 38% − 10% abatement + 5% s.123.5, no s.123.4 reduction
  corpPsbRateOntario: Decimal;          // 11.5% ON on PSB income: general rate, no ON small business deduction
  corpInvestmentRateFederal: Decimal;   // 38.67% federal investment (incl. refundable)
  corpInvestmentRateOntario: Decimal;   // 11.5% ON
  corpRefundableTaxOnAII: Decimal;      // 10.67% refundable portion of investment income tax
  corpSbdAnnualLimit: Decimal;          // $500,000
  corpAaiiGrindThreshold: Decimal;      // $50,000
  corpAaiiGrindRate: Decimal;           // $5 SBD lost per $1 AAII above threshold
  corpDividendRefundRate: Decimal;      // 38.33% (RDTOH refund cap per dividend $)
};
