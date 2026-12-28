import { useEffect, useState } from 'react'
import { Button, Input } from '@connor-adams/designsystem'
import { updateOpeningBalance } from '@/hooks/useNetWorth'
import { useConfirm } from '@/lib/ds-extras'
import { formatMoney } from '@/lib/formatMoney'

type OpeningBalanceChange = Parameters<typeof updateOpeningBalance>[1]

/**
 * What Save would send: only the fields that differ from what is stored. A
 * blank box contributes nothing, so neither field can be reset by accident.
 */
function changesFrom(
  stored: { amount: number; date: string | null },
  amountText: string,
  dateText: string,
): OpeningBalanceChange {
  const change: OpeningBalanceChange = {}
  if (amountText !== '' && Number(amountText) !== stored.amount) {
    change.openingBalance = Number(amountText)
  }
  if (dateText !== '' && dateText !== stored.date) change.openingBalanceDate = dateText
  return change
}

/**
 * One account in the opening-balance editor.
 *
 * Both boxes start from what is stored. A blank box is "leave it as it is",
 * never 0: removing a balance is what the Clear button is for.
 */
export function OpeningBalanceRow({
  accountId,
  label,
  currency,
  storedAmount,
  storedDate,
  isAsset,
  needsOpening,
  onSaved,
}: {
  accountId: number
  label: string
  currency: string
  storedAmount: number
  storedDate: string | null
  isAsset: boolean
  /** The account has history but no opening balance: flag it "(unset)". */
  needsOpening: boolean
  onSaved: () => void
}) {
  // The API stores "never set" as 0 with no date.
  const isUnset = storedAmount === 0 && storedDate === null
  // null = untouched, so the box shows the stored value.
  const [amountDraft, setAmountDraft] = useState<string | null>(null)
  const [dateDraft, setDateDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const confirm = useConfirm()

  // Once a save lands and the page refetches, go back to showing what is stored.
  useEffect(() => {
    setAmountDraft(null)
    setDateDraft(null)
  }, [storedAmount, storedDate])

  const amountText = amountDraft ?? (isUnset ? '' : String(storedAmount))
  const dateText = dateDraft ?? storedDate ?? ''

  const change = changesFrom({ amount: storedAmount, date: storedDate }, amountText, dateText)
  // A typed 0 on an unset account is stored exactly like "unset" unless a date
  // comes with it, so ask for the date rather than appear to save nothing.
  const zeroNeedsDate = isUnset && amountText !== '' && Number(amountText) === 0 && dateText === ''
  const hasChange = Object.keys(change).length > 0

  async function send(body: OpeningBalanceChange) {
    setError(null)
    setSaving(true)
    try {
      await updateOpeningBalance(accountId, body)
      onSaved()
    } catch (e) {
      setError(`Couldn't save: ${e instanceof Error ? e.message : 'server error'}`)
    } finally {
      setSaving(false)
    }
  }

  async function save() {
    if (zeroNeedsDate) {
      setError('To record an opening balance of zero, add the date it was zero.')
      return
    }
    if (isAsset && (change.openingBalance ?? 0) < 0) {
      setError("Opening balance for an asset account can't be negative.")
      return
    }
    await send(change)
  }

  async function clear() {
    const ok = await confirm({
      title: `Clear the opening balance for ${label}?`,
      description: `${formatMoney(storedAmount, currency)}${
        storedDate ? ` as of ${storedDate}` : ''
      } will be removed. The balance will then be the sum of every imported transaction.`,
      confirmLabel: 'Clear balance',
      destructive: true,
    })
    if (ok) await send({ openingBalance: 0, openingBalanceDate: null })
  }

  const errorId = `opening-error-${accountId}`
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-3">
        <label className="w-40 truncate" htmlFor={`opening-${accountId}`}>
          {label}
          {needsOpening && <span className="ml-2 text-xs text-warning">(unset)</span>}
        </label>
        <div className="w-36">
          <Input
            id={`opening-${accountId}`}
            aria-label={`Opening balance for ${label}`}
            type="number"
            step="0.01"
            value={amountText}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            onChange={(e) => setAmountDraft(e.target.value)}
          />
        </div>
        <span className="text-sm text-muted-foreground">{currency} as of</span>
        <div className="w-40">
          <Input
            id={`opening-date-${accountId}`}
            aria-label={`Opening balance date for ${label}`}
            type="date"
            value={dateText}
            onChange={(e) => setDateDraft(e.target.value)}
          />
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={saving || !(hasChange || zeroNeedsDate)}
          onClick={() => void save()}
          aria-label={`Save ${label}`}
        >
          Save
        </Button>
        {!isUnset && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => void clear()}
            aria-label={`Clear ${label}`}
          >
            Clear
          </Button>
        )}
      </div>
      {error && (
        <span id={errorId} className="ml-40 text-sm text-danger" role="alert">
          {error}
        </span>
      )}
      {confirm.dialog}
    </div>
  )
}
