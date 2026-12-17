import { workspaceRootFromRequestContext } from "./context/env.js"
import { trace } from "./debug.js"
import { isHostPlanEntryPending, queueHostAgentModeSwitch } from "./host-agent-mode.js"
import { hostPlanFileFor } from "./host-plan-file.js"
import { ASK_QUESTION_RESULT_FIELD, askQuestionToolInput } from "./protocol/ask-question.js"
import { CREATE_PLAN_RESULT_FIELD, CURSOR_PLAN_STAGE_TOOL, createPlanStageInput } from "./protocol/create-plan.js"
import { buildCreatePlanInteractionReply, handleInteractionQuery, type HandledInteraction } from "./protocol/interactions.js"
import { clearPlanOperation, recordPlanOperation } from "./protocol/plan-operations.js"
import {
  getActiveCursorMode, isBridgedCursorPlanModeActive, isCursorPlanModeActive, setActiveCursorMode,
  SWITCH_MODE_RESULT_FIELD, switchModeToolInput,
} from "./protocol/switch-mode.js"
import { sessionManager, type CursorSession } from "./session.js"
import { writeStreamMessage } from "./stream-write.js"
import type { turnAccess } from "./turn-tools.js"

type HostCall = {
  kind: "host"
  toolName: string
  toolCallId: string
  input: string
  callId: string
  humanGated: boolean
  review?: string
}
type Outcome = HostCall | { kind: "resolved"; callId?: string } | { kind: "await-image" } | { kind: "stop" }
type Hooks = {
  ending(): boolean
  signal?: AbortSignal
  persist(session: CursorSession): Promise<void>
  barrier(): void
  review(text: string): void
  unsupported(): never
  replyFailed(error: unknown): never
}

/** Query policy is derived from the same current tools as exec #36. */
function decide(session: CursorSession, query: Record<string, unknown>, payload: Uint8Array,
  access: ReturnType<typeof turnAccess>, hooks: Hooks): HandledInteraction {
  const key = session.openCodeSessionId
  const allow = session.allowTools && !hooks.ending()
  const names = access.hostNames
  try {
    return handleInteractionQuery(query, payload, {
      allowTools: allow, advertisedTools: names,
      canBridgeAskQuestion: allow && names.has("question"),
      canSaveGeneratedImage: allow && !!access.saver && !access.saverDenied,
      canBridgeCreatePlan: allow && isBridgedCursorPlanModeActive(key) && names.has(CURSOR_PLAN_STAGE_TOOL) && names.has("write"),
      hostPlanEntryPending: isHostPlanEntryPending(key), planModeActive: isCursorPlanModeActive(key),
      hostPlanFile: hostPlanFileFor(key), hostAgent: session.hostAgent, activeCursorModeId: getActiveCursorMode(key),
      sessionEditsDenied: session.sessionEditsDenied, sessionPermissionsUnavailable: session.sessionPermissionsUnavailable,
      workspaceRoot: workspaceRootFromRequestContext(session.requestContext), hostFilePathKey: session.hostToolDialect?.filePathKey,
    })
  } catch { return hooks.unsupported() }
}

/** A single registration pairs the synthetic host id and the exact result
 * channel. The pump only owns presenting it and closing the parallel step. */
function bridge(session: CursorSession, query: HandledInteraction, field: string, toolName: string,
  input: unknown, metadata: Record<string, unknown>, callId?: string, review?: string, reservedId?: number): HostCall {
  const id = reservedId ?? session.nextBridgedExecId++
  const toolCallId = `cursor_${session.sessionId}_${id}`
  const encoded = JSON.stringify(input)
  sessionManager.registerPending(id, session, field, toolName, false, { interactionId: query.id, ...metadata })
  return { kind: "host", toolName, toolCallId, input: encoded, callId: callId || toolCallId,
    humanGated: reservedId === undefined, review }
}

