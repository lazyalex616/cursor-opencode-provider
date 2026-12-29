import type { CursorSession, Frame } from "./session.js"
import { sessionManager } from "./session.js"
import { traceRequestContextPaths } from "./debug.js"
import { buildGitDiffUnavailableMessages } from "./protocol/git-diff.js"
import { CREATE_PLAN_NOT_APPROVED_REASON } from "./protocol/create-plan.js"
import {
  binaryWritePayload, buildListMcpResourcesFallback, buildMcpStateResult, buildReadMcpResourceFallback,
  buildRequestContextResult, type ParsedExecRequest,
} from "./protocol/tools.js"
import { createStepOrder, holdExec, isFileChangeCall, isFileChangeExec, orderExec, runExec } from "./step-order.js"
import { writeStreamMessage } from "./stream-write.js"

type Request = Record<string, unknown>
type Control = { operation: string; frames: Uint8Array[] }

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
  failed: (error: unknown, operation: string) => never): Promise<boolean> {
  const reply = controlReply(session, request, id, tools)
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
