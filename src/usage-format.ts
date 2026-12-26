/**
 * Compact remaining allowance by default. Optional details: one card per lane
 * (`Total 55% left` · `Resets in 5d 2h`, a bar, the pace, and on a monthly
 * window the daily share that lasts until the reset), as CodexBar's menu card
 * and terminal cards lay it out, then CodexBar's Cursor cost grid. Numbers use the runtime default locale, as
 * OpenCode formats its own counts; money uses the USD format of OpenCode's
 * Context sidebar.
 */

import { localDay, usagePace, type CursorUsageSnapshot, type UsageLane, type UsageSpend } from "./usage-limits.js"
import type { UsageState } from "./usage-cache.js"

export type UsageTone = "normal" | "muted" | "warning" | "danger"

export interface UsageLine {
  readonly text: string
  readonly tone: UsageTone
}

export interface UsageCard {
  /** `Total 55% left`. */
  readonly title: string
  /** `Resets in 5d 2h`, when the reset is known. */
  readonly reset?: string
  /** 0–100, for the bar. */
  readonly leftPercent: number
  readonly tone: UsageTone
  /** Pace, daily share and any confirmed included amounts. */
  readonly details: readonly UsageLine[]
}

/** One cell of CodexBar's cost grid: a muted label over its value. */
export interface UsageMetric {
  readonly label: string
  readonly value: string
  /** CodexBar sets amounts of money in bold. */
  readonly emphasis: boolean
}

/** Number formatters; a host without `Intl` (OpenCode Desktop's Psychoscript VM) passes its own. */
export interface UsageNumberFormat {
  readonly money: (value: number) => string
  readonly compact: (value: number) => string
  readonly percent: (value: number) => string
}

export interface UsageView {
  readonly cards: readonly UsageCard[]
  /** CodexBar's cost grid, two cells to a row: metered, today, the window's cost, tokens and requests. */
  readonly metrics: readonly UsageMetric[]
  /** Extra usage, failures, or why there is nothing to show. */
  readonly lines: readonly UsageLine[]
  /** The plan name, for the section title. */
  readonly plan?: string
  /** The collapsed sidebar title uses the footer's remaining allowance. */
  readonly summary?: string
  readonly summaryTone?: UsageTone
  readonly status?: UsageLine
}

const DAY_MS = 24 * 60 * 60 * 1000

let intlFormat: UsageNumberFormat | undefined

/** Created on first use: Desktop's bundle holds this module and must load without `Intl`. */
function intlNumberFormat(): UsageNumberFormat {
  if (!intlFormat) {
    const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
    /** CodexBar's compact counts: `615M` tokens, `1.2K` requests. */
    const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 })
    intlFormat = {
      money: (value) => money.format(value),
      compact: (value) => compact.format(value),
      percent: (value) => value.toLocaleString(undefined, { maximumFractionDigits: 2 }),
    }
  }
  return intlFormat
}

