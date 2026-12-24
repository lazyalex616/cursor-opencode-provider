import { announcedCallsClaimed, historyCoverage } from "./replay-safety.js"
import type { CursorSession, PendingExec } from "./session.js"

/** A completed host result is usable only if this prompt accounts for every
 * effect of the failed Run. A checkpoint has a separate admission rule. */
export function historyRecovery(input: {
  failed: CursorSession
  owner: CursorSession | undefined
  hasTail: boolean
  completed: ReadonlySet<string>
  includesInjections: () => boolean
}) {
  const { failed, completed } = input
  const coverage = historyCoverage(failed.replaySafety, completed)
  const reason = failed !== input.owner ? "different-run"
    : !input.hasTail ? "no-tool-result-tail"
    : failed.hostInterrupted ? "host-interrupted"
    : !failed.checkpointRevokedByHostResult ? "checkpoint-not-revoked-by-result"
    : failed.pending.size > 0 ? "pending-execs"
    : failed.replaySafety?.historyRebaseUnsafe || !input.includesInjections() ? "opaque-activity"
    : !announcedCallsClaimed(failed.replaySafety) ? "unaccounted-display-calls"
    : !coverage.hostExecs ? "no-host-execs"
    : !coverage.complete ? "missing-host-results"
    : "completed-tool-results"
  return { reason, coverage, allowed: reason === "completed-tool-results" }
}

/** Called only after deliverClaim has settled the final serialized write. */
export function confirmExecDelivery(session: CursorSession, pending: PendingExec, result: {
  sessionId: string; execId: number; toolName: string; error?: string; refusal?: unknown; interrupted?: boolean
}, afterDelivery: number): void {
  if (session.sessionId !== result.sessionId || session.closed || session.hostInterrupted || session.replaySafety?.historyRebaseUnsafe
    || pending.bridged || pending.answered || pending.aborted || pending.state !== "delivered"
    || pending.toolName !== result.toolName
    || result.error !== undefined || result.refusal || result.interrupted) return
  const matching = session.replaySafety?.execs?.filter(exec => exec.sessionId === session.sessionId && exec.id === result.execId)
  if (matching?.length !== 1) return
  const exec = matching[0]!
  if (exec.answer) return
  if (result.toolName === "grep" || result.toolName === "glob" || exec.searchField) {
    if (!exec.searchField || exec.searchField !== pending.resultField) return
  }
  exec.resultAfterFrame = afterDelivery
}
