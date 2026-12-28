import { apiBase } from '../lib/runtimeConfig'
/**
 * Financial calendar — month view + list view + 14-day summary.
 *
 * Data source: GET /api/calendar/events (read-only window over
 * planned_events with recurrences expanded server-side). Mutations
 * (create / edit / delete) reuse the planned-events API via an inline
 * dialog backed by the existing PlannedEventFormFields, so there's a
 * single source of truth for event validation and shape.
 *
 * Month-grid math lives in lib/calendarMonth.ts (unit-tested). This file
 * is presentational + state glue.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent, } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Badge, Icon } from '@connor-adams/designsystem'
import { Button } from '@connor-adams/designsystem'
import { Card } from '@connor-adams/designsystem'
import { Grid } from '@/lib/ds-extras'
import { StatCard } from '@connor-adams/designsystem'
import { Dialog } from '@connor-adams/designsystem'
import { useConfirm } from '@/lib/ds-extras'
import { EmptyState } from '@connor-adams/designsystem'
import { PageHeader } from '@/components/ui/page-header'
import { LoadErrorAlert } from '@/components/LoadErrorAlert'
import { SectionHeader } from '@/components/ui/section-header'
import { Tabs } from '@connor-adams/designsystem'
import { useToast } from '@/components/ui/toast'
import { deleteReq, getJson, postJson } from '../lib/api'
import { formatMoney } from '../lib/formatMoney'
import {
  buildMonthGrid,
  formatMonthHeading,
  monthGridRange,
  shiftMonth,
  todayYearMonth,
  upcomingRange,
} from '../lib/calendarMonth'
import { PlannedEventFormFields } from '@/components/planned-events/PlannedEventFormFields'
import {
  buildInput,
  emptyForm,
  forOccurrence,
  type FormState,
} from '@/components/planned-events/plannedEventForm'
import {
  CALENDAR_EVENT_BG_CLASS,
  CALENDAR_EVENT_DOT_CLASS,
  type Account,
  type CalendarEvent,
  type CalendarEventsResponse,
  type PlannedEvent,
  type PlannedEventPatch,
  type PlannedEventType,
} from '../types/api'

type ViewMode = 'month' | 'list'

/**
 * Types that count as money flowing IN. Used for the 14-day summary
 * direction tally. Settlements net to zero across households so we don't
 * count them; transfers are intra-system; debt_payment + savings are
 * outflows from cash perspective.
 */
const INFLOW_TYPES = new Set<PlannedEventType>(['income'])
const OUTFLOW_TYPES = new Set<PlannedEventType>(['expense', 'debt_payment', 'savings'])

/** Map a CalendarEvent → +/-/0 signed amount for the summary cards. */
function signedAmount(event: CalendarEvent): number {
  const n = Number(event.amount)
  if (!Number.isFinite(n)) return 0
  if (INFLOW_TYPES.has(event.type)) return n
  if (OUTFLOW_TYPES.has(event.type)) return -n
  return 0
}

type CurrencyFlow = { currency: string; inflow: number; outflow: number }

type UpcomingSummary = {
  /** Events still planned in the window, whatever their type. */
  count: number
  /** Expected money in and out, per currency; amounts are never added across currencies. */
  flows: CurrencyFlow[]
}

const DEFAULT_CURRENCY = 'CAD'

/**
 * What is still ahead. Only `planned` events count, as in the forecast: a paid
 * one has already moved the money, and a skipped, ignored or cancelled one
 * never will.
 */
function summarizeUpcoming(events: CalendarEvent[]): UpcomingSummary {
  const planned = events.filter((ev) => ev.status === 'planned')
  const byCurrency = new Map<string, CurrencyFlow>()
  for (const ev of planned) {
    const signed = signedAmount(ev)
    if (signed === 0) continue
    const flow = byCurrency.get(ev.currency) ?? { currency: ev.currency, inflow: 0, outflow: 0 }
    if (signed > 0) flow.inflow += signed
    else flow.outflow -= signed
    byCurrency.set(ev.currency, flow)
  }
  const flows = [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency))
  return {
    count: planned.length,
    flows: flows.length > 0 ? flows : [{ currency: DEFAULT_CURRENCY, inflow: 0, outflow: 0 }],
  }
}

/**
 * Group events by their `eventDate`. Map insertion order matches the
 * upstream sort (eventDate ASC), so iteration order is stable.
 */
