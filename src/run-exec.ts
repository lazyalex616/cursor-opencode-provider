import type { CursorSession, Frame } from "./session.js"
import { sessionManager } from "./session.js"
import { traceRequestContextPaths } from "./debug.js"
import { buildGitDiffUnavailableMessages } from "./protocol/git-diff.js"
import { CREATE_PLAN_NOT_APPROVED_REASON } from "./protocol/create-plan.js"
import {
  binaryWritePayload, buildExecStreamClose, buildListMcpResourcesFallback, buildMcpStateResult, buildReadMcpResourceFallback,
  buildRequestContextResult, type ParsedExecRequest,
} from "./protocol/tools.js"
import { createStepOrder, holdExec, isFileChangeCall, isFileChangeExec, orderExec, runExec } from "./step-order.js"
import { writeStreamMessage } from "./stream-write.js"
import { encodeMessage } from "./protocol/messages.js"

type Request = Record<string, unknown>
type Control = { operation: string; frames: Uint8Array[] }

/** A Run can wait on its own background tasks only. Return a bounded status
 * update so a long timeout cannot monopolize the sole reader for KV/abort. */
async function childStatus(session: CursorSession, args: Request): Promise<Request> {
  const agent_id = args.agent_id
  const parent = session.openCodeSessionId
  const reader = session.readChildTask
  const unavailable = { error: { error: "Unable to confirm the background task result. Do not launch it again." } }
  if (typeof agent_id !== "string" || !agent_id || agent_id.length > 256 || !parent || !reader ||
    !session.allowTools || session.planReviewDeclined || session.sessionPermissionsUnavailable) return unavailable
  const missing = { not_found: { agent_id } }
  let expired = false
  const receipts = session.childTaskIds
  const revoked = () => expired || session.closed || session.hostInterrupted || !session.allowTools
    || session.planReviewDeclined || session.sessionPermissionsUnavailable
    || session.openCodeSessionId !== parent || session.childTaskIds !== receipts || !receipts?.has(agent_id)
    || (session.permittedToolNames && !session.permittedToolNames.has("subagent"))
  const deadline = Date.now() + Math.min(1000, Math.max(0, Number(args.timeout_ms) || 0))
  const wait = async () => {
    for (;;) {
      if (revoked()) return missing
      const result = await reader(parent, agent_id)
      if (revoked()) return missing
      if (result.state === "complete") {
        return { complete: { agent_id, final_message: result.text, tool_call_count: result.calls } }
      }
      if (result.state === "missing") return missing
      if (result.state === "failed") return unavailable
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { still_running: { agent_id } }
      await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)))
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([wait(), new Promise<typeof unavailable>(resolve => {
      timer = setTimeout(() => resolve(unavailable), 1500)
    })])
  } catch { return unavailable }
  finally { expired = true; clearTimeout(timer) }
}

/** Control requests have their own response channel and never create a host
 * row. #10 returns the original context; #36 uses this call's live catalog. */
function controlReply(session: CursorSession, request: Request, id: number, tools: Request[]): Control | undefined {
  if (request.request_context_args) {
    traceRequestContextPaths(`exec request_context reply id=${id}`, session.requestContext)
    return { operation: "request-context", frames: [buildRequestContextResult(id, session.requestContext)] }
  }
  if (request.mcp_state_exec_args) {
    return { operation: "MCP-state", frames: [buildMcpStateResult(id, request.mcp_state_exec_args as Request, tools)] }
  }
  if (request.list_mcp_resources_exec_args) {
    return { operation: "list_mcp_resources", frames: [buildListMcpResourcesFallback(id)] }
  }
  if (request.read_mcp_resource_exec_args) {
    const { server, uri } = request.read_mcp_resource_exec_args as Request
    return { operation: "read_mcp_resource", frames: [buildReadMcpResourceFallback(id,
      typeof server === "string" ? server : "", typeof uri === "string" ? uri : "")] }
  }
  if (request.git_diff_request) {
    return { operation: "git_diff", frames: buildGitDiffUnavailableMessages(id,
      session.planReviewDeclined ? CREATE_PLAN_NOT_APPROVED_REASON : undefined) }
  }
}

export async function answerControl(session: CursorSession, request: Request, id: number, tools: Request[],
  failed: (error: unknown, operation: string) => never, canReadChild = false): Promise<boolean> {
  const reply = request.subagent_await_args ? {
    operation: "subagent-await",
    frames: [
      encodeMessage("AgentClientMessage", { exec_client_message: {
        id, subagent_await_result: canReadChild ? await childStatus(session, request.subagent_await_args as Request)
          : { error: { error: "Task access is no longer available. Do not launch it again." } },
      } }),
      buildExecStreamClose(id),
    ],
  } : controlReply(session, request, id, tools)
  if (!reply) return false
  try {
    for (const frame of reply.frames) await writeStreamMessage(session.stream, frame, `${reply.operation} reply id=${id}`)
    return true
  } catch (error) { return failed(error, reply.operation) }
}

/** Preserve wire order around file changes. Binary image copies deliberately
 * bypass ordering because Cursor may already have finished their turn. */
export function admitExec(session: CursorSession, frame: Frame, request: ParsedExecRequest,
  callId: string, released: boolean): "run" | "hold" | "cancel" {
  if (!session.allowTools || binaryWritePayload(request)) return "run"
  const order = session.stepOrder ??= createStepOrder()
  const decision = released ? "run" : orderExec(order, callId, isFileChangeExec(request.resultField, request.toolName))
  if (decision === "hold") {
    sessionManager.registerPending(request.id, session, request.resultField, request.toolName, false, request.resultMetadata)
    holdExec(order, { callId, execId: request.id, frame, request, pending: session.pending.get(request.id) })
  } else if (decision === "run") {
    runExec(order, callId, request.id, isFileChangeCall(order, callId) && request.resultField === "read_result")
  }
  return decision
}
