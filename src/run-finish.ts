import type {
  LanguageModelV3FinishReason, LanguageModelV3StreamPart as V3Part, LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { CursorSession } from "./session.js"
import { trace } from "./debug.js"
import { finishEmittedStep, resumeEmittedStep } from "./protocol/turn-provenance.js"
import { progressOnlyContinuationPrompt, shouldContinueProgressOnlyTurn } from "./protocol/progress-continuation.js"
import { workspaceRootFromRequestContext } from "./context/env.js"
import { CursorTransportError } from "./errors.js"
import { lastFrameArrival } from "./transport/connect.js"
import { cursorContextUsageMetadata, type CursorContextUsageSource, type CursorConversationTokenDetails } from "./protocol/token-details.js"
import {
  cursorUsageCountersFromTurnEnded, emptyLanguageModelV3Usage, formatCursorCacheDiagnostics,
  formatFinishTrace, formatTurnUsageValidation, occupancyValidationCounters, turnEndedCounter,
} from "./usage.js"
import {
  billingLedger, hostStepPrices, hostUsageCostUsd, maxOutputWithinUsd, nanoAiuForUsd, shapeStepUsage, turnEndedCostUsd,
} from "./billing.js"

/** A queued user message has priority over an optional progress nudge. Both
 * reopen from a completed turn, but only a failed nudge can finish normally. */
export async function reopenAfterTurn(session: CursorSession, input: {
  undelivered: readonly { text: string }[]
  leftToHost: number
  canNudge: boolean
  advertisedToolCount: number
  emittedHostTools: number
  assistantText: string
  continuationAttempts: number
  signal?: AbortSignal
}): Promise<{ kind: "steer" | "progress"; before: number } | undefined> {
  if (!session.reopenWithUserMessage || session.closed || session.hostInterrupted || input.signal?.aborted) return
  const kind = input.undelivered.length ? "steer" : "progress"
  if (kind === "progress" && (!input.canNudge || input.leftToHost || !shouldContinueProgressOnlyTurn({
    allowTools: session.allowTools, advertisedToolCount: input.advertisedToolCount,
    assistantText: input.assistantText, emittedHostTools: input.emittedHostTools,
    continuationAttempts: input.continuationAttempts, pendingExecs: session.pending.size,
  }))) return
  const text = kind === "steer" ? input.undelivered.map(steer => steer.text).join("\n\n")
    : progressOnlyContinuationPrompt(workspaceRootFromRequestContext(session.requestContext))
  if (session.openCodeSessionId) resumeEmittedStep(session.openCodeSessionId, session.conversationId)
  const before = lastFrameArrival()
  try {
    await session.reopenWithUserMessage(text, input.signal)
    return { kind, before }
  } catch (error) {
    if (kind === "steer") throw new CursorTransportError(
      `Grok Build did not take a message sent during this turn, and sending it again failed: ${(error as Error).message}`,
      { transient: false, replaySafe: false, cause: error },
    )
    trace(`progress-only: continuation failed, finishing original turn: ${(error as Error).message}`)
  }
}

/** One meter per host step. A released step and a priced step must commit
 * provenance on exactly the same successful host delivery boundary. */
export function stepSettlement(session: CursorSession, enqueue: (part: V3Part) => boolean,
  scheduleHeldRunSave: (session: CursorSession) => void) {
  let stepOutputChars = 0
  let stepReasoningChars = 0
  function record(part: V3Part) {
    stepOutputChars += streamedOutputChars(part)
    if (part.type === "reasoning-delta") stepReasoningChars += part.delta.length
  }
  function reset() {
    stepOutputChars = 0
    stepReasoningChars = 0
  }
  function deliver(part: Extract<V3Part, { type: "finish" }>) {
    if (!enqueue(part)) return false
    if (session.openCodeSessionId) {
      finishEmittedStep(session.openCodeSessionId, session.conversationId)
      if (part.finishReason.unified === "tool-calls") scheduleHeldRunSave(session)
    }
    return true
  }
  /** `settled` replaces the occupancy-shaped usage with Cursor's own counters (`session.generate`). */
  function finish(te: Record<string, unknown> | undefined, reason: LanguageModelV3FinishReason, unbilled = false,
    settled?: LanguageModelV3Usage) {
    const cacheDiagnostics = session.cacheDiagnostics
    if (unbilled && !te) {
      // Calls released from a hold belong to a Cursor step already booked with
      // the host step that held them. OpenCode 2 prices any reported token, so
      // this step reports none and costs nothing; its output stays for TurnEnded.
      trace(`billing: step=released pricing=${session.billing.cost ? "priced" : "unpriced"} stepUsd=0.000000 ` +
        `key=${session.billing.key}`)
      deliver({
        type: "finish",
        usage: emptyLanguageModelV3Usage(),
        finishReason: reason,
        providerMetadata: {
          copilot: { totalNanoAiu: 0 },
          cursor: { usageVersion: 3, occupancyOnly: true, releasedStep: true },
        },
      })
      return
    }
    const est = session.usageEstimate
    // OpenCode TUI/GUI replace each assistant message's tokens (they do not
    // sum occupancy) and the TUI footer requires tokens.output > 0. Cost and
    // output are added per step-finish. Emit checkpoint occupancy snapshots at
    // tool-call boundaries and once more at TurnEnded/stop, each billed through
    // `src/billing.ts`. Held-Run TurnEnded counters are cumulative across every
    // tool step, so a tool step reports its streamed output as an estimate and
    // TurnEnded reports the rest of Cursor's output_tokens. Exact request
    // counters stay under providerMetadata.cursor.*Raw.
    const tokenDetails = session.tokenDetails
    const occupancyDetails =
      tokenDetails && tokenDetails.usedTokens > 0 ? tokenDetails : undefined
    const contextSource: CursorContextUsageSource | undefined = tokenDetails
      ? tokenDetails.rawUsedTokens !== undefined
        ? "checkpoint-held-spike"
        : session.tokenDetailsFresh
        ? "checkpoint-current-run"
        : "checkpoint-previous-turn"
      : undefined
    // Bill the step (see `src/billing.ts`): a tool step is an estimate shaped
    // like one model call; the turn's last step reconciles the catalog-priced
    // aggregate counters. Either way its token total stays the occupancy snapshot.
    const billing = session.billing
    const stepOutput = te
      ? billingLedger.outstandingOutput(billing.key)
      : { output: estimateTokens(stepOutputChars), reasoning: estimateTokens(stepReasoningChars) }
    reset()
    // A tool step costs what a one-call estimate with a single output token
    // would: held Runs split into many steps already overstate cached input,
    // and pricing the estimated output on top would bill ahead of TurnEnded.
    const estimatePrices = !te && occupancyDetails
      ? hostStepPrices(billing.cost, occupancyDetails.usedTokens - 1)
      : undefined
    const targetUsd = !billing.cost || !occupancyDetails
      ? undefined
      : te
        ? billingLedger.outstanding(billing.key)
        : shapeStepUsage({
            usedTokens: occupancyDetails.usedTokens,
            prefixTokens: billing.prefixTokens,
            outputTokens: 1,
            prices: estimatePrices,
          }).costUsd
    // Estimated output that target cannot carry is left for TurnEnded to report.
    const stepOutputTokens = !occupancyDetails
      ? 0
      : Math.min(
          occupancyDetails.usedTokens,
          Math.max(1, stepOutput.output),
          estimatePrices && targetUsd !== undefined
            ? maxOutputWithinUsd(occupancyDetails.usedTokens, estimatePrices, targetUsd)
            : Number.POSITIVE_INFINITY,
        )
    const shaped = occupancyDetails && !settled
      ? shapeStepUsage({
          usedTokens: occupancyDetails.usedTokens,
          prefixTokens: billing.prefixTokens,
          outputTokens: stepOutputTokens,
          reasoningTokens: stepOutput.reasoning,
          prices: hostStepPrices(billing.cost, occupancyDetails.usedTokens - stepOutputTokens),
          ...(targetUsd !== undefined ? { targetUsd } : {}),
        })
      : undefined
    const settledPrices = settled ? hostStepPrices(billing.cost, settled.inputTokens.total ?? 0) : undefined
    const stepCostUsd = shaped?.costUsd
      ?? (settled && settledPrices ? hostUsageCostUsd(settledPrices, settled) : 0)
    const usage = settled ?? shaped?.usage ?? emptyLanguageModelV3Usage()
    const counters = te ? cursorUsageCountersFromTurnEnded(te) : undefined
    const ledger = billingLedger.totals(billing.key)
    // Metadata describes the total *if delivered*. Commit it only after the
    // consumer accepts the finish, otherwise later turns must still settle it.
    ledger.billedUsd += stepCostUsd
    const estimatedUsd = billingLedger.estimated(billing.key) + (te ? 0 : stepCostUsd)
    const billingMetadata = {
      stepUsd: stepCostUsd,
      estimate: !te,
      sessionRealUsd: ledger.realUsd,
      sessionBilledUsd: ledger.billedUsd,
      ...(estimatedUsd > 0 ? { sessionEstimatedUsd: estimatedUsd } : {}),
    }
    // OpenCode 1.x bills `totalNanoAiu`; OpenCode 2 bills the same amount from
    // the shaped tokens. TurnEnded stays a real (non-occupancyOnly) finish so
    // hosts that collapse tool-boundary occupancy keep one context snapshot.
    const copilot = { totalNanoAiu: nanoAiuForUsd(stepCostUsd) }
    const providerMetadata = te
      ? (() => {
          const metadata = cursorTurnEndedProviderMetadata(te, tokenDetails, contextSource)
          return { copilot, ...metadata, cursor: { ...metadata.cursor, billing: billingMetadata } }
        })()
      : {
          copilot,
          cursor: {
            usageVersion: 3,
            occupancyOnly: true,
            billing: billingMetadata,
            ...(occupancyDetails && contextSource
              ? { context: cursorContextUsageMetadata(occupancyDetails, contextSource) }
              : {}),
          },
        }
    const reasonLabel = typeof reason === "object" && reason && "unified" in reason
      ? String((reason as { unified?: string }).unified ?? "unknown")
      : String(reason)
    trace(formatFinishTrace({
      reason: reasonLabel,
      usage,
      turnEnded: counters,
      occupancy: occupancyDetails
        ? {
            usedTokens: occupancyDetails.usedTokens,
            priorUsedTokens: session.cacheDiagnostics?.priorTokenDetails?.usedTokens ?? 0,
          }
        : undefined,
      estimate: est,
      source: te
        ? settled ? "turn-ended-generate" : contextSource ?? "unavailable"
        : occupancyDetails ? `occupancy-${contextSource ?? "unavailable"}` : "intermediate-zero",
    }))
    // Validate the usage we actually send. Occupancy finishes (tool-call and
    // TurnEnded/stop) use prior-prefix cacheRead — never compare that against
    // aggregate TurnEnded request cache ratios (false mismatch). Raw request
    // counters stay on `finish:` and cache diagnosis only.
    if (occupancyDetails && !settled) {
      // The shaped split is the intended partition; validate totals against it.
      const cached = (usage.inputTokens.cacheRead ?? 0) + (usage.inputTokens.cacheWrite ?? 0)
      trace(formatTurnUsageValidation(
        occupancyValidationCounters(
          occupancyDetails,
          { usedTokens: cached, maxTokens: occupancyDetails.maxTokens },
          usage.outputTokens.total ?? 0,
        ),
        usage,
        occupancyDetails,
        contextSource,
        "occupancy",
      ))
    } else if (counters) {
      trace(formatTurnUsageValidation(counters, usage, settled ? undefined : tokenDetails, contextSource))
    }
    if (counters && cacheDiagnostics) {
      trace(formatCursorCacheDiagnostics(
        counters,
        tokenDetails,
        cacheDiagnostics.priorTokenDetails,
        cacheDiagnostics,
      ))
    }
    const delivered = deliver({
      type: "finish",
      usage,
      finishReason: reason,
      ...(providerMetadata ? { providerMetadata } : {}),
    } as Extract<V3Part, { type: "finish" }>)
    if (delivered && ((shaped && occupancyDetails) || settled)) {
      billingLedger.recordBilled(billing.key, stepCostUsd, te ? undefined : billing, {
        output: usage.outputTokens.total ?? 0,
        reasoning: usage.outputTokens.reasoning ?? 0,
      })
      if (occupancyDetails) billing.prefixTokens = occupancyDetails.usedTokens
    }
    const booked = billingLedger.totals(billing.key)
    const bookedOutput = billingLedger.outputTotals(billing.key)
    trace(
      `billing: step=${te ? "turn-end" : "estimate"} pricing=${billing.cost ? "priced" : "unpriced"} ` +
        `delivered=${delivered} stepUsd=${(delivered ? stepCostUsd : 0).toFixed(6)} ` +
        `sessionRealUsd=${booked.realUsd.toFixed(6)} sessionBilledUsd=${booked.billedUsd.toFixed(6)} ` +
        `sessionEstimatedUsd=${billingLedger.estimated(billing.key).toFixed(6)} ` +
        `stepOutput=${delivered && (shaped || settled) ? usage.outputTokens.total ?? 0 : 0} ` +
        `sessionRealOutput=${bookedOutput.real.output} sessionReportedOutput=${bookedOutput.reported.output} ` +
        `key=${billing.key}`,
    )
  }
  return { record, reset, finish }
}

/** Rough char→token estimate for mid-turn usage before TurnEnded arrives. */
export function estimateTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / 4)
}