function groupByDate(events: CalendarEvent[]): Map<string, CalendarEvent[]> {
  const out = new Map<string, CalendarEvent[]>()
  for (const ev of events) {
    const list = out.get(ev.eventDate) ?? []
    list.push(ev)
    out.set(ev.eventDate, list)
  }
  return out
}

/**
 * Convenience PUT against /api/planned-events/:id. Mirrors the local
 * helper in PlannedEventsPage — kept inline rather than exported because
 * `lib/api.ts` does not expose a PUT helper and a one-call inline is
 * cheaper than expanding the shared surface.
 */
async function putPlannedEvent(
  id: number,
  body: PlannedEventPatch,
): Promise<PlannedEvent> {
  const base = apiBase()
  const res = await fetch(`${base}/api/planned-events/${id}`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const raw = await res.text()
    let message = res.statusText
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { error?: string }
        message = parsed.error ?? raw
      } catch {
        message = raw
      }
    }
    throw new Error(message)
  }
  return (await res.json()) as PlannedEvent
}

const TAB_ITEMS = [
  { value: 'month' as const, label: 'Month' },
  { value: 'list' as const, label: 'List' },
]

/**
 * Format a YYYY-MM-DD date string as e.g. "Tue, Jun 15".
 *
 * Parsing date-only strings via `new Date('YYYY-MM-DD')` interprets them
 * as UTC midnight, which can yesterday-shift in negative-UTC offsets.
 * Constructing via the three-arg form pins the local civil day, so the
 * label always matches what the user wrote into the date input.
 */
function formatDateLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map((p) => parseInt(p, 10))
  const date = new Date(y, m - 1, d)
  return date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
}