/** CodexBar's compact countdown: `5d 2h`, `3h 20m`, `45m`. */
export function formatCountdown(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/** `Resets in 5d 2h`, or `Resetting` once the time has passed. */
export function formatResetIn(at: number, now: number): string {
  return at > now ? `Resets in ${formatCountdown(at - now)}` : "Resetting"
}

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * CodexBar's daily target: what is left, spread over the calendar days until
 * the reset, today included; a reset at midnight starts the next allowance.
 */
export function dailyShare(leftPercent: number, resetsAt: number | undefined, now: number): number | undefined {
  if (resetsAt === undefined || resetsAt <= now || leftPercent < 0) return undefined
  const resetDay = startOfDay(resetsAt)
  const days = Math.round((resetDay - startOfDay(now)) / DAY_MS)
  return leftPercent / Math.max(1, days + (resetsAt > resetDay ? 1 : 0))
}

function laneLabel(lane: UsageLane, snapshot: CursorUsageSnapshot): string {
  return lane.id === "total" && lane.label === "Total" && snapshot.period === "weekly" ? "Weekly" : lane.label
}

// Use the unrounded plan allowance for both the TUI sidebar and footer.
export function allowance(percent: number, unlimited = false): UsageLine {
  if (unlimited) return { text: "∞", tone: "normal" }
  if (!Number.isFinite(percent)) return { text: "-", tone: "muted" }
  const text = percent > 0 && percent < 0.01 ? "<0.01%" : `${percent.toFixed(2)}%`
  return { text, tone: percent < 10 ? "danger" : percent < 25 ? "warning" : "normal" }
}

function paceLine(snapshot: CursorUsageSnapshot, lane: UsageLane, now: number): UsageLine | undefined {
  const pace = usagePace(lane.usedPercent, snapshot.windowStart, snapshot.resetsAt, now)
  if (!pace) return undefined
  const delta = Math.round(Math.abs(pace.deltaPercent))
  const stage = pace.stage === "onPace" || delta === 0
    ? "On pace"
    : `${delta}% in ${pace.stage === "deficit" ? "deficit" : "reserve"}`
  const outlook = pace.lastsUntilReset
    ? "Lasts until reset"
    : pace.runsOutInMs === undefined || pace.runsOutInMs <= 0
      ? "Runs out now"
      : `Runs out in ${formatCountdown(pace.runsOutInMs)}`
  return { text: `${stage} · ${outlook}`, tone: pace.lastsUntilReset ? "muted" : "warning" }
}

type LaneReading = { lane: UsageLane; leftPercent: number; line: UsageLine }

function card(
  snapshot: CursorUsageSnapshot,
  { lane, leftPercent, line }: LaneReading,
  now: number,
  format: UsageNumberFormat,
): UsageCard {
  const details: UsageLine[] = []
  const pace = paceLine(snapshot, lane, now)
  if (pace) details.push(pace)
  // CodexBar shows the daily share on monthly windows only.
  const share = snapshot.period === "monthly" ? dailyShare(leftPercent, snapshot.resetsAt, now) : undefined
  if (share !== undefined && leftPercent > 0) {
    details.push({ text: `≈ ${format.percent(share)}% / day to last until reset`, tone: "muted" })
  }
  // Included spend stops at the limit while the lane's percent can count bonus usage, hence "Included".
  const { spentUsd, limitUsd } = lane
  const ambiguousZero = lane.id === "total" && spentUsd === 0 && lane.reportedZeroSpend !== true
  if (!ambiguousZero && spentUsd !== undefined && Number.isFinite(spentUsd) && spentUsd >= 0 &&
      limitUsd !== undefined && Number.isFinite(limitUsd) && limitUsd > 0) {
    details.push({ text: `Included: ${format.money(spentUsd)} of ${format.money(limitUsd)} used`, tone: "muted" })
  }
  return {
    title: `${laneLabel(lane, snapshot)} ${line.text} left`,
    ...(snapshot.resetsAt === undefined ? {} : { reset: formatResetIn(snapshot.resetsAt, now) }),
    leftPercent,
    tone: line.tone,
    details,
  }
}

function projectAllowance(state: UsageState, now: number): { status?: UsageLine; lanes: LaneReading[]; expired: boolean } {
  const { snapshot, error } = state
  if (snapshot?.resetsAt !== undefined && snapshot.resetsAt <= now) {
    return { status: { text: "Usage period ended", tone: "warning" }, lanes: [], expired: true }
  }
  const split: LaneReading[] = [], totals: LaneReading[] = []
  let minimum: LaneReading | undefined, total: LaneReading | undefined
  const withFreshness = (line: UsageLine): UsageLine => error && line.tone === "normal" ? { ...line, tone: "warning" } : line
  for (const lane of Array.isArray(snapshot?.lanes) ? snapshot.lanes : []) {
    if (!lane || !["cursor", "thirdParty", "total"].includes(lane.id) || !Number.isFinite(lane.usedPercent)) continue
    const leftPercent = Math.min(100, Math.max(0, 100 - lane.usedPercent))
    const entry = { lane, leftPercent, line: withFreshness(allowance(leftPercent)) }
    if (lane.id === "total") {
      totals.push(entry)
      if (!total || leftPercent < total.leftPercent) total = entry
    } else {
      split.push(entry)
      if (!minimum || leftPercent < minimum.leftPercent) minimum = entry
    }
  }
  const reading = (total ?? minimum)?.line ?? (snapshot?.unlimited === true ? withFreshness(allowance(100, true)) : undefined)
  const status: UsageLine | undefined = reading
    ? { text: `剩余 ${reading.text}${error ? " (stale)" : ""}`, tone: reading.tone }
    : error ? { text: "Usage unavailable", tone: "warning" } : undefined
  return { status, lanes: [...split, ...totals], expired: false }
}

export function usageStatusLine(state: UsageState, now = Date.now()): UsageLine | undefined {
  return projectAllowance(state, now).status
}

/** CodexBar's Cursor cost KPIs; today's cost only while the snapshot is from today. */
function spendMetrics(
  spend: UsageSpend | undefined,
  now: number,
  format: UsageNumberFormat,
): UsageMetric[] {
  if (!spend) return []
  const amount = (usd: number | undefined) => usd === undefined ? "—" : format.money(usd)
  const window = `Last ${spend.days} days`
  return [
    ...(spend.meteredUsd === undefined ? [] : [{ label: "Grok Build metered", value: format.money(spend.meteredUsd), emphasis: true }]),
    { label: "Today", value: amount(spend.today.day === localDay(now) ? spend.today.costUsd : undefined), emphasis: true },
    { label: `${window} Cost`, value: amount(spend.costUsd), emphasis: true },
    { label: `${window} tokens`, value: format.compact(spend.tokens), emphasis: false },
    { label: "Requests", value: format.compact(spend.requests), emphasis: false },
  ]
}

/** The sidebar section's content, without its title. */
export function usageView(
  state: UsageState,
  now = Date.now(),
  mode: "remaining" | "details" = "remaining",
  format: UsageNumberFormat = intlNumberFormat(),
): UsageView {
  const snapshot = state.snapshot
  const { status, lanes, expired } = projectAllowance(state, now)
  const headline = status ? { status, summary: status.text, summaryTone: status.tone } : {}
  if (!snapshot) {
    if (!state.error) return { cards: [], metrics: [], lines: [{ text: "Loading usage…", tone: "muted" }] }
    const retry = state.retryAt === undefined || state.retryAt <= now ? "" : ` · retry in ${formatCountdown(state.retryAt - now)}`
    return { cards: [], metrics: [], ...headline,
      lines: [{ text: `Usage unavailable: ${state.error}${retry}`, tone: "warning" }] }
  }
  const lines: UsageLine[] = []
  if (status && (mode === "remaining" || expired || !lanes.length)) lines.push(status)
  if (!status) lines.push({ text: "No plan usage reported", tone: "muted" })
  if (snapshot.extra) {
    const limit = snapshot.extra.limitUsd === undefined ? "" : ` / ${format.money(snapshot.extra.limitUsd)}`
    const reached = snapshot.extra.limitUsd !== undefined && snapshot.extra.usedUsd >= snapshot.extra.limitUsd
    lines.push({
      text: `Extra usage${snapshot.extra.pooled ? " (team)" : ""}: ${format.money(snapshot.extra.usedUsd)}${limit}`,
      tone: reached ? "danger" : "normal",
    })
  }
  if (state.error) {
    const retry = state.retryAt === undefined || state.retryAt <= now ? "" : `; retrying in ${formatCountdown(state.retryAt - now)}`
    lines.push({ text: `Last update failed${retry}`, tone: "warning" })
  }
  // The split lanes first; the total closes the section.
  const detailed = mode === "details" && !expired
  return {
    cards: detailed ? lanes.map(lane => card(snapshot, lane, now, format)) : [],
    metrics: detailed ? spendMetrics(snapshot.spend, now, format) : [],
    lines,
    ...(detailed && snapshot.plan ? { plan: snapshot.plan.name } : {}),
    ...headline,
  }
}
