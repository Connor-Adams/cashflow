/**
 * The option contract named in a broker's trade description.
 *
 * Statement imports link a trade to a security by its symbol. An option has none
 * in our security list, so its rows keep no security and the description is the
 * only thing that says which buy a sale closes.
 */
export interface OptionContract {
  /** Same for two rows exactly when they trade the same contract. */
  key: string;
  /** How to show the contract to a person. */
  label: string;
}

// "CALL .ABC 01/17/25 12.50 ...": type, underlying, expiry (month first), strike.
const CONTRACT_RE = /^\s*(CALL|PUT)\s+\.?([A-Z][A-Z0-9.]*)\s+(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\s+(\d+(?:\.\d+)?)(?=\s|$)/i;

/** Null unless the description names all four parts of a contract. */
export function parseOptionContract(description: string | null): OptionContract | null {
  const m = CONTRACT_RE.exec(description ?? '');
  if (!m) return null;
  const year = m[5].length === 2 ? `20${m[5]}` : m[5];
  const expiry = `${year}-${m[3].padStart(2, '0')}-${m[4].padStart(2, '0')}`;
  const parsed = new Date(`${expiry}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== expiry) return null;
  const parts = [m[1].toUpperCase(), m[2].toUpperCase(), expiry, String(Number(m[6]))];
  return { key: parts.join('|'), label: parts.join(' ') };
}