/** Characters of model output in a part streamed to the host. */
function streamedOutputChars(part: V3Part): number {
  if (part.type === "text-delta" || part.type === "reasoning-delta") return part.delta.length
  if (part.type === "tool-call" && !part.providerExecuted) return part.input.length
  return 0
}

/**
 * Add the catalog-priced cost and output tokens for a finished Run to its
 * session's ledger. Called once per `TurnEnded`, including Runs no OpenCode step
 * reports (a drained prior Run, a progress-only continuation); a later turn-end
 * attempts to settle them.
 */
export function recordTurnEndedCost(session: CursorSession, turnEnded: Record<string, unknown>): void {
  const counters = cursorUsageCountersFromTurnEnded(turnEnded)
  const realUsd = turnEndedCostUsd(session.billing.cost, counters, session.tokenDetails?.usedTokens ?? 0)
  billingLedger.recordReal(session.billing.key, realUsd ?? 0, session.billing, {
    output: counters.outputTokens,
    reasoning: counters.reasoningTokens,
  })
  trace(
    `billing: turn real=${realUsd === undefined ? "unpriced" : realUsd.toFixed(6)} ` +
      `output=${counters.outputTokens} reasoning=${counters.reasoningTokens} key=${session.billing.key}`,
  )
}

/** Preserve exact request-local Cursor counters as diagnostics. */
export function cursorTurnEndedProviderMetadata(
  te: Record<string, unknown>,
  tokenDetails?: CursorConversationTokenDetails,
  contextSource?: CursorContextUsageSource,
): {
  cursor: {
    usageVersion: number
    inputTokensRaw: number
    outputTokensRaw: number
    cacheReadRaw: number
    cacheWriteRaw: number
    reasoningTokensRaw: number
    context?: ReturnType<typeof cursorContextUsageMetadata>
  }
} {
  return {
    cursor: {
      usageVersion: 3,
      inputTokensRaw: turnEndedCounter(te, "input_tokens"),
      outputTokensRaw: turnEndedCounter(te, "output_tokens"),
      cacheReadRaw: turnEndedCounter(te, "cache_read"),
      cacheWriteRaw: turnEndedCounter(te, "cache_write"),
      reasoningTokensRaw: turnEndedCounter(te, "reasoning_tokens"),
      ...(tokenDetails
        ? { context: cursorContextUsageMetadata(tokenDetails, contextSource) }
        : {}),
    },
  }
}
