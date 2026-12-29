// Adapted from oakimov/cursor-opencode-provider #354. The fork limits reads
// to receipts delivered on this Run and returns only the child's final text.
import { toCursorProviderError } from "./errors.js"
import { encodeMessage } from "./protocol/messages.js"
import { buildExecHeartbeat } from "./protocol/request.js"
import { buildExecStreamClose } from "./protocol/tools.js"
import { sessionManager, type CursorSession } from "./session.js"
import { writeStreamMessage } from "./stream-write.js"

type Request = Record<string, unknown>
type ChildWait = { agentId: string; timeoutMs?: number; parentId?: string }
const MAX_WAITS = 16
const POLL_MS = 500
const HEARTBEAT_MS = 3_000
const LAUNCH_NOTICE = "Do not launch it again. Its result arrives automatically when it finishes."

/** #37 is a bounded wait. The CLI also uses a read-only, promptless #28
 * resume. A prompted resume is a new instruction and belongs to the host. */
export function childWaitRequest(exec: Request): ChildWait | undefined {
  const bounded = exec.subagent_await_args as Request | undefined
  if (bounded) return {
    agentId: typeof bounded.agent_id === "string" ? bounded.agent_id : "",
    timeoutMs: typeof bounded.timeout_ms === "number" ? bounded.timeout_ms : 0,
  }
  const args = exec.subagent_args as Request | undefined
  if (!args || args.readonly !== true || args.run_in_background === true ||
      (typeof args.prompt === "string" && args.prompt.trim()) ||
      typeof args.resume_agent_id !== "string" || !args.resume_agent_id) return
  return { agentId: args.resume_agent_id,
    parentId: typeof args.parent_conversation_id === "string" ? args.parent_conversation_id : undefined }
}

function answer(id: number, wait: ChildWait, result: Request): Uint8Array {
  const field = wait.timeoutMs === undefined ? "subagent_result" : "subagent_await_result"
  return encodeMessage("AgentClientMessage", { exec_client_message: { id, [field]: result } })
}

/** Duplicate execs share their first reply. Backpressure on excess requests
 * applies to the pump itself, so a full queue cannot spawn more writers. */
export function childWaitRefusal(session: CursorSession, id: number, wait: ChildWait): Uint8Array[] | undefined {
  if (session.childWaits?.has(id)) return []
  if ((session.childWaits?.size ?? 0) < MAX_WAITS) return
  return [answer(id, wait, { error: { error: `Too many concurrent subagent waits. ${LAUNCH_NOTICE}` } }), buildExecStreamClose(id)]
}