export function CalendarPage() {
  const { showToast } = useToast()
  const confirm = useConfirm()
  const navigate = useNavigate()

  // Default month = today's local month, view = month grid.
  const initialYM = todayYearMonth()
  const [year, setYear] = useState(initialYM.year)
  const [month, setMonth] = useState(initialYM.month)
  const [view, setView] = useState<ViewMode>('month')

  const [events, setEvents] = useState<CalendarEvent[]>([])
  const [upcoming, setUpcoming] = useState<CalendarEvent[]>([])
  const [upcomingFailed, setUpcomingFailed] = useState(false)
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [dayDialogIso, setDayDialogIso] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createDate, setCreateDate] = useState<string | null>(null)
  const [createForm, setCreateForm] = useState<FormState>(emptyForm())
  const [createSaving, setCreateSaving] = useState(false)

  const [editing, setEditing] = useState<CalendarEvent | null>(null)
  const [editForm, setEditForm] = useState<FormState>(emptyForm())
  const [editSaving, setEditSaving] = useState(false)

  const monthRange = useMemo(() => monthGridRange(year, month), [year, month])
  const upcoming14 = useMemo(() => upcomingRange(), [])

  const loadEvents = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({
        from: monthRange.from,
        to: monthRange.to,
      })
      const resp = await getJson<CalendarEventsResponse>(
        `/api/calendar/events?${params}`,
      )
      setEvents(resp.events)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load calendar')
      setEvents([])
    } finally {
      setLoading(false)
    }
  }, [monthRange.from, monthRange.to])

  const loadUpcoming = useCallback(async () => {
    setUpcomingFailed(false)
    try {
      const params = new URLSearchParams({
        from: upcoming14.from,
        to: upcoming14.to,
      })
      const resp = await getJson<CalendarEventsResponse>(
        `/api/calendar/events?${params}`,
      )
      setUpcoming(resp.events)
    } catch {
      // Don't let a failure read as "Nothing planned" / $0 — flag it.
      setUpcomingFailed(true)
    }
  }, [upcoming14.from, upcoming14.to])

  useEffect(() => {
    void loadEvents()
  }, [loadEvents])

  useEffect(() => {
    void loadUpcoming()
  }, [loadUpcoming])

  useEffect(() => {
    void getJson<Account[]>('/api/accounts')
      .then((rows) => setAccounts(rows))
      .catch(() => setAccounts([]))
  }, [])

  const grid = useMemo(() => buildMonthGrid(year, month), [year, month])
  const eventsByDate = useMemo(() => groupByDate(events), [events])

  // Selected day's events for the day-detail dialog.
  const dayEvents = useMemo(() => {
    if (!dayDialogIso) return []
    return eventsByDate.get(dayDialogIso) ?? []
  }, [dayDialogIso, eventsByDate])

  /** Open create dialog seeded with the given (or today's) date. */
  function openCreate(dateIso?: string) {
    setCreateDate(dateIso ?? null)
    setCreateForm({
      ...emptyForm(),
      expectedDate: dateIso ?? '',
    })
    setCreateOpen(true)
  }

  function closeCreate() {
    setCreateOpen(false)
    setCreateDate(null)
    setCreateSaving(false)
  }

  async function saveCreate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const input = buildInput(createForm)
    if (!input) {
      showToast({
        title: 'Could not create event',
        description:
          'Fill in name, a non-negative amount, a 3-letter currency, and a YYYY-MM-DD date.',
        variant: 'destructive',
      })
      return
    }
    setCreateSaving(true)
    try {
      await postJson<PlannedEvent>('/api/planned-events', input)
      showToast({
        title: 'Event created',
        description: `${input.name} — ${formatMoney(input.amount, input.currency)} on ${input.expectedDate}`,
        variant: 'success',
      })
      closeCreate()
      await Promise.all([loadEvents(), loadUpcoming()])
    } catch (err) {
      showToast({
        title: 'Could not create event',
        description: err instanceof Error ? err.message : 'Server error',
        variant: 'destructive',
      })
      setCreateSaving(false)
    }
  }

  function openEdit(event: CalendarEvent) {
    setEditing(event)
    setEditForm({
      type: event.type,
      name: event.name,
      amount: String(Number(event.amount)),
      currency: event.currency,
      expectedDate: event.anchorDate,
      accountId: event.accountId == null ? '' : String(event.accountId),
      recurrenceRule: event.recurrenceRule ?? '',
      status: event.status,
      notes: event.notes ?? '',
    })
  }

  function cancelEdit() {
    setEditing(null)
    setEditForm(emptyForm())
    setEditSaving(false)
  }

  async function saveEdit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (editing == null) return
    const input = buildInput(editForm)
    if (!input) {
      showToast({
        title: 'Could not save event',
        description: 'Fill required fields with valid values.',
        variant: 'destructive',
      })
      return
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { source: _ignored, ...patch } = input
    setEditSaving(true)
    try {
      await putPlannedEvent(editing.id, forOccurrence(patch, editing, editing.eventDate))
      showToast({ title: 'Event updated', variant: 'success' })
      cancelEdit()
      setDayDialogIso(null)
      await Promise.all([loadEvents(), loadUpcoming()])
    } catch (err) {
      showToast({
        title: 'Could not save event',
        description: err instanceof Error ? err.message : 'Server error',
        variant: 'destructive',
      })
      setEditSaving(false)
    }
  }

  async function deleteEvent(event: CalendarEvent) {
    const ok = await confirm({
      title: 'Delete this event?',
      description: `${event.name} on ${event.eventDate}${
        event.recurrenceRule
          ? ' — this is a recurring rule; the entire series will be removed.'
          : '.'
      }`,
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    try {
      await deleteReq(`/api/planned-events/${event.id}`)
      showToast({ title: 'Event removed', variant: 'success' })
      setDayDialogIso(null)
      cancelEdit()
      await Promise.all([loadEvents(), loadUpcoming()])
    } catch (err) {
      showToast({
        title: 'Could not delete event',
        description: err instanceof Error ? err.message : 'Server error',
        variant: 'destructive',
      })
    }
  }

  function goPrev() {
    const next = shiftMonth(year, month, -1)
    setYear(next.year)
    setMonth(next.month)
  }
  function goNext() {
    const next = shiftMonth(year, month, 1)
    setYear(next.year)
    setMonth(next.month)
  }
  function goToday() {
    const ym = todayYearMonth()
    setYear(ym.year)
    setMonth(ym.month)
  }

  const summary = useMemo(() => summarizeUpcoming(upcoming), [upcoming])

  const dialogTitleDate = dayDialogIso
    ? formatDateLabel(dayDialogIso)
    : ''

  return (
    <>
      <PageHeader
        title="Financial calendar"
        description="Upcoming income, expenses, transfers, and goal contributions. All events come from your planned events list."
      />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Tabs items={TAB_ITEMS} value={view} onValueChange={(v) => setView(v as ViewMode)} />
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={goPrev} aria-label="Previous month">
            <Icon name="chevron-left" aria-hidden="true" />
          </Button>
          <span className="font-medium min-w-32 text-center">
            {formatMonthHeading(year, month)}
          </span>
          <Button variant="outline" size="sm" onClick={goNext} aria-label="Next month">
            <Icon name="chevron-right" aria-hidden="true" />
          </Button>
          <Button variant="outline" size="sm" onClick={goToday}>
            Today
          </Button>
          <Button size="sm" onClick={() => openCreate()}>
            <Icon name="plus" aria-hidden="true" /> New event
          </Button>
          <Link
            to="/planned"
            className="text-sm underline ml-2"
          >
            Manage events
          </Link>
        </div>
      </div>

      <UpcomingSummaryCard
        summary={summary}
        failed={upcomingFailed}
        onRetry={() => void loadUpcoming()}
      />

      {error ? (
        <div className="mb-3">
          <LoadErrorAlert title="Failed to load calendar" onRetry={() => void loadEvents()}>
            {error}
          </LoadErrorAlert>
        </div>
      ) : null}

      {view === 'month' ? (
        <MonthGridView
          grid={grid}
          eventsByDate={eventsByDate}
          loading={loading}
          month={month}
          onDayClick={(iso) => setDayDialogIso(iso)}
        />
      ) : (
        <ListView
          events={events}
          loading={loading}
          onEditClick={(ev) => {
            setDayDialogIso(null)
            openEdit(ev)
          }}
          onDeleteClick={(ev) => void deleteEvent(ev)}
        />
      )}

      {/* Day-detail dialog: lists events for the clicked day, with
          Edit/Delete affordances per row. */}
      {dayDialogIso ? (
        <Dialog
          open
          onClose={() => setDayDialogIso(null)}
          title={<>{dialogTitleDate}</>}
          footer={
            <>
              <Button
                variant="outline"
                onClick={() => setDayDialogIso(null)}
              >
                Close
              </Button>
              <Button
                onClick={() => {
                  const iso = dayDialogIso
                  setDayDialogIso(null)
                  openCreate(iso ?? undefined)
                }}
              >
                <Icon name="plus" aria-hidden="true" /> Add event on this day
              </Button>
            </>
          }
        >
          {dayEvents.length === 0 ? (
              <EmptyState
                title="No events on this day."
                description="Add one below."
              />
            ) : (
              <ul className="flex flex-col gap-2">
                {dayEvents.map((ev) => (
                  <li
                    key={`${ev.id}-${ev.eventDate}`}
                    className="mb-3 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-block h-3 w-3 rounded-full ${CALENDAR_EVENT_DOT_CLASS[ev.type]}`}
                        aria-hidden="true"
                      />
                      <div>
                        <div className="font-medium">{ev.name}</div>
                        <div className="text-xs leading-6 text-muted-foreground">
                          {ev.kindLabel} ·{' '}
                          {formatMoney(Number(ev.amount), ev.currency)}
                          {ev.recurrenceRule ? ' · recurring' : ''}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge className={CALENDAR_EVENT_BG_CLASS[ev.type]}>
                        {ev.recurrenceRule ? (
                          <Icon
                            name="repeat"
                            aria-hidden="true"
                            className="mr-1 inline-block h-3 w-3"
                          />
                        ) : (
                          <Icon
                            name="calendar-plus"
                            aria-hidden="true"
                            className="mr-1 inline-block h-3 w-3"
                          />
                        )}
                        {ev.kindLabel}
                      </Badge>
                      <Link
                        to={ev.recurrenceRule ? '/recurring' : '/planned'}
                        className="text-xs underline text-muted-foreground"
                        onClick={() => setDayDialogIso(null)}
                      >
                        View source
                      </Link>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setDayDialogIso(null)
                          openEdit(ev)
                        }}
                      >
                        <Icon name="pencil" aria-hidden="true" /> Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => void deleteEvent(ev)}
                      >
                        <Icon name="trash" aria-hidden="true" /> Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
        </Dialog>
      ) : null}

      {/* Create dialog */}
      {createOpen ? (
        <Dialog
          open
          onClose={closeCreate}
          title={
            <>
              {createDate
                ? `New event on ${formatDateLabel(createDate)}`
                : 'New planned event'}
            </>
          }
        >
          <form onSubmit={saveCreate}>
            <PlannedEventFormFields
              form={createForm}
              setForm={setCreateForm}
              accountOptions={accounts.filter((a) => a.closedAt == null)}
              idPrefix="calendar-create"
              showStatus={false}
            />
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeCreate} disabled={createSaving}>
                Cancel
              </Button>
              <Button type="submit" disabled={createSaving}>
                <Icon name="plus" aria-hidden="true" />
                {createSaving ? 'Saving...' : 'Save event'}
              </Button>
            </div>
          </form>
        </Dialog>
      ) : null}

      {/* Edit dialog */}
      {editing != null ? (
        <Dialog
          open
          onClose={cancelEdit}
          title={<>Edit planned event</>}
        >
          <form onSubmit={saveEdit}>
            <PlannedEventFormFields
              form={editForm}
              setForm={setEditForm}
              accountOptions={accounts.filter((a) => a.closedAt == null)}
              idPrefix={`calendar-edit-${editing.id}`}
              showStatus
            />
            <p className="mt-3 text-xs leading-6 text-muted-foreground">
              Need to link this event to a transaction?{' '}
              <Button
                type="button"
                variant="link"
                className="underline"
                onClick={() => {
                  cancelEdit()
                  navigate('/planned')
                }}
              >
                Open the full editor
              </Button>
              .
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={cancelEdit} disabled={editSaving}>
                Cancel
              </Button>
              <Button type="submit" disabled={editSaving}>
                {editSaving ? 'Saving...' : 'Save changes'}
              </Button>
            </div>
          </form>
        </Dialog>
      ) : null}

      {confirm.dialog}
    </>
  )
}

// ---- Subviews -------------------------------------------------------------

const UPCOMING_TITLE = (
  <span className="flex items-center gap-2">
    <Icon name="calendar" aria-hidden="true" className="h-5 w-5" />
    Next 14 days
  </span>
)

function UpcomingSummaryCard({
  summary,
  failed,
  onRetry,
}: {
  summary: UpcomingSummary
  failed: boolean
  onRetry: () => void
}) {
  if (failed) {
    return (
      <Card className="mb-4">
        <SectionHeader title={UPCOMING_TITLE} />
        <LoadErrorAlert title="Couldn't load the next 14 days" onRetry={onRetry} />
      </Card>
    )
  }
  return (
    <Card className="mb-4">
      <SectionHeader
        title={UPCOMING_TITLE}
        description={
          summary.count === 0
            ? 'Nothing planned in the next two weeks.'
            : `${summary.count} event${summary.count === 1 ? '' : 's'} ahead.`
        }
      />
      {/* Grid+StatCard: deliberate standardization — replaces custom Stat divs
          with the shared primitive so all summary stats across the app are
          uniform. MinItemWidth=120 keeps the 3-up layout on wider viewports
          while collapsing gracefully on narrow screens. One row per currency. */}
      {summary.flows.map(({ currency, inflow, outflow }) => {
        const net = inflow - outflow
        return (
          <Grid key={currency} minItemWidth={120} gap="sm" className="[&+&]:mt-2">
            <StatCard
              label={`Expected in (${currency})`}
              value={<span className="text-positive">{formatMoney(inflow, currency)}</span>}
            />
            <StatCard
              label={`Expected out (${currency})`}
              value={<span className="text-negative">{formatMoney(outflow, currency)}</span>}
            />
            <StatCard
              label={`Net (${currency})`}
              value={
                <span className={net >= 0 ? 'text-positive' : 'text-negative'}>
                  {formatMoney(net, currency)}
                </span>
              }
            />
          </Grid>
        )
      })}
    </Card>
  )
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

type MonthGridViewProps = {
  grid: ReturnType<typeof buildMonthGrid>
  eventsByDate: Map<string, CalendarEvent[]>
  loading: boolean
  month: number
  onDayClick: (iso: string) => void
}

function MonthGridView({ grid, eventsByDate, loading, month, onDayClick }: MonthGridViewProps) {
  const navigate = useNavigate()
  return (
    <Card className="mb-4">
      <div
        role="grid"
        aria-label="Month calendar"
        className="grid grid-cols-7 gap-px bg-border"
      >
        {WEEKDAYS.map((d) => (
          <div
            key={d}
            role="columnheader"
            className="text-xs leading-6 text-muted-foreground bg-card text-center font-semibold p-[0.4rem]"
          >
            {d}
          </div>
        ))}
        {grid.map((cell) => {
          const events = eventsByDate.get(cell.iso) ?? []
          const visible = events.slice(0, 3)
          const hidden = events.length - visible.length
          return (
            <Button
              key={cell.iso}
              type="button"
              variant="ghost"
              role="gridcell"
              onClick={() => onDayClick(cell.iso)}
              aria-label={`${cell.iso}, ${events.length} event${events.length === 1 ? '' : 's'}`}
              data-in-month={cell.inMonth}
              data-today={cell.isToday}
              className={`bg-card min-h-[5.5rem] p-[0.4rem] text-left border-0 cursor-pointer flex flex-col gap-1 -outline-offset-2 ${cell.inMonth ? 'opacity-100' : 'opacity-45'} ${cell.isToday ? 'outline outline-2 outline-primary' : 'outline-none'}`}
            >
              <span className="text-xs font-medium">{cell.day}</span>
              {visible.map((ev, i) => (
                <span
                  key={`${ev.id}-${i}`}
                  role="link"
                  tabIndex={0}
                  className={`text-xs truncate rounded px-1 cursor-pointer hover:opacity-80 ${CALENDAR_EVENT_BG_CLASS[ev.type]}`}
                  title={ev.recurrenceRule ? 'Recurring charge' : 'Planned event'}
                  onClick={(e) => { e.stopPropagation(); navigate(ev.recurrenceRule ? '/recurring' : '/planned') }}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); navigate(ev.recurrenceRule ? '/recurring' : '/planned') } }}
                >
                  {ev.recurrenceRule ? (
                    <Icon name="repeat" aria-hidden="true" className="mr-0.5 inline-block h-2.5 w-2.5" />
                  ) : (
                    <Icon name="calendar-plus" aria-hidden="true" className="mr-0.5 inline-block h-2.5 w-2.5" />
                  )}
                  {ev.name}
                </span>
              ))}
              {hidden > 0 ? (
                <span className="text-xs leading-6 text-muted-foreground">+{hidden} more</span>
              ) : null}
            </Button>
          )
        })}
      </div>
      {loading ? (
        <p className="mt-2 text-sm leading-6 text-muted-foreground">Loading…</p>
      ) : null}
      {/* `month` prop is consumed via grid construction upstream; we accept
          it here so the parent can re-render the grid when it changes. */}
      <span hidden>{month}</span>
    </Card>
  )
}