async function planAction(session: CursorSession, query: HandledInteraction,
  plan: NonNullable<HandledInteraction["createPlan"]>, hooks: Hooks): Promise<Outcome> {
  const deny = async (error: string): Promise<Outcome> => {
    try {
      await writeStreamMessage(session.stream, buildCreatePlanInteractionReply(query.id, {
        error: { error }, plan_uri: "",
      }), `create_plan refusal id=${query.id}`)
    } catch (failure) { return hooks.replyFailed(failure) }
    return { kind: "resolved", callId: query.toolCallId }
  }
  if (session.queuedCreatePlanAction || [...session.pending.values()].some(p => p.resultField === CREATE_PLAN_RESULT_FIELD)) {
    return deny("Finish the pending CreatePlan before recording another plan.")
  }
  const planPath = plan.planPath?.trim() ?? ""
  const planUri = plan.planUri ?? ""
  const metadata = {
    createPlanToolCallId: plan.toolCallId, createPlanBridgeKind: plan.bridge.kind,
    createPlanQuestion: plan.questionInput?.questions[0]?.question ?? "", ...(planPath ? { planPath } : {}),
  }
  if (!plan.persistence) {
    const staged = plan.bridge.kind === "stage" ? createPlanStageInput(plan.args) : undefined
    return bridge(session, query, CREATE_PLAN_RESULT_FIELD, plan.toolName, staged ?? plan.questionInput ?? {}, {
      ...metadata, createPlanPhase: "review", planUri: staged?.plan_uri ?? planUri,
    }, plan.toolCallId, plan.planReview)
  }

  const { toolName, input, afterWrite: after } = plan.persistence
  const key = session.openCodeSessionId
  const id = session.nextBridgedExecId++
  const hostCallId = `cursor_${session.sessionId}_${id}`
  const markdown = plan.markdown ?? ""
  const recorded = recordPlanOperation(key, {
    interactionId: query.id, ...(plan.toolCallId ? { createPlanToolCallId: plan.toolCallId } : {}),
    hostCallId, planPath, planUri, markdown, phase: "write", bridgeKind: plan.bridge.kind, afterWrite: after.kind,
    ...(after.kind === "review" ? { reviewToolName: after.toolName } : {}),
  })
  if (!recorded.ok) {
    const result = await deny(recorded.error)
    if (after.kind === "hold") session.planReviewDeclined = true
    return result
  }
  // Only a durable receipt authorizes offering the mutation to the host. Stop
  // or a catalog change can invalidate it while that save is outstanding.
  try { await hooks.persist(session) } catch (error) {
    clearPlanOperation(key, hostCallId)
    throw error
  }
  if (session.hostInterrupted || session.closed || hooks.signal?.aborted || !session.allowTools || hooks.ending()
    || (session.permittedToolNames && !session.permittedToolNames.has(toolName))) {
    clearPlanOperation(key, hostCallId)
    await hooks.persist(session)
    return { kind: "stop" }
  }
  return bridge(session, query, CREATE_PLAN_RESULT_FIELD, toolName, input, {
    ...metadata, createPlanPhase: "write", createPlanAfterWrite: after.kind, planUri,
    ...(after.kind === "review" ? { createPlanReviewToolName: after.toolName } : {}),
    ...(markdown ? { planMarkdown: markdown } : {}), ...(plan.planReview ? { planReview: plan.planReview } : {}),
  }, plan.toolCallId, undefined, id)
}

export async function dispatchInteraction(session: CursorSession, query: Record<string, unknown>, payload: Uint8Array,
  access: ReturnType<typeof turnAccess>, hooks: Hooks): Promise<Outcome> {
  const handled = decide(session, query, payload, access, hooks)
  const { id, outcome, askQuestion: ask, switchMode: sw, createPlan: plan } = handled
  if (outcome === "acknowledged" || handled.planReview || handled.endTurn) hooks.barrier()
  if (handled.reply) {
    try { await writeStreamMessage(session.stream, handled.reply, `interaction reply id=${id}`) }
    catch (error) { return hooks.replyFailed(error) }
    if (session.hostInterrupted || hooks.signal?.aborted || session.closed) return { kind: "stop" }
  }
  if (handled.planReview) hooks.review(handled.planReview)
  if (handled.endTurn) session.planReviewDeclined = true
  if (plan && session.cacheDiagnostics) session.cacheDiagnostics.createPlanInTurn = true
  if (sw && session.cacheDiagnostics) session.cacheDiagnostics.switchModeInTurn = true
  if (handled.deferredCreatePlanToolCallId) (session.deferredCreatePlanCalls ??= new Set()).add(handled.deferredCreatePlanToolCallId)
  trace(`interaction_query: id=${id} variant=${handled.variantName} field=${handled.variantField} outcome=${outcome}`)
  if (outcome === "bridged" && ask) {
    return bridge(session, handled, ASK_QUESTION_RESULT_FIELD, "question", askQuestionToolInput(ask.args), {
      askQuestionArgs: ask.args, askQuestionRawArgs: ask.rawArgs, askQuestionToolCallId: ask.toolCallId,
    }, ask.toolCallId)
  }
  if (outcome === "approved" && sw) {
    setActiveCursorMode(session.openCodeSessionId, sw.args.targetModeId, { bridgedPlanEntered: false })
    if (session.openCodeSessionId) queueHostAgentModeSwitch({
      sessionID: session.openCodeSessionId, targetModeID: sw.args.targetModeId,
      cursorSessionID: session.sessionId, hostAgent: session.hostAgent,
    })
  }
  if (outcome === "bridged" && sw) {
    return bridge(session, handled, SWITCH_MODE_RESULT_FIELD, sw.toolName ?? "plan_exit", switchModeToolInput(), {
      switchModeTarget: sw.args.targetModeId, switchModeToolCallId: sw.toolCallId, switchModeBridgeKind: sw.bridge.kind,
    }, sw.toolCallId)
  }
  if (outcome === "bridged" && plan) return planAction(session, handled, plan, hooks)
  return handled.generateImage ? { kind: "await-image" } : { kind: "resolved", callId: handled.toolCallId }
}