/** One independent wait per exec. Only the pump reads server frames. */
export async function awaitChildTask(session: CursorSession, id: number, wait: ChildWait, permitted: () => boolean): Promise<void> {
  const { stream, openCodeSessionId: parent, childTaskIds: receipts, readChildTask: read } = session
  const { agentId: agent_id, timeoutMs } = wait
  const startedAt = session.childTaskStarts?.get(agent_id)
  const bounded = timeoutMs !== undefined
  const waits = session.childWaits ??= new Map()
  let ended = false
  let wake: (() => void) | undefined
  const abort = () => { ended = true; wake?.() }
  waits.set(id, abort)
  const live = () => !session.closed && !session.hostInterrupted && session.stream === stream && !stream.isClosed() && waits.get(id) === abort
  const allowed = () => session.allowTools && !session.planReviewDeclined && !session.sessionPermissionsUnavailable && permitted()
    && (session.permittedToolNames?.has("subagent") ?? true)
    && (session.currentTools?.some(tool => tool.name === "subagent") ?? true)
  const owned = () => parent === session.openCodeSessionId && read === session.readChildTask && receipts === session.childTaskIds
    && session.childTaskStarts?.get(agent_id) === startedAt
    && !!receipts?.has(agent_id) && (!wait.parentId || wait.parentId === parent || wait.parentId === session.conversationId)
  const unavailable = { error: { error: `Unable to confirm the background task result. ${LAUNCH_NOTICE}` } }
  const missing = bounded ? { not_found: { agent_id } } : { error: { agent_id, error: `No such background task. ${LAUNCH_NOTICE}` } }
  const interrupted = { error: { agent_id, error: bounded ? "aborted" : "Await timed out while task is still running" } }
  // Zero requests one snapshot. Keep that lookup bounded as well, and never
  // report a running task unless the host has confirmed its parent.
  const deadline = Date.now() + (timeoutMs === 0 ? 1_500 : timeoutMs ?? Infinity)
  const expired = Symbol()
  // A long wait has one read or one delay in flight. Detach its listener on
  // every pass instead of accumulating reactions on a single abort promise.
  async function until<T>(work: () => Promise<T>): Promise<T | typeof expired | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = new Promise<typeof expired | undefined>(resolve => {
      wake = () => resolve(undefined)
      if (!bounded) return
      const arm = () => {
        const remaining = deadline - Date.now()
        if (remaining <= 0) resolve(expired)
        else timer = setTimeout(arm, Math.min(remaining, 2_147_483_647))
      }
      arm()
    })
    try { return await Promise.race([stop, work()]) }
    finally { clearTimeout(timer); wake = undefined }
  }
  const settle = async (): Promise<Request | undefined> => {
    if (!parent || !read || !agent_id || agent_id.length > 256 || !allowed()) return unavailable
    let confirmed = false
    while (live()) {
      if (ended) return interrupted
      if (!owned() || !allowed()) return missing
      const result = await until(() => read(parent, agent_id, startedAt))
      if (ended || !result) return interrupted
      if (!owned() || !allowed()) return missing
      if (result === expired) return confirmed ? { still_running: { agent_id } } : unavailable
      if (result.state === "missing") return missing
      if (result.state === "failed") return unavailable
      if (result.state === "complete") {
        const message = { agent_id, final_message: result.text, tool_call_count: result.calls }
        return bounded ? { complete: message } : { success: message }
      }
      confirmed = true
      if (timeoutMs === 0) break
      let poll: ReturnType<typeof setTimeout> | undefined
      const paused = await until(() => new Promise<void>(resolve => { poll = setTimeout(resolve, POLL_MS) }))
      clearTimeout(poll)
      if (paused === expired || Date.now() >= deadline) break
    }
    if (!live()) return
    return ended ? interrupted : { still_running: { agent_id } }
  }

  let writing = false
  let responding = false
  const heartbeat = setInterval(() => {
    if (!live()) return abort()
    if (writing || responding || ended) return
    writing = true
    void writeStreamMessage(stream, buildExecHeartbeat(id), `subagent heartbeat id=${id}`, () => live() && !ended && !responding)
      .catch(() => {}).finally(() => { writing = false })
  }, HEARTBEAT_MS)
  heartbeat.unref?.()
  try {
    const result = await settle().catch(() => unavailable)
    responding = true
    if (!result) return
    const sent = await writeStreamMessage(stream, () => {
      // The host may revoke the tool while this reply is queued behind a drain.
      const reply = result === unavailable ? result : !allowed() || !owned() ? missing : ended ? interrupted : result
      return answer(id, wait, reply)
    }, `subagent reply id=${id}`, live)
    if (sent) await writeStreamMessage(stream, buildExecStreamClose(id), `subagent close id=${id}`, live)
  } catch (error) {
    if (live()) sessionManager.close(session, "reply-write-failed", toCursorProviderError(error, {
      replaySafe: false, fallback: "Cursor subagent wait reply failed",
    }))
  } finally {
    clearInterval(heartbeat)
    if (waits.get(id) === abort) waits.delete(id)
    if (!waits.size && !session.closed && session.stream === stream) {
      session.semanticDeadlineAt = Date.now() + session.policy.semanticIdleMs
      session.resumeAfterChildWait?.()
    }
  }
}
