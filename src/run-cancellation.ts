import { trace } from "./debug.js"
import { dropLostRequest } from "./lost-request.js"
import { buildCancelAction } from "./protocol/request.js"
import { recordWithdrawal, resumeEmittedStep } from "./protocol/turn-provenance.js"
import { forgetRetryBudget } from "./retry-budget.js"
import { sessionManager, type CursorSession, type PendingExec } from "./session.js"
import { dropHeldExec } from "./step-order.js"
import { writeStreamMessage } from "./stream-write.js"
import { ASK_QUESTION_RESULT_FIELD } from "./protocol/ask-question.js"
import { CREATE_PLAN_RESULT_FIELD } from "./protocol/create-plan.js"
import { SWITCH_MODE_RESULT_FIELD } from "./protocol/switch-mode.js"

export function isOwedCursorExec(pending: PendingExec): boolean {
  return !pending.bridged && !pending.answered
    && pending.resultField !== ASK_QUESTION_RESULT_FIELD
    && pending.resultField !== SWITCH_MODE_RESULT_FIELD
    && pending.resultField !== CREATE_PLAN_RESULT_FIELD
}

export function abortsPendingExec(session: CursorSession, control: Record<string, unknown>): boolean {
  const id = (control.abort as { id?: number } | undefined)?.id
  if (typeof id === "number" && session.childWaits?.has(id)) return true
  const pending = typeof id === "number" ? session.pending.get(id) : undefined
  return !!pending && isOwedCursorExec(pending) && pending.state === "pending" && !pending.aborted
}

/** A withdrawal is never evidence of completion. Keep its host identity even
 * after the exec, the held stream and its routing table have gone away. */
export function withdrawExec(session: CursorSession, control: Record<string, unknown>, where: string): boolean {
  const id = (control.abort as { id?: number } | undefined)?.id
  if (typeof id !== "number") return false
  const abortWait = session.childWaits?.get(id)
  if (abortWait) {
    abortWait()
    return false
  }
  const state = session.replaySafety ??= {}
  if (dropHeldExec(session.stepOrder, id)) {
    state.historyRebaseUnsafe = true
    sessionManager.resolve(session.sessionId, id)
    return false
  }
  const pending = session.pending.get(id)
  if (!pending || !isOwedCursorExec(pending) || !sessionManager.markExecAborted(session, id)) return false
  state.historyRebaseUnsafe = true
  if (session.openCodeSessionId) {
    recordWithdrawal(session.openCodeSessionId, session.conversationId,
      pending.hostCallId ?? `cursor_${session.sessionId}_${id}`)
  }
  trace(`exec control: Cursor aborted execId=${id} (${where}) sessionId=${session.sessionId}`)
  return true
}

export const HOST_INTERRUPT_GRACE_MS = 3_000
export const cancelsInFlight = new Map<CursorSession, Promise<void>>()

type StopHooks = {
  discardQueuedShellNotes: (id: string) => void
  keepUndeliveredHostNotes: (session: CursorSession) => void
  persist: (session: CursorSession, where: string) => Promise<void>
  drain: (session: CursorSession, options: { timeoutMs: number; cancelled: true }) => Promise<string>
}

export async function waitUntilNotPumping(session: CursorSession, opts: { timeoutMs: number }): Promise<boolean> {
  if (!sessionManager.isActivelyPumping(session)) return true
  const deadlineAt = Date.now() + Math.max(1, opts.timeoutMs)
  while (Date.now() < deadlineAt) {
    if (session.closed) return false
    if (!sessionManager.isActivelyPumping(session)) return true
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 25)
      timer.unref?.()
    })
  }
  return !sessionManager.isActivelyPumping(session)
}

/** One cancellation owns the serialized write and the subsequent drain. Never
 * acquire the iterator while a pump is still reading it. */
export function stopRun(session: CursorSession, reason: string, hooks: StopHooks, graceMs = HOST_INTERRUPT_GRACE_MS): Promise<void> {
  if (session.closed || session.hostInterrupted) return cancelsInFlight.get(session) ?? Promise.resolve()
  const cancel = cancelRun(session, reason, hooks, graceMs).catch(error => {
    trace(`host interrupt: cancel failed sessionId=${session.sessionId} err=${(error as Error).message}`)
  })
  cancelsInFlight.set(session, cancel)
  void cancel.finally(() => cancelsInFlight.delete(session))
  return cancel
}

async function cancelRun(session: CursorSession, reason: string, hooks: StopHooks, graceMs: number): Promise<void> {
  session.hostInterrupted = reason
  for (const abort of session.childWaits?.values() ?? []) abort()
  if (session.openCodeSessionId) hooks.discardQueuedShellNotes(session.openCodeSessionId)
  forgetRetryBudget(session.openCodeSessionId)
  dropLostRequest(session.openCodeSessionId)
  if (session.openCodeSessionId && sessionManager.isActivelyPumping(session)) {
    resumeEmittedStep(session.openCodeSessionId, session.conversationId)
  }
  const dropped = sessionManager.abandonPending(session)
  session.heartbeatCancel?.()
  trace(`host interrupt: cancelling Run sessionId=${session.sessionId} reason=${reason} droppedPending=${dropped}`)
  const startedAt = Date.now()
  const remainingMs = () => Math.max(1, graceMs - (Date.now() - startedAt))
  const write = writeStreamMessage(session.stream, buildCancelAction("user_cancelled"), "cancel action")
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<string>(resolve => {
    timer = setTimeout(() => resolve("write-timeout"), remainingMs())
    timer.unref?.()
  })
  let outcome = "write-failed"
  try {
    try {
      outcome = await Promise.race([write.then(() => "written"), timeout])
    } finally {
      clearTimeout(timer)
    }
    if (outcome === "written") {
      if (await waitUntilNotPumping(session, { timeoutMs: remainingMs() })) {
        sessionManager.abandonPending(session)
        outcome = await hooks.drain(session, { timeoutMs: remainingMs(), cancelled: true })
      } else outcome = "still-pumping"
    }
  } finally {
    trace(`host interrupt: Run sessionId=${session.sessionId} outcome=${outcome} afterMs=${Date.now() - startedAt}`)
    const saved = outcome === "turn-ended" || outcome === "cancelled"
    if (!saved) hooks.keepUndeliveredHostNotes(session)
    sessionManager.close(session, "host-interrupted")
    if (!saved) await hooks.persist(session, "host interrupt")
  }
}