type ListViewProps = {
  events: CalendarEvent[]
  loading: boolean
  onEditClick: (ev: CalendarEvent) => void
  onDeleteClick: (ev: CalendarEvent) => void
}

function ListView({ events, loading, onEditClick, onDeleteClick }: ListViewProps) {
  const grouped = useMemo(() => groupByDate(events), [events])
  const entries = Array.from(grouped.entries())
  return (
    <Card className="mb-4">
      {loading ? <p className="text-sm leading-6 text-muted-foreground">Loading…</p> : null}
      {entries.length === 0 && !loading ? (
        <EmptyState
          title="No events in this window."
          description="Try a different month or add a planned event."
        />
      ) : null}
      {entries.map(([iso, evs]) => (
        <section
          key={iso}
          className="border-b border-border pb-3 mb-3"
        >
          <h3 className="text-sm font-semibold mb-[0.4rem]">
            {formatDateLabel(iso)}
          </h3>
          <ul className="flex flex-col gap-2">
            {evs.map((ev) => (
              <li
                key={`${ev.id}-${ev.eventDate}`}
                className="mb-3 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-block h-3 w-3 rounded-full ${CALENDAR_EVENT_DOT_CLASS[ev.type]}`}
                    aria-hidden="true"
                  />
                  <div>
                    <div className="font-medium">{ev.name}</div>
                    <div className="text-xs leading-6 text-muted-foreground">
                      {ev.kindLabel} ·{' '}
                      {formatMoney(Number(ev.amount), ev.currency)}
                      {ev.recurrenceRule ? ' · recurring' : ''}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Badge className={CALENDAR_EVENT_BG_CLASS[ev.type]}>
                    {ev.recurrenceRule ? (
                      <Icon
                        name="repeat"
                        aria-hidden="true"
                        className="mr-1 inline-block h-3 w-3"
                      />
                    ) : (
                      <Icon
                        name="calendar-plus"
                        aria-hidden="true"
                        className="mr-1 inline-block h-3 w-3"
                      />
                    )}
                    {ev.kindLabel}
                  </Badge>
                  <Link
                    to={ev.recurrenceRule ? '/recurring' : '/planned'}
                    className="text-xs underline text-muted-foreground"
                  >
                    View source
                  </Link>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onEditClick(ev)}
                  >
                    <Icon name="pencil" aria-hidden="true" /> Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => onDeleteClick(ev)}
                  >
                    <Icon name="trash" aria-hidden="true" /> Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </Card>
  )
}
