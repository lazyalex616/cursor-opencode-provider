import { acknowledgeHostHistoryRewrite, awaitHostHistoryRewrite, pendingHostHistoryRewrite } from "./host-history-rewrite.js"
import { processShared } from "./process-shared.js"
import { untilAborted } from "./deadline.js"
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { APICallError, UnsupportedFunctionalityError } from "@ai-sdk/provider"
import protobuf from "protobufjs"
import { newRetryBudget, turnRetryBudget, forgetRetryBudget, reserveRetry, resetRetryBudgetsForTests, type RetryBudget } from "./retry-budget.js"
import { isOfflineFailure, retrySleep, startOfflineWait, waitOffline, type OfflineWait } from "./offline.js"
import { ResumeText, RunDisplay } from "./narration.js"
import { rememberBounded } from "./values.js"
import { admitExec, answerControl } from "./run-exec.js"
import { awaitChildTask, childWaitRefusal, childWaitRequest } from "./child-task.js"
import { dispatchInteraction } from "./run-interaction.js"
import { confirmExecDelivery, historyRecovery } from "./run-recovery.js"
import { abortsPendingExec, cancelsInFlight, HOST_INTERRUPT_GRACE_MS, isOwedCursorExec, stopRun, waitUntilNotPumping, withdrawExec } from "./run-cancellation.js"
export { HOST_INTERRUPT_GRACE_MS }
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamResult, LanguageModelV3GenerateResult, LanguageModelV3StreamPart, LanguageModelV3Usage, LanguageModelV3FinishReason } from "@ai-sdk/provider"
import type { CreateCursorOptions, CursorRetryOptions } from "./index.js"
import {
  PARALLEL_STEP_IDLE_MS,
  createParallelStep,
  isParallelStepProgressFrame,
  noteListedCallCount,
  noteParallelStepProgress,
  noteToolRequestsListedSeen,
  parallelStepCountMet,
  recordParallelStepEmission,
  resetToolRequestsListedSeenForTests,
  resolveParallelStepCall,
  shouldGuardCloseParallelStep,
  shouldHoldParallelStep,
} from "./parallel-step.js"
import {
  HELD_CALL_CANCELLED_REASON,
  announceCall,
  createStepOrder,
  finishCall as finishOrderedCall,
  isFileChangeDisplay,
  noteExecResult,
  noteOrderedCallCount,
  startOrderedStep,
  takeCancelledExecs,
  takeReleasableExecs,
} from "./step-order.js"
import {
  bidiRunStream,
  compressRunRequestAhead,
  CursorRunInterruptedError,
  frameArrival,
  lastFrameArrival,
  normalizeAgentRunOrigin,
  type BidiStream,
} from "./transport/connect.js"
import {
  isStreamWriteBlocked,
  StreamWriteDrainError,
  waitForStreamWrites,
  writeStreamMessage as writeWithBackpressure,
} from "./stream-write.js"
import {
  carriesSteer,
  clearUnansweredEarlySteers,
  earlySteerRecords,
  findEarlySteer,
  forgetEarlySteerRecords,
  forgetUndeliveredEarlySteer,
  handOverEarlySteers,
  isEarlySteerTracked,
  needsHostHistory,
  listenForHostSteers,
  markEarlySteerDelivered,
  markEarlySteersCheckpointed,
  matchEarlySteers,
  recordEarlySteer,
  resetHostSteersForTests,
  settleEarlySteers,
  serializeEarlySteers,
  type EarlySteer,
  type HostSteer,
} from "./host-steer.js"
import { isRecoveryDebugEnabled, trace, traceVerbose } from "./debug.js"
import { buildOpenCodeInteractionGuidance } from "./context/interaction-guidance.js"
import {
  computeAllowTools, currentDefinitions, extractTools, forgetToolCatalog, MAX_TURN_STATE_SESSIONS,
  modelToolAliases, refreshHeldSessionToolCatalog, resetToolCatalogsForTests, resolveTurnToolState,
  restoreTurnToolCatalog, snapshotToolCatalog, turnAccess, turnSubagents,
} from "./turn-tools.js"
export {
  buildOpenCodeInteractionGuidance, computeAllowTools, extractTools, MAX_TURN_STATE_SESSIONS,
  refreshHeldSessionToolCatalog, resolveTurnToolState, restoreTurnToolCatalog,
}
import { isStoppedShellFailure, toolResultFailure, type ToolRefusal } from "./opencode2/tool-results.js"
import { isExchangeableApiKey } from "./auth.js"
import { resolveBearerToken } from "./auth-renewal.js"
import { buildRunRequest, buildHeartbeat, buildExecHeartbeat } from "./protocol/request.js"
import { onHostInterrupt } from "./host-interrupt.js"
import { onRunHandoff, requestRunHandoff } from "./run-handoff.js"
import { decodeFramePayload, FrameSizeError } from "./protocol/framing.js"
import { debugWalkTurnEnded, decodeMessage, encodeMessage } from "./protocol/messages.js"
import { readAllFieldsStrict } from "./protocol/struct.js"
import { encodedVideoHashes, videoReceipt } from "./protocol/video-receipt.js"
import { getConversationBlob } from "./protocol/blob-store.js"
import { userBatchStart, rejectMedia } from "./native-media.js"
import { hex as bytesHex } from "./protocol/bytes.js"
import {
  parseExecServerMessage,
  missingRequiredToolArguments,
  misplacedShellCommand,
  buildToolCallPart,
  buildExecClientMessages,
  buildExecStreamClose,
  attachHookAdditionalContexts,
  extractOpenCodeReadInstruction,
  execResultImages,
  buildReadRejectionMessages,
  buildUnsupportedExecDeny,
  classifyMissingReadTarget,
  isUriReadTarget,
  resolveReadTargetPath,
  parseExecIdFromToolCallId,
  detectExecVariantField,
  toolsToDescriptors,
  resolveToolServerIdentity,
  remapNativeSubagentForCatalog,
  preferCorrelatedTaskDescription,
  appendTaskAttachments,
  buildTaskAttachmentReadMessages,
  remapCorrelatedEditWriteForCatalog,
  remapEditToolsForCatalog,
  hostToolForCursorEdit,
  cursorEditReadAnswer,
  editReadIdentity,
  cursorEditReadReachesHost,
  buildCompleteEditReadMessages,
  rejectPartialReadMutation,
  binaryWritePayload,
  hostToolDialectFromTools,
  mapCursorArgsToOpencode,
  OPENCODE_2_TOOL_DIALECT,
  opencodePathArg,
  type ParsedExecRequest,
} from "./protocol/tools.js"
import { hostPatchTool, isHostPatchTool } from "./protocol/apply-patch.js"
import { lacksLostRunResults, noteConversationRebuilt, resetLostRunCallsForTests } from "./lost-run-calls.js"
import { isSpillWrite, isTerminalRecordRead, runtimeExecMessages, runtimeRootFromContext } from "./runtime-files.js"
import { createManagedTerminal } from "./terminal-runner.js"
import { cursorExecVariantByRequestField, describeCursorExecVariant, isExecRequestWithoutNewCall } from "./protocol/exec-variants.js"
import { appendCheckpointUserGrounding, appendWorkspaceRootGrounding } from "./protocol/workspace-grounding.js"
import {
  displayNativeDiscoveryError,
  displayMcpToolError,
  extractExecDisplayCallId,
  extractProtobufSubmessage,
  listProtobufFieldNumbers,
  parseDisplayToolCall,
  taskToolCallAttachments,
  resolveBridgedOpenCodeToolCall,
  isNativeDisplayToolCall,
  snapshotMirroredTodos,
  snapshotMirroredTodosFromReadOutput,
} from "./protocol/tool-call-bridge.js"
import { handleKvServerMessage } from "./protocol/kv.js"
import {
  buildAskQuestionInteractionReply,
  buildAsyncAskQuestionCompletion,
  buildCreatePlanInteractionReply,
  buildSwitchModeInteractionReply,
} from "./protocol/interactions.js"
import {
  ASK_QUESTION_RESULT_FIELD,
  type CursorAskQuestionArgs,
  askQuestionResultFromToolOutput,
} from "./protocol/ask-question.js"
import {
  SWITCH_MODE_RESULT_FIELD,
  followHostPlanAgent,
  getActiveCursorMode,
  SESSION_EDITS_DENIED_SWITCH_REASON,
  SESSION_EDITS_DENIED_REMINDER,
  isSessionEditsReminder,
  setActiveCursorMode,
  switchModeRejectedResult,
  switchModeResultFromToolOutput,
  takeActiveCursorModeReminder,
  takeHostPlanAgentNote,
} from "./protocol/switch-mode.js"
import {
  cursorAgentModeWireValue,
  cursorModeRole,
  hostAgentForCursorMode,
  isHostPlanAgent,
} from "./protocol/cursor-mode.js"
import {
  CREATE_PLAN_NOT_APPROVED_REASON,
  CREATE_PLAN_RESULT_FIELD,
  CURSOR_PLAN_STAGE_TOOL,
  createPlanApprovalOutcome,
  createPlanApprovalQuestion,
  createPlanApprovalQuestionInput,
  createPlanRefineReason,
  createPlanSessionEditsDeniedReason,
} from "./protocol/create-plan.js"
import {
  clearPlanOperation,
  clearPlanOperations,
  incompletePlanOperations,
  updatePlanOperationConsumed,
} from "./protocol/plan-operations.js"
import {
  resetSessionEditsGuidanceForTests,
  sessionEditsGuidance,
  recordSessionEditsGuidance,
  SESSION_PERMISSIONS_UNAVAILABLE_REASON,
} from "./protocol/session-edits.js"
import { hostPlanFileFor } from "./host-plan-file.js"
import {
  flushHostAgentModeSwitch,
  handOverHostAgentModeSwitch,
  isHostAgentHandoffPending,
  queueHostAgentModeSwitch,
} from "./host-agent-mode.js"
import { CURSOR_IMAGE_SAVE_TOOL } from "./protocol/generate-image.js"
import { stageCursorArtifact, stageCursorImage } from "./image-staging.js"
import {
  CURSOR_ARTIFACT_SAVE_TOOL, generationNotice, missingGenerationNotice, nativeRunMedia,
  planNativeArtifact, recordNativeReceipt, uploadKey, videoTask,
} from "./native-output.js"
import { checkpointTokenDetails, clearCheckpoint, getCheckpoint, setCheckpoint } from "./protocol/checkpoint.js"
import {
  EARLY_ROW_CLOSED,
  EarlyToolRows,
  cursorEditAnnouncement,
  cursorEditFailure,
  cursorEditOutcome,
  earlyRowToolCallId,
  parseEarlyRowToolCallId,
  shouldOpenEarlyRow,
  type EarlyToolRow,
} from "./early-tool-rows.js"
import {
  carryLostRequest,
  checkpointKey,
  clearActiveTurnRequest,
  dropLostRequest,
  hasCompactionTurnRequest,
  hasLostRequest,
  lastSummaryIndex,
  missingCompactionTurnRequest,
  noteCheckpoint,
  peekLostRequest,
  rebindCompactionTurnRequest,
  rememberLostRequest,
  unsentRequest,
} from "./lost-request.js"
import {
  currentCursorTokenBreakdown,
  decodeConversationTokenDetails,
} from "./protocol/token-details.js"
import {
  clearConversationBlobs,
  conversationBlobCount,
  inspectConversationBlobGraph,
  type ConversationBlobGraphStats,
} from "./protocol/blob-store.js"
import {
  compactionFailureMessages,
  compactionReason,
  CursorSummarizeError,
  CursorUnusableSummaryError,
  markCompactionFailure,
  pumpSummarizeRun,
  type CompactionFailure,
} from "./compaction-run.js"
import { CURSOR_EFFECTIVE_CONTEXT, MEASURED_CONTEXT_SHARE } from "./effective-context-data.js"
import {
  bindConversationId,
  boundConversationId,
  isActiveConversationBinding,
  peekConversationId,
  resolveConversationGroupId,
  restoreConversationBinding,
  sessionIdToUuid,
} from "./protocol/conversation-bind.js"
import {
  beginEmittedStep,
  detectForeignHistory,
  endTurnResults,
  finishEmittedStep,
  noteHistorySummarized,
  stepRequest,
  noteUnsavedResults,
  recordEmittedPart,
  recordSettledToolNotice,
  getTurnProvenance,
  trackTurnProvenance,
  type ForeignHistoryReason,
  type ImportedStep,
} from "./protocol/turn-provenance.js"
import {
  clearPersistedConversationState,
  hydrateConversationState,
  onCopyStateReplaced,
  hydrateTurnProvenance,
  persistConversationState,
  persistSettledToolReplay,
} from "./protocol/conversation-state.js"
import {
  confirmHistoryImagesAtTurnEnd,
  forgetHeldHistoryImages,
  heldHistoryImageHashes,
  noteHistoryImageCheckpoint,
  noteHistoryImagesSent,
  resetHeldHistoryImagesForTests,
  carryHistoryImages,
  historyImagesHeldAt,
  runHistoryImages,
} from "./protocol/sent-history-images.js"
import { getPersistedConversation, initializeConversationPersistence } from "./protocol/conversation-persistence.js"
import {
  resolveContinuationPolicy,
  readSessionFrame,
  sessionManager,
  stoppedWith,
  type CursorSession,
  type Frame,
  type PendingExec,
} from "./session.js"
import {
  CursorAuthError,
  CursorContentRefusalError,
  CursorLocalCancellationError,
  CursorProtocolError,
  CursorProviderError,
  CursorServerError,
  CursorTransportError,
  hostFacingError,
  hostRetryError,
  isRejectedCredentialError,
  isTransientGrpcStatus,
  noProgressResumeError,
  retrySuppressedError,
  toCursorProviderError,
} from "./errors.js"
import { readCache, cacheFilePath, resolveVariantParameters, resolveVariantMaxMode, extractCursorVariantParameters, resolveCursorWireModelId, type ModelInfo, type ModelParameterValue } from "./models.js"
import {
  clearFrozenRequestContext,
  getFrozenRequestContext,
  getLatestRequestContext,
  getOrBuildRequestContext,
  peekOrMaterializeRequestContext,
  resetFrozenRequestContextsForTests,
  setFrozenRequestContext,
  transferFrozenRequestContext,
} from "./context/frozen.js"
import { systemInstructionsRuleText, type SystemInstructions } from "./context/build.js"
import { loadMergedConfig, type OpencodeJson } from "./context/rules.js"
import {
  admitContextEpoch,
  appendMidConversationMessage,
  previewHostUpdates,
  reopenContextAdmissionAfterSummary,
  resetContextEpochsForTests,
} from "./context/epoch.js"
import { workspaceRootFromRequestContext } from "./context/env.js"
import {
  ensureOpencodeProjectDir,
  opencodeGlobalCacheDir,
  opencodeProjectDir,
  setHostCacheDirOverride,
} from "./context/paths.js"
import { resolveAgentUrl } from "./agent-url.js"
import {
  CURSOR_API_HOST,
  CURSOR_COMPACTION_FAILURE_OPTION,
  CURSOR_COMPACTION_CODE_OPTION,
  CURSOR_COMPACTION_HOOK_OPTION,
  CURSOR_COMPACTION_LATEST_ANSWER_OPTION,
  CURSOR_COMPACTION_TOOL_RESULTS_OPTION,
  CURSOR_COMPACTION_OPTION,
  CURSOR_HISTORY_REWRITE_OPTION,
  CURSOR_HOST_AGENT_OPTION,
  CURSOR_SESSION_EDITS_DENIED_OPTION,
  CURSOR_SESSION_GENERATE_OPTION,
  CURSOR_SESSION_PERMISSIONS_UNAVAILABLE_OPTION,
} from "./shared.js"
import { isCompactionSession } from "./compaction-marker.js"
import { resolveSessionWorkspaceRoot } from "./session-directory.js"
import { ATTACHMENT_OPTION, attachmentLimits, HOST_INLINE_BYTES, MAX_RUN_BYTES, observeRequestLimit, requestBudget } from "./attachment-limits.js"
import { GENERATION_OPTION, isPdfPart, MEDIA_REJECTION_PREFIX, nativeAccess, nativeSelection, readPdfPart, restoreSelectedVideos, VIDEO_UNVERIFIED_NOTICE, type NativeMediaOptions } from "./native-media.js"
import {
  DEFAULT_VIDEO_INJECT_SECONDS, INJECTION_GRAPH_FACTOR, isWatchVideoTool, offerVideoInjection, takeStagedVideo,
  videoInjectionBudget, videoNotAttachedNote, WATCH_VIDEO_TOOL, type StagedVideo,
} from "./video-injection.js"
import { observeMediaWire } from "./native-evidence.js"
import { isCursorImagePathTool } from "./image-save-tool.js"
import { PDF_READ_GUIDANCE, readPdfPages } from "./native-pdf.js"
import type { SeedHistoryMessage } from "./protocol/request.js"
import { extractAssistantHistoryText, hostedResults } from "./protocol/history-projection.js"
import {
  extractPromptHistory, extractSystemPrompt, extractUserText, historyBesideSummary, hostNotesBeforeUserTurn, hostTailNote,
  isCompactionHostNoteText, liveTail, liveUserTurn, retryTurnKey, toolResultOutputMedia, toolResultOutputToText,
} from "./prompt-history.js"
import { cursorTurnEndedProviderMetadata, estimateTokens, recordTurnEndedCost, reopenAfterTurn, stepSettlement } from "./run-finish.js"
export { cursorTurnEndedProviderMetadata, estimateTokens, extractPromptHistory, hostNotesBeforeUserTurn, liveUserTurn, retryTurnKey }
import {
  extractCursorPromptImages,
  extractCursorToolResultImages,
  imageContentHash,
  MAX_CURSOR_IMAGE_INPUT_BYTES,
  type CursorImageInput,
} from "./image-input.js"
import {
  CURSOR_TIMEOUT_BACKGROUND,
  consumeCursorShellResult,
  registerCursorShellCall,
  resolveCursorShellPath,
  shellPolicyFromMetadata,
  withoutHostShellExitNotice,
  type CursorShellPolicy,
} from "./shell-timeout.js"
import {
  acknowledgeClassicShellNotes,
  beginShellCompletionCompaction,
  deferShellNotice,
  deliverIdleShellCompletions,
  dropQueuedShellCompletions,
  encodeShellCompletions,
  endShellCompletionCompaction,
  filterHostBackgroundResultNotes,
  isQuietClassicNote,
  reportImportedShellNotices,
  markShellCompletionSeen,
  quietShellNotice,
  trackedShellResult,
  rememberAwaitShell,
  releaseAwaitShellCall,
  resetShellCompletionsForTests,
  setShellCompletionReadyHandler,
  shellIdFromTerminalPath,
  shellIdFromWaitArgs,
  takeReadyShellCompletionNotes,
} from "./shell-completion.js"
import {
  type HostNoteBatch,
  decodePersistedHostNotes,
  encodePersistedHostNotes,
  hostNoteHookContexts,
  hostNoteText,
  isBackgroundCompletionNote,
  isShellCompletionNote,
  wrapHostNotesForCursor,
} from "./protocol/host-notes.js"
import {
  analyzeReplayFrame,
  AttemptReplaySafety,
  describeFrameLayout,
  markRunInjectionDelivered,
  soleExecAbortId,
  takeAppendedInjection,
  MAX_RUN_INJECTIONS,
  trackRunInjection,
  type ReplayToolLifecycle,
} from "./replay-safety.js"
import {
  envelopeFields,
  isSoleControlFrame,
  claimSharedRead,
  decodeServerFrame,
  endFrameTurn,
  heldControlFrame,
  heldFrameCount,
  fitsHeldQueue,
  holdForPump,
  noteServerFrame,
  queuedExecAbortId,
  readSessionFrameUntil,
  requeueAhead,
  noteWriteDecision,
  responseRequiredChannel,
  returnFrame,
  sharedFrameRead,
  takeHeldFrames,
  type ServerFrame,
} from "./run-frames.js"
import { collectBinaryWriteFacts, planBinaryWrite, SILENT_ECHO_REASON, type BinaryWriteFacts } from "./write-dispatch.js"
import { classifyWriteTarget } from "./write-decision.js"
import {
  claimFinalWriteResult,
  imageSaveOutcome,
  imageSaveResultFrame,
  writeRejectedFrame,
} from "./write-receipts.js"
import { echoGuardFor, echoGuardsOverflowed, echoPathConfirmed, recordUnsavedEcho, releaseEchoGuard } from "./echo-guard.js"
import {
  buildLanguageModelV3UsageFromCounters,
  cursorUsageCountersFromTurnEnded,
  emptyCacheCounters,
  emptyLanguageModelV3Usage,
  formatCursorCacheDiagnostics,
  formatCursorCategoryCharacters,
  formatCursorTokenCategories,
  missingRulesWarning,
} from "./usage.js"
import { cursorRunCost } from "./billing.js"

// A timestamp belongs to one file generation, not every host cache root.
// Atomic discovery refreshes can retain the same mtime but replace the inode.
let availableModelsCache: {
  filePath: string
  generation: string
  models: ModelInfo[] | undefined
} | undefined

/** Host note bodies a turn ended without delivering, for the session's next user turn. */
let nextHostNoteOrder = 0
const undeliveredHostNotesBySession = new Map<string, HostNoteBatch[]>()
/**
 * Host notes a Run's request carried or that were injected into it, not yet in
 * a checkpoint it stored, per OpenCode session and injection id. `delivered`
 * marks an entry; the Run's next changed checkpoint moves it to
 * `checkpointHostNotesBySession`, since Cursor stores the checkpoint holding an
 * injected note after the ack. Anything else returns the notes to
 * `undeliveredHostNotesBySession`, as Cursor SDK `Run.steer` reverts to a
 * follow-up. The owning Run is kept so notes are released only once it can no
 * longer deliver them.
 */
const hostNoteInjectionsBySession = new Map<string, Map<string, HostNoteBatch & { session: CursorSession; delivered?: boolean }>>()
/**
 * Notes the session's checkpoint holds: those its turns delivered and those a
 * compaction's history import seeded. Runs on that checkpoint do not send them
 * again; one without it (a host history rewrite, a late tool result rebuilt
 * from host history, a summary in its place) does.
 */
const checkpointHostNotesBySession = new Map<string, HostNoteBatch[]>()
/** The newest notes kept per checkpoint: a long session must not refill its next context with old ones. */
export const MAX_CHECKPOINT_HOST_NOTE_CHARS = 64 * 1024
// A compaction Run uses its own summary-agent system prompt. Its opaque Cursor
// checkpoint must never become the base for the resumed normal agent: doing so
// suppresses OpenCode's compacted prompt/system seed and makes Cursor narrate
// tool use instead of emitting exec requests. Rebase once on the next turn.
const postCompactionRebaseBySession = new Set<string>()
/**
 * The summary each session's last compaction returned to the host, with the
 * Cursor checkpoint that holds it: sessionKey → { checkpointKey, summary }.
 * OpenCode 2 opens its next request with that summary as a user message
 * (upstream 2.5.1 `session/runner/to-llm-message.ts`, `<conversation-checkpoint>`);
 * every turn on that checkpoint skips the summary but keeps newer host context,
 * even after a failed attempt that saved no new checkpoint. Plain data
 * shared by every copy of this module, since OpenCode 2 can load one per
 * Location. Held in memory only: after a restart the next turn sends the
 * host's copy, which is redundant, not wrong.
 */
const answeredSummaryBySession = processShared("answered-compaction-summary.v2",
  () => new Map<string, { checkpointKey: string; summary: string }>())

/** The summary `checkpoint` holds, when this session's last compaction saved it there. */
function checkpointedSummary(sessionKey: string, checkpoint: Uint8Array): string | undefined {
  const answered = answeredSummaryBySession.get(sessionKey)
  return answered?.summary.trim() && answered.checkpointKey === checkpointKey(checkpoint) ? answered.summary : undefined
}

type PromptIdentity = { hostAgent?: string; systemPromptHash?: string }
const promptIdentityBySession = new Map<string, PromptIdentity>()
const DEFAULT_RETRY_POLICY = {
  baseDelayMs: 500,
  maxDelayMs: 8_000,
} as const
const MAX_RETRY_ATTEMPTS = 10
const MAX_RETRY_DELAY_MS = 30_000
const RUN_REQUEST_DECODE_FAILED = "CURSOR_RUN_REQUEST_DECODE_FAILED"
const RUN_REQUEST_UNSUPPORTED = "CURSOR_RUN_REQUEST_UNSUPPORTED"
const RUN_REPLY_FAILED = "CURSOR_RUN_REPLY_FAILED"
/**
 * Cursor CLI's conversation **export / transfer-to-cloud** path treats state
 * above 100 MiB as large (`conversation-export.ts` default `104857600`). That
 * budget must not remint a sticky conversation on resume — CLI soft-reuses.
 */
export const MAX_CHECKPOINT_BLOB_GRAPH_BYTES = 100 * 1024 * 1024

/** @deprecated Never remints; kept for call-site/tests. Always false. */
export function checkpointBlobGraphRequiresRebase(
  _stats: ConversationBlobGraphStats,
  _maxBytes = MAX_CHECKPOINT_BLOB_GRAPH_BYTES,
): boolean {
  return false
}

/** Warn-only concern for incomplete / oversized checkpoint graphs (no remint). */
export function checkpointBlobGraphConcern(
  stats: ConversationBlobGraphStats,
  maxBytes = MAX_CHECKPOINT_BLOB_GRAPH_BYTES,
): "incomplete-checkpoint-graph" | "oversized-checkpoint-graph" | undefined {
  if (!stats.complete) return "incomplete-checkpoint-graph"
  if (stats.bytes > maxBytes) return "oversized-checkpoint-graph"
  return undefined
}

export { isSoleControlFrame }

export type CursorRetryPolicy = {
  maxAttempts?: number
  baseDelayMs: number
  maxDelayMs: number
}

function retryInteger(name: string, value: unknown, fallback: number): number {
  const resolved = value === undefined ? fallback : value
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new CursorProtocolError(`Cursor retry ${name} must be a positive integer`)
  }
  return resolved
}

export function resolveRetryPolicy(options: CursorRetryOptions | undefined): CursorRetryPolicy {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new CursorProtocolError("Cursor retry options must be an object")
  }
  for (const key of Object.keys(options ?? {})) {
    if (!["maxAttempts", "baseDelayMs", "maxDelayMs"].includes(key)) {
      throw new CursorProtocolError(`Unknown Cursor retry option: ${key}`)
    }
  }
  const maxAttempts = options?.maxAttempts === undefined ? undefined : retryInteger("maxAttempts", options.maxAttempts, 1)
  const baseDelayMs = retryInteger("baseDelayMs", options?.baseDelayMs, DEFAULT_RETRY_POLICY.baseDelayMs)
  const maxDelayMs = retryInteger("maxDelayMs", options?.maxDelayMs, DEFAULT_RETRY_POLICY.maxDelayMs)
  if (maxAttempts !== undefined && maxAttempts > MAX_RETRY_ATTEMPTS) {
    throw new CursorProtocolError(`Cursor retry maxAttempts must be no greater than ${MAX_RETRY_ATTEMPTS}`)
  }
  if (baseDelayMs > MAX_RETRY_DELAY_MS || maxDelayMs > MAX_RETRY_DELAY_MS) {
    throw new CursorProtocolError(`Cursor retry delays must be no greater than ${MAX_RETRY_DELAY_MS}ms`)
  }
  if (baseDelayMs > maxDelayMs) {
    throw new CursorProtocolError("Cursor retry baseDelayMs must be no greater than maxDelayMs")
  }
  return { maxAttempts, baseDelayMs, maxDelayMs }
}

function retryDelayMs(error: CursorProviderError, attempt: number, policy: CursorRetryPolicy): number {
  if (error.retryAfterMs !== undefined) return Math.min(MAX_RETRY_DELAY_MS, error.retryAfterMs)
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1))
  return Math.floor(Math.random() * ceiling)
}

/**
 * A connectivity failure waits for the network instead of spending a retry,
 * unless an explicit `retry.maxAttempts` caps the turn's attempts. Callers
 * clear `stallStartedAt`, as reserving any non-stall failure would.
 */
function waitsForNetwork(failure: CursorProviderError, policy: CursorRetryPolicy): boolean {
  return policy.maxAttempts === undefined && failure.transient && isOfflineFailure(failure)
}

type RetryWaitOwner = { signal?: AbortSignal; stoppedWithSessionId?: string; requestedAt: number }

/** During backoff there is no open Run for the native host's Stop listener to cancel. */
async function waitWithRetryCancellation(
  owner: RetryWaitOwner,
  wait: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const stop = new AbortController()
  const cancel = () => stop.abort()
  owner.signal?.addEventListener("abort", cancel, { once: true })
  const unsubscribe = onHostInterrupt((sessionId, reason, at) => {
    if (reason !== "shutdown" && sessionId && sessionId === owner.stoppedWithSessionId && owner.requestedAt <= at) cancel()
  })
  const previousStop = owner.stoppedWithSessionId ? hostInterrupts.get(owner.stoppedWithSessionId) : undefined
  if (owner.signal?.aborted || (previousStop && owner.requestedAt < previousStop.at)) cancel()
  try {
    if (stop.signal.aborted) throw new CursorLocalCancellationError("Cursor retry cancelled")
    await wait(stop.signal)
    if (stop.signal.aborted) throw new CursorLocalCancellationError("Cursor retry cancelled")
  } finally {
    owner.signal?.removeEventListener("abort", cancel)
    unsubscribe()
  }
}

function waitForNetwork(outage: OfflineWait, failure: CursorProviderError, owner: RetryWaitOwner): Promise<void> {
  return waitWithRetryCancellation(owner, (signal) => waitOffline(outage, failure, signal))
}

function sleepForRetry(delayMs: number, owner: RetryWaitOwner): Promise<void> {
  return waitWithRetryCancellation(owner, signal => retrySleep(delayMs, signal))
}

function retryDelayFromValue(value: unknown): number | undefined {
  if (typeof value === "string") {
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(value.trim())
    if (seconds) return Math.ceil(Number(seconds[1]) * 1_000)
    const protobufDelay = retryInfoProtobufDelayMs(value.trim())
    if (protobufDelay !== undefined) return protobufDelay
  }
  if (!value || typeof value !== "object") return undefined
  const duration = value as { seconds?: unknown; nanos?: unknown }
  const seconds = Number(duration.seconds ?? 0)
  const nanos = Number(duration.nanos ?? 0)
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos) || seconds < 0 || nanos < 0) return undefined
  return Math.ceil(seconds * 1_000 + nanos / 1_000_000)
}

/** Decode google.rpc.RetryInfo.value without adding another protobuf schema. */
function retryInfoProtobufDelayMs(encoded: string): number | undefined {
  if (!encoded || encoded.length > 512 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) {
    return undefined
  }
  let bytes: Uint8Array
  try {
    bytes = Buffer.from(encoded.replaceAll("-", "+").replaceAll("_", "/"), "base64")
  } catch {
    return undefined
  }
  const outer = readAllFieldsStrict(bytes)?.[0]
  if (outer?.fn !== 1 || !outer.bytes) return undefined
  const duration = readAllFieldsStrict(outer.bytes)
  if (!duration) return undefined
  let seconds = 0n
  let nanos = 0n
  for (const field of duration) {
    if (field.varint === undefined) return undefined
    if (field.fn === 1) seconds = field.varint
    else if (field.fn === 2) nanos = field.varint
  }
  if (seconds > BigInt(Number.MAX_SAFE_INTEGER) || nanos > 999_999_999n) return undefined
  return Math.ceil(Number(seconds) * 1_000 + Number(nanos) / 1_000_000)
}

type CursorErrorDetails = {
  /** `ErrorDetails.error` enum (#1); 0 when omitted, as protobuf decodes it. */
  error: number
  title?: string
  detail?: string
  isRetryable?: boolean
  /** `details.analytics_metadata.action_required` (#10 → #1). */
  actionRequired?: string
}

/**
 * Decode `aiserver.v1.ErrorDetails`: error #1 and details #2 (title #1,
 * detail #2, is_retryable #4, analytics_metadata #10 { action_required #1 }).
 */
function decodeCursorErrorDetails(encoded: string): CursorErrorDetails | undefined {
  try {
    const outer = protobuf.Reader.create(Buffer.from(encoded, "base64"))
    const details: CursorErrorDetails = { error: 0 }
    while (outer.pos < outer.len) {
      const tag = outer.uint32()
      if (tag === 0x08) {
        details.error = outer.int32()
        continue
      }
      if (tag !== 0x12) {
        outer.skipType(tag & 7)
        continue
      }
      const inner = protobuf.Reader.create(outer.bytes())
      while (inner.pos < inner.len) {
        const innerTag = inner.uint32()
        if (innerTag === 0x0a) details.title = inner.string().trim() || undefined
        else if (innerTag === 0x12) details.detail = inner.string().trim() || undefined
        else if (innerTag === 0x20) details.isRetryable = inner.bool()
        else if (innerTag === 0x52) {
          const analytics = protobuf.Reader.create(inner.bytes())
          while (analytics.pos < analytics.len) {
            const analyticsTag = analytics.uint32()
            if (analyticsTag === 0x0a) details.actionRequired = analytics.string() || undefined
            else analytics.skipType(analyticsTag & 7)
          }
        } else inner.skipType(innerTag & 7)
      }
    }
    return details
  } catch {
    return undefined
  }
}

// `ErrorDetails.Error` values Cursor CLI never retries: cancellation
// (USER_ABORTED_REQUEST, DEBOUNCED) and login, usage/rate limit, usage pricing
// and API-key/outdated-client actions.
const CURSOR_FINAL_ERRORS = new Set([
  21, 35,
  2, 18, 11, 12, 3, 38, 46, 47,
  9, 7, 23, 67, 10, 8, 50, 51, 22,
  44, 45,
  1, 42, 30,
])
const CURSOR_ERROR_CUSTOM_MESSAGE = 29

/**
 * Cursor CLI's retry verdict for a Connect error (its `ErrorDetails`
 * classifier): cancellation, a required user action, an explicit
 * `isRetryable: false`, an unflagged custom message, or a bare
 * `permission_denied` end the request; anything else may be retried.
 */
function cursorCliRetryable(code: string, details: CursorErrorDetails | undefined): boolean | undefined {
  if (code === "canceled" || code === "aborted") return false
  if (details) {
    if (CURSOR_FINAL_ERRORS.has(details.error) || details.actionRequired) return false
    if (details.error === CURSOR_ERROR_CUSTOM_MESSAGE && details.isRetryable !== true) return false
    if (details.isRetryable !== undefined) return details.isRetryable
  }
  if (code === "permission_denied") return false
  return undefined
}

export function connectFrameError(payload: string, request?: CursorSession["mediaRequest"]): CursorProviderError {
  try {
    const envelope = JSON.parse(payload) as {
      error?: { code?: unknown; message?: unknown; details?: unknown; retryAfter?: unknown; retry_after?: unknown }
    }
    const code = typeof envelope.error?.code === "string" ? envelope.error.code : "unknown"
    // Connect also uses resource_exhausted for a decoded message over its
    // per-request limit. Do not retry those bytes or mark an account depleted.
    const detail = typeof envelope.error?.message === "string" ? envelope.error.message : ""
    const readMax = code === "resource_exhausted"
      ? /\bmessage (?:is )?larger than (?:configured )?readMaxBytes[ :=]+(\d{1,12})\b/i.exec(detail) : null
    if (readMax && request) observeRequestLimit(request.scope, request.bytes, Number(readMax[1]))
    const limit = code === "resource_exhausted" ? readMax ?? /\bmessage (?:is )?larger than\D{0,24}(\d{1,12})\b/i.exec(detail)
      : code === "internal" ? /\bvideo exceeds maximum size\D{0,16}(\d{1,12}) bytes\b/i.exec(detail) : null
    if (limit) {
      const subject = code === "internal" ? "Inline video" : "The entire decoded request, including context,"
      return new CursorServerError(`${MEDIA_REJECTION_PREFIX}${subject} exceeds the server limit of ${limit[1]} bytes for this request.`, {
        code: "out_of_range", grpcStatus: code, transient: false, retryable: false, replaySafe: true,
      })
    }
    // Hosts classify retries from the error text, so Cursor's own message and
    // details (the specific reason) stay in the log.
    if (envelope.error?.message !== undefined || envelope.error?.details !== undefined) {
      trace(`connect error: code=${code} message=${JSON.stringify(envelope.error.message)?.slice(0, 2_000)} details=${JSON.stringify(envelope.error.details)?.slice(0, 4_000)}`)
    }
    let retryAfterMs = retryDelayFromValue(
      envelope.error?.retryAfter ?? envelope.error?.retry_after,
    )
    let hasRetryInfo = false
    let cursorDetails: CursorErrorDetails | undefined
    if (Array.isArray(envelope.error?.details)) {
      for (const detail of envelope.error.details) {
        if (!detail || typeof detail !== "object") continue
        const record = detail as Record<string, unknown>
        const type = record.type
        if (type === "google.rpc.RetryInfo" || (typeof type === "string" && type.endsWith("/google.rpc.RetryInfo"))) {
          hasRetryInfo = true
          retryAfterMs ??= retryDelayFromValue(
            record.retryDelay ?? record.retry_delay ?? record.value,
          )
        }
        if (type === "aiserver.v1.ErrorDetails" && typeof record.value === "string") {
          cursorDetails ??= decodeCursorErrorDetails(record.value)
        }
      }
    }
    // Cursor CLI shows `${title} ${detail}` and follows its own retry verdict.
    const explanation = [cursorDetails?.title, cursorDetails?.detail].filter(Boolean).join(" ")
    const retryable = cursorCliRetryable(code, cursorDetails)
    const refusal = code === "unauthenticated"
      ? CursorContentRefusalError.from(code, [cursorDetails?.detail, envelope.error?.message])
      : undefined
    if (refusal) return refusal
    // Cursor's final details take precedence over the Connect login code.
    // Only a bare credential rejection is eligible for one forced renewal.
    if (code === "unauthenticated" && retryable !== false) {
      return new CursorAuthError(
        explanation || `Grok Build authentication failed (${code}); reauthenticate with Grok Build`,
        { code, replaySafe: true },
      )
    }
    return new CursorServerError(`Grok Build API error (code=${code})${explanation ? `: ${explanation}` : ""}`, {
      transient: retryable ?? (isTransientGrpcStatus(code) || hasRetryInfo),
      retryable,
      replaySafe: true,
      code,
      cursorError: cursorDetails?.error || undefined,
      retryAfterMs: retryAfterMs === undefined
        ? undefined
        : Math.min(MAX_RETRY_DELAY_MS, retryAfterMs),
    })
  } catch {
    return new CursorProtocolError("Cursor returned a malformed Connect error envelope")
  }
}

// Last known full host todo list per OpenCode session. Run-local
// `session.mirroredTodos` dies with the Run (turn_ended closes the session),
// but merges in later turns still need a base — same shape of problem as the
// tool catalog above, same solution. In-memory only: never enters the prompt,
// RequestContext, or persisted restart state, so the cache prefix is untouched.
// Refreshed on every todo write/read we observe; replaced wholesale, never
// merged, so it tracks host truth instead of accumulating guesses.
const mirroredTodosBySession = new Map<string, Array<Record<string, unknown>>>()

/** Record the authoritative host todo list for an OpenCode session. */
export function rememberMirroredTodos(
  sessionKey: string | undefined,
  todos: ReadonlyArray<Record<string, unknown>>,
): void {
  if (!sessionKey) return
  rememberBounded(mirroredTodosBySession, sessionKey, todos.map(t => ({ ...t })), MAX_TURN_STATE_SESSIONS)
}

/** Copy of the last known host todo list for an OpenCode session, if any. */
export function snapshotMirroredTodosBySession(
  sessionKey: string | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!sessionKey) return undefined
  const todos = mirroredTodosBySession.get(sessionKey)
  return todos ? todos.map((t) => ({ ...t })) : undefined
}

/**
 * Store a bridged/observed full todo snapshot on both the live Run session
 * (for merges later this turn) and the per-OpenCode-session copy (for merges
 * in later turns and across checkpoint resumes).
 */
function storeMirroredTodos(
  session: CursorSession,
  todos: ReadonlyArray<Record<string, unknown>>,
): void {
  session.mirroredTodos = todos.map((t) => ({ ...t }))
  rememberMirroredTodos(session.openCodeSessionId, session.mirroredTodos)
}

function rememberPostCompactionRebase(sessionKey: string): void {
  postCompactionRebaseBySession.delete(sessionKey)
  postCompactionRebaseBySession.add(sessionKey)
  while (postCompactionRebaseBySession.size > MAX_TURN_STATE_SESSIONS) {
    const oldest = postCompactionRebaseBySession.values().next().value as string | undefined
    if (!oldest) break
    postCompactionRebaseBySession.delete(oldest)
  }
}

function normalizePromptIdentity(value: PromptIdentity): PromptIdentity {
  const hostAgent = value.hostAgent?.trim()
  const systemPromptHash = value.systemPromptHash?.trim()
  return {
    ...(hostAgent ? { hostAgent } : {}),
    ...(systemPromptHash ? { systemPromptHash } : {}),
  }
}

function rememberPromptIdentity(sessionKey: string, value: PromptIdentity): void {
  const normalized = normalizePromptIdentity(value)
  if (!normalized.hostAgent && !normalized.systemPromptHash) return
  rememberBounded(promptIdentityBySession, sessionKey, normalized, MAX_TURN_STATE_SESSIONS)
}

/**
 * Prompt identity is diagnostics / persistence only and never drives remint.
 * Kept as a named helper so call sites / tests that still mention identity
 * churn have a single no-op definition.
 */
export function promptIdentityWouldRemint(
  _previous: PromptIdentity,
  _current: PromptIdentity,
): boolean {
  return false
}

/** What the model must hear about an attachment copy that is not where Cursor said it would be. */
function inputCopyNote(requested: string, outcome: { savedAs: string } | { notSaved: string }): string {
  return "savedAs" in outcome
    ? `The copy of an attached image meant for ${requested} was saved as ${outcome.savedAs}, `
      + `because ${requested} holds a different file.`
    : `The copy of an attached image meant for ${requested} was not saved (${outcome.notSaved}), so no file was `
      + "written for it. The image itself is still in this conversation."
}

/** Why an opted-in attachment copy cannot be saved on this session or turn, if it cannot. */
function inputCopyBlockedReason(session: CursorSession): string | undefined {
  if (isHostPlanAgent(session.hostAgent)) return "edits outside the plan file are disabled in plan mode"
  if (session.sessionEditsDenied) return "session permissions deny edits"
  return undefined
}

/**
 * A history import can echo dozens of images. Explain the cache policy once,
 * without inventing a local path or a successful write for any of them.
 */
function silentEchoNote(session: CursorSession): string | undefined {
  if (session.inputImageCopyNoticeSent) return undefined
  session.inputImageCopyNoticeSent = true
  return "Attached images are available directly in this conversation. Do not assume local copies exist in assets/."
}

function unsavedCopyReadReason(requested: string): string {
  return `No copy of the attached image was saved at ${requested}, and the file there, if any, is a different one. `
    + "Use the image attached in this conversation instead of reading this path."
}

function uncertainCopyReadReason(requested: string): string {
  return `This provider cannot confirm that ${requested} is not an attached image's copy it did not save. `
    + "Use the images attached in this conversation instead of reading this path."
}

/**
 * The host read of a path whose attachment copy was not saved. A refusal, an
 * interruption or a failed read stands and is never answered with the
 * attachment. A file holding the attachment's bytes reads as it is (and lifts
 * the guard). Otherwise the read, which the host authorized and ran, returns
 * the attachment itself when its bytes are still in memory, with a note saying
 * so; without them it fails with where the image really is. A managed read the
 * session can no longer vouch for (`echoGuardUncertain`) passes only for a
 * file this provider's saver confirmed there.
 */
function guardedReadOverride(
  session: CursorSession,
  metadata: Record<string, unknown> | undefined,
  result: Pick<ExtractedToolResult, "error" | "refusal" | "interrupted" | "imageHashes">,
): { images?: CursorImageInput[]; error?: string; note?: string } | undefined {
  const guardPath = metadata?.echoGuardPath
  if (typeof guardPath !== "string") return undefined
  if (result.refusal || result.interrupted) return undefined
  const requested = typeof metadata?.path === "string" ? metadata.path : guardPath
  if (metadata?.echoGuardUncertain === true) {
    if (result.error) return undefined
    const read = result.imageHashes?.[0]
    if (read && echoPathConfirmed(session.openCodeSessionId, guardPath, read)) return undefined
    trace("continuation: managed read the session cannot vouch for refused")
    return { error: uncertainCopyReadReason(requested) }
  }
  const guardHash = metadata?.echoGuardHash
  if (typeof guardHash !== "string") return undefined
  if (result.error) return { error: unsavedCopyReadReason(requested) }
  if (result.imageHashes?.[0] === guardHash) {
    releaseEchoGuard(session.openCodeSessionId, guardPath, guardHash)
    return undefined
  }
  const guard = echoGuardFor(session.openCodeSessionId, guardPath)
  trace(`continuation: read of an unsaved attachment copy; attachment ${guard?.data ? "returned" : "unavailable"}`)
  if (guard?.hash === guardHash && guard.data) {
    return {
      images: [{ data: guard.data, mimeType: guard.mime ?? "image/png", filename: path.basename(guardPath) }],
      note: `No copy of the attached image was saved at ${requested}; this read returns the attachment itself, `
        + "from this conversation.",
    }
  }
  return { error: unsavedCopyReadReason(requested) }
}

/** Undefined means no generation. Null means several are open: never discard a possible output. */
function openGenerateImageCallId(session: CursorSession): string | undefined | null {
  let found: string | undefined
  for (const [callId, toolCall] of session.displayToolCalls) {
    if (!toolCall.generate_image_tool_call) continue
    if (found !== undefined) return null
    found = callId
  }
  return found
}

/**
 * Gather a binary write exec's evidence once and decide it
 * (`src/write-dispatch.ts`); the decision is kept with the turn's frame events.
 */
function decideBinaryWrite(
  session: CursorSession,
  binaryWrite: { path: string; data: Uint8Array },
  displayCallId: string | undefined,
  decoded: ServerFrame,
): { facts: BinaryWriteFacts; roots: { workspaceRoot: string; projectDir: string }; generateImageCallId: string | undefined | null } {
  const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
  const projectDir = opencodeProjectDir(path.resolve(workspaceRoot))
  const facts = collectBinaryWriteFacts({
    data: binaryWrite.data,
    requestedPath: binaryWrite.path,
    workspaceRoot,
    projectDir,
    step: decoded.kind === "message" ? decoded.message.writeStep : undefined,
    correlatedCall: !!displayCallId,
    openGenerations: [...session.displayToolCalls.values()].filter((call) => call.generate_image_tool_call).length,
    writeArrival: frameArrival(decoded.frame),
    history: session.historyImages,
  })
  return {
    facts,
    roots: { workspaceRoot, projectDir },
    generateImageCallId: displayCallId ? undefined : openGenerateImageCallId(session),
  }
}

/** A reply Cursor never reads failed only because Cursor had already ended the Run. */
function runEndedBeforeReply(session: CursorSession, error: unknown): boolean {
  return session.stream.isClosed() && (error instanceof CursorRunInterruptedError
    || (error instanceof StreamWriteDrainError && error.cause instanceof CursorRunInterruptedError))
}

function observeCheckpoint(session: CursorSession, bytes: Uint8Array, frame: Frame,
  mode: "active" | "drain" | "cancelling" | "plan-ending") {
  const stats = session.cacheDiagnostics
  if (stats) stats.checkpointUpdates++
  const observation = checkpointObservation(session, frame)
  recordCheckpointedHostNotes(session, bytes)
  if (!session.readOnlyConversation) setCheckpoint(session.conversationId, bytes, observation)
  noteCheckpoint(session.openCodeSessionId, bytes)
  if (mode !== "plan-ending") acceptResumeCheckpoint(session, bytes, frame)
  markEarlySteersCheckpointed(session.openCodeSessionId, session.sessionId)
  noteRunImageCheckpoint(session, bytes, frame)
  const rawTokenDetails = decodeConversationTokenDetails(bytes)
  if (observation.bypass && rawTokenDetails) session.occupancyMediaAfterFrame = undefined
  const tokenDetails = rawTokenDetails?.usedTokens === 0 ? rawTokenDetails : checkpointTokenDetails(session.conversationId, bytes)
  const keepOccupancy = (mode === "cancelling" || mode === "plan-ending") && tokenDetails?.usedTokens === 0
    && (session.tokenDetails?.usedTokens ?? 0) > 0
  if (tokenDetails && !keepOccupancy) {
    if (stats) stats.tokenDetailUpdates++
    session.tokenDetails = tokenDetails
    session.tokenDetailsFresh = true
  }
  return { rawTokenDetails, tokenDetails }
}

function noteRunImageCheckpoint(session: CursorSession, checkpoint: Uint8Array, frame: Frame): void {
  if (!session.historyImages || !session.openCodeSessionId) return
  noteHistoryImageCheckpoint(
    session.historyImages,
    session.openCodeSessionId,
    session.conversationId,
    checkpoint,
    frameArrival(frame),
  )
}

/** A resumed model step cannot replay a result or follow-up absent from its checkpoint. */
function invalidateResumeCheckpoint(session: CursorSession, afterFrame = lastFrameArrival(), hostResult = false): void {
  session.resumeCheckpoint = undefined
  session.resumeCheckpointImages = undefined
  // A later result cannot make an earlier uncheckpointed follow-up appear
  // represented in this call's host history. Only a new checkpoint clears it.
  session.checkpointRevokedByHostResult = hostResult
    && (!session.checkpointRevoked || session.checkpointRevokedByHostResult === true)
  session.checkpointRevoked = true
  session.resumeCheckpointAfterFrame = afterFrame
}

/** A queued checkpoint predating a delivered result still describes the old step. */
function acceptResumeCheckpoint(session: CursorSession, bytes: Uint8Array, frame: Frame): void {
  trace(`recovery: checkpoint hostSessionId=${session.openCodeSessionId} sessionId=${session.sessionId} ` +
    `arrival=${frameArrival(frame)} after=${session.resumeCheckpointAfterFrame ?? 0} revoked=${!!session.checkpointRevoked}`)
  // A pre-result checkpoint can arrive late over the network. Receipt order
  // alone cannot prove it contains a result; wait for the server's completion.
  if (session.unacknowledgedHostResults?.length) {
    trace(`recovery: checkpoint-unacknowledged hostSessionId=${session.openCodeSessionId} sessionId=${session.sessionId} ` +
      `results=${session.unacknowledgedHostResults.length}`)
    return
  }
  const arrived = frameArrival(frame)
  if (session.resumeCheckpointAfterFrame !== undefined && arrived !== undefined
    && arrived <= session.resumeCheckpointAfterFrame) return
  session.resumeCheckpoint = Uint8Array.from(bytes)
  session.resumeCheckpointImages = session.historyImages
    ? historyImagesHeldAt(session.historyImages, arrived)
    : undefined
  session.checkpointRevoked = false
  session.checkpointRevokedByHostResult = false
  if (session.checkpointMissingToolResults) markCheckpointMissingToolResults(session, false)
  session.resumeCheckpointAfterFrame = undefined
}

/**
 * A tool result reached Cursor, or a later checkpoint holds it. Recorded with the
 * conversation as it happens: however the Run ends, a restart included, the next
 * turn or compaction knows that the checkpoint lacks the result.
 */
function markCheckpointMissingToolResults(session: CursorSession, missing: boolean): void {
  const { openCodeSessionId, conversationId } = session
  session.checkpointMissingToolResults = missing
  if (openCodeSessionId && isActiveConversationBinding(openCodeSessionId, conversationId)) {
    noteUnsavedResults(openCodeSessionId, conversationId, missing)
  }
}

/** The session's last turn was cut before a checkpoint held the tool results Cursor received in it. */
function hasUnsavedResults(sessionKey: string): boolean {
  const step = getTurnProvenance(sessionKey)
  return !!step?.unsavedResults && step.conversationId === peekConversationId(sessionKey)
}

/** Host history holds a finished result of a call whose Run was lost, or of a rebuild without a checkpoint yet. */
function hasLostRunResults(sessionKey: string, results: readonly ExtractedToolResult[]): boolean {
  const conversationId = peekConversationId(sessionKey)
  // An interrupted call has no result the model misses: the checkpoint stays usable.
  // The host marks the result itself, except a stopped shell.
  const finished = new Set(results.flatMap((result) =>
    result.interrupted || isStoppedShellFailure(result.toolName, result.error) ? [] : [`${result.sessionId}:${result.execId}`]))
  return lacksLostRunResults(sessionKey, conversationId, finished, !!conversationId && !!getCheckpoint(conversationId)?.length)
}

/** Both the normal pump and terminal drain consume result acknowledgements. */
function acknowledgeHostResults(session: CursorSession, lifecycle: ReplayToolLifecycle | undefined, frame: Frame): void {
  if (lifecycle?.kind !== "completed" || !session.unacknowledgedHostResults?.length) return
  const arrived = frameArrival(frame)
  session.unacknowledgedHostResults = session.unacknowledgedHostResults.filter(result =>
    result.callId !== lifecycle.callId || (arrived !== undefined && arrived <= result.afterFrame))
  trace(`recovery: host-result-completion hostSessionId=${session.openCodeSessionId} sessionId=${session.sessionId} ` +
    `callId=${lifecycle.callId.replace(/\r?\n/g, "\\n")} unacknowledged=${session.unacknowledgedHostResults.length}`)
}

/** `resumeCheckpoint` is set only by a checkpoint this Run received. */
function confirmRunImagesAtTurnEnd(session: CursorSession): void {
  if (!session.historyImages || !session.openCodeSessionId) return
  confirmHistoryImagesAtTurnEnd(
    session.historyImages,
    session.openCodeSessionId,
    session.conversationId,
    session.resumeCheckpoint,
  )
}

/** Test helper: the release `startSession` performs, then the host-note stores. */
export function releaseHostNoteInjectionsForTests(sessionKey: string): {
  inFlight: string[][]
  undelivered: string[]
} {
  releaseHostNoteInjections(sessionKey, "run-closed")
  return {
    inFlight: [...(hostNoteInjectionsBySession.get(sessionKey)?.values() ?? [])].map((entry) => entry.notes),
    undelivered: undeliveredHostNotes(sessionKey),
  }
}

type V3Part = LanguageModelV3StreamPart

export function createCursorLanguageModel(
  modelId: string,
  providerId: string,
  options: CreateCursorOptions,
): LanguageModelV3 {
  // Host Path.cache / explicit override wins over XDG heuristics for this process.
  if (options.cacheDir) setHostCacheDirOverride(options.cacheDir)
  // Prepare restart storage and schedule bounded background maintenance. Session
  // hydration awaits directory readiness only, never the directory-wide sweep.
  void initializeConversationPersistence(opencodeGlobalCacheDir()).catch((error) => {
    trace(`conversation persistence: startup load failed: ${String(error)}`)
  })
  // Credential resolution and session setup can fail before a stream exists.
  // Both public entrypoints must project those failures just like pump errors.
  const doStream = async (callOptions: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> => {
    // Keep the wire adapter's existing namespace for saved options. Explicit
    // Grok Build settings take precedence when both namespaces are present.
    const settings = callOptions.providerOptions
    if (settings?.grokbuild) {
      callOptions = {
        ...callOptions,
        providerOptions: { ...settings, cursor: { ...settings.cursor, ...settings.grokbuild } },
      }
    }
    callOptions = restoreSelectedVideos(callOptions,
      resolveCursorWireModelId(callOptions.providerOptions?.cursor, modelId), options.nativeMedia)
    const retryPolicy = resolveRetryPolicy(options.retry)
    // A `session.generate` call spends and clears none of the session's turn budget.
    const budgetSessionKey = isSessionGenerateCall(callOptions) ? undefined : opencodeSessionKey(callOptions)
    // Title generation may have exactly the same prompt as the parent. Wait
    // until we know who owns this step to reserve a budget, then keep it even
    // across offline setup retries. A call without a host session also needs
    // one persistent budget for every setup attempt.
    let budget: RetryBudget | undefined
    const admission = {
      sideRun: false,
      includePriorResults: false,
      budget: (): RetryBudget => budget ??= turnRetryBudget(
        budgetSessionKey, (admission.sideRun ? "helper:" : "") + retryTurnKey(callOptions.prompt),
      ),
    }
    const requestedAt = Date.now()
    let outage: OfflineWait | undefined
    for (;;) {
      try {
        return await doStreamImpl(modelId, options, callOptions, retryPolicy, admission, requestedAt)
      } catch (error) {
        const retryBudget = admission.budget()
        try {
          if (error instanceof CursorLocalCancellationError || callOptions.abortSignal?.aborted) {
            forgetRetryBudget(budgetSessionKey, retryBudget)
            throw new CursorLocalCancellationError("Cursor Run setup cancelled", error)
          }
          // Already shaped for the host: a context-overflow 413 must keep its
          // status so the host compacts instead of retrying.
          if (APICallError.isInstance(error)) throw error
          // A local rejection must reach the host intact so its next request
          // can distinguish a rejected attachment from a transient failure.
          if (UnsupportedFunctionalityError.isInstance(error) && error.message.startsWith(MEDIA_REJECTION_PREFIX)) {
            forgetRetryBudget(budgetSessionKey, retryBudget)
            throw error
          }
          const failure = toCursorProviderError(error, { replaySafe: true, fallback: "Cursor Run setup failed" })
          // A laptop with no network must not burn the 10-attempt budget. OpenCode
          // stops the turn once this throws, so the wait stays inside the provider.
          if (failure.replaySafe && waitsForNetwork(failure, retryPolicy)) {
            outage ??= startOfflineWait()
            trace(`Run setup offline: code=${failure.code ?? "none"} attempt=${outage.attempts + 1} ` +
              `err=${failure.message} — waiting for the network`)
            retryBudget.stallStartedAt = undefined
            try {
              await waitForNetwork(outage, failure, {
                signal: callOptions.abortSignal,
                stoppedWithSessionId: budgetSessionKey,
                requestedAt,
              })
            } catch (waitError) {
              if (waitError instanceof CursorLocalCancellationError || callOptions.abortSignal?.aborted) {
                forgetRetryBudget(budgetSessionKey, retryBudget)
              }
              throw waitError
            }
            continue
          }
          if (!failure.replaySafe && (failure.transient || failure.origin === "transport")) {
            throw retrySuppressedError(failure, "while opening the Run", retryBudget.retries + 1, retryPolicy.maxAttempts ?? 14)
          }
          if (!failure.transient) throw failure
          reserveRetry(retryBudget, failure, retryPolicy.maxAttempts)
          throw hostRetryError(failure, true)
        } catch (terminal) {
          throw hostFacingError(terminal)
        }
      }
    }
  }
  return {
    specificationVersion: "v3",
    provider: providerId,
    modelId,
    supportedUrls: {},

    doStream,

    async doGenerate(callOptions: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
      const result = await doStream(callOptions)
      const parts: V3Part[] = []
      const reader = result.stream.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.type === "error") throw value.error
        parts.push(value)
      }
      return foldStreamParts(parts)
    },
  }
}

/**
 * The region-specific Run stream origin, resolved once per process (memoized
 * in agent-url.ts). Explicit agent host overrides skip GetServerConfig but
 * still go through the Cursor agent-host allowlist.
 */
async function resolveRunAgentBaseUrl(token: string, options: CreateCursorOptions): Promise<string> {
  return resolveExplicitAgentBaseURL(options) ?? await resolveAgentUrl(token, {
    apiBaseURL: resolveApiBaseURL(options),
    telemetryEnabled: resolveTelemetryEnabled(options),
  })
}

/** Bearer token for a new Run from whichever single credential source `options` carries. */
function resolveRunBearerToken(options: CreateCursorOptions, forceRefresh = false): Promise<string> {
  return resolveBearerToken({
    getAccessToken: options.getAccessToken,
    accessToken: options.accessToken,
    apiKey: options.apiKey,
    baseUrl: resolveApiBaseURL(options),
    forceRefresh,
  })
}

/**
 * The credential of one host call. Each Run the call opens asks it for a token,
 * so a Run never starts on one that expired while an earlier Run or a held tool
 * was in progress: a host `getAccessToken` (or the apiKey exchange) renews it.
 */
type CallCredential = {
  token: () => Promise<string>
  /** Cursor rejected the last token: the next one is force-renewed. False when the source cannot renew, or already did in this call. */
  renewRejected: () => boolean
}

function callCredential(options: CreateCursorOptions): CallCredential {
  let renewable = Boolean(options.getAccessToken)
    || (!options.accessToken && options.apiKey !== undefined && isExchangeableApiKey(options.apiKey))
  let forceRefresh = false
  return {
    async token() {
      const token = await resolveRunBearerToken(options, forceRefresh)
      forceRefresh = false
      return token
    },
    renewRejected() {
      if (!renewable) return false
      renewable = false
      forceRefresh = true
      return true
    },
  }
}

// ── Native compaction (Cursor CLI `/summarize`) ──
//
// Cursor summarizes the session's own conversation with `summarize_action`
// (issue 203; private live run 2026-11-28):
// - idle conversation that holds the host history → summarize it in place;
// - a Run held mid-turn (Cursor waits on tool results) → finish that turn
//   with the results the host has, as a fresh turn would, then summarize in
//   place. Cursor CLI never compacts a busy conversation from the client, and
//   neither host continues the held Run after compacting: OpenCode 1.x adds a
//   synthetic user message, OpenCode 2 a `<conversation-checkpoint>` one;
// - Cursor does not hold the host history (no checkpoint, uncheckpointed
//   request, another model answered, a host rewrite) → import the history as
//   earlier user turns into a fresh conversation, then summarize that.

/** The user text of a history-import turn; its reply is discarded. */
export const HISTORY_IMPORT_ACK = "The earlier turns above are this session's conversation so far, imported from OpenCode. Reply only: OK"

export type CompactionMode = "live" | "import"

/**
 * The cancel result for an exec still pending when a compaction ends its turn
 * without a result for it. The host may have run the tool, so it is no claim
 * either way.
 */
export const COMPACTION_PENDING_CANCEL_REASON =
  "OpenCode compacted the conversation before this tool result reached you; the tool may have run. " +
  "Re-check the state it changes before relying on it."

/**
 * The user text of the first Run after a compaction when the host's request
 * carries only its copy of the summary (OpenCode 2 mid-turn): the turn goes on.
 */
export const COMPACTION_CONTINUE_TEXT =
  "Continue the task from the conversation summary. Do not repeat completed work."

type CompactionTarget = {
  agentBaseUrl: string
  cursorModelId: string
  parameterValues: ModelParameterValue[]
  maxMode: boolean
}

async function resolveCompactionTarget(
  modelId: string,
  options: CreateCursorOptions,
  callOptions: LanguageModelV3CallOptions,
  credential: CallCredential,
): Promise<CompactionTarget> {
  const agentBaseUrl = await resolveRunAgentBaseUrl(await credential.token(), options)
  const providerOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  const picked = extractCursorVariantParameters(providerOptions)
  const cursorModelId = resolveCursorWireModelId(providerOptions, modelId)
  const hintMaxMode = !!(providerOptions?.maxMode ?? false)
  const modelInfo = (await loadAvailableModels(opencodeGlobalCacheDir(), options))?.find((m) => m.id === cursorModelId)
  const parameterValues = resolveVariantParameters(modelInfo, {
    reasoningEffort: typeof providerOptions?.reasoningEffort === "string" ? providerOptions.reasoningEffort : undefined,
    maxMode: hintMaxMode,
    picked,
  })
  const maxMode = resolveVariantMaxMode(parameterValues, { picked, maxMode: hintMaxMode, model: modelInfo })
  return { agentBaseUrl, cursorModelId, parameterValues, maxMode }
}

/**
 * Inbound silence limit for a summarize Run. Production leaves this unset so
 * the Run uses the transport's read-idle default. Tests set a short limit for
 * a stream that never sends a frame.
 */
let summarizeReadIdleMsForTests: number | undefined

/** Summarize Runs per compaction: the first, and one more after an unusable summary. */
const MAX_SUMMARY_ATTEMPTS = 2

export function setSummarizeReadIdleMsForTests(ms: number | undefined): void {
  summarizeReadIdleMsForTests = ms
}

/**
 * One `summarize_action` Run on a conversation the provider holds. A completed
 * summary's checkpoint becomes the conversation's own, and the snapshot is saved.
 */
async function runSummarizeAction(input: {
  target: CompactionTarget
  credential: CallCredential
  options: CreateCursorOptions
  sessionKey: string | undefined
  conversationId: string
  checkpoint: Uint8Array
  /**
   * OpenCode 1.x replays the summary as the latest assistant message: record
   * it as this provider's step on this conversation id, before the snapshot
   * save, so another copy or a restart does not take it for foreign history.
   */
  recordStepFor?: string
  idleShellNotices?: readonly string[]
  expectedLostRequest?: ReturnType<typeof peekLostRequest>
  /** A pending user turn that will no longer be visible in the summarized history. */
  unsentRequest?: string
  signal?: AbortSignal
  requestedAt: number
}): Promise<string> {
  const { target, sessionKey, conversationId } = input
  const requestContext = getLatestRequestContext(conversationId) ?? {}
  // Each attempt is a new Run with its own run id, on the same checkpoint.
  const request = () => buildRunRequest({
    text: "",
    modelId: target.cursorModelId,
    conversationId,
    conversationGroupId: resolveConversationGroupId(sessionKey, conversationId),
    conversationState: input.checkpoint,
    parameterValues: target.parameterValues,
    maxMode: target.maxMode,
    action: "summarize",
  })
  trace(`summarize: conversationId=${conversationId} model=${target.cursorModelId} ` +
    `checkpointBytes=${input.checkpoint.length}`)
  // The whole Run follows a host Stop, not only its upload: OpenCode 2's
  // compaction hook has no abort signal, and this Run is not in sessionManager,
  // whose Stop handling covers turn Runs. A Stop before or during the summary
  // cancels it, and nothing it returned is kept.
  const stop = new AbortController()
  const stopNow = () => { if (!stop.signal.aborted) stop.abort() }
  const previousStop = sessionKey ? hostInterrupts.get(sessionKey) : undefined
  if (input.signal?.aborted || (previousStop && previousStop.reason !== "shutdown" && input.requestedAt < previousStop.at)) {
    stopNow()
  }
  input.signal?.addEventListener("abort", stopNow, { once: true })
  const unsubscribe = onHostInterrupt((stoppedSessionId, reason, at) => {
    if (reason !== "shutdown" && stoppedSessionId && stoppedSessionId === sessionKey && input.requestedAt < at) stopNow()
  })
  let latestCheckpoint: Uint8Array | undefined
  let result: Awaited<ReturnType<typeof pumpSummarizeRun>> | undefined
  try {
    // An unusable summary (issue #208: `[toxicity=0]<bos>`) is asked for once
    // more; a second one fails the compaction and the checkpoint stays.
    for (let attempt = 1; !result;) {
      if (stop.signal.aborted) throw new CursorLocalCancellationError("Cursor summary cancelled")
      latestCheckpoint = undefined
      try {
        const stream = await openRunWithRequest(await input.credential.token(), {
          baseURL: target.agentBaseUrl,
          headers: input.options.headers,
        }, request(), "summarize", {
          signal: stop.signal,
          stoppedWithSessionId: sessionKey,
          requestedAt: input.requestedAt,
          preserveLostRequest: true,
          verifiedConnection: true,
          ...(summarizeReadIdleMsForTests !== undefined ? { readIdleMs: summarizeReadIdleMsForTests } : {}),
        })
        result = await pumpSummarizeRun(stream, {
          conversationId,
          blobs: { conversationId },
          requestContext,
          heartbeatMs: resolveContinuationPolicy(input.options.continuation).heartbeatMs,
          signal: stop.signal,
          cancelGraceMs: HOST_INTERRUPT_GRACE_MS,
          onCheckpoint: (bytes) => { latestCheckpoint = bytes },
        }, { endStreamError: connectFrameError })
      } catch (error) {
        if (stop.signal.aborted) throw error
        if (isRejectedCredentialError(error) && input.credential.renewRejected()) {
          trace(`summarize: credential rejected conversationId=${conversationId} err=${error.message} — renewing the token and asking again`)
          continue
        }
        if (!(error instanceof CursorUnusableSummaryError) || attempt >= MAX_SUMMARY_ATTEMPTS) throw error
        trace(`summarize: unusable summary conversationId=${conversationId} attempt=${attempt}: ${error.message}; asking again`)
        attempt++
      }
      if (stop.signal.aborted) throw new CursorLocalCancellationError("Cursor summary cancelled")
    }
    if (sessionKey) await restoreSessionState(sessionKey, opencodeGlobalCacheDir())
    if (stop.signal.aborted) throw new CursorLocalCancellationError("Cursor summary cancelled")
  } catch (error) {
    // A failed summary ends the compaction. Replay-safe offline failures still
    // wait in doStream; every other failure, including a Connect end-stream and
    // a stream that never sends a frame, is final. OpenCode must not retry it
    // or treat it as a context overflow.
    // A Stop can race a transport failure. The pump reports that failure as it
    // happened; this is the layer that keeps it a cancellation.
    if (stop.signal.aborted || error instanceof CursorLocalCancellationError) {
      throw error instanceof CursorLocalCancellationError
        ? error
        : new CursorLocalCancellationError("Cursor summary cancelled", error)
    }
    if (error instanceof CursorSummarizeError || isOfflineFailure(error)) throw error
    const message = error instanceof Error ? error.message : "Cursor summary failed"
    throw new CursorSummarizeError(message, { cause: error })
  } finally {
    unsubscribe()
    input.signal?.removeEventListener("abort", stopNow)
  }
  // Only a summary that completed replaces the conversation's checkpoint.
  if (sessionKey && (!isActiveConversationBinding(sessionKey, conversationId)
    || getCheckpoint(conversationId) !== input.checkpoint
    || peekLostRequest(sessionKey) !== input.expectedLostRequest
    || pendingHostHistoryRewrite(opencodeGlobalCacheDir(), sessionKey) !== undefined
    || postCompactionRebaseBySession.has(sessionKey)
    || sessionManager.findOpenByOpenCodeSessionId(sessionKey)
    || sessionManager.hasOpenRunElsewhere(sessionKey))) {
    throw new CursorSummarizeError("Cursor compaction: this session changed during the summary", { failure: "session-changed" })
  }
  if (latestCheckpoint) setCheckpoint(conversationId, latestCheckpoint)
  trace(`summarize: done conversationId=${conversationId} source=${result.source} chars=${result.summary.length}`)
  if (sessionKey && input.recordStepFor) {
    beginEmittedStep(sessionKey, input.recordStepFor)
    recordEmittedPart(sessionKey, input.recordStepFor, { type: "text-delta", delta: result.summary })
    finishEmittedStep(sessionKey, input.recordStepFor)
  } else if (sessionKey) {
    noteHistorySummarized(sessionKey, conversationId)
  }
  if (sessionKey) {
    // A summary update alone gives the host text but leaves Cursor's checkpoint unchanged.
    if (latestCheckpoint && checkpointKey(latestCheckpoint) !== checkpointKey(input.checkpoint)) {
      rememberBounded(answeredSummaryBySession, sessionKey,
        { checkpointKey: checkpointKey(latestCheckpoint), summary: result.summary }, MAX_TURN_STATE_SESSIONS)
      // The replaced checkpoint held these notes, and the summary need not.
      deferCheckpointHostNotes(sessionKey)
      // Chronological instruction/agent updates lived on that checkpoint too.
      reopenContextAdmissionAfterSummary(conversationId)
    } else {
      answeredSummaryBySession.delete(sessionKey)
    }
    // OpenCode can compact instead of sending a wake's first model request.
    // Save its notices with the new checkpoint before the host drops that history.
    if (input.idleShellNotices?.length) {
      const queued = new Set(undeliveredHostNotes(sessionKey))
      const notes = filterHostBackgroundResultNotes(
        sessionKey, [...new Set(input.idleShellNotices)].filter((note) => !queued.has(note)), { deferToNextTurn: true },
      )
      if (notes.length) appendUndeliveredHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
    }
    if (input.unsentRequest) {
      rememberLostRequest({ sessionKey, conversationId, checkpoint: getCheckpoint(conversationId), text: input.unsentRequest, unsent: true })
    } else clearActiveTurnRequest(sessionKey)
    // Summarized images are no longer in Cursor's context; the host's tail resends its own.
    forgetHeldHistoryImages(sessionKey)
    const identity = promptIdentityBySession.get(sessionKey)
    await persistConversationState(opencodeGlobalCacheDir(), {
      sessionKey,
      conversationId,
      requestContext,
      toolCatalog: snapshotToolCatalog(sessionKey),
      hostAgent: identity?.hostAgent,
      systemPromptHash: identity?.systemPromptHash,
      ...sessionHostNotes(sessionKey),
    }).catch((error) => {
      trace(`summarize: snapshot save failed sessionKey=${sessionKey}: ${String(error)}`)
    })
  }
  return result.summary
}

type CompactionImport = {
  answer?: ImportedStep
  answeredSteers?: Set<EarlySteer>
  seededText?: string
  seededShellNotices?: string[]
}

type HostCompactionInput = {
  modelId: string
  options: CreateCursorOptions
  callOptions: LanguageModelV3CallOptions
  history: LanguageModelV3CallOptions["prompt"]
  /** The host replays the summary as an assistant message (OpenCode 1.x). */
  recordStep: boolean
  retryPolicy: CursorRetryPolicy
  requestedAt: number
}

/**
 * Summarize the session's Cursor conversation for a host compaction. `history`
 * is the host transcript to import when Cursor does not hold it (Decision B).
 */
export async function summarizeForHostCompaction(
  input: HostCompactionInput,
): Promise<{ summary: string; mode: CompactionMode; conversationId: string }> {
  const { modelId, options, callOptions, requestedAt } = input
  const sessionKey = opencodeSessionKey(callOptions)
  const cacheDir = opencodeGlobalCacheDir()
  const credential = callCredential(options)
  const signal = callOptions.abortSignal
  const assertNotStopped = () => {
    const stop = sessionKey ? hostInterrupts.get(sessionKey) : undefined
    if (signal?.aborted || (stop && stop.reason !== "shutdown" && requestedAt < stop.at)) {
      throw new CursorLocalCancellationError("Cursor summary cancelled")
    }
  }
  if (sessionKey) beginShellCompletionCompaction(sessionKey)
  try {
    assertNotStopped()
    const target = await resolveCompactionTarget(modelId, options, callOptions, credential).catch((error: unknown) => {
      markCompactionFailure(error, "run-target")
      throw error
    })
    assertNotStopped()
    return await summarizeForHostCompactionBody(input, {
      sessionKey, cacheDir, credential, target, signal, assertNotStopped, requestedAt,
    })
  } finally {
    if (sessionKey) endShellCompletionCompaction(sessionKey)
  }
}

async function summarizeForHostCompactionBody(
  input: HostCompactionInput,
  ctx: {
    sessionKey: string | undefined
    cacheDir: string
    credential: ReturnType<typeof callCredential>
    target: Awaited<ReturnType<typeof resolveCompactionTarget>>
    signal: AbortSignal | undefined
    assertNotStopped: () => void
    requestedAt: number
  },
): Promise<{ summary: string; mode: CompactionMode; conversationId: string }> {
  const { modelId, options, callOptions } = input
  const { sessionKey, cacheDir, credential, target, signal, assertNotStopped, requestedAt } = ctx
  let omittedLostText: string | undefined
  let lostRequestMessages: readonly number[] | undefined
  let priorSteers: readonly EarlySteer[] = []
  let historyReplaced = false
  let waiting: string | undefined
  let unsent: string | undefined
  let previous: {
    conversationId: string
    checkpoint: Uint8Array | undefined
    rewrite: string | undefined
    lost: ReturnType<typeof peekLostRequest>
  } | undefined

  if (sessionKey) {
    const cursorOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
    const rewrite = pendingHostHistoryRewrite(cacheDir, sessionKey)
    if (rewrite !== undefined) {
      await awaitHostHistoryRewrite(cacheDir, sessionKey)
      if (pendingHostHistoryRewrite(cacheDir, sessionKey) !== rewrite) {
        throw new CursorSummarizeError("Cursor compaction: the history rewrite changed before import", { failure: "session-changed" })
      }
    }
    assertNotStopped()
    // Another module copy holds this session's Run: one from an earlier plugin
    // load, or another Location's. Its checkpoint and blobs are not here, so it
    // saves and closes its Run first, and this copy reads the snapshot it left.
    // A Run that was waiting on tool results is not complete: import.
    let handedOverUnfinished = false
    if (sessionManager.hasOpenRunElsewhere(sessionKey)) {
      const handoff = await requestRunHandoff(MODULE_COPY_ID, sessionKey)
      trace(`summarize: run hand-off sessionKey=${sessionKey} released=${handoff.released} busy=${handoff.busy} unfinished=${handoff.unfinished}`)
      if (handoff.busy || sessionManager.hasOpenRunElsewhere(sessionKey)) {
        throw new CursorSummarizeError("Cursor compaction: this session's Run is open in another OpenCode location", { failure: "run-owner" })
      }
      handedOverUnfinished = handoff.unfinished
      await restoreSessionState(sessionKey, cacheDir)
      assertNotStopped()
    }
    const held = sessionManager.findOpenByOpenCodeSessionId(sessionKey)
    // A rewrite the turn path would reset for: still pending, restored from a
    // snapshot, or announced on this call. The host replaced the history, so a
    // Run still waiting on tools belongs to the discarded conversation.
    historyReplaced = rewrite !== undefined || postCompactionRebaseBySession.has(sessionKey)
      || cursorOptions?.[CURSOR_HISTORY_REWRITE_OPTION] === true
    let unfinished = handedOverUnfinished
    // A held turn can end without incorporating the host's tool results.
    let drainedHeldTurn = false
    if (held && !held.closed && historyReplaced) {
      const superseded = sessionManager.openSessionsStoppedWith(sessionKey)
        .filter((open) => open.openCodeSessionId === sessionKey)
      if (superseded.some((open) => sessionManager.isActivelyPumping(open))) {
        throw new CursorSummarizeError("Cursor compaction: this session's Run is still busy", { failure: "run-busy" })
      }
      for (const open of superseded) {
        appendUndeliveredHostNotes(sessionKey, takeHostNoteInjections(open))
        sessionManager.close(open, "superseded-by-new-run")
      }
    } else if (held && !held.closed) {
      // Cursor is inside a turn (the held Run waits on tool results). Neither host
      // continues that Run after compacting, and Cursor CLI never compacts a busy
      // conversation from the client, so end the turn the way a fresh turn would:
      // deliver the results the host has, cancel the rest and drain to
      // `turn_ended`. Then the conversation is idle and summarizes in place.
      const prepared = await preparePriorSessionForFreshTurn(sessionKey, {
        toolResults: compactionToolResults(callOptions, input.history),
        cancelReason: COMPACTION_PENDING_CANCEL_REASON,
        // Neither plugin reads session permissions for a compaction call; the held turn's still apply.
        sessionEditsDenied: held.sessionEditsDenied,
        sessionPermissionsUnavailable: held.sessionPermissionsUnavailable,
      }).catch((error: unknown) => {
        markCompactionFailure(error, "held-run")
        throw error
      })
      trace(`summarize: ended the held turn sessionKey=${sessionKey} outcome=${prepared}`)
      if (prepared === "busy") {
        throw new CursorSummarizeError("Cursor compaction: this session's Run is still busy", { failure: "run-busy" })
      }
      // Even a terminal drain needs a checkpoint after the acknowledgements
      // for delivered tool results. Import if the checkpoint still lacks them.
      drainedHeldTurn = prepared === "drained" && !held.checkpointMissingToolResults
      unfinished ||= prepared === "settled-only" || (prepared === "drained" && !drainedHeldTurn)
      if (prepared === "settled-only") {
        // Only the import brings the host's results over. Should it fail or be
        // stopped, the next turn rebuilds from host history, after a restart too.
        markCheckpointMissingToolResults(held, true)
        await persistRunInProgress(held, "unfinished held turn")
        // A Run that did not end stays open. The import does not supersede it
        // as a new turn's Run would, and is refused beside it.
        sessionManager.close(held, "superseded-by-new-run")
      }
      if (prepared !== "none") await handOverHostAgentModeSwitch(sessionKey, held.sessionId)
    }
    // Every Run of this session is closed now. Notes one took but never
    // checkpointed wait for the next turn, and this compaction's save keeps them.
    releaseHostNoteInjections(sessionKey, "run-closed")
    assertNotStopped()
    const liveId = peekConversationId(sessionKey)
    const checkpoint = getCheckpoint(liveId)
    const lost = peekLostRequest(sessionKey)
    previous = { conversationId: liveId, checkpoint, rewrite, lost }
    // A turn drained here was Cursor's own: its history is not foreign.
    const foreign = checkpoint?.length && !historyReplaced && !drainedHeldTurn
      ? detectForeignHistory({ sessionKey, conversationId: liveId, prompt: input.history })
      : undefined
    // The provider's last step ended in tool calls that no Run took results for
    // (a restart, a lost Run, a host Stop): the checkpoint predates results the host has.
    const step = getTurnProvenance(sessionKey)
    const checkpointIncomplete = step?.conversationId === liveId && (step.checkpointIncomplete || step.unsavedResults)
    const owesResults = !drainedHeldTurn && step?.conversationId === liveId && step.toolCallIds.length > 0 && !step.imported
    // Even a Run that reached turn_ended can leave the request uncheckpointed.
    // Use the same checkpoint identity as the ordinary turn's carry.
    const carried = !historyReplaced
      && lost?.conversationId === liveId && lost.checkpointKey === checkpointKey(checkpoint)
    waiting = carried && lost.unsent ? lost.text : undefined
    const lostRequest = carried && !lost.unsent && !lost.activeTurn
    if (lostRequest) {
      lostRequestMessages = compactionRequestMessages(input.history, lost.text, input.recordStep)
      if (!lostRequestMessages) {
        // The import appends it after the host's messages.
        omittedLostText = lost.text
        lostRequestMessages = [input.history.length]
      }
    }
    // OpenCode 1.x sends a serialized transcript with no assistant messages, so
    // its plugin reports whether the latest answer was Cursor's. Another model's
    // answer, or not knowing, means the checkpoint may miss turns: import.
    const latestAnswer = (callOptions.providerOptions?.cursor as Record<string, unknown> | undefined)
      ?.[CURSOR_COMPACTION_LATEST_ANSWER_OPTION]
    const hostSaysForeign = latestAnswer === "other" || latestAnswer === "unknown"
    unsent = input.recordStep ? undefined : unsentRequest(sessionKey, input.history, {
      checkpointed: !!checkpoint?.length && !lostRequest, midTask: !!held && !historyReplaced,
      omitted: waiting ?? omittedLostText, continueText: COMPACTION_CONTINUE_TEXT,
    })
    // The next turn rebuilds from host history over a steer Cursor never answered
    // (`needsHostHistory`); a summary made in place would be dropped.
    const unansweredSteer = needsHostHistory(sessionKey, undefined)
    if (checkpoint?.length && !historyReplaced && !unfinished && !checkpointIncomplete
      && !foreign && !owesResults && !hostSaysForeign && !lostRequest && !unansweredSteer) {
      const idleShellNotices = !held && !input.recordStep
        ? liveTail(input.history).notes.filter(isShellCompletionNote)
        : undefined
      const summary = await runSummarizeAction({
        target, credential, options, sessionKey, conversationId: liveId, checkpoint, signal, requestedAt,
        idleShellNotices,
        expectedLostRequest: lost,
        unsentRequest: unsent,
        ...(input.recordStep ? { recordStepFor: liveId } : {}),
      })
      return { summary, mode: "live", conversationId: liveId }
    }
    priorSteers = earlySteerRecords(sessionKey)
    trace(`summarize: importing host history first sessionKey=${sessionKey} ` +
      `reason=${historyReplaced ? "host-history-rewrite" : unfinished ? "unfinished-held-turn"
        : checkpointIncomplete ? "incomplete-checkpoint" : foreign ? `foreign-history:${foreign}`
        : owesResults ? "unanswered-tool-calls" : hostSaysForeign ? `latest-answer:${String(latestAnswer)}`
        : lostRequest ? "lost-request" : unansweredSteer ? "unanswered-steer" : "no-checkpoint"}`)
  }

  if (!omittedLostText && !input.history.some((message) => message.role === "user" || message.role === "assistant")) {
    throw new CursorSummarizeError("Nothing to compact yet")
  }
  const cursorOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  const importCall: LanguageModelV3CallOptions = {
    ...callOptions,
    prompt: [
      ...input.history,
      ...(omittedLostText
        ? [{ role: "user" as const, content: [{ type: "text" as const, text: omittedLostText }] }]
        : []),
      { role: "user", content: [{ type: "text", text: HISTORY_IMPORT_ACK }] },
    ],
    tools: callOptions.tools ?? [],
    toolChoice: { type: "none" },
    providerOptions: {
      ...callOptions.providerOptions,
      cursor: {
        ...cursorOptions,
        [CURSOR_COMPACTION_OPTION]: false,
        [CURSOR_COMPACTION_HOOK_OPTION]: undefined,
        // The imported conversation is the session's. A compaction call names the
        // host's `compaction` agent (1.x) or none (2.x), never the session's own.
        [CURSOR_HOST_AGENT_OPTION]: sessionKey ? promptIdentityBySession.get(sessionKey)?.hostAgent : undefined,
      },
    },
  }
  const imports = new Map<string, CompactionImport>()
  let importRun: CursorSession | undefined
  const openImport = async (recovery?: CursorRunRecovery) => {
    assertNotStopped()
    const session = await startSession(modelId, await credential.token(), credential, importCall, options, {
      recovery,
      importHistory: {
        conversations: imports,
        previousId: previous?.conversationId,
        lostRequestMessages,
        priorSteers: historyReplaced || input.recordStep ? [] : priorSteers,
        hostMessageCount: input.history.length,
        missingTurnRequest: !historyReplaced && previous?.lost?.activeTurn
          ? missingCompactionTurnRequest(sessionKey, input.history) : undefined,
      },
      requestedAt,
    }).catch((error: unknown) => {
      // A turn cannot send a request again that Cursor may have received. Each
      // import attempt seeds a conversation of its own, so a cut upload can.
      const cut = error instanceof StreamWriteDrainError && error.cause instanceof CursorTransportError ? error.cause : undefined
      if (cut?.transient) cut.replaySafe = true
      throw cut ?? error
    })
    importRun = session
    cancelIfHostStoppedSince(session)
    return session
  }
  const retryBudget = newRetryBudget()
  const retryPolicy = input.retryPolicy
  const retryOwner = { signal, stoppedWithSessionId: sessionKey, requestedAt }
  // The compaction hook cannot perform a host retry. Own setup failures as
  // well as streamed failures, with one budget for the entire import.
  const openInitialImport = async () => {
    let outage: OfflineWait | undefined
    for (;;) {
      try {
        return await openImport()
      } catch (error) {
        assertNotStopped()
        const failure = toCursorProviderError(error, { replaySafe: true, fallback: "Cursor import setup failed" })
        if (!failure.transient || !failure.replaySafe) throw error
        if (waitsForNetwork(failure, retryPolicy)) {
          outage ??= startOfflineWait()
          await waitForNetwork(outage, failure, retryOwner)
        } else {
          outage = undefined
          reserveRetry(retryBudget, failure, retryPolicy.maxAttempts)
          await sleepForRetry(retryDelayMs(failure, retryBudget.retries, retryPolicy), retryOwner)
        }
      }
    }
  }
  let phase: CompactionFailure = "history-import"
  try {
    const session = await pumpWithRecovery({
      initialSession: await openInitialImport(),
      abortSignal: signal,
      retryPolicy,
      retryBudget,
      recover: openImport,
      renewRejectedCredential: credential.renewRejected,
    })
    if (!session.closed) {
      sessionManager.close(session)
      throw new CursorSummarizeError("Cursor's import turn did not finish")
    }
    const conversationId = session.conversationId
    const checkpoint = getCheckpoint(conversationId)
    if (!checkpoint?.length) throw new CursorSummarizeError("Cursor's import turn returned no checkpoint")
    assertNotStopped()
    if (sessionKey && previous) {
      // The import replaces the previous conversation only after its turn has
      // finished with a checkpoint. Do not overwrite a newer turn or rewrite.
      await restoreSessionState(sessionKey, cacheDir)
      assertNotStopped()
      if (!isActiveConversationBinding(sessionKey, previous.conversationId)
        || getCheckpoint(previous.conversationId) !== previous.checkpoint
        || pendingHostHistoryRewrite(cacheDir, sessionKey) !== previous.rewrite
        || peekLostRequest(sessionKey) !== previous.lost
        || sessionManager.findOpenByOpenCodeSessionId(sessionKey)
        || sessionManager.hasOpenRunElsewhere(sessionKey)) {
        throw new CursorSummarizeError("Cursor compaction: this session changed during the history import", { failure: "session-changed" })
      }
      restoreConversationBinding(sessionKey, conversationId)
      const imported = imports.get(conversationId)
      moveHostNotesToImport(sessionKey, imported?.seededText ?? "")
      reportImportedShellNotices(sessionKey, imported?.seededShellNotices ?? [])
      imports.delete(conversationId)
      clearCompactionConversation(previous.conversationId)
      acknowledgeHostHistoryRewrite(cacheDir, sessionKey)
      postCompactionRebaseBySession.delete(sessionKey)
      dropLostRequest(sessionKey)
      // A failed summary must not lose an earlier pending turn after a rebase.
      if (waiting && unsent) rememberLostRequest({ sessionKey, conversationId, checkpoint, text: unsent, unsent: true })
      // Suppress only an observed host copy that the replacement actually seeded.
      forgetEarlySteerRecords(sessionKey, priorSteers.filter((steer) => !imported?.answeredSteers?.has(steer)))
      steerAnsweringRuns.delete(sessionKey)
      if (imported?.answeredSteers?.size) {
        rememberSteerAnsweringRun(sessionKey, { ...session, openCodeSessionId: sessionKey })
      }
      forgetHeldHistoryImages(sessionKey)
      trackTurnProvenance(sessionKey, conversationId, imported?.answer)
      rememberPromptIdentity(sessionKey, { hostAgent: session.hostAgent, systemPromptHash: session.stableSystemPromptHash })
      await persistTerminalCheckpoint({ ...session, openCodeSessionId: sessionKey })
    }
    phase = "summary-run"
    const summary = await runSummarizeAction({
      target, credential, options, sessionKey, conversationId, checkpoint, signal, requestedAt,
      unsentRequest: unsent,
      expectedLostRequest: sessionKey ? peekLostRequest(sessionKey) : undefined,
      ...(input.recordStep ? { recordStepFor: conversationId } : {}),
    })
    return { summary, mode: "import", conversationId }
  } catch (error) {
    markCompactionFailure(error, phase)
    throw error
  } finally {
    // A host Stop can take ownership of the stream from pumpWithRecovery. Its
    // final drain may still update the staged checkpoint.
    if (importRun) {
      await cancelsInFlight.get(importRun)
      if (!importRun.closed) sessionManager.close(importRun)
    }
    for (const conversationId of imports.keys()) clearCompactionConversation(conversationId)
  }
}

function clearCompactionConversation(conversationId: string): void {
  clearCheckpoint(conversationId)
  clearConversationBlobs(conversationId)
  clearFrozenRequestContext(conversationId)
}

function compactionUserText(text: string, classic: boolean): string {
  if (!classic || !text.startsWith("[User]: ")) return text
  // Serialized 1.x entries include the assistant's reply and tool output.
  return text.slice("[User]: ".length)
    .split(/\n\[(?:Assistant(?: reasoning| tool call)?\]: |Tool (?:result|error)\]: |Attached )/, 1)[0]!
    .trimEnd()
}

/**
 * The indexes of the host messages that hold the lost request: one user message,
 * or successive ones carried into one request; undefined when the host left it out. The request's own turn goes on
 * after it, and an interrupted answer can separate the carried ones, so
 * answers, tool steps and host notes in between do not count. OpenCode 1.x may
 * leave the latest request out of its transcript, so there only the last one
 * can be it: an older request with the same text was answered.
 */
function compactionRequestMessages(
  history: LanguageModelV3CallOptions["prompt"], text: string, classic: boolean,
): number[] | undefined {
  const requests = history.flatMap((message, index) => {
    if (message.role !== "user" || hostTailNote(message)) return []
    const body = compactionUserText(extractUserText(message), classic)
    // OpenCode 1.x serializes notes as `[User]: …`; classify the body so a
    // completion notice cannot hide a lost request (#150).
    if (classic && isCompactionHostNoteText(body)) return []
    return [{ index, text: body }]
  })
  for (let end = requests.length; end > 0; end--) {
    let start = end - 1
    let suffix = requests[start]!.text
    while (start > 0 && suffix.length < text.length) suffix = `${requests[--start]!.text}\n\n${suffix}`
    if (suffix === text) return requests.slice(start, end).map((request) => request.index)
    if (classic) return undefined
  }
  return undefined
}

/**
 * The tool results a compaction call carries for the held Run's pending execs.
 * OpenCode 2's hook passes its messages, results included. OpenCode 1.x's
 * prompt is a serialized transcript without result parts, so its plugin reads
 * the latest step's results from the session (`opencodeCompactionToolResults`).
 */
function compactionToolResults(
  callOptions: LanguageModelV3CallOptions,
  history: LanguageModelV3CallOptions["prompt"],
): ExtractedToolResult[] {
  // Notes OpenCode put after the latest step's results go with them, as on a continuation.
  const trailing = extractTrailingToolResults(history).at(-1)
  const fromPrompt = extractToolResults(history).map((result) =>
    trailing?.notes?.length && result.toolCallId === trailing.toolCallId ? { ...result, notes: trailing.notes } : result)
  const supplied = (callOptions.providerOptions?.cursor as Record<string, unknown> | undefined)
    ?.[CURSOR_COMPACTION_TOOL_RESULTS_OPTION]
  if (!Array.isArray(supplied) || supplied.length === 0) return fromPrompt
  const content = supplied.flatMap((entry) => {
    const result = entry as Record<string, unknown> | null
    const output = result?.output as Record<string, unknown> | undefined
    if (typeof result?.toolCallId !== "string" || typeof result.toolName !== "string") return []
    if ((output?.type !== "text" && output?.type !== "error-text") || typeof output.value !== "string") return []
    return [{ type: "tool-result" as const, toolCallId: result.toolCallId, toolName: result.toolName,
      output: { type: output.type, value: output.value } }]
  })
  const seen = new Set(fromPrompt.map((result) => result.toolCallId))
  const fromSession = extractToolResults([{ role: "tool", content } as LanguageModelV3CallOptions["prompt"][number]])
  return [...fromPrompt, ...fromSession.filter((result) => !seen.has(result.toolCallId))]
}

/**
 * The host history a compaction call carries, for the import (Decision B),
 * without the host's own summary instructions. OpenCode 1.x sends one user
 * message: its serialized transcript inside `<conversation>` (upstream 1.19.6
 * `buildPrompt`), an optional `<prior-summary>`, then its template; the
 * transcript is split at each `[User]:` entry so it fills the 5 prepended
 * turns. A host that sends the conversation as messages gets them all but its
 * final user message (the summary request). Any other single message (a
 * plugin's custom `experimental.session.compacting` prompt) imports whole.
 */
export function compactionCallHistory(prompt: LanguageModelV3CallOptions["prompt"]): LanguageModelV3CallOptions["prompt"] {
  const turns = prompt.filter((message) => message.role !== "system")
  let lastIndex = prompt.length - 1
  while (lastIndex >= 0 && prompt[lastIndex]!.role !== "user") lastIndex--
  if (turns.length > 1 && lastIndex >= 0) return prompt.slice(0, lastIndex)
  const last = lastIndex >= 0 ? prompt[lastIndex] : undefined
  const text = last ? extractUserText(last as unknown as Record<string, unknown>) : ""
  if (!text || text === ".") return []
  const block = (tag: string) => {
    const open = text.indexOf(`<${tag}>\n`)
    const close = text.lastIndexOf(`\n</${tag}>`)
    return open >= 0 && close > open ? text.slice(open + tag.length + 3, close) : undefined
  }
  const conversation = block("conversation")
  const user = (body: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: body }] })
  if (conversation === undefined) return [user(text)]
  const prior = block("prior-summary")
  const entries = conversation.split(/\n\n(?=\[User\]: )/).map((entry) => entry.trim()).filter(Boolean)
  return [...(prior ? [user(`[Summary of the conversation before these turns]\n${prior}`)] : []), ...entries.map(user)]
}

/** The stream a compaction call returns: the summary as text, nothing billed. */
function compactionSummaryStream(summary: string, mode: CompactionMode): ReadableStream<V3Part> {
  return new ReadableStream<V3Part>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] } as V3Part)
      controller.enqueue({ type: "text-start", id: "cursor-summary" })
      controller.enqueue({ type: "text-delta", id: "cursor-summary", delta: summary })
      controller.enqueue({ type: "text-end", id: "cursor-summary" })
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        usage: emptyLanguageModelV3Usage(),
        providerMetadata: {
          copilot: { totalNanoAiu: 0 },
          cursor: { usageVersion: 3, occupancyOnly: true, compactionMode: mode },
        },
      } as V3Part)
      controller.close()
    },
  })
}

/**
 * A compaction call (1.x: the compaction agent's doStream; 2.x: only the
 * hook's own call, since the hook answers the host before its model call).
 */
async function compactionStream(
  modelId: string,
  options: CreateCursorOptions,
  callOptions: LanguageModelV3CallOptions,
  retryPolicy: CursorRetryPolicy,
  requestedAt: number,
): Promise<LanguageModelV3StreamResult> {
  const cursorOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  const hookMark = cursorOptions?.[CURSOR_COMPACTION_HOOK_OPTION]
  if (typeof hookMark === "string" && hookMark !== "hook") {
    // 2.x: the compaction hook declined (background precompute) or failed. A
    // final error, never a 413 or an overflow phrase, so OpenCode neither
    // shrinks nor retries and records `compaction.failed`.
    const reason = cursorOptions?.[CURSOR_COMPACTION_FAILURE_OPTION]
    const failure = hookMark === "failed" && typeof reason === "string" && Object.hasOwn(compactionFailureMessages, reason)
      ? reason as CompactionFailure
      : undefined
    const message = failure
      ? compactionFailureMessages[failure]
      : hookMark === "declined" ? "Cursor compaction declined" : "Cursor compaction failed"
    trace(`compaction: host model call after hook=${hookMark} reason=${failure ?? "-"} — failing without a Run`)
    const cause = new CursorSummarizeError(message, { failure })
    if (!failure) throw cause
    // OpenCode persists the JSON body, not the SDK message. Both strings here
    // come from closed tables, so this needs no remote error text or headers.
    const suffix = compactionReason(cursorOptions?.[CURSOR_COMPACTION_CODE_OPTION])
    throw new APICallError({
      message, cause, url: "cursor://agent.v1.AgentService/Run", requestBodyValues: {},
      statusCode: 400, isRetryable: false, responseHeaders: { "x-should-retry": "false" },
      responseBody: JSON.stringify({ error: { message: message + suffix } }),
    })
  }
  // Failures reject like any Run setup failure (doStream's wrapper): host-shaped,
  // final unless replay-safe and offline, and a Stop is a local cancellation.
  const { summary, mode } = await summarizeForHostCompaction({
    modelId,
    options,
    callOptions,
    history: hookMark === "hook" ? callOptions.prompt : compactionCallHistory(callOptions.prompt),
    // 2.x opens its next request with the summary as a checkpoint message, not an assistant turn.
    recordStep: hookMark !== "hook",
    retryPolicy,
    requestedAt,
  })
  return { stream: compactionSummaryStream(summary, mode) }
}

// An intentionally reduced video catalog still belongs to the main conversation.
function hasNativeVideo(call: LanguageModelV3CallOptions, options: CreateCursorOptions): boolean {
  return !!options.nativeMedia && !call.providerOptions?.cursor?.[GENERATION_OPTION]
    && call.prompt.slice(userBatchStart(call.prompt)).some(message =>
      message.role === "user" && message.content.some(part => part.type === "file" && part.mediaType.startsWith("video/")))
}

async function doStreamImpl(
  modelId: string,
  options: CreateCursorOptions,
  callOptions: LanguageModelV3CallOptions,
  retryPolicy: CursorRetryPolicy,
  admission: { sideRun: boolean; includePriorResults: boolean; budget(): RetryBudget },
  requestedAt: number,
): Promise<LanguageModelV3StreamResult> {
  const sessionKeyForCall = opencodeSessionKey(callOptions)
  // OpenCode 2's `session.generate` (`packages/core/src/session/generate.ts`)
  // never mutates session history, runs tools, or supersedes a held Run.
  const sessionGenerate = !isCompactionCall(callOptions, sessionKeyForCall) && isSessionGenerateCall(callOptions)
  if (!(sessionGenerate && sessionManager.hasOpenRunElsewhere(sessionKeyForCall))) {
    await restoreSessionState(sessionKeyForCall, opencodeGlobalCacheDir())
  }
  if (isCompactionCall(callOptions, sessionKeyForCall)) {
    return compactionStream(modelId, options, callOptions, retryPolicy, requestedAt)
  }
  const rewriteSessionKey = sessionKeyForCall
  const rewriteTools = extractTools(callOptions)
  const directVideo = !sessionGenerate && hasNativeVideo(callOptions, options)
  const reducedHelper = admission.sideRun || (
    !directVideo && !sessionGenerate && !!rewriteSessionKey && rewriteTools.length > 0
    && shouldIsolateInSessionHelper(rewriteSessionKey, rewriteTools, extractToolResults(callOptions.prompt))
  )
  const hostHistoryRewrite = rewriteSessionKey
    && !sessionGenerate
    && !isCompactionCall(callOptions, rewriteSessionKey)
    && computeAllowTools(rewriteTools.length, callOptions.toolChoice)
    // An in-session helper is isolated below and must leave the held parent,
    // and the rebase, to the main turn.
    && !reducedHelper
    && await awaitHostHistoryRewrite(opencodeGlobalCacheDir(), rewriteSessionKey)
  if (hostHistoryRewrite) {
    // A held exec belongs to the history the host just replaced. Its results
    // must seed the compacted prompt, never continue the old server Run.
    for (const held of sessionManager.openSessionsStoppedWith(rewriteSessionKey)) {
      // The rebased seed carries its notes again unless its history already holds them.
      if (held.openCodeSessionId) appendUndeliveredHostNotes(held.openCodeSessionId, takeHostNoteInjections(held))
      sessionManager.close(held, "superseded-by-new-run")
    }
  }
  const hostPrompt = callOptions.prompt
  const withoutAnswered = sessionGenerate
    ? undefined
    : await leaveOutAnsweredEarlySteers(hostPrompt, sessionKeyForCall)
  if (withoutAnswered === "all") return { stream: finishedHostStepStream() }
  if (withoutAnswered) callOptions = { ...callOptions, prompt: withoutAnswered }
  const prompt = callOptions.prompt
  // Every Run this call opens resolves its own token, recovery Runs after a
  // long-held tool included. A held Run being continued keeps the token it was
  // opened with.
  const credential = callCredential(options)
  let prefetchedToken: string | undefined
  const recoveryStop = new AbortController()
  const runSignal = callOptions.abortSignal
    ? AbortSignal.any([callOptions.abortSignal, recoveryStop.signal])
    : recoveryStop.signal
  // pumpWithRecovery owns the complete per-turn attempt budget.  Opening a
  // replacement session here must be a single attempt; otherwise setup retry
  // loops nest inside recovery and `maxAttempts` no longer caps total Runs.
  const openSession = async (startOptions?: { recovery?: CursorRunRecovery; isolate?: boolean }) => {
    const token = prefetchedToken ?? await credential.token()
    prefetchedToken = undefined
    const opened = await startSession(modelId, token, credential, { ...callOptions, abortSignal: runSignal }, options, {
      ...startOptions, requestedAt, includePriorResults: admission.includePriorResults,
    })
    cancelIfHostStoppedSince(opened)
    return opened
  }

  // ── Continuation vs fresh turn ──
  // OpenCode embeds *all* historical tool results in every prompt. Only the
  // trailing tool-message suffix (after the last assistant/user message) is a
  // live continuation. Treating mid-prompt history as continuation caused
  // false "orphaned tool results" errors after Cursor turn_ended and OpenCode
  // started the next step with old tools still in the prompt body.
  // A `session.generate` call is neither: it opens its own Run and leaves the
  // session's held Run, results and notes alone.
  let trailingToolResults = sessionGenerate ? [] : extractTrailingToolResults(prompt)
  let session = sessionGenerate ? undefined : findContinuationSession(trailingToolResults)
  if (sessionGenerate) {
    prefetchedToken = await credential.token()
    session = await openSession()
  }
  if (!sessionGenerate && trailingToolResults.length === 0) {
    const steered = continuationAfterEarlySteers(prompt, opencodeSessionKey(callOptions))
    if (steered) ({ results: trailingToolResults, session } = steered)
  }
  if (!session && trailingToolResults.length > 0) {
    const sessionKey = opencodeSessionKey(callOptions)
    const settled = trailingToolResults.map(result => sessionManager.settledResult(sessionKey, result))
    const last = settled.at(-1)
    if (sessionKey && last && settled.every(turn => turn !== undefined)) {
      const replayNotes = collectHostNoteBodies(trailingToolResults.flatMap(result => result.notes ?? []))
      await saveSettledToolReplay(sessionKey, last.conversationId, callOptions.abortSignal, () => {
        const seen = new Set(undeliveredHostNotes(sessionKey).map(hostNoteHash))
        for (const turn of new Set(settled)) {
          for (const hash of turn.noteHashes) seen.add(hash)
        }
        const notes: string[] = []
        // Counts a completion as reported, so it runs only where the note is kept.
        for (const note of filterHostBackgroundResultNotes(sessionKey, replayNotes)) {
          const hash = hostNoteHash(note)
          last.noteHashes.add(hash)
          if (seen.has(hash)) continue
          seen.add(hash)
          // The replay keeps this note for a real user turn. A wake repeating
          // it can also finish quietly, including after a restart.
          deferShellNotice(sessionKey, note)
          notes.push(note)
        }
        if (notes.length) {
          appendUndeliveredHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
        }
        const recorded = recordSettledToolNotice(sessionKey, last.conversationId, last.notice)
        if (recorded || notes.length) {
          return { hostNote: encodePersistedHostNotes(undeliveredHostNotes(sessionKey)) }
        }
        return undefined
      })
      trace("continuation: host repeated settled tool results — ending without opening a Run")
      return { stream: finishedHostStepStream(last.notice) }
    }
  }
  if (!session && trailingToolResults.length === 0 && await endQuietShellWake(callOptions)) {
    trace("fresh turn: every background notice is already settled — ending without opening a Run")
    return { stream: finishedHostStepStream() }
  }
  // A restarted process cannot resume a CreatePlan interaction from its old
  // checkpoint: it predates persistence/review and could request the write again.
  const mayStartPlanTurn = !isCompactionCall(callOptions, opencodeSessionKey(callOptions))
    && computeAllowTools(extractTools(callOptions).length, callOptions.toolChoice)
  if (!session && interruptedPlanContinuation(prompt, opencodeSessionKey(callOptions), mayStartPlanTurn)) {
    return { stream: finishedHostStepStream(PLAN_INTERRUPTED_NOTICE) }
  }
  const lastResult = trailingToolResults.at(-1)
  admission.sideRun ||= session ? !!session.sideRun
    : lastResult ? sessionManager.wasSideRun(lastResult)
    : reducedHelper || (!mayStartPlanTurn && !directVideo)
  // A call that must open a Run gets its credential before it changes any
  // session state (plan mode, finishing the prior held Run), so a login that
  // cannot be renewed fails the turn without side effects.
  if (!session) prefetchedToken = await credential.token()
  // A host may submit an already rendered plan through its canonical stage
  // tool after the Cursor Run has ended. The next call carries that tool result
  // without a Cursor exec id; reconcile the approved mode before a fresh Run.
  if (
    !sessionGenerate && !admission.sideRun
    && hasApprovedUncorrelatedPlanStageResult(prompt)
    && !sessionEditsDeniedFromCallOptions(callOptions)
    && !sessionPermissionsUnavailableFromCallOptions(callOptions)
  ) {
    setActiveCursorMode(opencodeSessionKey(callOptions), "agent")
  }

  if (session && !sessionGenerate) {
    // Write pending results onto the held-open Run. A dead stream closes the
    // session and returns undefined so we fall through to history rebase
    // instead of pumping a connection that can no longer accept writes.
    const tailMedia = trailingToolResults.reduce((n, r) => n + (r.media?.length ?? 0), 0)
    trace(`continuation: prompt-tail mediaParts=${tailMedia} roles=${describePromptTail(prompt)}`)
    const held = session
    const cancelled = () => new CursorLocalCancellationError("Cursor continuation upload cancelled")
    const cancelUpload = () => {
      dropLostRequest(held.openCodeSessionId)
      sessionManager.close(held, "host-interrupted", cancelled())
    }
    const signal = callOptions.abortSignal
    signal?.addEventListener("abort", cancelUpload, { once: true })
    try {
      if (signal?.aborted) {
        cancelUpload()
        throw cancelled()
      }
      // Like Cursor CLI, tool images reach the Run whatever AvailableModels
      // says. Decoding is part of the upload: a Stop during it closes the Run.
      const results = await decodeTrailingToolImages(held, trailingToolResults, signal)
        .catch((error: unknown) => { throw signal?.aborted ? cancelled() : error })
      session = await deliverContinuationResults(held, results, {
        hostAgent: hostAgentFromCallOptions(callOptions),
        sessionEditsDenied: sessionEditsDeniedFromCallOptions(callOptions),
        sessionPermissionsUnavailable: sessionPermissionsUnavailableFromCallOptions(callOptions),
      })
      // Cancellation is not a failed delivery to rebase and upload again.
      if (signal?.aborted) throw cancelled()
    } finally {
      signal?.removeEventListener("abort", cancelUpload)
    }
    if (session) {
      session.sessionEditsDenied = sessionEditsDeniedFromCallOptions(callOptions) || undefined
      session.sessionPermissionsUnavailable = sessionPermissionsUnavailableFromCallOptions(callOptions) || undefined
      await refreshHeldSessionToolCatalog(session, callOptions)
    }
    // The rebase below seeds from host history, which holds OpenCode's copy of any promoted steer.
    else handOverEarlySteers(held.openCodeSessionId, held.sessionId, undefined)
  }

  if (!session) {
    const sessionKey = opencodeSessionKey(callOptions)
    // Delivery itself may have lost the held Run. Do not rebase that failed
    // plan continuation onto a checkpoint from before the host mutation.
    if (interruptedPlanContinuation(prompt, sessionKey, mayStartPlanTurn)) {
      return { stream: finishedHostStepStream(PLAN_INTERRUPTED_NOTICE) }
    }
    if (!session && trailingToolResults.length > 0) {
      // True continuation (prompt ends with tool results) but the held-open Run
      // is gone (or its write path just failed). Rebase the complete OpenCode
      // prompt onto a fresh conversation: its seed history includes the
      // completed tool result, so no result or advertised tool is lost and
      // Cursor can continue instead of deadlocking.
      // Resuming the last checkpoint cannot take these results: Cursor
      // checkpoints only after tool results, so that checkpoint predates the
      // outstanding calls, and `resume_action` re-runs the model step, which
      // asks for the tool again under a new call id. Verified live 2026-10-09
      // (claude-sonnet-5-5): the resumed Run re-requested the same read.
      const ids = trailingToolResults.map((r) => `${r.sessionId}:${r.execId}`).join(",")
      trace(
        `continuation: ${trailingToolResults.length} interrupted trailing tool result(s) [${ids}] ` +
          `heldRun=${describeHeldRunLoss(trailingToolResults)} — rebasing fresh Run`,
      )
      session = await openSession({ recovery: { kind: "rebase" }, isolate: admission.sideRun })
    } else {
      // Fresh turn (prompt ends with user/assistant text). Historical tool
      // results may exist mid-prompt; they are not live exec replies.
      const historicalResults = extractToolResults(prompt)
      if (historicalResults.length > 0) {
        trace(`fresh turn: reconciling ${historicalResults.length} historical tool result(s) with held pending calls`)
        trace(`fresh turn: prompt-tail roles=${describePromptTail(prompt)}`)
      }
      // An in-session helper (title/memory/task child) that reuses the parent
      // OpenCode session id with a strictly smaller catalog must not cancel or
      // supersede the held parent Run — that remints (`interrupted-run`) when
      // the trailing tool result returns. Isolate onto an ephemeral conversation.
      const busyPrior = sessionManager.findOpenByOpenCodeSessionId(sessionKey)
      const incomingTools = extractTools(callOptions)
      // A tool-less call that is not compaction (title, summary) is a lifecycle
      // Run: ephemeral and refused execution. Without a result for the parent's
      // pending call, the host is still running that tool (OpenCode 2 sends one
      // mid-tool), so the call must not cancel it. With that result, the host
      // has moved past the tool and the parent Run is finished as usual.
      const lifecycleCall = !directVideo && !computeAllowTools(incomingTools.length, callOptions.toolChoice)
        && !isCompactionCall(callOptions, sessionKey)
        && !historicalResults.some((result) =>
          result.sessionId === busyPrior?.sessionId && busyPrior.pending.has(result.execId))
      // The parent can finish while we fetch the credential. Keep the helper
      // decision made at admission and also protect a newly held parent.
      if (reducedHelper || (!directVideo && busyPrior && (
        lifecycleCall || shouldIsolateInSessionHelper(sessionKey, incomingTools, historicalResults)
      ))) {
        trace(
          `fresh turn: isolating in-session ${lifecycleCall ? "tool-less lifecycle call" : "helper"} ` +
            `parentTools=${busyPrior?.toolCatalog?.length ?? 0} ` +
            `priorSession=${busyPrior?.sessionId ?? "-"} pending=${busyPrior?.pending.size ?? 0}`,
        )
        admission.sideRun = true
        session = await openSession({ isolate: true })
      } else {
        // Host may start a new user turn while the prior Run still has pending
        // tools. Finish that Run on the same conversation (cancel stranded execs,
        // drain turn_ended) before opening the new Run so the checkpoint prefix
        // is preserved. registerSession will not close a prior Run that still
        // has real pending execs; a failed prepare leaves that Run held.
        let unfinishedPrior = false
        try {
          const prepared = await preparePriorSessionForFreshTurn(sessionKey, {
            toolResults: historicalResults,
            hostAgent: hostAgentFromCallOptions(callOptions),
            sessionEditsDenied: sessionEditsDeniedFromCallOptions(callOptions),
            sessionPermissionsUnavailable: sessionPermissionsUnavailableFromCallOptions(callOptions),
          })
          unfinishedPrior = prepared !== "drained" && prepared !== "none"
          if (unfinishedPrior) trace(`fresh turn: prior preparation=${prepared} — rebasing from host history`)
        } catch (error) {
          unfinishedPrior = true
          trace(
            `fresh turn: prepare-prior failed — rebasing the new Run and leaving ` +
              `any still-pending prior held — ${(error as Error).message}`,
          )
        }
        if (!unfinishedPrior && needsHostHistory(sessionKey, sessionManager.findOpenByOpenCodeSessionId(sessionKey)?.sessionId)) {
          unfinishedPrior = true
          trace("fresh turn: an early steer of an unfinished Run is not where the checkpoint has it — rebasing from host history")
        }
        if (!unfinishedPrior && !lifecycleCall && sessionKey && hasUnsavedResults(sessionKey)) {
          unfinishedPrior = true
          trace("fresh turn: the checkpoint lacks tool results of an unfinished turn — rebasing from host history")
        }
        if (!unfinishedPrior && !lifecycleCall && sessionKey
          && hasLostRunResults(sessionKey, historicalResults)) {
          unfinishedPrior = true
          trace("fresh turn: the checkpoint lacks results of host tools whose Run was lost — rebasing from host history")
        }
        // Without TurnEnded, the checkpoint may predate completed side effects.
        // Include their host results instead of resuming that model step.
        const newUserTurn = liveUserTurn(prompt)
        if (!lifecycleCall && newUserTurn && newUserTurn.text !== ".") {
          clearPlanOperations(sessionKey)
        }
        // The parent can only drain once. Keep the undrained results on summary retries.
        if (unfinishedPrior && admission.sideRun) admission.includePriorResults = true
        session = await openSession(unfinishedPrior
          ? { recovery: { kind: "rebase", reason: "unfinished-prior-run" } }
          : undefined)
        // A helper Run (title, lifecycle) or a compaction Run is not the user's next turn.
        if (session.openCodeSessionId && !session.postCompactionRebase) {
          const takenOver = needsHostHistory(sessionKey, undefined)
          clearUnansweredEarlySteers(sessionKey)
          steerAnsweringRuns.delete(session.openCodeSessionId)
          // The reset saved these receipts in case this Run did not open.
          if (takenOver) await persistRunInProgress(session, "rebuilt Run")
        }
      }
    }
  }

  const retryBudget = admission.budget()
  let activeSession = session
  let pumpingThisStream = false

  return {
    stream: new ReadableStream<V3Part>({
      async pull(controller) {
        // The outer try is a safety net for any throw that escapes pump() —
        // e.g. an unhandled decode/gunzip error or a frames-iterator throw on
        // a non-200 HTTP/2 response. Without it the pull promise rejects, the
        // ReadableStream errors, and the session is never cleaned up.
        try {
          try {
            controller.enqueue({ type: "stream-start", warnings: [] } as V3Part)
          } catch (e) {
            // Controller already cancelled by the consumer — stop pumping.
            trace(`pull: stream-start enqueue failed (cancelled) err=${(e as Error).message}`)
            return
          }
          if (activeSession.openCodeSessionId) {
            beginEmittedStep(activeSession.openCodeSessionId, activeSession.conversationId, hostPrompt)
          }
          pumpingThisStream = true
          try {
            activeSession = await pumpWithRecovery({
              initialSession: activeSession,
              controller,
              abortSignal: runSignal,
              retryPolicy,
              retryBudget,
              canRebaseFromHistory: (failed) => {
                if (sessionGenerate) return false
                const completed = new Set(extractToolResults(prompt)
                  .map(result => `${result.sessionId}:${result.execId}`))
                // The provider's own answers ran nothing on the host and have no result of their own.
                const { coverage, reason, allowed } = historyRecovery({
                  failed, owner: session, completed, hasTail: trailingToolResults.length > 0,
                  includesInjections: () => appendedInjectionsInRebuild(failed, prompt),
                })
                const { answers } = coverage
                trace(`recovery: history-check hostSessionId=${failed.openCodeSessionId} sessionId=${failed.sessionId} ` +
                  `reason=${reason} execs=${coverage.hostExecs} terminalReads=${answers["terminal-read"] ?? 0} ` +
                  `missingReads=${answers["missing-read"] ?? 0} editHandshakes=${answers["edit-handshake"] ?? 0} ` +
                  `attachmentReads=${answers["task-attachment"] ?? 0} forceBackground=${answers["force-background"] ?? 0} ` +
                  `skippedImageCopies=${answers["input-image-copy"] ?? 0} ` +
                  `spillWrites=${answers["spill-write"] ?? 0} ` +
                  `results=${completed.size} pending=${failed.pending.size}`)
                return allowed
              },
              recover: (recovery) => openSession({ recovery, isolate: activeSession.sideRun }),
              onSession: (next) => { activeSession = next },
              renewRejectedCredential: credential.renewRejected,
            })
          } finally {
            pumpingThisStream = false
          }
          if (activeSession.closed && activeSession.pending.size === 0) {
            forgetRetryBudget(sessionGenerate ? undefined : sessionKeyForCall, retryBudget)
          }
          try {
            controller.close()
          } catch (e) {
            trace(`pull: close failed (already closed/cancelled) err=${(e as Error).message}`)
          }
          // pumpWithRecovery has returned only after the Run reached terminal
          // turn_ended and endPump cleared ownership. This is the first safe
          // point to change the host agent for the next generation.
          await flushHostAgentModeSwitch(activeSession.openCodeSessionId, {
            cursorSessionID: activeSession.sessionId,
            terminal: activeSession.closed,
            pumpActive: activeSession.pumpActive || activeSession.pumpOwner != null,
            pendingExecs: activeSession.pending.size,
          })
        } catch (e) {
          if (e instanceof CursorLocalCancellationError || callOptions.abortSignal?.aborted) {
            forgetRetryBudget(sessionGenerate ? undefined : sessionKeyForCall, retryBudget)
          }
          activeSession.pumpActive = false
          trace(`pull: pump threw (cleaning up): ${(e as Error).message}`)
          // A Run the host stopped is drained and closed by its cancel.
          if (!activeSession.hostInterrupted) {
            const failedSessionKey = activeSession.openCodeSessionId
            const openRun = sessionManager.findOpenByOpenCodeSessionId(failedSessionKey)
            const saveSteers = needsHostHistory(failedSessionKey, undefined)
              && (!openRun || openRun === activeSession)
              && !sessionManager.hasOpenRunElsewhere(failedSessionKey)
            // A failed Run has no TurnEnded save. Keep recovery records with
            // the checkpoint before returning the error to the host.
            if (hasLostRequest(failedSessionKey) || saveSteers || activeSession.checkpointMissingToolResults) {
              await persistRunInProgress(activeSession, "failed Run")
            }
            sessionManager.close(activeSession)
          }
          try {
            // OpenCode classifies mid-stream provider errors from an SDK error
            // part. A rejected stream loses the status and retry verdict.
            if (e instanceof CursorLocalCancellationError || callOptions.abortSignal?.aborted) controller.error(e)
            else {
              controller.enqueue({ type: "error", error: hostFacingError(e) })
              controller.close()
            }
          } catch {
            /* controller already errored/closed */
          }
        }
      },
      cancel() {
        // OpenCode cancels the ReadableStream after "tool-calls"; keep the
        // Cursor Run stream alive so the next doStream can write results.
        // Mid-generation with nothing owed, the host stopped reading: OpenCode 2
        // cancels the stream on Stop before it reports the interrupt. Stop the
        // Run as Cursor CLI does, so Cursor ends it and its checkpoint is kept.
        // A step stream cancelled after a continuation took over the Run is not a Stop.
        if (
          pumpingThisStream && !activeSession.closed && !activeSession.hostInterrupted
          && activeSession.pending.size === 0 && sessionManager.isActivelyPumping(activeSession)
        ) {
          trace("ReadableStream cancel() mid-generation → cancelling the Run")
          cancelForHostInterrupt(activeSession, "stream-cancelled")
          return
        }
        // Recovery closes the failed Run before waiting. There is then no
        // active Run to cancel, but the consumer still owns that wait.
        if (pumpingThisStream && activeSession.closed) recoveryStop.abort()
        trace("ReadableStream cancel() → closeUnlessPending")
        if (!activeSession.hostInterrupted) sessionManager.closeUnlessPending(activeSession)
      },
    }),
  }
}

export async function pumpWithRecovery(input: {
  initialSession: CursorSession
  /** Omitted for the compaction history import, whose reply is discarded. */
  controller?: ReadableStreamDefaultController<V3Part>
  abortSignal?: AbortSignal
  retryPolicy?: CursorRetryPolicy
  retryBudget?: RetryBudget
  /** Proven completed host results can seed history without replaying their calls. */
  canRebaseFromHistory?: (session: CursorSession) => boolean
  recover: (recovery: CursorRunRecovery) => Promise<CursorSession>
  onSession?: (session: CursorSession) => void
  maxRecoveries?: number
  /**
   * Called after Cursor rejects the token (401 / unauthenticated) before the
   * attempt did anything; true when the reopened Run gets a force-renewed one
   * (`CallCredential.renewRejected`). This retry does not count against the
   * transient-failure budget.
   */
  renewRejectedCredential?: () => boolean
}): Promise<CursorSession> {
  let session = input.initialSession
  const retryPolicy = input.retryPolicy ?? {
    ...DEFAULT_RETRY_POLICY,
    ...(input.maxRecoveries === undefined ? {} : { maxAttempts: input.maxRecoveries + 1 }),
  }
  const retryBudget = input.retryBudget ?? newRetryBudget()
  const maxRecoveries = retryPolicy.maxAttempts === undefined ? 13 : retryPolicy.maxAttempts - 1
  // As in Cursor CLI's Run retry loop: an attempt without a checkpoint of its
  // own resumes the latest one this turn received, and two resumed attempts
  // that streamed without saving a new checkpoint stop the automatic retries.
  let turnCheckpoint: Uint8Array | undefined
  // The history images `turnCheckpoint` holds, for the Run that resumes it.
  let turnCheckpointImages: string[] | undefined
  // Blobs a read-only `session.generate` turn wrote: they are never in the
  // shared store, so an in-turn resume carries them.
  let turnReadOnlyBlobs: Map<string, Uint8Array> | undefined
  let resumeText = input.controller && (session.allowTools || session.videoTurn) && !session.readOnlyConversation
    && !session.replaySafety?.statefulBarrier ? new ResumeText() : undefined
  let resumedAttempt = false
  let noProgressResumes = 0
  let openingFailure: CursorProviderError | undefined
  let outage: OfflineWait | undefined
  input.onSession?.(session)

  const reopen = async (
    pumpedSession: CursorSession,
    failure: CursorProviderError,
    checkpoint: Uint8Array | undefined,
  ) => {
    const recovery: CursorRunRecovery = failure.checkpointUnusable
      ? { kind: "rebase", reason: "checkpoint-unusable" }
      : checkpoint
        ? {
            kind: "resume",
            conversationId: pumpedSession.conversationId,
            checkpoint: Uint8Array.from(checkpoint),
            ...(pumpedSession.videoTurn ? { videoTurn: pumpedSession.videoTurn } : {}),
          }
        : { kind: "rebase", ...(input.canRebaseFromHistory?.(pumpedSession) ? { reason: "completed-tool-results" as const } : {}) }
    resumedAttempt = recovery.kind === "resume"
    if (!resumedAttempt || pumpedSession.injections?.length || pumpedSession.replaySafety?.statefulBarrier) {
      resumeText = undefined
    } else {
      resumeText?.resume()
    }
    // A rebase opens another conversation; its checkpoints start over.
    if (!resumedAttempt) {
      turnCheckpoint = undefined
      turnCheckpointImages = undefined
      turnReadOnlyBlobs = undefined
    }
    // Host notes the failed Run never checkpointed belong to this turn.
    const unackedNotes = takeHostNoteInjections(pumpedSession)
    // A resumed Run sees only the clips its checkpoint holds. A rebase says so in the seeded result text.
    const heldVideos = recovery.kind === "resume" ? splitAttachedVideos(pumpedSession, recovery.checkpoint, unackedNotes) : undefined
    const unackedNoteCount = unackedNotes.reduce((count, batch) => count + batch.notes.length, 0)
    if (recovery.kind === "rebase" && pumpedSession.openCodeSessionId) {
      // A replacement seed may omit old read outputs or have rewritten history.
      // Restore notes before opening it; startSession removes only notes its
      // actual seed contains.
      appendUndeliveredHostNotes(pumpedSession.openCodeSessionId, unackedNotes)
    }
    let next: CursorSession
    try {
      next = await input.recover(recovery)
      trace(`recovery: reopened hostSessionId=${pumpedSession.openCodeSessionId} previousSessionId=${pumpedSession.sessionId} ` +
        `sessionId=${next.sessionId} kind=${recovery.kind} reason=${recovery.kind === "rebase" ? recovery.reason ?? "replay-safe" : "checkpoint"}`)
    } catch (error) {
      if (recovery.kind === "resume" && unackedNotes.length > 0 && pumpedSession.openCodeSessionId) {
        appendUndeliveredHostNotes(pumpedSession.openCodeSessionId, unackedNotes)
      }
      throw error
    }
    handOverEarlySteers(
      pumpedSession.openCodeSessionId,
      pumpedSession.sessionId,
      recovery.kind === "resume" ? next.sessionId : undefined,
    )
    if (recovery.kind === "resume") {
      if (heldVideos?.size) next.videoInjections = heldVideos
      if (next.videoTurn || heldVideos?.size) next.videoFollowups = pumpedSession.videoFollowups
      for (const [key, data] of turnReadOnlyBlobs ?? []) next.blobs.set(key, data)
      next.replaySafety = {
        ...pumpedSession.replaySafety,
        execs: pumpedSession.replaySafety?.execs?.map(({ resultAfterFrame: _, ...exec }) => exec),
        announcedCalls: pumpedSession.replaySafety?.announcedCalls?.slice(),
        catalogCalls: pumpedSession.replaySafety?.catalogCalls && { ...pumpedSession.replaySafety.catalogCalls },
        waitCalls: pumpedSession.replaySafety?.waitCalls
          && Object.assign(Object.create(null), pumpedSession.replaySafety.waitCalls),
        appendedInjections: pumpedSession.replaySafety?.appendedInjections?.slice(),
      }
      next.usageEstimate = { ...pumpedSession.usageEstimate }
      // The resumed Run sends no images; the cut Run's are in the checkpoint it resumes.
      if (next.historyImages && turnCheckpointImages?.length && checkpoint === turnCheckpoint) {
        carryHistoryImages(next.historyImages, turnCheckpointImages)
        trace(`recovery: resumed Run carries ${turnCheckpointImages.length} history image(s) its checkpoint holds sessionId=${next.sessionId}`)
      }
      next.editToolCalls = new Map(pumpedSession.editToolCalls)
      // mirroredTodos rides along via rememberMirroredTodos (per-OpenCode-
      // session, seeded in startSession) — no handoff needed here.
      // The resumed Run continues the same turn, so the notes go to it.
      // A failed write closes `next` and keeps the notes tracked against it,
      // so the next recovery or user turn picks them up.
      if (unackedNotes.length > 0) {
        trace(`Run resume: re-injecting ${unackedNoteCount} unacknowledged host note(s)`)
        for (const batch of unackedNotes) {
          if (!await injectHostNotes(next, batch.notes, batch.order)) {
            // A failed first batch must not discard later batches.
            if (next.openCodeSessionId) {
              appendUndeliveredHostNotes(next.openCodeSessionId,
                unackedNotes.filter((other) => other.order > batch.order))
            }
            throw next.closeError ?? new CursorTransportError("Cursor host note injection write failed", { transient: false, replaySafe: false })
          }
        }
      }
    } else if (unackedNotes.length > 0) {
      trace(`Run rebase: ${unackedNoteCount} unacknowledged host note(s) transferred to the replacement seed`)
    }
    input.onSession?.(next)
    return next
  }

  // A replacement can fail before pump() starts (for example while connecting).
  // Classify it in this same loop rather than exposing an unbudgeted host retry.
  const reopenAttempt = async (pumped: CursorSession, failure: CursorProviderError, checkpoint: Uint8Array | undefined) => {
    try {
      session = await reopen(pumped, failure, checkpoint)
    } catch (error) {
      const failure = toCursorProviderError(error, { replaySafe: true, fallback: "Cursor recovery setup failed" })
      // The failed upload belongs to the replacement Run. The preceding Run's
      // checkpoint cannot prove that the replacement did not already start work.
      if (!failure.replaySafe && (failure.transient || failure.origin === "transport")) {
        throw retrySuppressedError(failure, "while opening the replacement Run", retryBudget.retries + 1, maxRecoveries + 1)
      }
      if (!failure.transient) throw error
      openingFailure = failure
    }
  }

  for (let attempt = 0; ; attempt++) {
    const pumpedSession = session
    const outputTokensAtStart = pumpedSession.usageEstimate.outputTokens
    const pumpStartedAt = Date.now()
    const pumpOwner = Symbol("cursor-pump")
    // A Run that opened proves the network worked; a later outage gets its own window.
    const runOpened = !openingFailure
    if (runOpened) outage = undefined
    if (runOpened) sessionManager.beginPump(pumpedSession, pumpOwner)
    // OpenCode 1.x stops a turn by aborting the signal, before the AI SDK cancels
    // the stream. Cancel at Cursor, as the stream's cancel() does, so Cursor ends
    // the Run on a checkpoint; a reply still waiting for drain would hold the
    // cancel back, so then reset the Run at once.
    const stopPumpedRun = () => {
      if (!sessionManager.isPumpOwner(pumpedSession, pumpOwner) || pumpedSession.pending.size > 0 || pumpedSession.hostInterrupted) return
      if (!isStreamWriteBlocked(pumpedSession.stream)) {
        cancelForHostInterrupt(pumpedSession, "aborted")
        return
      }
      dropLostRequest(pumpedSession.openCodeSessionId)
      sessionManager.close(pumpedSession, "host-interrupted", new CursorLocalCancellationError("Cursor Run cancelled locally"))
    }
    input.abortSignal?.addEventListener("abort", stopPumpedRun, { once: true })
    // A compaction Run keeps the session id, but a steer is for the agent, not the summarizer.
    const stopSteers = pumpedSession.openCodeSessionId && !pumpedSession.postCompactionRebase
      ? listenForHostSteers(pumpedSession.openCodeSessionId, (steer) => injectHostSteer(pumpedSession, steer))
      : undefined
    try {
      if (openingFailure) {
        const failure = openingFailure
        openingFailure = undefined
        throw failure
      }
      const pumpPass = () => pump(
        pumpedSession,
        input.controller,
        {
          textId: crypto.randomUUID(),
          reasoningId: crypto.randomUUID(),
        },
        input.abortSignal,
        resumeText,
      )
      try {
        await pumpPass()
      } catch (error) {
        if (!await resendRefusedGzipRun(pumpedSession, error, input.abortSignal)) throw error
        await pumpPass()
      } finally {
        // Only the pass that opened a Run sees a gzip refusal. A Run held for tools must not keep its request.
        pumpedSession.resendRunRequest = undefined
      }
      // The host received a step, so a later stall is not consecutive with an
      // earlier one: the 180 s stall window starts again at the next stall.
      retryBudget.stallStartedAt = undefined
      if (pumpedSession.closed && pumpedSession.pending.size === 0) {
        forgetRetryBudget(pumpedSession.openCodeSessionId, retryBudget)
      }
      trace(`recovery: pump-complete hostSessionId=${pumpedSession.openCodeSessionId} sessionId=${pumpedSession.sessionId} ` +
        `attempt=${attempt} elapsedMs=${Date.now() - pumpStartedAt} closed=${pumpedSession.closed} pending=${pumpedSession.pending.size}`)
      return session
    } catch (error) {
      // A cancelled Run's stream fails or ends on purpose; recovering would restart the stopped turn.
      if (pumpedSession.hostInterrupted || input.abortSignal?.aborted) {
        forgetRetryBudget(pumpedSession.openCodeSessionId, retryBudget)
        if (error instanceof CursorLocalCancellationError) throw error
        throw new CursorLocalCancellationError("Cursor Run cancelled: the host stopped the turn", error)
      }
      const failure = toCursorProviderError(error, {
        replaySafe: error instanceof CursorProviderError ? error.replaySafe : false,
        fallback: "Cursor Run interrupted",
      })
      trace(`recovery: interrupted hostSessionId=${pumpedSession.openCodeSessionId} sessionId=${pumpedSession.sessionId} ` +
        `attempt=${attempt} elapsedMs=${Date.now() - pumpStartedAt} code=${failure.code} transient=${failure.transient} ` +
        `replaySafe=${failure.replaySafe} barrier=${failure.replayBarrier ?? "none"} ` +
        `turnBarrier=${pumpedSession.replaySafety?.statefulBarrier ?? "none"} rst=${failure.rstCode ?? "none"} ` +
        `checkpoint=${!!pumpedSession.resumeCheckpoint} revoked=${!!pumpedSession.checkpointRevoked} pending=${pumpedSession.pending.size}`)
      if (pumpedSession.readOnlyConversation && pumpedSession.blobs.size > 0) {
        turnReadOnlyBlobs ??= new Map()
        for (const [key, data] of pumpedSession.blobs) turnReadOnlyBlobs.set(key, data)
      }
      // A renewable credential error may follow a checkpoint too. Retain it
      // before either recovery path so a later attempt can still resume it.
      if (pumpedSession.resumeCheckpoint) {
        turnCheckpoint = pumpedSession.resumeCheckpoint
        turnCheckpointImages = pumpedSession.resumeCheckpointImages
        noProgressResumes = 0
      } else if (pumpedSession.checkpointRevoked) {
        turnCheckpoint = undefined
        turnCheckpointImages = undefined
      }
      const checkpoint = turnCheckpoint
      // The inherited tool barrier forbids replaying the action, but an untouched
      // replacement may renew and resume its checkpoint without replaying tools.
      const untouchedCheckpointResume = resumedAttempt && checkpoint !== undefined
        && failure.replayBarrier === undefined && !failure.checkpointUnusable
      if (
        isRejectedCredentialError(failure)
        && (failure.replaySafe || untouchedCheckpointResume)
        && input.renewRejectedCredential?.()
      ) {
        trace(
          `Run credential rejected: sessionId=${pumpedSession.sessionId} err=${failure.message} ` +
            `— renewing the token and reopening once`,
        )
        sessionManager.close(pumpedSession, "remote-error", failure)
        await reopenAttempt(
          pumpedSession,
          failure,
          checkpoint,
        )
        attempt--
        continue
      }
      if (!failure.transient) throw failure
      // Discarded reasoning/text cannot block replay, but it still shows a
      // resumed Run streamed without advancing its checkpoint.
      const discardedOutput = !input.controller && pumpedSession.usageEstimate.outputTokens > outputTokensAtStart
      if (!pumpedSession.resumeCheckpoint && !pumpedSession.checkpointRevoked
        && resumedAttempt && (failure.replayBarrier || discardedOutput)) {
        noProgressResumes++
        if (noProgressResumes >= 2) {
          trace(
            `Run resume made no progress: sessionId=${pumpedSession.sessionId} resumes=${noProgressResumes} ` +
              `err=${failure.message} — stopping automatic resume`,
          )
          throw noProgressResumeError(failure, noProgressResumes)
        }
      }
      // Output or opaque activity in the failed attempt itself stays final; echoes of the
      // Run's own steers and notes are left to the history check.
      const historyRecovery = (failure.replayBarrier === undefined || failure.replayBarrierRebuildable)
        && input.canRebaseFromHistory?.(pumpedSession)
      // A dropped network fails the reopen before any host answers. Wait it out
      // when we can still resume or replay safely. A stateful turn with no
      // checkpoint stays fail-closed: waiting does not make that replay safe.
      const canRecoverOffline = failure.replaySafe || checkpoint !== undefined || historyRecovery
      const retryOwner = {
        signal: input.abortSignal,
        stoppedWithSessionId: stoppedWith(pumpedSession),
        requestedAt: pumpedSession.requestedAt ?? pumpedSession.createdAt,
      }
      if (canRecoverOffline && waitsForNetwork(failure, retryPolicy)) {
        outage ??= startOfflineWait()
        trace(
          `Run offline: sessionId=${pumpedSession.sessionId} code=${failure.code ?? "none"} ` +
            `attempt=${outage.attempts + 1} err=${failure.message} — waiting for the network`,
        )
        retryBudget.stallStartedAt = undefined
        sessionManager.close(pumpedSession, "remote-error", failure)
        await waitForNetwork(outage, failure, retryOwner)
        await reopenAttempt(pumpedSession, failure, checkpoint)
        attempt--
        continue
      }
      if (!failure.replaySafe && !checkpoint && !historyRecovery) {
        // Cursor CLI sends the same action again. Shown output keeps the
        // provider from doing so; the host can, unless a side effect would repeat.
        if (failure.replayBarrier === "output-only" && !pumpedSession.checkpointRevoked) {
          trace(`Run interrupted after output only: sessionId=${pumpedSession.sessionId} — leaving the retry to the host`)
          reserveRetry(retryBudget, failure, retryPolicy.maxAttempts)
          throw hostRetryError(failure)
        }
        trace(`recovery: suppressed hostSessionId=${pumpedSession.openCodeSessionId} sessionId=${pumpedSession.sessionId}`)
        throw retrySuppressedError(
          failure,
          pumpedSession.backgroundShellWake ? "while delivering a background shell result" : "after visible output or stateful server activity",
          attempt + 1,
          maxRecoveries + 1,
          pumpedSession.replaySafety?.statefulBarrier,
        )
      }
      reserveRetry(retryBudget, failure, retryPolicy.maxAttempts)
      trace(
        `Run interrupted: sessionId=${pumpedSession.sessionId} attempt=${attempt + 1}/${maxRecoveries} ` +
          `err=${failure.message} — ${checkpoint ? `resuming ${checkpoint.length}B checkpoint` : "rebasing fresh Run"}`,
      )
      sessionManager.close(pumpedSession, "remote-error", failure)
      const delayMs = retryDelayMs(failure, input.controller ? attempt + 1 : retryBudget.retries, retryPolicy)
      trace(`Run retry backoff: attempt=${attempt + 1}/${maxRecoveries} delayMs=${delayMs}`)
      await sleepForRetry(delayMs, retryOwner)
      await reopenAttempt(pumpedSession, failure, checkpoint)
    } finally {
      input.abortSignal?.removeEventListener("abort", stopPumpedRun)
      stopSteers?.()
      // Cancellation cleanup inside pump() must keep an active owner alive.
      // Retry after releasing this owner so a stopped consumer with no pending
      // tools cannot leave its Run and heartbeat open. Pending tool turns and
      // a newer pump owner still retain their session, and a host interrupt
      // closes its Run itself after draining Cursor's checkpoint.
      if (sessionManager.endPump(pumpedSession, pumpOwner) && !pumpedSession.hostInterrupted) {
        // Held for the host's tools: keep answering what Cursor sends meanwhile.
        if (!sessionManager.closeUnlessPending(pumpedSession)) readHeldRun(pumpedSession)
      }
    }
  }
}

/** Cursor refused a gzip Run before acting on it: send the same request once more, now uncompressed. */
async function resendRefusedGzipRun(session: CursorSession, error: unknown, signal?: AbortSignal): Promise<boolean> {
  if (!(error instanceof CursorProviderError) || !error.replaySafe) return false
  if (!session.resendRunRequest || !session.stream.compressionRejected?.()) return false
  if (session.closed || session.hostInterrupted || signal?.aborted) return false
  trace(`Run compression: sessionId=${session.sessionId} refused before Cursor acted on it; resending once uncompressed`)
  // A heartbeat on the refused stream would fail and close the session while the resend uploads.
  session.heartbeatCancel?.()
  await session.resendRunRequest(signal)
  // As for a new Run, Cursor's silence is timed from the end of the upload.
  sessionManager.recordSemanticProgress(session)
  // The refused pass did nothing; the resent Run counts as the first, which may still reseed a checkpoint.
  if (session.cacheDiagnostics) session.cacheDiagnostics.pumpPasses--
  return true
}

export type CursorRunRecovery =
  | { kind: "rebase"; reason?: "checkpoint-unusable" | "unfinished-prior-run" | "completed-tool-results" }
  | { kind: "resume"; conversationId: string; checkpoint: Uint8Array; videoTurn?: CursorSession["videoTurn"] }

const heartbeatWritePendingBySession = new WeakMap<CursorSession, boolean>()
/** Runs whose first current category breakdown was checked for missing rules. */
const rulesCategoryChecked = new WeakSet<CursorSession>()
const heartbeatGenerationBySession = new WeakMap<CursorSession, number>()

function bumpHeartbeatGeneration(session: CursorSession): number {
  const generation = (heartbeatGenerationBySession.get(session) ?? 0) + 1
  heartbeatGenerationBySession.set(session, generation)
  heartbeatWritePendingBySession.set(session, false)
  return generation
}

function isCurrentHeartbeatGeneration(session: CursorSession, generation: number): boolean {
  return heartbeatGenerationBySession.get(session) === generation
}

/** Start (or replace) the per-session heartbeat. In-flight writes from a prior attach are ignored. */
export function attachSessionHeartbeat(session: CursorSession): void {
  session.heartbeatCancel?.()
  if (session.heartbeat) {
    clearInterval(session.heartbeat)
    session.heartbeat = null
  }
  const generation = bumpHeartbeatGeneration(session)
  const interval = setInterval(() => {
    if (session.closed || !isCurrentHeartbeatGeneration(session, generation)) return
    // Cursor ended the stream; its terminal event, not a failed write, decides the Run.
    if (session.stream.isClosed()) return
    if (heartbeatWritePendingBySession.get(session)) {
      trace(`heartbeat skipped: prior heartbeat write is still pending sessionId=${session.sessionId}`)
      return
    }
    heartbeatWritePendingBySession.set(session, true)
    const stream = session.stream
    void writeWithBackpressure(stream, buildHeartbeat(), "heartbeat")
      .then(() => {
        if (!isCurrentHeartbeatGeneration(session, generation) || session.closed) return
        sessionManager.recordHeartbeatWrite(session)
      })
      .catch((cause) => {
        if (!isCurrentHeartbeatGeneration(session, generation) || session.closed) return
        sessionManager.close(
          session,
          "heartbeat-write-failed",
          toCursorProviderError(cause, {
            replaySafe: false,
            fallback: "Cursor heartbeat write failed",
          }),
        )
      })
      .finally(() => {
        if (isCurrentHeartbeatGeneration(session, generation)) {
          heartbeatWritePendingBySession.set(session, false)
        }
      })
  }, session.policy.heartbeatMs)
  interval.unref?.()
  session.heartbeat = interval
  const execInterval = setInterval(() => {
    if (session.closed || !isCurrentHeartbeatGeneration(session, generation)) return
    if (execHeartbeatsPendingBySession.has(session)) return
    void writeExecHeartbeats(session, generation)
  }, EXEC_HEARTBEAT_MS)
  execInterval.unref?.()
  session.heartbeatCancel = () => {
    if (session.heartbeat) clearInterval(session.heartbeat)
    session.heartbeat = null
    clearInterval(execInterval)
    if (isCurrentHeartbeatGeneration(session, generation)) bumpHeartbeatGeneration(session)
  }
}

/** Cursor CLI's per-exec heartbeat period (`agent-exec` handler). */
const EXEC_HEARTBEAT_MS = 3_000
const execHeartbeatsPendingBySession = new WeakSet<CursorSession>()
const execHeartbeatCount = new WeakMap<PendingExec, number>()

/**
 * Tell Cursor each exec the host is still running is alive, as Cursor CLI does
 * while its exec handler runs. A failed write is left to the session heartbeat,
 * which owns closing a broken stream; the CLI ignores it too.
 */
async function writeExecHeartbeats(session: CursorSession, generation: number): Promise<void> {
  execHeartbeatsPendingBySession.add(session)
  const stream = session.stream
  try {
    for (const [execId, pending] of [...session.pending]) {
      if (!isOwedCursorExec(pending)) continue
      const stillRunning = () => !session.closed
        && session.stream === stream
        && isCurrentHeartbeatGeneration(session, generation)
        && session.pending.get(execId) === pending
        && pending.state === "pending"
        && !pending.aborted
      if (!stillRunning()) continue
      const written = await writeWithBackpressure(stream, buildExecHeartbeat(execId), `exec heartbeat id=${execId}`, stillRunning)
      if (!written) continue
      const count = (execHeartbeatCount.get(pending) ?? 0) + 1
      execHeartbeatCount.set(pending, count)
      trace(`exec heartbeat: id=${execId} tool=${pending.toolName ?? "?"} n=${count} sessionId=${session.sessionId}`)
    }
  } catch (error) {
    trace(`exec heartbeat write failed sessionId=${session.sessionId}: ${(error as Error).message}`)
  } finally {
    execHeartbeatsPendingBySession.delete(session)
  }
}

onCopyStateReplaced((sessionKey, fallback) => {
  postCompactionRebaseBySession.delete(sessionKey)
  undeliveredHostNotesBySession.delete(sessionKey)
  checkpointHostNotesBySession.delete(sessionKey)
  steerAnsweringRuns.delete(sessionKey)
  promptIdentityBySession.delete(sessionKey)
  forgetToolCatalog(sessionKey)
  mirroredTodosBySession.delete(sessionKey)
  // Closed Runs' injections belong to the superseded generation too.
  const injections = hostNoteInjectionsBySession.get(sessionKey)
  if (injections) {
    for (const [id, entry] of injections) if (entry.session.closed) injections.delete(id)
    if (!injections.size) hostNoteInjectionsBySession.delete(sessionKey)
  }
  if (fallback) {
    restoreCheckpointHostNotes(sessionKey, fallback.runHostNote, fallback.hostNote)
    restorePersistedHostNotes(sessionKey, fallback.hostNote)
  }
})

async function saveSettledToolReplay(
  sessionKey: string, conversationId: string, signal: AbortSignal | undefined,
  applyReplay: Parameters<typeof persistSettledToolReplay>[3],
): Promise<void> {
  const cacheDir = opencodeGlobalCacheDir()
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted()
    if (attempt > 0) await restoreSessionState(sessionKey, cacheDir)
    const handled = await persistSettledToolReplay(cacheDir, sessionKey, conversationId, applyReplay).catch(error => {
      // The write lane invalidates the stale disk snapshot on failure.
      // The notes and notice remain on this copy for the next turn.
      trace(`conversation persistence: settled tool replay save failed sessionKey=${sessionKey}: ${String(error)}`)
      return true
    })
    if (handled) return
  }
  throw new CursorTransportError("Cursor session is still updating the tool continuation")
}

/** Restore receipts before matching a promoted copy, which may need no Run at all. */
async function restoreSessionState(sessionKey: string | undefined, cacheDir: string): Promise<void> {
  if (sessionKey) {
    // A Run this copy still holds for the session owns its live conversation state.
    const ownsRun = !!sessionManager.findOpenByOpenCodeSessionId(sessionKey)
      || sessionManager.openSessionsStoppedWith(sessionKey).length > 0
    const restored = ownsRun ? undefined : await hydrateConversationState(cacheDir, sessionKey).catch((error) => {
      trace(`conversation persistence: restore failed sessionKey=${sessionKey}: ${String(error)}`)
      return undefined
    })
    if (restored && serializeEarlySteers(sessionKey)) {
      const requestContext = getFrozenRequestContext(restored.conversationId)
      if (requestContext) rememberSteerAnsweringRun(sessionKey, {
        openCodeSessionId: sessionKey, conversationId: restored.conversationId, cacheDir, requestContext,
        toolCatalog: restored.toolCatalog, postCompactionRebase: restored.postCompactionRebase,
        hostAgent: restored.hostAgent, stableSystemPromptHash: restored.systemPromptHash,
      })
    }
    if (restored?.postCompactionRebase) rememberPostCompactionRebase(sessionKey)
    if (restored) restoreCheckpointHostNotes(sessionKey, restored.runHostNote, restored.hostNote)
    if (restored?.hostNote && !restored.replacesCopyState) {
      // Soft eviction can reload this copy's own in-progress save. It folded
      // the Run's injections into the deferred notes, even on shutdown.
      releaseHostNoteInjections(sessionKey, "restore")
    }
    restorePersistedHostNotes(sessionKey, restored?.hostNote)
    if (restored?.toolCatalog.length) restoreTurnToolCatalog(sessionKey, restored.toolCatalog)
    if (restored?.hostAgent || restored?.systemPromptHash) {
      rememberPromptIdentity(sessionKey, {
        ...(restored.hostAgent ? { hostAgent: restored.hostAgent } : {}),
        ...(restored.systemPromptHash ? { systemPromptHash: restored.systemPromptHash } : {}),
      })
    }
    // Provenance has its own LRU; refill it if only that entry was evicted.
    await hydrateTurnProvenance(cacheDir, sessionKey).catch((error) => {
      trace(`turn provenance: restore failed sessionKey=${sessionKey}: ${String(error)}`)
    })
  }
}

/** Own cancellation until an opening Run has uploaded its request and can be registered. */
async function openRunWithRequest(
  token: string,
  options: { baseURL: string; headers?: Record<string, string> },
  request: Uint8Array,
  operation: string,
  owner: {
    signal?: AbortSignal
    stoppedWithSessionId?: string
    requestedAt: number
    readIdleMs?: number
    preserveLostRequest?: boolean
    /** Verify a pooled connection first so only this caller owns the retry budget. */
    verifiedConnection?: boolean
  },
): Promise<BidiStream> {
  const runOptions = { ...options, readIdleMs: owner.readIdleMs, verifiedConnection: owner.verifiedConnection }
  let stream: BidiStream | undefined
  let cancelled = false
  const cancel = () => {
    cancelled = true
    if (!owner.preserveLostRequest) dropLostRequest(owner.stoppedWithSessionId)
    stream?.destroy()
  }
  // Only the opening phase follows this signal. The host's later tool-calls
  // abort must leave the registered Run alive for its continuation.
  owner.signal?.addEventListener("abort", cancel, { once: true })
  const unsubscribe = onHostInterrupt((sessionId, reason, at) => {
    if (reason !== "shutdown" && sessionId && sessionId === owner.stoppedWithSessionId && owner.requestedAt < at) cancel()
  })
  const previousStop = owner.stoppedWithSessionId ? hostInterrupts.get(owner.stoppedWithSessionId) : undefined
  if (owner.signal?.aborted || (previousStop && owner.requestedAt < previousStop.at)) cancel()
  try {
    if (cancelled) throw new CursorLocalCancellationError(`Cursor ${operation} cancelled`)
    await compressRunRequestAhead(request)
    if (cancelled) throw new CursorLocalCancellationError(`Cursor ${operation} cancelled`)
    stream = await bidiRunStream(token, runOptions)
    if (cancelled) throw new CursorLocalCancellationError(`Cursor ${operation} cancelled`)
    try {
      await writeWithBackpressure(stream, request, operation)
    } catch (error) {
      // A server without gzip can refuse before reading the body, which fails a large upload.
      if (cancelled || !stream.compressionRejected?.()) throw await uploadFailure(stream, error)
      trace(`Run compression: ${operation} refused while uploading; sending it once more uncompressed`)
      stream.destroy()
      stream = await bidiRunStream(token, runOptions)
      if (cancelled) throw new CursorLocalCancellationError(`Cursor ${operation} cancelled`)
      await writeWithBackpressure(stream, request, operation)
    }
    if (cancelled) throw new CursorLocalCancellationError(`Cursor ${operation} cancelled`)
    return stream
  } catch (error) {
    stream?.destroy()
    if (cancelled) throw new CursorLocalCancellationError(`Cursor ${operation} cancelled`, error)
    throw error
  } finally {
    owner.signal?.removeEventListener("abort", cancel)
    unsubscribe()
  }
}

/**
 * A reset replaces the saved conversation too. Steer receipts, waiting host
 * notes and shell watches belong to the session, not to the replaced checkpoint,
 * and this turn can still fail before its Run opens: save them with the new
 * conversation, which a restart then seeds from host history. With none of them,
 * nothing is kept.
 */
async function replaceSavedConversation(
  cacheDir: string, sessionKey: string, bound: { conversationId: string; previousId?: string },
  workspaceRoot: string, mergedConfig: OpencodeJson,
): Promise<void> {
  releaseHostNoteInjections(sessionKey, "run-closed")
  deferCheckpointHostNotes(sessionKey)
  try {
    const prior = getTurnProvenance(sessionKey)
    const withdrawn = prior?.withdrawn?.length || prior?.withdrawalOverflow
    if (!withdrawn && !serializeEarlySteers(sessionKey) && undeliveredHostNotes(sessionKey).length === 0
      && !encodeShellCompletions(sessionKey) && !hasCompactionTurnRequest(sessionKey)) {
      await clearPersistedConversationState(cacheDir, sessionKey, bound.previousId)
      return
    }

    let requestContext = getFrozenRequestContext(bound.conversationId)
    if (!requestContext) {
      // The context LRU can evict a base while this copy still owns the latest
      // snapshot. Retain the workspace base from disk before replacing it.
      const saved = await getPersistedConversation(cacheDir, sessionKey)
      if (saved && saved.conversationId === bound.previousId) {
        requestContext = saved.requestContext
        setFrozenRequestContext(bound.conversationId, requestContext)
      } else {
        const built = await getOrBuildRequestContext(bound.conversationId, { workspaceRoot, mergedConfig })
        requestContext = built.context
      }
    }
    // The new binding may fail to open or be restarted before its first step.
    // Carry the withdrawal evidence across that gap in the replacement snapshot.
    if (withdrawn) trackTurnProvenance(sessionKey, bound.conversationId)
    await persistConversationState(cacheDir, {
      sessionKey,
      conversationId: bound.conversationId,
      requestContext,
      toolCatalog: snapshotToolCatalog(sessionKey),
      hostAgent: promptIdentityBySession.get(sessionKey)?.hostAgent,
      ...sessionHostNotes(sessionKey),
    })
  } catch (error) {
    trace(`conversation persistence: reset save failed sessionKey=${sessionKey}: ${String(error)}`)
  }
}

/**
 * Cursor can answer before it has read the whole request, and that answer is
 * then the failure: an HTTP or gRPC status, or a Connect error as the only
 * frame of the response. Without one, the buffered request's fate is unknown.
 */
async function uploadFailure(stream: BidiStream, error: unknown): Promise<unknown> {
  if (!(error instanceof StreamWriteDrainError) || !(error.cause instanceof CursorProviderError)) return error
  const { cause } = error
  if (cause instanceof CursorLocalCancellationError) return error
  if (cause.origin !== "transport") return cause
  try {
    for await (const frame of stream.frames()) {
      if (!(frame.flags & 0x02) || frame.payload.length === 0) break
      return connectFrameError(new TextDecoder().decode(decodeFramePayload(frame)))
    }
  } catch { /* the connection broke without an answer */ }
  return error
}

async function startSession(
  modelId: string,
  token: string,
  credential: CallCredential,
  callOptions: LanguageModelV3CallOptions,
  options: CreateCursorOptions,
  startOptions?: {
    recovery?: CursorRunRecovery
    isolate?: boolean
    includePriorResults?: boolean
    requestedAt?: number
    /**
     * A history-import turn (compaction, Decision B): reseed the host history
     * into a fresh conversation as earlier user turns, refuse every exec, and
     * deliver no host notes or reminders. Its reply is discarded; the caller
     * then summarizes the new conversation with `summarize_action`.
     */
    importHistory?: {
      conversations: Map<string, CompactionImport>
      previousId?: string
      /** Prompt indexes of the request Cursor never checkpointed; trimming may not drop them. */
      lostRequestMessages?: readonly number[]
      priorSteers: readonly EarlySteer[]
      hostMessageCount: number
      missingTurnRequest?: ReturnType<typeof missingCompactionTurnRequest>
    }
  },
): Promise<CursorSession> {
  const continuationPolicy = resolveContinuationPolicy(options.continuation)
  const prompt = callOptions.prompt
  const incomingTools = extractTools(callOptions)
  const sessionKey = opencodeSessionKey(callOptions)
  const isolateHelper = startOptions?.isolate === true
  const cacheDir = opencodeGlobalCacheDir()
  const providerOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  const hostAgent = hostAgentFromCallOptions(callOptions)
  const sessionEditsDenied = sessionEditsDeniedFromCallOptions(callOptions)
  // A compaction call never opens a turn Run (see `compactionStream`); only
  // the provider's own history-import turn takes these branches.
  const historyImport = startOptions?.importHistory
  const isCompaction = historyImport !== undefined
  const sessionGenerate = !isCompaction && isSessionGenerateCall(callOptions)
  const toolState = await resolveTurnToolState({
    sessionKey,
    incomingTools,
    toolChoice: callOptions.toolChoice,
    isCompaction,
    readOnly: sessionGenerate,
    abortSignal: callOptions.abortSignal,
  })
  // A video question is a real session turn even when execution is disabled.
  // Keep the host's catalog for the next coding turn. Do not let a cached
  // shell, MCP executor or delegate substitute local frame extraction.
  const resumedVideo = startOptions?.recovery?.kind === "resume" ? startOptions.recovery.videoTurn : undefined
  const nativeVideoTurn = !isCompaction && !!options.nativeMedia && !providerOptions?.[GENERATION_OPTION]
    && (!!resumedVideo || hasNativeVideo(callOptions, options))
  const currentTools = nativeVideoTurn ? []
    : currentDefinitions(toolState.advertisedTools, incomingTools, toolState.allowTools, callOptions.toolChoice)
  const tools = nativeVideoTurn ? [] : toolState.advertisedTools
  const allowTools = !nativeVideoTurn && toolState.allowTools
  const currentToolNames = new Set(currentTools.map(tool => tool.name))
  let recovery = startOptions?.recovery
  const unfinishedPriorRun = recovery?.kind === "rebase" && recovery.reason === "unfinished-prior-run"
  let resumeRecovery = recovery?.kind === "resume" ? recovery : undefined
  let resuming = !!resumeRecovery
  const lifecycle = !nativeVideoTurn && !allowTools && !isCompaction && !sessionGenerate && (!recovery || unfinishedPriorRun || isolateHelper)
  // Isolated helpers and `session.generate` Runs must not own the parent's
  // openCodeSessionId or change its sticky conversation: registerSession would
  // otherwise supersede a held Run, and turn provenance would pass the host's history.
  const sideRun = lifecycle || isolateHelper
  const ephemeralRun = sideRun || sessionGenerate
  const warmGenerateCandidate = sessionGenerate && !resuming && !isolateHelper && recovery?.kind !== "rebase"
    ? resolveWarmGenerateCandidate({
        sessionKey,
        cacheDir,
        prompt,
        historyRewrite: providerOptions?.[CURSOR_HISTORY_REWRITE_OPTION] === true,
        videoSupported: nativeAccess(options.nativeMedia, resolveCursorWireModelId(providerOptions, modelId)).video,
      })
    : undefined
  const warmGenerate = !!warmGenerateCandidate
  // v1 sets `options.workspaceRoot` correctly per invocation (`input.directory`,
  // one plugin instance per project). OpenCode 2.0 runs one daemon across many
  // projects, so its static option is only a last-resort fallback. Prefer the
  // per-request `x-opencode-directory` header (set by the 2.0 plugin's
  // `session.hook("model.request")`), then the session mark recorded from the
  // session hooks via `getSessionDirectory`.
  const workspaceRoot = resolveSessionWorkspaceRoot({
    sessionKey,
    headers: callOptions.headers,
    workspaceRoot: options.workspaceRoot,
  })
  const baseSystemPrompt = extractSystemPrompt(prompt)
  // One merged-config load per Run: RequestContext names, session descriptors
  // (exec remap, exec #36) and guidance MCP ids must agree on server identity,
  // and warm turns must not pay for a second disk read.
  const mergedConfig = await loadMergedConfig(workspaceRoot)
  const knownMcpServers = Object.keys(mergedConfig.mcp ?? {})
  const webToolAliases = modelToolAliases(tools, knownMcpServers)
  const cursorTools = webToolAliases.advertisedTools
  for (const [alias, candidates] of webToolAliases.ambiguous) {
    trace(`web tool alias skipped: alias=${alias} ambiguous=[${candidates.join(",")}]`)
  }
  for (const [alias, original] of webToolAliases.aliases) {
    trace(`web tool alias: ${alias} -> ${original}`)
  }
  const liveAliases = modelToolAliases(currentTools, knownMcpServers, tools)
  // An import turn starts the conversation the next turns continue, so its
  // frozen baseline carries the ordinary guidance.
  // The video instruction travels in this action's user text. A frozen
  // text-only rule would keep discouraging tools on the next ordinary turn.
  const interactionGuidance = nativeVideoTurn ? undefined : buildOpenCodeInteractionGuidance(isCompaction ? cursorTools : liveAliases.advertisedTools, false, workspaceRoot, {
    knownMcpServers,
    allowTools: allowTools || isCompaction,
    currentToolNames: isCompaction ? undefined : currentToolNames,
    progressNotes: resolveCursorWireModelId(providerOptions, modelId).startsWith("gemini-"),
  })
  // Prompt-identity diagnostics are filled after Context Epoch admission below
  // (baseline hash is the epoch baseline, not a per-turn host hash).
  let frozenSystemPromptHash: string | undefined
  const resetState = resolveTurnConversationReset({
    // Title/helpers cannot consume the durable main conversation's rebase.
    sessionKey: ephemeralRun || isCompaction ? undefined : sessionKey,
    historyImport: isCompaction,
    historyRewrite: !ephemeralRun && !isCompaction && (providerOptions?.[CURSOR_HISTORY_REWRITE_OPTION] === true
      || (!!sessionKey && await awaitHostHistoryRewrite(cacheDir, sessionKey))),
  })
  // Cursor could not restore the stored checkpoint (missing blobs) before this
  // turn produced anything: reseed from the full host history as a new turn.
  const checkpointUnusable = recovery?.kind === "rebase" && recovery.reason === "checkpoint-unusable"
  // Another model (other provider or a local model) answered since this
  // conversation's last checkpoint: resuming it would hide that work from Cursor.
  // A Cursor-to-Cursor model switch resumes the same conversation, as in the CLI.
  const foreignHistory: ForeignHistoryReason | undefined =
    sessionKey && !resuming && !ephemeralRun && !resetState.reset && recovery?.kind !== "rebase"
      ? detectForeignHistory({
          sessionKey,
          conversationId: peekConversationId(sessionKey),
          prompt,
        })
      : undefined
  // Compaction must not reuse the prior conversation; its first normal turn
  // must also rebase so the summary-agent checkpoint cannot replace the normal
  // system prompt and OpenCode's newly compacted history.
  let bound = resuming
    ? { conversationId: resumeRecovery!.conversationId, reset: false, previousId: undefined }
    : warmGenerateCandidate
      ? { conversationId: warmGenerateCandidate.conversationId, reset: false, previousId: undefined }
      : bindConversationId(isCompaction ? undefined : sessionKey, {
          reset: resetState.reset || recovery?.kind === "rebase" || !!foreignHistory,
          ephemeral: ephemeralRun,
        })
  if (historyImport && !resuming) {
    historyImport.conversations.set(bound.conversationId, {})
    if (historyImport.previousId) {
      transferFrozenRequestContext(historyImport.previousId, bound.conversationId, true)
    }
  }
  const ordinary = !isCompaction && !ephemeralRun && !sessionGenerate
  // A shell may return long after the previous turn went idle. Verify the
  // connection before sending its notice, including on a reused proxy tunnel.
  const backgroundShellWake = !!sessionKey && ordinary && allowTools
    && !!shellWakeNotes(prompt)?.every(note => trackedShellResult(sessionKey, note))
  const rawLiveTurn = ordinary && !resuming ? liveUserTurn(prompt) : undefined
  const hasLiveUser = rawLiveTurn && prompt.slice(rawLiveTurn.start).some(m => m.role === "user" && !hostTailNote(m))
  const pending = sessionKey && ordinary && !resuming ? peekLostRequest(sessionKey) : undefined
  const waiting = pending?.unsent ? pending.text : undefined
  const summaryIndex = waiting ? lastSummaryIndex(prompt) : -1
  const summaryAnswered = summaryIndex >= 0 && (!rawLiveTurn || summaryIndex < rawLiveTurn.start)
  const useWaiting = !!waiting && hasLiveUser && !summaryAnswered && !resetState.reset && !foreignHistory
  // Replay the helper's own question unless it already ran tools.
  const replayHelper = sideRun && recovery?.kind === "rebase" && !extractTrailingToolResults(prompt).length
  const continueInterruptedTurn = recovery?.kind === "rebase" && !isCompaction && !sessionGenerate && !replayHelper
    && !checkpointUnusable && !unfinishedPriorRun && !useWaiting
  if (sessionKey && !ephemeralRun && !isCompaction) {
    if (bound.reset) acknowledgeHostHistoryRewrite(cacheDir, sessionKey)
    if (bound.reset && recovery?.kind === "rebase") noteConversationRebuilt(sessionKey, bound.conversationId)
    // The host's new history replaces the conversation these steers waited in, also when this Run then fails to open.
    if (resetState.reset) clearUnansweredEarlySteers(sessionKey)
    if (ordinary) {
      if (resetState.reset || foreignHistory) dropLostRequest(sessionKey)
      else {
        if (!continueInterruptedTurn && !resuming) {
          clearActiveTurnRequest(sessionKey)
          if (waiting && summaryAnswered) dropLostRequest(sessionKey)
        }
        if (bound.reset) rebindCompactionTurnRequest(sessionKey, bound.conversationId)
      }
    }
    trackTurnProvenance(sessionKey, bound.conversationId)
  }
  let conversationState = resuming
    ? resumeRecovery!.checkpoint
    : warmGenerateCandidate
      ? Uint8Array.from(warmGenerateCandidate.checkpoint)
      : ephemeralRun || bound.reset
        ? undefined
        : getCheckpoint(bound.conversationId)
  let checkpointGraph: ConversationBlobGraphStats = conversationState
    ? inspectConversationBlobGraph(bound.conversationId, conversationState)
    : { count: 0, bytes: 0, complete: true }
  const cursorModelId = resolveCursorWireModelId(providerOptions, modelId)
  const mediaAccess = nativeAccess(options.nativeMedia, cursorModelId)
  // A Gemini checkpoint still sends its video on a later text-only request.
  // Keep the session and conversation IDs, seed from the host on this fresh
  // turn only, and leave the last good checkpoint intact until Cursor replaces it.
  const videoHandoff = !!(!mediaAccess.video
    && !isCompaction && !ephemeralRun && !recovery && !resuming && checkpointGraph.inlineVideo
    && prompt.some(message => message.role === "assistant"))
  const staleVideoCheckpoint = videoHandoff ? conversationState : undefined
  if (videoHandoff) {
    conversationState = undefined
    checkpointGraph = { count: 0, bytes: 0, complete: true }
    trace("native media: using host history for an inline-video checkpoint on a model without video")
  }
  const forcedResetReason: string | undefined = foreignHistory
    ? `foreign-history:${foreignHistory}`
    : checkpointUnusable ? "checkpoint-unusable"
    : unfinishedPriorRun ? "unfinished-prior-run" : undefined
  // CLI soft-reuses incomplete / oversized graphs (100 MiB is export-only).
  // Never remint — warn and keep the sticky conversation + checkpoint.
  if (conversationState) {
    const concern = checkpointBlobGraphConcern(checkpointGraph)
    if (concern) {
      trace(
        `checkpoint state warning: reason=${concern} ` +
          `conversationId=${bound.conversationId} checkpointBytes=${conversationState.length} ` +
          `blobCount=${checkpointGraph.count} blobBytes=${checkpointGraph.bytes} ` +
          `limitBytes=${MAX_CHECKPOINT_BLOB_GRAPH_BYTES} ` +
          `detail=${checkpointGraph.fallbackReason ?? "-"} action=warm-reuse`,
      )
    }
  }
  const conversationId = bound.conversationId
  options.onConversation?.(conversationId)
  const conversationGroupId = resolveConversationGroupId(sessionKey, conversationId)
  const resetReason = forcedResetReason
    ?? (recovery?.kind === "rebase" ? "interrupted-run" : (resetState.reason ?? "unknown"))
  if (bound.reset) {
    if (sessionKey && !isCompaction) {
      forgetHeldHistoryImages(sessionKey)
      await replaceSavedConversation(cacheDir, sessionKey, bound, workspaceRoot, mergedConfig)
    }
    trace(
      `conversation reset: reason=${resetReason} ` +
        `sessionKey=${sessionKey ?? "(none)"} ` +
        `previousId=${bound.previousId ?? "-"} → conversationId=${conversationId}`,
    )
  }

  const lastUser = [...prompt].reverse().find((message) => message.role === "user")
  const computesLiveTurn = !isCompaction && !ephemeralRun && !resuming
    && (!recovery || checkpointUnusable || unfinishedPriorRun || useWaiting)
  // A turn on a checkpoint this provider summarized for the host: the host's
  // copy of that summary is a user message here, and Cursor holds it.
  const answeredSummary = (computesLiveTurn || warmGenerate) && sessionKey && !recovery && conversationState?.length
    ? checkpointedSummary(sessionKey, conversationState) : undefined
  let keptHistory: string | undefined
  const omitSummary = (text: string) => {
    if (!answeredSummary || keptHistory !== undefined) return false
    keptHistory = historyBesideSummary(text, answeredSummary, useWaiting ? waiting : undefined)
    return keptHistory !== undefined
  }
  const liveTurn = computesLiveTurn ? liveUserTurn(prompt, { omit: omitSummary }) : undefined
  // A failed first Run can lose its checkpoint. Seed the summary once, then
  // send the waiting request and any follow-up as the live turn.
  const seedSummary = useWaiting && !conversationState && summaryIndex >= 0
  const liveTurnSeedStart = seedSummary ? summaryIndex + 1 : liveTurn?.start
  let userText = continueInterruptedTurn
    ? "Continue the interrupted turn from the conversation history above. Do not repeat completed work."
    : (liveTurn?.text || (warmGenerate && unansweredUserText(prompt, sessionKey, omitSummary))
      || extractUserText(lastUser) || ".")
  if (keptHistory !== undefined) {
    trace(`compaction: omitted checkpointed summary, kept host context chars=${keptHistory.length} sessionKey=${sessionKey}`)
  }
  if (sessionKey && useWaiting) {
    const text = seedSummary ? liveUserTurn(prompt.slice(summaryIndex + 1))?.text || "." : userText
    userText = carryLostRequest({ sessionKey, conversationId, checkpoint: conversationState,
      text, rebuildFromHistory: !conversationState })
  } else if (sessionKey && liveTurn && recovery?.kind !== "rebase" && hasLiveUser) {
    // A Run without a checkpoint seeds the host history, which already holds
    // the earlier request; only a checkpoint can be missing it.
    const rebuildFromHistory = !conversationState?.length
    const liveText = userText
    userText = carryLostRequest({
      sessionKey,
      conversationId,
      checkpoint: conversationState,
      text: userText,
      rebuildFromHistory,
    })
    if (!rebuildFromHistory) {
      rememberLostRequest({
        sessionKey,
        conversationId,
        checkpoint: conversationState,
        text: userText,
        latest: liveText,
      })
    }
  } else if (sessionKey && ordinary && recovery?.kind === "rebase" && !hasCompactionTurnRequest(sessionKey)) {
    dropLostRequest(sessionKey)
  }
  // The turn held nothing but the summary copy. This text is the provider's
  // own, never a request to carry over or to import as the user's.
  if (keptHistory !== undefined && !sessionGenerate && userText === ".") userText = COMPACTION_CONTINUE_TEXT
  // Insert the host's newer history after tracking the user's own request, so
  // a retry on this checkpoint can restore both without duplicating either.
  if (keptHistory) userText = `${keptHistory}\n\n${userText}`
  // After an approved SwitchMode, inject the Cursor CLI-shaped mode reminder
  // (same <system_reminder> contract the CLI uses after flipping unifiedMode).
  const startedWithCheckpoint = !!conversationState
  if (startedWithCheckpoint && !sessionGenerate) {
    userText = groundCheckpointTurnText(userText, true, workspaceRoot, cursorTools)
  }
  if (ordinary && sessionKey) {
    const previousHostAgent = promptIdentityBySession.get(sessionKey)?.hostAgent
    const followed = followHostPlanAgent(sessionKey, previousHostAgent, hostAgent)
    if (followed) {
      trace(`host-agent-mode: host ${followed} plan agent sessionKey=${sessionKey} hostAgent=${hostAgent}`)
    }
  }
  const activeMode = getActiveCursorMode(sessionKey)
  // The host plan agent's own prompt owns plan mode, unless a host plan-stage
  // tool takes the plan: then the provider's stage reminder says how to submit it.
  const nativePlanPromptOwnsMode = isHostPlanAgent(hostAgent)
    && cursorModeRole(activeMode) === "plan"
    && !cursorTools.some((tool) => tool.name === CURSOR_PLAN_STAGE_TOOL)
  // Mode reminders are chronological Mid-Conversation updates (V2), including on
  // checkpoint Turns — never folded into the frozen system baseline.
  const seeds = historyImport ? new Map<number, SeedHistoryMessage>() : undefined
  let history = extractPromptHistory(prompt, {
    sessionKey,
    // Generate appends exactly one request. A file-only request has no seed
    // text to pop, so split by position before converting the earlier messages.
    liveTurnStart: sessionGenerate && prompt.at(-1)?.role === "user" ? prompt.length - 1 : liveTurnSeedStart,
    preserveTrailingUser: continueInterruptedTurn,
    missingTurnRequest: continueInterruptedTurn && !sideRun ? missingCompactionTurnRequest(sessionKey, prompt) : historyImport?.missingTurnRequest,
    // First contact has no provenance against which to detect a foreign turn.
    // An isolated `session.generate` Run has no checkpoint, so it needs every
    // completed tool result to answer about what earlier tools returned.
    // A rebuilt conversation holds nothing but this history, so it carries the
    // results of every step, not only the last one.
    toolResults: (!startedWithCheckpoint && !ephemeralRun && !recovery) || isCompaction
      || resetState.reset || foreignHistory || startOptions?.includePriorResults
      || (recovery?.kind === "rebase" && !replayHelper)
      || (sessionGenerate && !conversationState)
      ? "all" : "omit",
    seeds,
  })
  const userTurnHostNotes = prepareUserTurnHostNotes({
    sessionKey,
    prompt,
    startedWithCheckpoint,
    isCompaction,
    ephemeralRun,
    resuming,
    seedHistory: history,
    ...(continueInterruptedTurn ? { seededStepNotes: liveTail(prompt).notes } : {}),
    liveTurnStart: liveTurnSeedStart,
  })
  const editGuidance = isCompaction || ephemeralRun || resuming
    ? undefined
    : sessionEditsGuidance(conversationId, sessionEditsDenied, {
        carriesEarlierState: startedWithCheckpoint,
        carriesEditDeny: userTurnHostNotes.carriedNotes.some(batch =>
          batch.notes.some(note => note.includes(SESSION_EDITS_DENIED_REMINDER))),
      })
  const modeReminder = isCompaction || ephemeralRun || resuming
    ? undefined
    : nativePlanPromptOwnsMode
      ? takeActiveCursorModeReminder(undefined, { sessionEditsDenied: editGuidance })
      : takeActiveCursorModeReminder(sessionKey, {
          advertisedTools: cursorTools.map((tool) => tool.name),
          ...(hostAgent ? { hostAgent } : {}),
          sessionEditsDenied: editGuidance,
        })
  const hostPlanAgentNote = isCompaction || ephemeralRun || resuming
    ? undefined
    : takeHostPlanAgentNote(sessionKey, conversationId, hostAgent, cursorTools, {
        ...(hostPlanFileFor(sessionKey) ? { hostPlanFile: hostPlanFileFor(sessionKey)! } : {}),
        server: resolveToolServerIdentity("plan_exit", "opencode", knownMcpServers).server,
      })
  const oneShotReminders = [
    videoHandoff ? "The current model has the earlier conversation's text, not the earlier video. " +
      "Attribute previous video observations to the earlier answer. Do not claim a new video read." : undefined,
    ...(warmGenerate ? previewHostUpdates({ conversationId, hostSystem: baseSystemPrompt, hostAgent, workspaceRoot }) : []),
    hostPlanAgentNote,
    ...userTurnHostNotes.reminders,
    // Deferred notes can contain an older permission reminder. The current
    // request's mode/permission state must supersede every carried note.
    modeReminder,
  ].filter((part): part is string => !!part)

  // `systemPrompt` is the host system context composed for a seed Run (kept for
  // diagnostics and size estimates). It reaches Cursor only as the frozen
  // system-instructions rule in RequestContext, never as a seeded `system`
  // message, which Cursor does not follow.
  let systemPrompt: string | undefined
  let systemInstructions: SystemInstructions | undefined
  if (lifecycle || sessionGenerate) {
    // Ephemeral title/helper and `session.generate` Runs must not initialize or
    // advance a sticky Context Epoch.
    systemPrompt = startedWithCheckpoint
      ? undefined
      : [baseSystemPrompt, interactionGuidance, ...oneShotReminders].filter(Boolean).join("\n\n")
    if (startedWithCheckpoint && oneShotReminders.length) {
      userText = appendMidConversationMessage(userText, oneShotReminders.join("\n\n"))
    }
    const ephemeralText = systemPrompt
      ?? [baseSystemPrompt, interactionGuidance].filter(Boolean).join("\n\n")
    // A Run on the conversation's checkpoint, a resumed one included, keeps its frozen rule.
    if (ephemeralText) systemInstructions = { text: ephemeralText, authoritative: !startedWithCheckpoint }
  } else {
    const admitted = admitContextEpoch({
      conversationId,
      hasCheckpoint: startedWithCheckpoint,
      hostSystem: baseSystemPrompt,
      guidance: interactionGuidance,
      hostAgent,
      workspaceRoot,
      oneShotReminders,
      recoveredBaseline: systemInstructionsRuleText(getFrozenRequestContext(conversationId) ?? {}),
      // A compaction's history import carries the compaction call's prompt (OpenCode 2:
      // the compaction agent's; a 1.x transcript: none), not the session agent's.
      provisional: isCompaction,
    })
    systemPrompt = startedWithCheckpoint ? undefined : admitted.seedSystemPrompt
    userText = appendMidConversationMessage(userText, admitted.midConversationMessage)
    // The epoch baseline is the rule for every Run of this conversation. A
    // recovered epoch keeps the persisted rule, and uses live context only if
    // a legacy checkpoint was persisted without baseline bytes.
    const frozenBaseline = admitted.epoch.baselineSystemPrompt
    const instructionText = frozenBaseline
      || [baseSystemPrompt, interactionGuidance].filter(Boolean).join("\n\n")
    if (instructionText) {
      systemInstructions = { text: instructionText, authoritative: !!frozenBaseline }
    }
    // A recovered epoch has no baseline bytes. Keep the hash restored from
    // the checkpoint snapshot so this turn's TurnEnded save does not drop it.
    const previousIdentity = sessionKey ? promptIdentityBySession.get(sessionKey) : undefined
    frozenSystemPromptHash = admitted.epoch.baselineHash.trim() || previousIdentity?.systemPromptHash
    if (sessionKey && ordinary) {
      rememberPromptIdentity(sessionKey, {
        hostAgent: hostAgent || previousIdentity?.hostAgent,
        systemPromptHash: frozenSystemPromptHash,
      })
    }
  }
  const availableModels = await loadAvailableModels(cacheDir, options)

  const agentBaseUrl = await resolveRunAgentBaseUrl(token, options)

  // OpenCode merges model, agent, and selected-variant options before placing
  // them under providerOptions.cursor. Read only the plugin's dedicated nested
  // payload so unrelated options never become requested_model.parameters.
  const picked = extractCursorVariantParameters(providerOptions)
  const reasoningEffort = typeof providerOptions?.reasoningEffort === "string"
    ? providerOptions.reasoningEffort
    : undefined
  const hintMaxMode = !!(providerOptions?.maxMode ?? false)

  const modelInfo = availableModels?.find((m) => m.id === cursorModelId)
  const inputLimits = attachmentLimits(options.nativeMedia, modelInfo, providerOptions?.[ATTACHMENT_OPTION])
  // A Run without a checkpoint (new, reset, rebased or compacted conversation) sends every image.
  // A warm `session.generate` Run skips the images its checkpoint holds but records no new hashes.
  const heldImages = sessionKey && (!ephemeralRun || warmGenerate) && conversationState
    ? heldHistoryImageHashes(sessionKey, conversationId, conversationState)
    : undefined
  const selection = !resuming && !isCompaction && (mediaAccess.pdf || mediaAccess.video)
    ? nativeSelection(prompt, mediaAccess, inputLimits, providerOptions?.videoFps ?? options.nativeMedia?.videoFps) : undefined
  if (mediaAccess.pdfPages && selection?.documents.length && currentTools.some(t => t.name === "read")) {
    userText = appendMidConversationMessage(userText, PDF_READ_GUIDANCE)
  }
  // Only the image pass receives a filtered view. The canonical transcript and
  // the live text/history calculation above keep the original message identities.
  const imageUser = lastUser && (mediaAccess.pdf || mediaAccess.video)
    ? { ...lastUser, content: lastUser.content.filter(p => p.type !== "file" ||
        !((mediaAccess.pdf && isPdfPart(p)) || (mediaAccess.video && p.mediaType.startsWith("video/")))) }
    : lastUser
  const imageExtraction = resuming
    ? { images: [], hashes: [], duplicateCount: 0, omittedCount: 0 }
    : await extractCursorPromptImages(
        prompt as readonly unknown[],
        imageUser as unknown as Record<string, unknown> | undefined,
        {
          maxBytes: inputLimits.maxAttachmentBytes - (selection?.bytes ?? 0),
          seenHistoryHashes: heldImages,
          liveBatchStart: liveTurn?.start,
          sessionKey,
          signal: callOptions.abortSignal,
        },
      )
  if (imageExtraction.omittedCount) {
    userText = appendMidConversationMessage(userText,
      `[${imageExtraction.omittedCount} earlier image(s) could not be attached: unreadable, or past the ` +
      `${inputLimits.maxAttachmentBytes / 1024 / 1024} MiB image budget. Their pixels are unavailable.]`)
    trace(`image input: omitted ${imageExtraction.omittedCount} unreadable or over-budget earlier image(s)`)
  }
  if (imageExtraction.duplicateCount > 0) {
    trace(`image input: skipped ${imageExtraction.duplicateCount} previously sent history image(s)`)
  }
  const images = imageExtraction.images
  if (!resuming && !isCompaction && options.nativeMedia?.imagePaths
    && currentTools.some(t => isCursorImagePathTool(t.name, t.description))) {
    userText = appendMidConversationMessage(userText,
      "View attached images directly. Only if the user or a tool needs a real file path, use an existing original " +
      "or get a verified path with cursor_image_path in the opencode namespace (index: 1 for the first image " +
      "in the latest user image batch). Use the returned path for references. Never assume a cache copy exists.")
  }
  const parameterValues = resolveVariantParameters(modelInfo, {
    reasoningEffort,
    maxMode: hintMaxMode,
    picked,
  })
  // An explicit pick owns the context tier; otherwise honor the maxMode hint.
  // OpenCode's variant paramMap does not include maxMode, so the cataloged
  // variant's isMaxMode marker decides it (1m tiers, Grok 4.7's 500k).
  const maxMode = resolveVariantMaxMode(parameterValues, {
    picked,
    maxMode: hintMaxMode,
    model: modelInfo,
  })

  if (!conversationState?.length) {
    if (isCompaction) {
      const trimmed = trimHistoryToMeasuredContext(cursorModelId, history, (systemPrompt?.length ?? 0) + userText.length)
      if (historyImport.lostRequestMessages?.some((index) => {
        const seed = seeds?.get(index)
        return seed && !trimmed.includes(seed)
      })) {
        throw new CursorSummarizeError("Cursor compaction would discard an uncheckpointed request")
      }
      history = trimmed
    } else {
      assertMeasuredContextFits({ cursorModelId, history, systemPrompt, userText })
    }
  }
  if (historyImport && seeds && !resuming) {
    const imported = historyImport.conversations.get(conversationId)!
    if (historyImport.priorSteers.length) {
      imported.answeredSteers = compactionSteerCopies(
        prompt.slice(0, historyImport.hostMessageCount), seeds, history, historyImport.priorSteers,
      )
    }
    imported.answer = importedAnswer(prompt, seeds, history)
    imported.seededText = seededUserText(history)
    const retainedSeeds = new Set(history)
    imported.seededShellNotices = prompt.slice(0, historyImport.hostMessageCount).flatMap((message, index) => {
      const seed = seeds.get(index)
      if (message.role !== "user" || !seed || !retainedSeeds.has(seed)) return []
      return (hostTailNote(message)?.notes ?? []).filter(isShellCompletionNote)
    })
  }

  // Freeze RequestContext per conversation_id (CLI parity). Rebuilding every
  // Run mutates volatile slices (git porcelain, layout) and breaks prompt cache.
  // A `session.generate` Run reads the sticky conversation's frozen context
  // without mutating its frozen base, materialized cache, or overlay hold.
  const contextInput = { workspaceRoot, tools: cursorTools, mergedConfig, systemInstructions, sessionID: sessionKey }
  const { context: requestContext, reused: requestContextReused } = sessionGenerate
    ? await peekOrMaterializeRequestContext(warmGenerate || resuming ? conversationId : "", contextInput)
    : await getOrBuildRequestContext(conversationId, contextInput)
  // RequestContext `agent_skills` is path-desc from the epoch catalog (locations
  // from the host skills bridge / OpenCode 2 skill.list / OpenCode 1 catalog
  // paths). No disk scan and no Mid-Conversation skill XML: host
  // `<system-update>` is the catalog-change channel.
  const subagentCatalog = turnSubagents(currentTools, requestContext)
  // Session exec remap / bridges need full McpToolDefinition identity. The wire
  // omits RequestContext.tools (#7); do not read descriptors from there.
  const toolDescriptors = toolsToDescriptors(cursorTools, "opencode", knownMcpServers)
  // CLI parity: echo the last conversation_checkpoint_update as conversation_state.
  // After compaction or an unsafe checkpoint reset there is no checkpoint —
  // seed a new Cursor conversation from OpenCode's authoritative history.
  const cursorMode = getActiveCursorMode(sessionKey)
  const runId = crypto.randomUUID()
  const videoInstruction = nativeVideoTurn
    ? "Use the original attached video directly. If it is unavailable, say so. Do not extract frames, run tools or delegate. Leave any follow-up operations for a separate turn." : ""
  const reqBytes = buildRunRequest({
    messageId: runId,
    text: videoInstruction ? userText + "\n\n" + videoInstruction : userText,
    images,
    selection,
    modelId: cursorModelId,
    conversationId,
    conversationGroupId,
    history: conversationState ? undefined : history,
    conversationState,
    parameterValues,
    maxMode,
    tools: cursorTools,
    toolDescriptors,
    requestContext,
    action: resuming ? "resume" : "user",
    mode: cursorAgentModeWireValue(cursorMode),
  })
  if (nativeVideoTurn && !resuming && !selection?.videos.length) rejectMedia("Missing native video in the current request.")
  const videoHashes = selection?.videos.length ? encodedVideoHashes(reqBytes, selection.videos) : undefined
  if (videoHashes && !videoHashes.length) rejectMedia("The encoded request did not preserve the original video and sampling settings.")
  if (videoHashes && selection) trace(`native video: encoded originals=${videoHashes.length} bytes=${selection.videos.map(v => v.data.length)} fps=${selection.videos.map(v => v.fps ?? "default")} tools=${allowTools}`)
  // The limit applies before gzip. A long prompt or checkpoint leaves less
  // room than the catalog ceiling. Keep the host's text compaction separate.
  const imageBytes = images.reduce((total, image) => total + image.data.length, 0)
  const mediaBytes = imageBytes + (selection?.bytes ?? 0)
  const mediaRequest = mediaBytes ? {
    scope: createHash("sha256").update(agentBaseUrl).update("\0").update(token).digest("hex"),
    bytes: reqBytes.length,
  } : undefined
  const requestLimit = mediaRequest ? requestBudget(mediaRequest.scope, inputLimits.maxRequestBytes) : inputLimits.maxRequestBytes
  if (mediaBytes && reqBytes.length > requestLimit) {
    const available = Math.max(0, requestLimit - (reqBytes.length - mediaBytes))
    const message = `${MEDIA_REJECTION_PREFIX}${reqBytes.length} bytes for this request, limit ${requestLimit}. ` +
      `The current context leaves ${available} bytes for media (${mediaBytes} supplied).`
    throw new APICallError({
      message, responseBody: JSON.stringify({ error: { message } }),
      url: "cursor://agent.v1.AgentService/Run", requestBodyValues: {}, statusCode: 400,
      isRetryable: false, responseHeaders: { "x-should-retry": "false" },
    })
  }
  // Content hashes — Cursor content-addresses large payloads; logging these lets
  // us match a server get_blob_args.blob_id to what it wants served.
  const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex")
  const hooksCtx =
    typeof requestContext.hooks_additional_context === "string"
      ? requestContext.hooks_additional_context
      : ""
  const historyChars = history.reduce((n, m) => n + m.content.length, 0)
  const seedChars = conversationState
    ? 0
    : (systemPrompt?.length ?? 0) + userText.length + historyChars
  const seedEstimateIn = estimateTokens(seedChars)
  const checkpointEnvelopeEstimateIn = conversationState
    ? estimateTokens(userText.length + conversationState.length)
    : 0
  const runRequestWireEstimateIn = estimateTokens(reqBytes.length)
  const encodedRequestContext = encodeMessage("RequestContext", requestContext)
  const priorTokenDetails = checkpointTokenDetails(conversationId, conversationState)
  const requestContextHash = sha(encodedRequestContext)
  const systemPromptHash = systemPrompt ? sha(systemPrompt) : undefined
  const usageEstimate = {
    // This is used only before Cursor supplies authoritative TurnEnded usage.
    // Estimate the actual protobuf request, not history/system text omitted by
    // checkpoint Runs. The opaque remote interpretation of KV blobs is logged
    // separately and deliberately is not mislabeled as a token count.
    inputTokens: runRequestWireEstimateIn,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoningTokens: 0,
  }
  trace(
    `outbound Run: model=${cursorModelId} opencodeModel=${modelId} ` +
      `conversationId=${conversationId} conversationGroupId=${conversationGroupId} ` +
      `params=${JSON.stringify(parameterValues ?? [])} ` +
      `maxMode=${maxMode} cursorMode=${cursorMode ?? "-"} systemPromptLen=${systemPrompt?.length ?? 0} ` +
      `tools=${tools.length} incomingTools=${incomingTools.length} historyImport=${isCompaction} ` +
      `hooks=${hooksCtx ? hooksCtx.split("\n").length : 0} ` +
      `availableModels=${availableModels?.length ?? 0} userTextLen=${userText.length} ` +
      `images=${images.length} imageBytes=${imageBytes} ` +
      `documents=${selection?.documents.length ?? 0} videos=${selection?.videos.length ?? 0} ` +
      `historyMsgs=${history.length} historyChars=${historyChars} ` +
      `checkpointLen=${conversationState?.length ?? 0} checkpointBlobCount=${checkpointGraph.count} ` +
      `checkpointBlobBytes=${checkpointGraph.bytes} checkpointGraphComplete=${checkpointGraph.complete} ` +
      `seedChars=${seedChars} seedEstimateIn=${seedEstimateIn} ` +
      `checkpointEnvelopeEstimateIn=${checkpointEnvelopeEstimateIn} ` +
      `reset=${bound.reset} ` +
      `resume=${resuming} requestContextReused=${requestContextReused} ` +
      `usageEstimateMode=run-request-wire usageEstimateIn=${usageEstimate.inputTokens} ` +
      `runRequestBytes=${reqBytes.length} requestContextBytes=${encodedRequestContext.length}`,
  )
  if (hooksCtx) trace(`outbound Run hooks_additional_context: ${hooksCtx}`)
  trace(`hash run_request sha256=${sha(reqBytes)}`)
  if (systemPrompt) trace(`hash systemPrompt sha256=${sha(systemPrompt)}`)
  trace(`hash requestContext sha256=${requestContextHash}`)
  if (conversationState) trace(`hash checkpoint sha256=${sha(conversationState)}`)

  // Cursor may send checkpoints while the opening upload waits for drain.
  // Capture the receipt boundary before opening, rather than after the wait.
  const requestAfterFrame = lastFrameArrival()
  const requestedAt = startOptions?.requestedAt ?? Date.now()
  const openRun = (bearer: string) => openRunWithRequest(bearer, {
    baseURL: agentBaseUrl, headers: options.headers,
  }, reqBytes, "initial Run request", {
    signal: callOptions.abortSignal,
    stoppedWithSessionId: lifecycle || sessionGenerate ? undefined : sessionKey,
    requestedAt,
    preserveLostRequest: isCompaction || ephemeralRun,
    verifiedConnection: isCompaction || backgroundShellWake,
  })
  const stream = await openRun(token).catch(async (error: unknown) => {
    // Cursor refused the token while the request uploaded, so it acted on none of it.
    if (!isRejectedCredentialError(error) || !credential.renewRejected()) throw error
    trace(`outbound Run: credential rejected while uploading err=${error.message} — renewing the token and sending the request again`)
    token = await credential.token()
    return openRun(token)
  })
  if (!isCompaction && !lifecycle && !sessionGenerate && !resuming) recordSessionEditsGuidance(conversationId, sessionEditsDenied)
  if (options.nativeMedia && !sessionGenerate) observeMediaWire(sessionKey, videoHandoff ? "handoff" : "run", reqBytes)
  const historyImages = sessionKey && !ephemeralRun ? runHistoryImages(heldImages) : undefined
  if (historyImages) noteHistoryImagesSent(historyImages, imageExtraction.hashes, requestAfterFrame, imageExtraction.sources)

  const hostToolDialect = hostToolDialectFromTools(currentTools, options.defaultDialect ?? OPENCODE_2_TOOL_DIALECT)
  trace(
    `host tool dialect: filePathKey=${hostToolDialect.filePathKey} shellTool=${hostToolDialect.shellTool} ` +
      `skillArgKey=${hostToolDialect.skillArgKey} tools=[${tools.map((t) => t.name).join(",")}]`,
  )

  const billingCost = cursorRunCost(cursorModelId, parameterValues)
  const session: CursorSession = {
    backgroundShellWake,
    billing: {
      // Title and other ephemeral Runs settle within themselves.
      key: !ephemeralRun && sessionKey ? sessionKey : `run:${runId}`,
      ...(billingCost ? { cost: billingCost } : {}),
      prefixTokens: priorTokenDetails?.usedTokens ?? 0,
    },
    sessionId: crypto.randomUUID(),
    runId,
    conversationId,
    cacheDir,
    resumeCheckpoint: undefined,
    videoTurn: videoHashes ? { messageId: runId, hashes: videoHashes } : resumedVideo,
    ...(mediaAccess.video && allowTools && !isCompaction && !nativeVideoTurn
      ? { videoInput: conversationVideoInput(options.nativeMedia, inputLimits.maxInlineVideoBytes, providerOptions?.videoFps) }
      : {}),
    ...(historyImages ? { historyImages } : {}),
    tokenDetails: priorTokenDetails,
    tokenDetailsFresh: false,
    ...(images.length > 0 || selection?.bytes ? { occupancyMediaAfterFrame: requestAfterFrame } : {}),
    ...(options.nativeMedia && !isCompaction
      // A resumed step continues an earlier generation; it must not restart its bookkeeping.
      ? { nativeMedia: nativeRunMedia(mediaAccess, selection, resuming ? undefined : providerOptions?.[GENERATION_OPTION]) } : {}),
    cacheDiagnostics: {
      sessionKey,
      conversationId,
      conversationGroupId,
      modelId: cursorModelId,
      priorTokenDetails,
      startedWithCheckpoint: !!conversationState,
      ...(conversationState
        ? {}
        : { coldReason: ephemeralRun ? "ephemeral" : bound.reset ? resetReason : "no-checkpoint" }),
      requestContextReused,
      requestContextHash,
      systemPromptHash,
      ...emptyCacheCounters(),
    },
    openCodeSessionId: ephemeralRun || isCompaction ? undefined : sessionKey,
    readChildTask: ephemeralRun || isCompaction ? undefined : options.readChildTask,
    resolveChildModel: ephemeralRun || isCompaction ? undefined : options.resolveChildModel,
    mediaRequest,
    stoppedWithSessionId: lifecycle || sessionGenerate ? undefined : sessionKey,
    ...(sessionGenerate ? { readOnlyConversation: true } : {}),
    ...(sideRun ? { sideRun: true } : {}),
    checkpointRebaseEligible: (!ephemeralRun || warmGenerate) && !resuming && !recovery && !!conversationState,
    hostAgent,
    copyInputImages: options.copyInputImages === true,
    ...(sessionEditsDenied ? { sessionEditsDenied: true } : {}),
    sessionPermissionsUnavailable: sessionPermissionsUnavailableFromCallOptions(callOptions),
    stableSystemPromptHash: frozenSystemPromptHash,
    postCompactionRebase: false,
    toolCatalog: sessionKey && !sessionGenerate ? snapshotToolCatalog(sessionKey) : structuredClone(tools),
    currentTools,
    knownMcpServers,
    configuredPlugins: { plugin: mergedConfig.plugin, plugins: mergedConfig.plugins },
    stream,
    frames: stream.frames()[Symbol.asyncIterator](),
    pending: new Map(),
    displayToolCalls: new Map(),
    editToolCalls: new Map(),
    // Seed from the per-OpenCode-session copy: merges in this turn (and after
    // checkpoint resumes/rebases, which rebuild the session here) expand
    // against the last observed host list, not an empty one.
    mirroredTodos: snapshotMirroredTodosBySession(ephemeralRun ? undefined : sessionKey),
    nextBridgedExecId: 900_000,
    blobs: new Map(),
    toolDescriptors,
    toolAliases: liveAliases.aliases,
    hostToolDialect,
    subagentCatalog,
    requestContext,
    allowTools,
    permittedToolNames: allowTools ? currentToolNames : new Set(),
    usageEstimate,
    pumpActive: false,
    pumpOwner: null,
    heartbeat: null,
    heartbeatCancel: null,
    hardDeadlineTimer: null,
    semanticDeadlineCancel: null,
    terminalUnsubscribe: null,
    deferredTerminalReason: null,
    policy: continuationPolicy,
    createdAt: Date.now(),
    requestedAt: startOptions?.requestedAt ?? Date.now(),
    lastInboundAt: Date.now(),
    lastHeartbeatWriteAt: Date.now(),
    semanticDeadlineAt: Date.now() + continuationPolicy.semanticIdleMs,
    closeError: null,
    closed: false,
  }
  userTurnHostNotes.sent(session)
  sessionManager.registerSession(session)

  attachSessionHeartbeat(session)

  const abortIfNeeded = (signal: AbortSignal | undefined, stream?: BidiStream): void => {
    if (!session.closed && !signal?.aborted && !session.hostInterrupted) return
    try { stream?.destroy() } catch { /* already closed */ }
    if (signal?.aborted || session.hostInterrupted) {
      throw new CursorLocalCancellationError("Cursor progress-only continuation cancelled")
    }
    throw new CursorProtocolError("Cannot reopen a closed Cursor session")
  }

  const replaceRun = async (
    bearer: string,
    request: Uint8Array,
    operation: string,
    nextRunId: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const next = await openRunWithRequest(bearer, {
      baseURL: agentBaseUrl, headers: options.headers,
    }, request, operation, {
      signal,
      stoppedWithSessionId: session.stoppedWithSessionId ?? session.openCodeSessionId,
      requestedAt: session.requestedAt ?? session.createdAt,
      preserveLostRequest: isCompaction || ephemeralRun,
      verifiedConnection: isCompaction || backgroundShellWake,
    })
    abortIfNeeded(signal, next)
    session.heartbeatCancel?.()
    await waitForStreamWrites(session.stream)
    abortIfNeeded(signal, next)
    sessionManager.replaceStream(session, next, nextRunId)
    attachSessionHeartbeat(session)
    session.resendRunRequest = (resendSignal) => replaceRun(bearer, request, operation, nextRunId, resendSignal)
  }
  session.resendRunRequest = (signal) => replaceRun(token, reqBytes, "initial Run request", runId, signal)

  session.reopenWithUserMessage = async (text: string, signal?: AbortSignal) => {
    abortIfNeeded(signal)
    const freshToken = await resolveRunBearerToken(options)
    abortIfNeeded(signal)
    // After a video-history rebuild, only a checkpoint Cursor produced for the
    // rebuilt conversation can carry it. Never reopen on the stale video
    // checkpoint, and never with an empty conversation.
    const stored = getCheckpoint(session.conversationId)
    const conversationState = session.resumeCheckpoint ?? (videoHandoff
      ? (stored && !(staleVideoCheckpoint && Buffer.from(stored).equals(Buffer.from(staleVideoCheckpoint))) ? stored : undefined)
      : stored)
    const reseed = videoHandoff && !conversationState
    if (reseed) trace("native media: reopening a video-history rebuild from host history")
    const nextRunId = crypto.randomUUID()
    const reqBytes = buildRunRequest({
      messageId: nextRunId,
      text,
      modelId: cursorModelId,
      conversationId: session.conversationId,
      conversationGroupId: session.cacheDiagnostics?.conversationGroupId ?? session.conversationId,
      conversationState,
      // Without a rebuilt checkpoint, carry the same host history plus this turn's request.
      ...(reseed ? { history: [...history, { role: "user" as const, content: userText }] } : {}),
      parameterValues,
      maxMode,
      toolDescriptors: session.toolDescriptors,
      requestContext: session.requestContext,
      action: "user",
      mode: cursorAgentModeWireValue(getActiveCursorMode(session.openCodeSessionId)),
    })
    await replaceRun(freshToken, reqBytes, "progress-only continuation Run", nextRunId, signal)
  }

  callOptions.abortSignal?.addEventListener("abort", () => {
    // Abort after tool-calls is normal — preserve pending sessions.
    trace("abortSignal aborted → closeUnlessPending")
    sessionManager.closeUnlessPending(session)
  }, { once: true })
  return session
}

/**
 * OpenCode re-sends the full tool-result history on every continuation. Prefer
 * the newest result that still has a live pending exec on its tagged session.
 */
/** Why the held Run for these results is gone, from the session manager's tombstones. */
function describeHeldRunLoss(toolResults: Array<{ sessionId: string; execId: number }>): string {
  const reasons = new Set(toolResults.map((r) => {
    const classification = sessionManager.classify(r.sessionId, r.execId)
    return classification.kind === "deliverable" ? "open" : classification.reason
  }))
  return [...reasons].join(",")
}

export function findContinuationSession(
  toolResults: Array<{ sessionId: string; execId: number }>,
): CursorSession | undefined {
  for (let i = toolResults.length - 1; i >= 0; i--) {
    const r = toolResults[i]
    const s = sessionManager.findByExecIds(r.sessionId, [r.execId])
    if (s) return s
  }
  return undefined
}

/**
 * True when `incoming` is a non-empty proper subset of `parent` by tool name.
 * Used to spot in-session helpers that reuse the parent OpenCode session id
 * with a reduced catalog (e.g. stripping `task` / `question` / `plan_exit`).
 */
export function isProperCatalogSubset(
  incoming: ReadonlyArray<{ name?: string }>,
  parent: ReadonlyArray<{ name?: string }>,
): boolean {
  if (incoming.length === 0 || parent.length === 0) return false
  if (incoming.length >= parent.length) return false
  const parentNames = new Set(
    parent.map((tool) => tool.name).filter((name): name is string => !!name),
  )
  if (parentNames.size === 0) return false
  let matched = 0
  for (const tool of incoming) {
    const name = tool.name
    if (!name || !parentNames.has(name)) return false
    matched++
  }
  return matched > 0 && matched < parentNames.size
}

/**
 * An open parent Run for this OpenCode session whose catalog strictly contains
 * the incoming tools is treated as an in-session helper unless the request
 * carries a result for that parent's pending call. A result can precede a new
 * user message or agent-change reminder and still needs to reach the parent.
 * Helper calls must not cancel/supersede the parent.
 */
export function shouldIsolateInSessionHelper(
  openCodeSessionId: string | undefined,
  incomingTools: ReadonlyArray<{ name?: string }>,
  historicalResults: ExtractedToolResult[] = [],
): boolean {
  const prior = sessionManager.findOpenByOpenCodeSessionId(openCodeSessionId)
  if (!prior || prior.closed) return false
  if (historicalResults.some(result =>
    result.sessionId === prior.sessionId && prior.pending.has(result.execId),
  )) return false
  return isProperCatalogSubset(incomingTools, prior.toolCatalog ?? [])
}

/** How long a fresh-turn drain may wait for Cursor `turn_ended` after bridged settle. */
export const FRESH_TURN_DRAIN_TIMEOUT_MS = 8_000

/**
 * Error text written onto Cursor execs that the host abandoned by starting a
 * new user turn before returning the tool result. Completing the held Run with
 * this cancel (then draining to `turn_ended`) keeps the same conversation
 * prefix instead of `superseded-by-new-run` mid-exec.
 */
export const FRESH_TURN_PENDING_CANCEL_REASON =
  "Host started a new user turn before this tool result was delivered"

type PersistenceSession = Pick<CursorSession,
  "openCodeSessionId" | "cacheDir" | "conversationId" | "requestContext" | "toolCatalog"
  | "postCompactionRebase" | "hostAgent" | "stableSystemPromptHash">

function persistenceFields(session: PersistenceSession, missingCatalog: "empty" | "preserve") {
  return {
    conversationId: session.conversationId,
    requestContext: session.requestContext,
    toolCatalog: missingCatalog === "empty" ? session.toolCatalog ?? [] : session.toolCatalog,
    postCompactionRebase: session.postCompactionRebase,
    hostAgent: session.hostAgent,
    systemPromptHash: session.stableSystemPromptHash,
  }
}

/** Persist an acknowledged terminal checkpoint without inventing usage counters. */
async function persistTerminalCheckpoint(session: PersistenceSession): Promise<void> {
  if (!session.openCodeSessionId) return
  endTurnResults(session.openCodeSessionId, session.conversationId)
  await persistConversationState(session.cacheDir ?? opencodeGlobalCacheDir(), {
    sessionKey: session.openCodeSessionId,
    ...persistenceFields(session, "empty"),
    ...sessionHostNotes(session.openCodeSessionId),
  }).catch((error) => {
    trace(`conversation persistence: terminal save failed sessionKey=${session.openCodeSessionId}: ${String(error)}`)
  })
}

/**
 * Before opening a new user-turn Run, settle the held Run's pending results
 * and drain its terminal checkpoint. The unseen follow-up to results settled
 * here can finish through Cursor's cancellation contract; an unacknowledged
 * turn must rebase.
 */
export async function preparePriorSessionForFreshTurn(
  openCodeSessionId: string | undefined,
  opts?: {
    timeoutMs?: number
    /** Tool results already in this prompt; deliver any that match held pendings before cancel. */
    toolResults?: ExtractedToolResult[]
    /** The result text for pendings without one (default: a new user turn started). */
    cancelReason?: string
    hostAgent?: string
    sessionEditsDenied?: boolean
    sessionPermissionsUnavailable?: boolean
  },
): Promise<"drained" | "settled-only" | "busy" | "none"> {
  const prior = sessionManager.findOpenByOpenCodeSessionId(openCodeSessionId)
  if (!prior) return "none"
  const hostCancel = cancelsInFlight.get(prior)
  if (hostCancel) {
    // The host stopped that turn; its cancel closes and saves the Run, and this turn resumes from it.
    await hostCancel
    trace(`fresh turn: prior session ${prior.sessionId} was cancelled for the host's stop`)
    return "none"
  }

  const stepExecs = new Set(prior.pending.keys())
  const settledBridged = sessionManager.settleBridgedPending(prior)
  const settledExecs = new Set([...stepExecs].filter((execId) => !prior.pending.has(execId)))
  if (settledBridged > 0) {
    trace(
      `fresh turn: settled ${settledBridged} bridged pending on prior session ${prior.sessionId} ` +
        `remainingPending=${prior.pending.size}`,
    )
  }

  if (sessionManager.isActivelyPumping(prior)) {
    // A live pull owns the stream; do not race cancel writes against it.
    // Wait briefly for the pump to finish, then cancel + drain.
    const waited = await waitUntilNotPumping(prior, {
      timeoutMs: opts?.timeoutMs ?? FRESH_TURN_DRAIN_TIMEOUT_MS,
    })
    if (!waited) {
      trace(
        `fresh turn: prior session ${prior.sessionId} is still pumping after wait — ` +
          `leaving that Run held; registerSession will not close it`,
      )
      return "busy"
    }
  }

  if (prior.closed) return "none"

  const historicalStep = (opts?.toolResults ?? []).filter((result) => result.sessionId === prior.sessionId
    && (prior.pending.has(result.execId) || settledExecs.has(result.execId)))
  const hasPendingResults = historicalStep.some((result) => prior.pending.has(result.execId))
  if (hasPendingResults) {
    trace(`fresh turn: delivering historical tool results on prior session ${prior.sessionId}`)
    // Delivery picks the pending results and takes the notes from the whole
    // step in host order, including results that needed no Cursor reply.
    await deliverContinuationResults(prior, historicalStep, {
      hostAgent: opts?.hostAgent,
      sessionEditsDenied: opts?.sessionEditsDenied,
      sessionPermissionsUnavailable: opts?.sessionPermissionsUnavailable,
    })
    if (prior.closed) return "settled-only"
  } else if (openCodeSessionId && settledBridged > 0) {
    // All of this step's replies were settled locally. Its notes still have
    // to survive the drain and a summary that replaces the host transcript.
    const notes = filterHostBackgroundResultNotes(openCodeSessionId,
      collectHostNoteBodies(historicalStep.flatMap((result) => result.notes ?? [])))
    if (notes.length) appendUndeliveredHostNotes(openCodeSessionId, [{ notes, order: nextHostNoteOrder++ }])
  }

  // A real new user turn abandons the prior review. A historical writer
  // result can queue that review here without opening another host call;
  // settle its still-owed interaction before draining the old Run.
  const queuedPlan = prior.queuedCreatePlanAction
  if (queuedPlan?.kind === "review") {
    let beforeReply = lastFrameArrival()
    const written = await writeWithBackpressure(prior.stream, buildCreatePlanInteractionReply(queuedPlan.interactionId, {
      error: { error: FRESH_TURN_PENDING_CANCEL_REASON }, plan_uri: "",
    }), "create_plan review abandoned for new user turn", () => {
      beforeReply = lastFrameArrival()
      return !prior.closed
    })
    if (!written) return "settled-only"
    invalidateResumeCheckpoint(prior, beforeReply, true)
    markCheckpointMissingToolResults(prior, true)
    const unacknowledged = prior.unacknowledgedHostResults ??= []
    unacknowledged.push({ callId: queuedPlan.createPlanToolCallId, afterFrame: beforeReply })
    prior.queuedCreatePlanAction = undefined
    prior.planReviewDeclined = true
    if (queuedPlan.receiptHostCallId) clearPlanOperation(prior.openCodeSessionId, queuedPlan.receiptHostCallId)
    await persistPlanOperations(prior)
  }

  const cancelled = await cancelPendingExecsForFreshTurn(prior, opts?.cancelReason ?? FRESH_TURN_PENDING_CANCEL_REASON)
  if (cancelled > 0) {
    trace(
      `fresh turn: cancelled ${cancelled} pending exec(s) on prior session ${prior.sessionId} ` +
        `remainingPending=${prior.pending.size}`,
    )
  }

  if (prior.closed) {
    // Cancel path closed the session (encode/write failure). Caller opens a
    // fresh Run on the same conversation_id — better than mid-exec supersede
    // with stranded pending, but turn_ended may be missing.
    return cancelled > 0 || settledBridged > 0 ? "settled-only" : "none"
  }

  if (prior.pending.size > 0) {
    trace(
      `fresh turn: prior session ${prior.sessionId} still has ${prior.pending.size} ` +
        `pending after cancel — leaving that Run held; registerSession will not close it`,
    )
    return "busy"
  }

  let outcome = await drainSessionUntilTurnEnded(prior, {
    timeoutMs: opts?.timeoutMs ?? FRESH_TURN_DRAIN_TIMEOUT_MS,
  })
  if (outcome === "busy" && (hasPendingResults || cancelled > 0)) {
    // The host ended that turn (rejection, interruption, or an abandoned
    // call) before its next model call; OpenCode 1.x and a restarted host do
    // not say which. Cursor started a follow-up nobody will read. Cancel it
    // through Cursor's protocol action; retain continuity only with its
    // terminal acknowledgment and checkpoint.
    outcome = await drainSessionUntilTurnEnded(prior, {
      timeoutMs: opts?.timeoutMs ?? FRESH_TURN_DRAIN_TIMEOUT_MS,
      cancelReason: "host_new_user_turn",
    })
  }
  trace(`fresh turn: prior session ${prior.sessionId} drain outcome=${outcome}`)
  if (outcome === "turn-ended" || outcome === "cancelled") return "drained"
  if (cancelled > 0 || settledBridged > 0) return "settled-only"
  return outcome === "timeout" || outcome === "interrupted" ? "settled-only" : "busy"
}

/**
 * Write error/reject results for every still-open non-bridged pending on the
 * held Run so Cursor can finish the agent turn instead of being superseded.
 *
 * @returns number of pendings successfully cancelled
 */
export async function cancelPendingExecsForFreshTurn(
  session: CursorSession,
  reason: string = FRESH_TURN_PENDING_CANCEL_REASON,
): Promise<number> {
  if (session.closed || session.pending.size === 0) return 0
  const synthetic: ExtractedToolResult[] = []
  for (const [execId, pending] of session.pending.entries()) {
    if (pending.bridged || pending.aborted || pending.answered) continue
    if (pending.state !== "pending") continue
    // Bridged interactions (CreatePlan / AskQuestion / SwitchMode) included:
    // a host result already in the prompt was delivered before this cancel,
    // so one still open here was abandoned by the host. Its error reply is a
    // refusal with this reason, not an invented user answer. Leaving it open
    // instead kept the old Run alive beside the new Run on the same
    // conversation, with nothing left to close it.
    synthetic.push({
      toolCallId: `cursor_${session.sessionId}_${execId}`,
      sessionId: session.sessionId,
      execId,
      toolName: pending.toolName ?? "unknown",
      output: reason,
      error: reason,
    })
  }
  if (synthetic.length === 0) return 0
  const before = session.pending.size
  const delivered = await deliverContinuationResults(session, synthetic)
  if (!delivered || delivered.closed) {
    // deliverContinuationResults closes on encode/write failure after some
    // claims may already have succeeded.
    return Math.max(0, before - session.pending.size)
  }
  return Math.max(0, before - session.pending.size)
}

/** `ExecServerControlMessage`: Cursor withdrew an exec, e.g. when it stops the Run. */
function applyExecControl(session: CursorSession, control: Record<string, unknown>, where: string): void {
  if (withdrawExec(session, control, where) && session.openCodeSessionId
    && isActiveConversationBinding(session.openCodeSessionId, session.conversationId)) {
    void persistRunInProgress(session, "withdrawn exec")
  }
}

const observedHeldShellWaits = new WeakSet<Frame>()

function applyShellWaitLifecycle(session: CursorSession, life: ReplayToolLifecycle | undefined): void {
  if (!life || !session.openCodeSessionId) return
  if (life.kind === "started" && life.waitArgs) {
    const shellId = shellIdFromWaitArgs(life.waitArgs)
    if (shellId !== undefined) rememberAwaitShell(session.openCodeSessionId, shellId, life.callId, session.sessionId)
  } else if (life.kind === "completed") {
    const finalShellId = life.finalWaitArgs ? shellIdFromWaitArgs(life.finalWaitArgs) : undefined
    releaseAwaitShellCall(session.sessionId, life.callId, finalShellId)
  }
}

const heldRunReaders = new WeakSet<CursorSession>()
/** Unread frames then wait for the pump, under HTTP/2 flow control, as before the reader. */
const MAX_HELD_FRAMES = 1_000

function isHeldRunIdle(session: CursorSession, frames: CursorSession["frames"]): boolean {
  return !session.closed
    && !session.hostInterrupted
    && !sessionManager.isActivelyPumping(session)
    && session.pending.size > 0
    && session.frames === frames
    && heldFrameCount(session) < MAX_HELD_FRAMES
}

/**
 * While the host runs a step's tools nothing pumps the Run, but Cursor keeps
 * writing: right after a step it sends `tool_requests_listed` or a checkpoint,
 * then KV blob writes, and it may abort an exec. Cursor CLI's single reader
 * handles KV and exec control on their own channels at once; an unanswered KV
 * write left Cursor waiting until the tool finished (seen live). Answer KV,
 * apply an abort for an exec still waiting on the host, and skip heartbeats;
 * queue every other frame in `heldFrames`, in arrival order, for the next pump.
 * An abort whose exec request is still queued stays queued behind it.
 *
 * The reader peeks the shared `pendingFrameRead`: a pump that starts meanwhile
 * awaits the same read, and the reader leaves that frame to it.
 */
export function readHeldRun(session: CursorSession): void {
  const frames = session.frames
  if (!isHeldRunIdle(session, frames)) return
  // A reader from before the last pump may still be waiting on the stream.
  applyQueuedAborts(session)
  if (heldRunReaders.has(session)) return
  heldRunReaders.add(session)
  void readHeldFrames(session, frames).finally(() => heldRunReaders.delete(session))
}

/**
 * An abort queued behind its own exec request waits only until a pump has
 * registered that exec. If the pump ended its step before reaching the abort,
 * apply it now, as Cursor CLI does on its control channel; otherwise the exec
 * runs, keeps its heartbeats and has its late result written.
 */
function applyQueuedAborts(session: CursorSession): void {
  takeHeldFrames(session, (frame) => {
    const id = queuedExecAbortId(frame)
    if (id === undefined) return false
    const control = { abort: { id } }
    if (!abortsPendingExec(session, control)) return false
    applyExecControl(session, control, "held queue")
    return true
  })
}

async function readHeldFrames(session: CursorSession, frames: CursorSession["frames"]): Promise<void> {
  while (isHeldRunIdle(session, frames)) {
    applyQueuedAborts(session)
    const read = sharedFrameRead(session)
    let result: IteratorResult<Frame>
    try {
      result = await read
    } catch {
      return // the next pump reads the same rejection, after the queued frames
    }
    // A pump started meanwhile reads this frame itself; an ended stream stays for it too.
    if (!isHeldRunIdle(session, frames) || result.done || !claimSharedRead(session, read)) return
    sessionManager.recordSemanticProgress(session)
    const frame = result.value
    const decoded = decodeServerFrame(frame)
    noteServerFrame(session, decoded)
    if (decoded.kind === "gzip-failed" && decoded.error instanceof FrameSizeError) {
      sessionManager.close(session, "remote-error", new CursorProtocolError(decoded.error.message,
        { code: "CURSOR_FRAME_SIZE_LIMIT", retryable: false, cause: decoded.error }))
      return
    }
    const held = heldControlFrame(decoded, true)
    const kvReply = held?.kind === "kv" ? handleKvServerMessage(held.kv, session) : undefined
    if (held?.kind === "heartbeat") continue
    if (kvReply) {
      try {
        await writeWithBackpressure(session.stream, kvReply.reply, `held KV ${kvReply.kind}_blob reply id=${kvReply.id}`)
        const missed = kvReply.kind === "get" && !kvReply.found && !kvReply.echoed
        ;(missed ? trace : traceVerbose)(
          `held Run: answered KV ${kvReply.kind} id=${kvReply.id} found=${kvReply.found} ` +
            `echoed=${!!kvReply.echoed} sessionId=${session.sessionId}`,
        )
      } catch (error) {
        trace(`held Run: KV reply failed sessionId=${session.sessionId}: ${(error as Error).message}`)
        sessionManager.close(session, "reply-write-failed", toCursorProviderError(error, {
          replaySafe: false,
          fallback: "Cursor KV reply failed",
        }))
        return
      }
      continue
    }
    if (held?.kind === "exec-control" && abortsPendingExec(session, held.control)) {
      applyExecControl(session, held.control, "held")
      if (![...session.pending.values()].some((pending) => isOwedCursorExec(pending) && !pending.aborted)) {
        trace(`held Run: Cursor aborted every exec it was waiting on sessionId=${session.sessionId}`)
      }
      continue
    }
    // Completion polling must see outstanding waits even while the pump is
    // parked. The pump still receives these frames for display and replay.
    if (held?.kind === "tool-lifecycle") {
      applyShellWaitLifecycle(session, held.lifecycle)
      observedHeldShellWaits.add(frame)
    }
    // Everything else, a KV request this client cannot answer included (the
    // pump fails the Run on it), waits for the next pump in order.
    const abortId = held?.kind === "exec-control" ? (held.control.abort as { id: number }).id : null
    if (!fitsHeldQueue(session, frame)) {
      sessionManager.close(session, "remote-error", new CursorProtocolError(
        "Grok Build exceeded the pending tool response buffer. Check completed tools before continuing.",
        { code: "CURSOR_HELD_QUEUE_LIMIT", retryable: false }))
      return
    }
    const queued = holdForPump(session, frame, abortId)
    traceVerbose(`held Run: queued a frame for the next pump queued=${queued} sessionId=${session.sessionId}`)
    if (frame.flags & 0x02) return
  }
}

/** In-progress saves still writing; see `settleRunSavesForTests`. */
const runSavesInFlight = new Set<Promise<void>>()

/** Save a Run's conversation before Cursor ends its turn, with the latest checkpoint Cursor sent. */
function persistRunInProgress(session: CursorSession, where: string): Promise<void> {
  const sessionKey = session.openCodeSessionId
  if (!sessionKey) return Promise.resolve()
  const save = persistConversationState(session.cacheDir ?? opencodeGlobalCacheDir(), {
    sessionKey,
    ...persistenceFields(session, "empty"),
    ...heldRunHostNotes(session, sessionKey),
    runInProgress: true,
  }).catch((error) => {
    trace(`conversation persistence: ${where} save failed sessionKey=${sessionKey}: ${String(error)}`)
  })
  runSavesInFlight.add(save)
  void save.finally(() => runSavesInFlight.delete(save))
  return save
}

/** Unlike a best-effort cache save, a plan receipt must reach disk before mutation. */
async function persistPlanOperations(session: CursorSession): Promise<void> {
  if (!session.openCodeSessionId || !session.cacheDir) return
  const assertOwner = () => {
    if (!isActiveConversationBinding(session.openCodeSessionId!, session.conversationId)) {
      throw new CursorLocalCancellationError("CreatePlan conversation was superseded")
    }
  }
  assertOwner()
  await persistConversationState(session.cacheDir, {
    sessionKey: session.openCodeSessionId,
    ...persistenceFields(session, "preserve"),
    ...heldRunHostNotes(session, session.openCodeSessionId),
    runInProgress: true,
  })
  assertOwner()
}

/** How long a Run must wait on host tools before its state is saved for a restart. */
export const HELD_RUN_SAVE_DELAY_MS = 1_000
const heldRunSaveTimers = new WeakMap<CursorSession, ReturnType<typeof setTimeout>>()

// A step that ended in a tool call is recorded only in memory until TurnEnded.
// Save it once the host's tool runs a while, so a Stop or a restart during a
// shell, question or permission prompt still finds this step on disk.
function scheduleHeldRunSave(session: CursorSession): void {
  if (!session.openCodeSessionId) return
  clearTimeout(heldRunSaveTimers.get(session))
  const timer = setTimeout(() => {
    heldRunSaveTimers.delete(session)
    if (session.closed || session.hostInterrupted || session.pending.size === 0) return
    if (sessionManager.isActivelyPumping(session)) return
    void persistRunInProgress(session, "held Run")
  }, HELD_RUN_SAVE_DELAY_MS)
  timer.unref?.()
  heldRunSaveTimers.set(session, timer)
}

/**
 * The host stopped the turn. OpenCode 2 never aborts `doStream` for that, so
 * the Run would keep generating, and a held one would wait on results that
 * never come. Cancel it as Cursor CLI's Stop does: forget what the host owed,
 * send `cancel_action`, give Cursor a moment to end the Run, then close it.
 * A Run that ends without `turn_ended` is saved with the last checkpoint
 * Cursor sent, so the next turn resumes it and recognizes the stopped step.
 */
export function cancelRunForHostInterrupt(
  session: CursorSession,
  reason: string,
  opts?: { graceMs?: number },
): Promise<void> {
  return stopRun(session, reason, {
    discardQueuedShellNotes, keepUndeliveredHostNotes,
    persist: persistRunInProgress, drain: drainSessionUntilTurnEnded,
  }, opts?.graceMs)
}

const HOST_INTERRUPT_MEMORY_MS = 10 * 60_000
/** The latest stop per OpenCode session, for a Run whose model call started before it but opened after it. */
const hostInterrupts = new Map<string, { at: number; reason: string }>()

/**
 * Test helper: wait for host-interrupt cancels and in-progress Run saves, which
 * write after the call that started them returned. Close the Runs first, so a
 * held Run's save timer finds them closed instead of starting another save.
 */
export async function settleRunSavesForTests(): Promise<void> {
  while (cancelsInFlight.size > 0 || runSavesInFlight.size > 0) {
    await Promise.all([...cancelsInFlight.values(), ...runSavesInFlight])
  }
}

function cancelForHostInterrupt(session: CursorSession, reason: string): void {
  void cancelRunForHostInterrupt(session, reason)
}

/** Runs of the stopped call were requested before the stop; the next turn's after it. */
function requestedBefore(session: CursorSession, at: number): boolean {
  return (session.requestedAt ?? session.createdAt) < at
}

export function cancelIfHostStoppedSince(session: CursorSession): void {
  const sessionId = stoppedWith(session)
  const stop = sessionId ? hostInterrupts.get(sessionId) : undefined
  if (stop && requestedBefore(session, stop.at)) cancelForHostInterrupt(session, stop.reason)
}

onHostInterrupt(async (openCodeSessionId, reason, at) => {
  if (reason === "shutdown") {
    // The next server start resumes the turn; keep what it needs on disk. A Run
    // still being cancelled is saved now too, in case its drain is cut off.
    const open = sessionManager.openSessionsStoppedWith(openCodeSessionId)
      .filter((session) => session.openCodeSessionId)
    if (open.length > 0) trace(`host interrupt: shutdown — saving ${open.length} open Run(s)`)
    await Promise.all([
      ...open.map((session) => persistRunInProgress(session, "shutdown")),
      ...cancelsInFlight.values(),
    ])
    return
  }
  if (!openCodeSessionId) return
  for (const [id, stop] of hostInterrupts) {
    if (stop.at < at - HOST_INTERRUPT_MEMORY_MS) hostInterrupts.delete(id)
  }
  forgetRetryBudget(openCodeSessionId)
  discardQueuedShellNotes(openCodeSessionId)
  rememberBounded(hostInterrupts, openCodeSessionId, { at, reason }, MAX_TURN_STATE_SESSIONS)
  for (const session of sessionManager.openSessionsStoppedWith(openCodeSessionId)) {
    if (requestedBefore(session, at)) cancelForHostInterrupt(session, reason)
  }
})

/** This module copy's id among the copies OpenCode evaluated (`run-handoff.ts`). */
const MODULE_COPY_ID = crypto.randomUUID()

// Another copy compacts this session: hand it the conversation. Save each idle
// Run, as a compaction does to a held turn it cannot end, and close it.
onRunHandoff(MODULE_COPY_ID, async (openCodeSessionId) => {
  const open = () => sessionManager.openSessionsStoppedWith(openCodeSessionId)
    .filter((session) => session.openCodeSessionId === openCodeSessionId)
  const busy = () => open().some((session) => sessionManager.isActivelyPumping(session))
  if (busy()) return { released: 0, busy: true, unfinished: false }
  let released = 0
  let unfinished = false
  for (const session of open()) {
    const missing = !!session.checkpointMissingToolResults
    const waiting = session.pending.size > 0
    if (waiting) markCheckpointMissingToolResults(session, true)
    await persistRunInProgress(session, "hand-off")
    if (sessionManager.isActivelyPumping(session)) {
      markCheckpointMissingToolResults(session, missing)
      return { released, busy: true, unfinished }
    }
    unfinished ||= waiting
    trace(`run hand-off: released Run ${session.sessionId} sessionKey=${openCodeSessionId} pending=${session.pending.size}`)
    sessionManager.close(session, "superseded-by-new-run")
    released++
  }
  return { released, busy: busy(), unfinished }
})

/**
 * Read remaining frames on an idle held-open Run until `turn_ended`, a
 * response-requiring request we cannot answer without the host, or timeout.
 * Used only to settle a Run the host left (a fresh turn, a host interrupt) —
 * not a general pump substitute. `cancelReason` sends `cancel_action` first;
 * `cancelled`: the caller already sent it. Either way nothing the Run still
 * sends (display updates, an exec already in flight) needs the host, and
 * Cursor's closing frames (the final checkpoint) are worth reading.
 */
export async function drainSessionUntilTurnEnded(
  session: CursorSession,
  opts?: { timeoutMs?: number; cancelReason?: string; cancelled?: boolean },
): Promise<"turn-ended" | "cancelled" | "busy" | "timeout" | "interrupted" | "skipped"> {
  if (session.closed) return "skipped"
  if (session.pending.size > 0 || sessionManager.isActivelyPumping(session)) return "busy"

  const timeoutMs = Math.max(1, opts?.timeoutMs ?? FRESH_TURN_DRAIN_TIMEOUT_MS)
  const owner = Symbol(`fresh-turn-drain:${session.sessionId}`)
  sessionManager.beginPump(session, owner)
  const deadlineAt = Date.now() + timeoutMs
  let outcome: "turn-ended" | "cancelled" | "busy" | "timeout" | "interrupted" = "timeout"
  let cancellationCheckpoint = false
  const cancelling = opts?.cancelReason !== undefined || opts?.cancelled === true

  try {
    if (opts?.cancelReason) {
      session.heartbeatCancel?.()
      await writeWithBackpressure(session.stream, encodeMessage("AgentClientMessage", {
        conversation_action: { cancel_action: { reason: opts.cancelReason } },
      }), "fresh-turn cancellation")
    }
    while (Date.now() < deadlineAt) {
      if (session.closed) {
        outcome = "interrupted"
        break
      }
      const remainingMs = Math.max(1, deadlineAt - Date.now())
      let next: IteratorResult<Frame> | { done: true; timedOut: true }
      try {
        next = await readSessionFrame(session, remainingMs)
      } catch (error) {
        trace(
          `fresh turn drain: frame wait failed sessionId=${session.sessionId} ` +
            `err=${(error as Error).message}`,
        )
        outcome = "interrupted"
        break
      }
      if ("timedOut" in next && next.timedOut) {
        outcome = "timeout"
        break
      }
      if (next.done) {
        outcome = "interrupted"
        break
      }

      const frame = next.value as Frame
      sessionManager.recordSemanticProgress(session)
      const decoded = decodeServerFrame(frame)
      noteServerFrame(session, decoded)
      if (decoded.kind === "end-stream") {
        if (cancelling && !decoded.undecodable) {
          try {
            const failure = connectFrameError(decoded.text)
            trace(`fresh turn drain: cancellation terminal code=${failure.code ?? "unknown"} checkpoint=${cancellationCheckpoint}`)
            if (failure.origin === "server" && failure.code === "canceled" && cancellationCheckpoint) {
              keepUndeliveredHostNotes(session)
              await persistTerminalCheckpoint(session)
              sessionManager.close(session)
              outcome = "cancelled"
              break
            }
          } catch { /* an invalid terminal acknowledgment cannot preserve continuity */ }
        }
        outcome = "interrupted"
        break
      }
      if (decoded.kind !== "message") continue
      const { payload } = decoded
      const { interactionUpdate: iu, execServerMessage: esm, kv, execControl, interactionQuery, checkpoint: checkpointRaw } = decoded.message
      if (iu?.tool_call_completed) {
        acknowledgeHostResults(session, analyzeReplayFrame(payload, { interactionUpdate: iu }, envelopeFields(payload)).toolLifecycle, frame)
      }
      const requiredChannel = responseRequiredChannel(payload)
      if (execControl && soleExecAbortId(payload) !== undefined) {
        applyExecControl(session, execControl, "drain")
        continue
      }

      if (checkpointRaw != null) {
        const bytes = normalizeCheckpointBytes(checkpointRaw)
        if (bytes && bytes.length > 0) {
          cancellationCheckpoint = true
          observeCheckpoint(session, bytes, frame, cancelling ? "cancelling" : "drain")
        }
      }

      if (iu?.context_injection_state) applyContextInjectionState(session, iu.context_injection_state)

      if (iu?.turn_ended) {
        if (opts?.cancelReason && !cancellationCheckpoint) {
          outcome = "interrupted"
          break
        }
        trace(`fresh turn drain: turn_ended raw wire fields: ${debugWalkTurnEnded(payload)}`)
        endFrameTurn(session)
        keepUndeliveredHostNotes(session)
        settleEarlySteers(session.openCodeSessionId, session.sessionId)
        confirmRunImagesAtTurnEnd(session)
        if (!session.readOnlyConversation) clearActiveTurnRequest(session.openCodeSessionId)
        await persistTerminalCheckpoint(session)
        // Record TurnEnded cache counters on diagnostics for the abandoned Run
        // even though no OpenCode stream consumer will see this finish.
        const turnEnded = iu.turn_ended as Record<string, unknown>
        const counters = cursorUsageCountersFromTurnEnded(turnEnded)
        recordTurnEndedCost(session, turnEnded)
        if (session.cacheDiagnostics) {
          trace(formatCursorCacheDiagnostics(
            counters,
            session.tokenDetails,
            session.cacheDiagnostics.priorTokenDetails,
            {
              ...session.cacheDiagnostics,
              conversationGroupId: session.cacheDiagnostics.conversationGroupId
                ?? resolveConversationGroupId(session.openCodeSessionId, session.conversationId),
              modelId: session.cacheDiagnostics.modelId,
            },
          ))
        } else {
          trace(
            `fresh turn drain: turn_ended input=${counters.inputTokens} ` +
              `cacheRead=${counters.cacheRead} output=${counters.outputTokens}`,
          )
        }
        sessionManager.close(session, "turn-ended")
        outcome = "turn-ended"
        break
      }

      if (kv) {
        const handled = handleKvServerMessage(kv, session)
        if (!handled) {
          outcome = "busy"
          break
        }
        try {
          await writeWithBackpressure(
            session.stream,
            handled.reply,
            `fresh-turn-drain KV ${handled.kind}_blob reply id=${handled.id}`,
          )
        } catch (error) {
          trace(
            `fresh turn drain: KV reply failed sessionId=${session.sessionId} ` +
              `err=${(error as Error).message}`,
          )
          outcome = "interrupted"
          break
        }
        continue
      }

      // The model is answering in a Run the host no longer reads: that output
      // would never be shown, and the new Run produces it again. Give up at
      // once instead of paying for (and waiting on) an invisible answer; only
      // the control tail of a turn that is already ending is worth draining.
      if (iu?.text_delta || iu?.thinking_delta || iu?.partial_tool_call) {
        if (cancelling) continue
        trace(`fresh turn drain: model output resumed sessionId=${session.sessionId}`)
        outcome = "busy"
        break
      }
      if (iu?.step_started && session.cacheDiagnostics) session.cacheDiagnostics.stepStarts++
      if (iu?.step_completed && session.cacheDiagnostics) session.cacheDiagnostics.stepCompletes++
      if (iu?.heartbeat || iu?.step_started || iu?.step_completed) continue
      if (iu?.tool_call_completed) {
        // Display close of a call Cursor already has its answer for (the
        // result this drain just delivered, typically). Cursor does not wait
        // on it, and its checkpoint and turn_ended follow; stopping here would
        // supersede the Run and lose that turn. Its display mirror, if any,
        // has no host consumer on this path.
        trace(`fresh turn drain: skipped display tool_call_completed sessionId=${session.sessionId}`)
        continue
      }
      if (iu?.tool_call_started) {
        if (cancelling) continue
        // A new tool needs host mediation — stop draining.
        outcome = "busy"
        break
      }

      if (esm || interactionQuery || requiredChannel === "exec" || requiredChannel === "interaction") {
        if (cancelling) continue
        outcome = "busy"
        break
      }
    }
  } finally {
    sessionManager.endPump(session, owner)
  }
  return outcome
}

/**
 * Turn an OpenCode `question` tool result into the frame Cursor is waiting for.
 *
 * A synchronous AskQuestion still has its InteractionQuery open, so the answer
 * goes back as the InteractionResponse for that query id. A `run_async` one was
 * already released with `async{}`, so — exactly as Cursor CLI does — the answer
 * travels as a ConversationAction keyed by the originating tool call id, with
 * the server's own AskQuestionArgs bytes echoed back untouched.
 */
function buildAskQuestionContinuationFrame(
  pending: PendingExec,
  result: ExtractedToolResult,
): Uint8Array {
  const metadata = pending.resultMetadata ?? {}
  const args = metadata.askQuestionArgs as CursorAskQuestionArgs | undefined
  if (!args) throw new CursorProtocolError("Bridged AskQuestion lost its decoded arguments")
  const answer = askQuestionResultFromToolOutput(args, result.output, result.error !== undefined)
  if (!args.runAsync) {
    const interactionId = metadata.interactionId
    if (typeof interactionId !== "number") {
      throw new CursorProtocolError("Bridged AskQuestion lost its interaction id")
    }
    return buildAskQuestionInteractionReply(interactionId, answer)
  }
  const rawArgs = metadata.askQuestionRawArgs
  if (!(rawArgs instanceof Uint8Array)) {
    throw new CursorProtocolError("Bridged async AskQuestion lost its original arguments")
  }
  const toolCallId = metadata.askQuestionToolCallId
  return buildAsyncAskQuestionCompletion(
    typeof toolCallId === "string" ? toolCallId : "",
    rawArgs,
    answer,
  )
}

/**
 * Turn the host's plan-approval outcome into the CreatePlan reply Cursor is
 * still blocking on. `success` means the user approved execution. `error`
 * means the plan was written but not accepted: an explicit No/dismissal ends
 * the owning turn (`endTurn`), while emulated freeform feedback continues the
 * same turn in plan mode so the model can revise.
 *
 * A host plan-stage tool reports that outcome as tool success/failure; the
 * host `plan_exit` review approves by moving the session out of `plan`. The
 * emulated path asks through `question`, so only an explicit "Yes" approves.
 * On approval the session leaves plan mode, which arms the agent-mode
 * `<system_reminder>` for the next Run.
 */
function buildCreatePlanContinuationFrame(
  pending: PendingExec,
  result: ExtractedToolResult,
  /** Host primary agent of the request carrying the host tool result. */
  deliveryHostAgent?: string,
  /** The session's edit rule still denies edits, so approval cannot start work. */
  sessionEditsDenied?: boolean,
  sessionPermissionsUnavailable?: boolean,
): { frame: Uint8Array; approved: boolean; emulated: boolean; endTurn: boolean } {
  const metadata = pending.resultMetadata ?? {}
  const interactionId = metadata.interactionId
  if (typeof interactionId !== "number") {
    throw new CursorProtocolError("Bridged CreatePlan lost its interaction id")
  }
  const planUri = metadata.planUri
  if (typeof planUri !== "string" || !planUri.trim()) {
    throw new CursorProtocolError("Bridged CreatePlan lost its plan URI")
  }

  // OpenCode's plan_exit approves by adding a `build` user message, so the turn
  // that carries its result already runs outside `plan`; "No" fails the tool.
  // Staying in `plan` means refine or dismiss, and plan_exit's output says so.
  // A host plan-stage tool reports approval as tool success.
  const hostExit = metadata.createPlanBridgeKind === "exit"
  const emulated = metadata.createPlanBridgeKind === "approve"
  const emulatedOutcome = emulated
    ? createPlanApprovalOutcome(
        result.output,
        result.error !== undefined,
        typeof metadata.createPlanQuestion === "string" ? metadata.createPlanQuestion : "",
      )
    : undefined
  const approved = emulatedOutcome
    ? emulatedOutcome.kind === "approved"
    : hostExit
      ? result.error === undefined && !!deliveryHostAgent && !isHostPlanAgent(deliveryHostAgent)
      : result.error === undefined
  // Freeform typed feedback continues this Run; No/dismiss ends it. Host-stage
  // and plan_exit refusals always end the owning turn.
  const endTurn = emulatedOutcome?.kind === "refine" ? false : !approved
  if (emulated && emulatedOutcome) {
    trace(
      `create_plan: emulated approval=${approved ? "yes" : "no"} outcome=${emulatedOutcome.kind} outLen=${result.output.length}` +
        (result.error !== undefined ? " error=true" : ""),
    )
  }
  if (sessionPermissionsUnavailable || (approved && sessionEditsDenied)) {
    const planPath = typeof metadata.planPath === "string" ? metadata.planPath.trim() : ""
    return {
      frame: buildCreatePlanInteractionReply(interactionId, {
        error: { error: sessionPermissionsUnavailable
          ? SESSION_PERMISSIONS_UNAVAILABLE_REASON : createPlanSessionEditsDeniedReason(planPath) },
        plan_uri: "",
      }),
      approved: false,
      emulated,
      endTurn: true,
    }
  }
  if (!approved) {
    const reason = emulatedOutcome?.kind === "refine"
      ? createPlanRefineReason(emulatedOutcome.feedback)
      : result.error?.trim() || (hostExit ? result.output.trim() : "") || CREATE_PLAN_NOT_APPROVED_REASON
    return {
      frame: buildCreatePlanInteractionReply(interactionId, {
        error: { error: reason },
        plan_uri: "",
      }),
      approved: false,
      emulated,
      endTurn,
    }
  }

  return {
    frame: buildCreatePlanInteractionReply(interactionId, {
      success: {},
      plan_uri: planUri,
    }),
    approved: true,
    emulated,
    endTurn: false,
  }
}

function buildSwitchModeContinuationFrame(
  pending: PendingExec,
  result: ExtractedToolResult,
  /** The session's edit rule still denies leaving plan for implementation. */
  sessionEditsDenied?: boolean,
  sessionPermissionsUnavailable?: boolean,
): {
  frame: Uint8Array
  approvedTarget?: string
  bridgeKind?: unknown
  endTurn?: boolean
} {
  const metadata = pending.resultMetadata ?? {}
  const interactionId = metadata.interactionId
  if (typeof interactionId !== "number") {
    throw new CursorProtocolError("Bridged SwitchMode lost its interaction id")
  }
  const answer = switchModeResultFromToolOutput(result.output, result.error !== undefined)
  const target = "approved" in answer && typeof metadata.switchModeTarget === "string"
    ? metadata.switchModeTarget.trim()
    : ""
  if ((sessionEditsDenied || sessionPermissionsUnavailable) && hostAgentForCursorMode(target) === "build") {
    return {
      frame: buildSwitchModeInteractionReply(interactionId, switchModeRejectedResult(sessionPermissionsUnavailable
        ? SESSION_PERMISSIONS_UNAVAILABLE_REASON : SESSION_EDITS_DENIED_SWITCH_REASON)),
      endTurn: true,
    }
  }
  return {
    frame: buildSwitchModeInteractionReply(interactionId, answer),
    ...(target ? { approvedTarget: target, bridgeKind: metadata.switchModeBridgeKind } : {}),
  }
}

/**
 * Deliver trailing tool results onto a live continuation session.
 * Returns the same session when writes succeed (or only bridged results were
 * cleared). Returns undefined after closing the session when a write fails, so
 * the caller can rebase onto a fresh Run instead of pumping a dead stream.
 */
function isShellResultField(resultField: string): boolean {
  return resultField === "shell_stream"
    || resultField === "shell_result"
    || resultField === "background_shell_spawn_result"
}

/** Host primary agent of one request, as reported through provider options. */
function hostAgentFromCallOptions(callOptions: LanguageModelV3CallOptions): string | undefined {
  const providerOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  return typeof providerOptions?.[CURSOR_HOST_AGENT_OPTION] === "string"
    ? String(providerOptions[CURSOR_HOST_AGENT_OPTION]).trim() || undefined
    : undefined
}

function sessionEditsDeniedFromCallOptions(callOptions: LanguageModelV3CallOptions): boolean | undefined {
  const providerOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  const denied = providerOptions?.[CURSOR_SESSION_EDITS_DENIED_OPTION]
  return typeof denied === "boolean" ? denied : undefined
}

function sessionPermissionsUnavailableFromCallOptions(callOptions: LanguageModelV3CallOptions): boolean {
  return callOptions.providerOptions?.cursor?.[CURSOR_SESSION_PERMISSIONS_UNAVAILABLE_OPTION] === true
}

function takeSaveOutcome(session: CursorSession, pending: PendingExec, result: ExtractedToolResult) {
  const metadata = pending.resultMetadata
  const outcome = imageSaveOutcome({ imageId: metadata?.imageId, sessionId: session.openCodeSessionId,
    error: result.error, refusal: result.refusal, interrupted: result.interrupted })
  if (outcome.kind === "saved") {
    if (session.nativeMedia) recordNativeReceipt(session.nativeMedia, metadata, outcome.receipt.path)
    releaseEchoGuard(session.openCodeSessionId, outcome.receipt.path, String(metadata?.imageHash ?? ""))
  }
  return outcome
}

function noteTerminalRead(session: CursorSession, completed?: string): void {
  const id = completed ? shellIdFromTerminalPath(completed) : undefined
  if (id !== undefined && session.openCodeSessionId) markShellCompletionSeen(session.openCodeSessionId, id)
}

const continuationDeliveryChains = new WeakMap<CursorSession, Promise<CursorSession | undefined>>()

export async function deliverContinuationResults(
  session: CursorSession,
  trailingToolResults: ExtractedToolResult[],
  delivery: { hostAgent?: string; sessionEditsDenied?: boolean; sessionPermissionsUnavailable?: boolean } = {},
): Promise<CursorSession | undefined> {
  // Claim, result writes, state transitions and the step's note injection form
  // one delivery. Serializing individual frames cannot prevent two callers
  // from splitting a step's claims and each injecting the same notes.
  const previous = continuationDeliveryChains.get(session)
  const current = (previous ? previous.catch(() => undefined) : Promise.resolve())
    .then(() => deliverContinuationResultsNow(session, trailingToolResults, delivery))
  continuationDeliveryChains.set(session, current)
  try {
    return await current
  } finally {
    if (continuationDeliveryChains.get(session) === current) continuationDeliveryChains.delete(session)
  }
}

async function deliverContinuationResultsNow(
  session: CursorSession,
  trailingToolResults: ExtractedToolResult[],
  /** Host primary agent of the request that carries these results. */
  delivery: { hostAgent?: string; sessionEditsDenied?: boolean; sessionPermissionsUnavailable?: boolean } = {},
): Promise<CursorSession | undefined> {
  const pendingResults = trailingToolResults.filter(
    (r) => r.sessionId === session.sessionId && session.pending.has(r.execId),
  )
  trace(
    `continuation: ${trailingToolResults.length} trailing tool result(s), ` +
      `${pendingResults.length} pending for sessionId=${session.sessionId} ` +
      `pending={${[...session.pending.keys()].join(",")}}`,
  )
  // Host notes that trailed this step: injected once, after its results.
  const rawStepNotes = collectHostNoteBodies(trailingToolResults.flatMap((r) => r.notes ?? []))
  const stepNotes: string[] = []
  const approvedModeUpdates: Array<{ target: string; emulated?: boolean }> = []
  let deliveredResults = 0
  for (const original of pendingResults) {
    const r = original.error === "" ? { ...original, error: "OpenCode tool execution failed" } : original
    const claim = sessionManager.claim(session.sessionId, r.execId)
    if ("kind" in claim) {
      if (claim.kind === "deliverable") {
        throw new CursorProtocolError("Cursor continuation claim remained unclaimed")
      }
      if (claim.kind === "duplicate") {
        trace(`continuation: skipped duplicate execId=${r.execId} reason=${claim.reason}`)
        continue
      }
      trace(`continuation: unavailable execId=${r.execId} reason=${claim.reason}`)
      return undefined
    }
    const pending = claim.pending
    // No/dismissal ends this owning Run. Another completed review in the
    // same host batch cannot reopen its execution gate or queue a handoff.
    const reviewResult = session.planReviewDeclined
      ? { ...r, error: CREATE_PLAN_NOT_APPROVED_REASON }
      : r
    let frames: Uint8Array[] = []
    let deliveredSwitchMode: { target: string; bridgeKind?: unknown } | undefined
    let endTurnAfterDelivery = false
    let deliveredCreatePlan: { approved: boolean; emulated: boolean; endTurn: boolean } | undefined
    let planWrite: CursorSession["planWrite"]
    let deliveredImageHashes: string[] = []
    let resultHasMedia = false
    let completedPlanOperation: string | undefined
    const resultNotices: string[] = []
    if (pending.resultField === ASK_QUESTION_RESULT_FIELD) {
      // A bridged Cursor AskQuestion. The host tool result carries the user's
      // choices; translate them back into the Cursor result the interaction is
      // waiting for (or into the deferred completion, when Cursor was already
      // released with `async`).
      try {
        frames = [buildAskQuestionContinuationFrame(pending, r)]
      } catch (error) {
        trace(`continuation: ask_question encode FAILED execId=${r.execId} err=${(error as Error).message}`)
        sessionManager.close(session, "result-write-failed")
        return undefined
      }
    } else if (pending.resultField === SWITCH_MODE_RESULT_FIELD) {
      // Bridged SwitchMode: host plan_enter / plan_exit outcome becomes
      // approved{} or rejected{reason} on the still-open InteractionQuery.
      // Approval also arms the CLI-shaped mode reminder for the next Run.
      try {
        const built = buildSwitchModeContinuationFrame(pending, reviewResult, delivery.sessionEditsDenied, delivery.sessionPermissionsUnavailable)
        frames = [built.frame]
        endTurnAfterDelivery = built.endTurn === true
        if (built.approvedTarget) {
          deliveredSwitchMode = {
            target: built.approvedTarget,
            bridgeKind: built.bridgeKind,
          }
        }
      } catch (error) {
        trace(`continuation: switch_mode encode FAILED execId=${r.execId} err=${(error as Error).message}`)
        sessionManager.close(session, "result-write-failed")
        return undefined
      }
    } else if (pending.resultField === CREATE_PLAN_RESULT_FIELD) {
      const metadata = pending.resultMetadata ?? {}
      if (metadata.createPlanPhase === "write") {
        // Host persistence finished. Success is not execution approval — queue
        // the review or acknowledgment. Do not send a write_result to Cursor.
        try {
          const interactionId = metadata.interactionId
          const planUri = metadata.planUri
          const planPath = typeof metadata.planPath === "string" ? metadata.planPath.trim() : ""
          if (typeof interactionId !== "number" || typeof planUri !== "string" || !planUri.trim()) {
            throw new CursorProtocolError("Bridged CreatePlan write lost its interaction identity")
          }
          const receiptHostCallId = `cursor_${session.sessionId}_${r.execId}`
          // A parallel refusal can close the execution gate while the host
          // is still writing. Only the writer knows whether the save failed.
          planWrite = r.error !== undefined || r.interrupted || r.refusal
            ? { saved: false, reason: r.error?.trim() || r.refusal }
            : { saved: true }
          if (!planWrite.saved || session.planReviewDeclined) {
            completedPlanOperation = receiptHostCallId
            const reason = planWrite.saved ? CREATE_PLAN_NOT_APPROVED_REASON : planWrite.reason || "Failed to write plan file"
            frames = [buildCreatePlanInteractionReply(interactionId, {
              error: { error: reason },
              plan_uri: "",
            })]
            deliveredCreatePlan = { approved: false, emulated: false, endTurn: true }
          } else {
            const afterWrite = metadata.createPlanAfterWrite
            const planReview = typeof metadata.planReview === "string" ? metadata.planReview : undefined
            const markdown = typeof metadata.planMarkdown === "string" ? metadata.planMarkdown : undefined
            if (afterWrite === "review") {
              const reviewTool = metadata.createPlanReviewToolName === "plan_exit" ? "plan_exit" : "question"
              session.queuedCreatePlanAction = {
                kind: "review",
                interactionId,
                ...(typeof metadata.createPlanToolCallId === "string"
                  ? { createPlanToolCallId: metadata.createPlanToolCallId }
                  : {}),
                bridgeKind: typeof metadata.createPlanBridgeKind === "string"
                  ? metadata.createPlanBridgeKind : "approve",
                receiptHostCallId,
                planUri,
                planPath,
                ...(markdown ? { markdown } : {}),
                ...(planReview ? { planReview } : {}),
                toolName: reviewTool,
                ...(reviewTool === "question"
                  ? {
                      questionInput: createPlanApprovalQuestionInput(planPath),
                      createPlanQuestion: createPlanApprovalQuestion(planPath),
                    }
                  : {}),
              }
              frames = []
              updatePlanOperationConsumed(session.openCodeSessionId, receiptHostCallId, `${r.sessionId}:${r.execId}`, "review")
              await persistPlanOperations(session)
              trace(
                `create_plan: write succeeded execId=${r.execId}; queued ${reviewTool} review ` +
                  `interactionId=${interactionId}`,
              )
            } else if (afterWrite === "hold") {
              completedPlanOperation = receiptHostCallId
              session.queuedCreatePlanAction = {
                kind: "hold",
                interactionId,
                bridgeKind: "hold",
                planUri,
                planPath,
                ...(planReview ? { planReview } : {}),
              }
              frames = [buildCreatePlanInteractionReply(interactionId, {
                error: { error: createPlanSessionEditsDeniedReason(planPath) },
                plan_uri: "",
              })]
              deliveredCreatePlan = { approved: false, emulated: false, endTurn: true }
            } else {
              completedPlanOperation = receiptHostCallId
              frames = [buildCreatePlanInteractionReply(interactionId, {
                success: {},
                plan_uri: planUri,
              })]
              deliveredCreatePlan = { approved: false, emulated: false, endTurn: false }
            }
          }
        } catch (error) {
          trace(`continuation: create_plan write encode FAILED execId=${r.execId} err=${(error as Error).message}`)
          sessionManager.close(session, "result-write-failed")
          return undefined
        }
      } else {
        try {
          const built = buildCreatePlanContinuationFrame(
            pending,
            reviewResult,
            delivery.hostAgent,
            delivery.sessionEditsDenied,
            delivery.sessionPermissionsUnavailable,
          )
          frames = [built.frame]
          deliveredCreatePlan = built
          completedPlanOperation = typeof metadata.planOperationHostCallId === "string"
            ? metadata.planOperationHostCallId : undefined
        } catch (error) {
          trace(`continuation: create_plan encode FAILED execId=${r.execId} err=${(error as Error).message}`)
          sessionManager.close(session, "result-write-failed")
          return undefined
        }
      }
    } else if (pending.aborted) {
      if (isShellResultField(pending.resultField)) consumeCursorShellResult(r.toolCallId, r.output)
      trace(`continuation: dropped the result of execId=${r.execId}, which Cursor aborted`)
    } else if (pending.answered) {
      // Only attachment copies are answered: Cursor never waits for them. The
      // receipt reports what the host's save actually did, and is written only
      // while the Run can still take it.
      const metadata = pending.resultMetadata ?? {}
      const requested = typeof metadata.requestedPath === "string" ? metadata.requestedPath : ""
      const saved = takeSaveOutcome(session, pending, r)
      if (saved.kind === "saved") {
        if (saved.receipt.path !== metadata.path) stepNotes.push(inputCopyNote(requested, { savedAs: saved.receipt.path }))
      } else {
        stepNotes.push(inputCopyNote(requested, { notSaved: saved.reason }))
      }
      const deliver = !session.stream.isClosed() && claimFinalWriteResult(session, r.execId)
      if (deliver) frames = [imageSaveResultFrame(r.execId, saved)]
      trace(`continuation: attachment copy execId=${r.execId} outcome=${saved.kind} receipt=${deliver ? "sent" : "not taken"}`)
    } else if (!pending.bridged) {
      try {
        const shellResult = isShellResultField(pending.resultField)
          ? consumeCursorShellResult(r.toolCallId, r.output)
          : undefined
        if (shellResult?.notice && !r.error && !r.refusal && !r.interrupted) resultNotices.push(shellResult.notice)
        const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
        const correlatedEditCallId = pending.resultMetadata?.correlatedEditCallId
        const requestedPath = pending.resultMetadata?.path
        const savedIdentity = pending.resultMetadata?.correlatedEditReadIdentity
        const identity = savedIdentity && typeof savedIdentity === "object"
          && "realPath" in savedIdentity && typeof savedIdentity.realPath === "string"
          && "dev" in savedIdentity && typeof savedIdentity.dev === "number"
          && "ino" in savedIdentity && typeof savedIdentity.ino === "number"
          ? { realPath: savedIdentity.realPath, dev: savedIdentity.dev, ino: savedIdentity.ino }
          : undefined
        const correlatedEdit =
          !r.error && !r.refusal && !r.interrupted
          && pending.resultField === "read_result"
          && pending.toolName === "read"
          && typeof correlatedEditCallId === "string"
          && typeof requestedPath === "string"
          && identity
            ? session.editToolCalls?.get(correlatedEditCallId)
            : undefined
        if (correlatedEdit) {
          const absolutePath = path.resolve(workspaceRoot, requestedPath as string)
          if (absolutePath === path.resolve(workspaceRoot, correlatedEdit.path)) {
            frames = buildCompleteEditReadMessages(r.execId, absolutePath, requestedPath as string, identity) ?? []
            if (frames.length > 0) {
              correlatedEdit.completeRead = true
              trace(
                `continuation: upgraded authorized correlated edit read execId=${r.execId} ` +
                  `path=${JSON.stringify(requestedPath)}`,
              )
            }
          }
        }
        // An image save reports what this provider's saver actually wrote: the
        // file it created and its size, from its receipt. A refusal is Cursor's
        // own `permission_denied` variant, which its agent branches on; neither
        // a refusal nor a failure names a path.
        if ((pending.toolName === CURSOR_IMAGE_SAVE_TOOL || pending.toolName === CURSOR_ARTIFACT_SAVE_TOOL)
          && pending.resultField === "write_result") {
          const saved = takeSaveOutcome(session, pending, r)
          const label = pending.toolName === CURSOR_ARTIFACT_SAVE_TOOL ? "artifact" : "image"
          frames = [imageSaveResultFrame(r.execId, saved, label)]
          trace(`continuation: ${label} save execId=${r.execId} outcome=${saved.kind}`)
        }
        const echoRead = pending.resultField === "read_result"
          ? guardedReadOverride(session, pending.resultMetadata, r)
          : undefined
        if (echoRead?.note) resultNotices.push(echoRead.note)
        if (frames.length === 0) {
          const directPlanStage = pending.toolName === CURSOR_PLAN_STAGE_TOOL
          const directPlanExit = pending.toolName === "plan_exit"
          const directPlanBlocked = (directPlanStage || directPlanExit)
            && (delivery.sessionPermissionsUnavailable || (r.error === undefined && delivery.sessionEditsDenied))
          const directPlanReason = directPlanBlocked
            ? (delivery.sessionPermissionsUnavailable
                ? SESSION_PERMISSIONS_UNAVAILABLE_REASON
                : directPlanStage
                  ? createPlanSessionEditsDeniedReason("")
                  : SESSION_EDITS_DENIED_SWITCH_REASON)
            : undefined
          const directPlanDeclined = directPlanBlocked
            || (directPlanStage && r.error !== undefined)
            || (directPlanExit && (
              "rejected" in switchModeResultFromToolOutput(r.output, r.error !== undefined)
              || (!!delivery.hostAgent && isHostPlanAgent(delivery.hostAgent))
            ))
          if (directPlanDeclined) endTurnAfterDelivery = true
          const error = directPlanReason ?? echoRead?.error ?? (echoRead?.images ? undefined : r.error) ?? shellResult?.error
          const images = error ? [] : echoRead?.images ?? execResultImages(pending.resultField, r.images)
          // Written before the result, so the model's next step sees both.
          const clip = takeStagedVideo(r.toolCallId, session.openCodeSessionId)
          if (clip && !error) {
            const notice = await attachStagedVideo(session, clip)
            if (notice) resultNotices.push(notice)
          }
          // A failed host tool reports one text as both output and error. Include
          // failures captured by the shell hook when the SDK keeps only text.
          // Distinct partial command output still belongs on stdout.
          const failureText = shellResult !== undefined && error !== undefined && r.output === error
          frames = buildExecClientMessages({
            execId: r.execId,
            resultField: pending.resultField,
            output: failureText ? "" : shellResult?.output ?? r.output,
            error,
            refusal: r.refusal,
            interrupted: r.interrupted,
            toolName: pending.toolName ?? r.toolName,
            resultMetadata: pending.resultMetadata,
            shellOutcome: shellResult?.outcome,
            workspaceRoot,
            images,
            pdfData: !error && !echoRead && pending.resultField === "read_result" ? r.pdfData : undefined,
          })
          if (!error && !echoRead && r.pdfData) resultHasMedia = true
          if (images.length > 0) {
            resultHasMedia = true
            deliveredImageHashes = r.imageHashes?.slice(0, images.length) ?? []
            trace(`continuation: ${images.length} tool-result image(s) on ${pending.resultField} execId=${r.execId}`)
          }
        }
      } catch (error) {
        trace(`continuation: result encode FAILED execId=${r.execId} err=${(error as Error).message}`)
        sessionManager.close(session, "result-write-failed")
        return undefined
      }
    }
    // A provider notice about this one result rides on it as postToolUse hook
    // context (e.g. images a read could not keep).
    if (pending.resultField === "subagent_result" && typeof pending.resultMetadata?.hostChildID === "string"
      && !r.error && !r.refusal && !r.interrupted && r.output) resultNotices.push(r.output)
    const hookContexts = hostNoteHookContexts([...(r.notices ?? []), ...resultNotices])
    const notedFrames = hookContexts.length > 0
      ? attachHookAdditionalContexts(frames, hookContexts)
      : undefined
    if (notedFrames) frames = notedFrames
    // Ignore checkpoints from before the final result frame's actual write,
    // including time spent queued behind another write, but admit those that
    // arrive while that frame drains. Earlier result frames are incomplete.
    let beforeResultWrite = lastFrameArrival()
    const replyDeferred = pending.resultField === CREATE_PLAN_RESULT_FIELD
      && pending.resultMetadata?.createPlanPhase === "write"
      && session.queuedCreatePlanAction?.kind === "review"
    const outcome = await sessionManager.deliverClaim(claim, frames, () => {
      beforeResultWrite = lastFrameArrival()
    }, { replyDeferred })
    if (outcome.kind !== "delivered") {
      trace(`continuation: delivery stopped execId=${r.execId} reason=${outcome.reason}`)
      if (outcome.kind === "duplicate") continue
      return undefined
    }
    if (outcome.framesWritten > 0) confirmExecDelivery(session, pending, r, lastFrameArrival())
    if (session.readChildTask && pending.toolName === "subagent" && !pending.bridged
      && outcome.framesWritten > 0 && !r.error && !r.refusal && !r.interrupted) {
      const child = pending.resultMetadata?.hostChildID
      if (typeof child === "string") {
        (session.childTaskIds ??= new Set()).add(child)
        const starts = session.childTaskStarts ??= new Map()
        starts.set(child, Math.max(starts.get(child) ?? 0, pending.registeredAt))
      }
    }
    if (session.nativeMedia && resultHasMedia && outcome.framesWritten > 0) {
      for (const bytes of frames) observeMediaWire(session.openCodeSessionId, "read", bytes)
    }
    deliveredResults++
    if (planWrite) session.planWrite = planWrite
    if (noteExecResult(session.stepOrder, r.execId, r.refusal || r.interrupted ? "refused" : "done")) {
      trace(`step-order: result execId=${r.execId} refused=${!!(r.refusal || r.interrupted)} held=${session.stepOrder?.held.length ?? 0}`)
    }
    if (resultHasMedia) session.occupancyMediaAfterFrame = beforeResultWrite
    if (completedPlanOperation) {
      // Cursor can finish and close the response while the receipt is being
      // removed on disk. Keep its final frames for the continuation pump.
      session.answeredContinuation = true
      clearPlanOperation(session.openCodeSessionId, completedPlanOperation)
      try {
        await persistPlanOperations(session)
      } catch (error) {
        // No pump will take ownership of the retained response.
        sessionManager.close(session, "ordinary-cleanup")
        throw error
      }
    }
    if (endTurnAfterDelivery) session.planReviewDeclined = true
    if (outcome.framesWritten > 0 || replyDeferred || (pending.bridged && !pending.aborted)) {
      invalidateResumeCheckpoint(session, beforeResultWrite, true)
      // A display-only mirror sends nothing to Cursor: its server completion
      // already arrived before the host call. Only a real reply needs an ack.
      // Only passive image copies are already answered. A PDF upload, even
      // without a call id, is awaited by the CLI and must not loosen replay safety.
      if ((outcome.framesWritten > 0 || replyDeferred) && !pending.answered) markCheckpointMissingToolResults(session, true)
      if (outcome.framesWritten > 0 && !pending.answered) {
        const exec = session.replaySafety?.execs?.find(exec => exec.sessionId === session.sessionId && exec.id === r.execId)
        const metadata = pending.resultMetadata
        const interactionCallId = pending.resultField === ASK_QUESTION_RESULT_FIELD ? metadata?.askQuestionToolCallId
          : pending.resultField === SWITCH_MODE_RESULT_FIELD ? metadata?.switchModeToolCallId
          : pending.resultField === CREATE_PLAN_RESULT_FIELD ? metadata?.createPlanToolCallId
          : undefined
        const imageSave = pending.toolName === CURSOR_IMAGE_SAVE_TOOL && pending.resultField === "write_result"
        const generationId = imageSave ? metadata?.generateImageCallId
          : pending.toolName === CURSOR_ARTIFACT_SAVE_TOOL ? metadata?.generateVideoCallId : undefined
        const callId = typeof interactionCallId === "string" && interactionCallId.length > 0
          ? interactionCallId
          : exec?.callId ?? (typeof generationId === "string" ? generationId : undefined)
        if (!callId) {
          trace(`recovery: uncorrelated result; no completion can acknowledge it, so this Run's later ` +
            `checkpoints stay refused execId=${r.execId} tool=${pending.toolName}`)
        }
        const unacknowledged = session.unacknowledgedHostResults ??= []
        unacknowledged.push({ callId, afterFrame: beforeResultWrite })
      }
    }
    if (session.historyImages) noteHistoryImagesSent(session.historyImages, deliveredImageHashes, lastFrameArrival(), "tool-result")
    if (deliveredSwitchMode) {
      approvedModeUpdates.push({ target: deliveredSwitchMode.target })
    }
    if (deliveredCreatePlan && !deliveredCreatePlan.approved && deliveredCreatePlan.endTurn) {
      session.planReviewDeclined = true
      trace("create_plan: execution not approved; ending the owning turn")
    } else if (deliveredCreatePlan && !deliveredCreatePlan.approved && !planWrite) {
      trace("create_plan: freeform refine; continuing the owning turn in plan mode")
    }
    if (deliveredCreatePlan?.approved) {
      approvedModeUpdates.push({ target: "agent", emulated: deliveredCreatePlan.emulated })
    }
    // A directly called advertised plan-stage tool can own the same review
    // gate as a bridged CreatePlan. Its successful result means execution was
    // approved, so the next Run must carry agent-mode guidance.
    if (
      !pending.bridged
      && pending.toolName === CURSOR_PLAN_STAGE_TOOL
      && r.error === undefined
      && !session.planReviewDeclined
      && !delivery.sessionEditsDenied
      && !delivery.sessionPermissionsUnavailable
    ) {
      approvedModeUpdates.push({ target: "agent" })
    }
    // A host `todoread` result is the authoritative list. Refresh the mirrored
    // snapshot (direct reads and bridged native reads alike) so later merges
    // apply onto host truth, not a stale write.
    if (pending.toolName === "todoread" && r.error === undefined) {
      const snapshot = snapshotMirroredTodosFromReadOutput(r.output)
      if (snapshot !== undefined) {
        storeMirroredTodos(session, snapshot)
        trace(`continuation: mirrored todoread snapshot items=${snapshot.length}`)
      }
    }
    if (pending.aborted || pending.answered) continue
    session.usageEstimate.inputTokens += estimateTokens(r.output.length)
    if (pending.bridged) {
      trace(
        `continuation: completed bridged result execId=${r.execId} toolName=${pending.toolName ?? r.toolName} outLen=${r.output.length}`,
      )
      continue
    }
    const resultKind =
      pending.resultField === ASK_QUESTION_RESULT_FIELD
        ? "ask_question answer"
        : pending.resultField === SWITCH_MODE_RESULT_FIELD
          ? "switch_mode answer"
          : pending.resultField === CREATE_PLAN_RESULT_FIELD
            ? "create_plan answer"
            : "exec result"
    trace(`recovery: host-result-delivered hostSessionId=${session.openCodeSessionId} sessionId=${session.sessionId} execId=${r.execId}`)
    trace(
      `continuation: wrote ${resultKind} execId=${r.execId} field=${pending.resultField} ` +
        `frames=${outcome.framesWritten} outLen=${r.output.length}`,
    )
  }
  // Native 2.x background-result notices are filtered for #150 one-report rules only once this step's results
  // reached the Run: a delivery that stopped early leaves them unreported for the retry.
  if (deliveredResults > 0) {
    stepNotes.unshift(...(session.openCodeSessionId
      ? filterHostBackgroundResultNotes(session.openCodeSessionId, rawStepNotes)
      : rawStepNotes))
  }
  if (deliveredResults > 0 && stepNotes.length > 0) {
    const noteHashes = session.continuationNoteHashes ??= new Set()
    for (const note of stepNotes) noteHashes.add(hostNoteHash(note))
  }
  // A declined review ends this turn. Do not inject another instruction that
  // could cause Cursor to start a subsequent step before its cancellation;
  // this step's host notes ride with the next user turn instead.
  if (session.planReviewDeclined) {
    if (deliveredResults > 0 && stepNotes.length > 0 && session.openCodeSessionId) {
      appendUndeliveredHostNotes(session.openCodeSessionId, [{ notes: stepNotes, order: nextHostNoteOrder++ }])
      trace(`continuation: plan review declined; kept ${stepNotes.length} host note(s) for the next user turn`)
    }
    return session
  }
  // Apply approvals only after all results have been delivered. A No later in
  // this batch must win before any mode changes or native handoffs are queued.
  for (const update of approvedModeUpdates) {
    setActiveCursorMode(session.openCodeSessionId, update.target, {
      bridgedPlanEntered: cursorModeRole(update.target) === "plan",
    })
    if (update.emulated && session.openCodeSessionId) {
      const queued = queueHostAgentModeSwitch({
        sessionID: session.openCodeSessionId,
        targetModeID: "agent",
        cursorSessionID: session.sessionId,
        hostAgent: "plan",
      })
      if (!queued) trace(
        `create_plan: approved but no native host-agent switch accepted sessionID=` +
          `${session.openCodeSessionId}; the host must start the build turn`,
      )
    }
  }
  // A held Run may already contain earlier permission guidance.
  const editGuidance = deliveredResults === 0 ? undefined : sessionEditsGuidance(session.conversationId, delivery.sessionEditsDenied, {
    carriesEarlierState: true,
    carriesEditDeny: stepNotes.some(note => note.includes(SESSION_EDITS_DENIED_REMINDER)),
  })
  if (editGuidance !== undefined) {
    const reminder = takeActiveCursorModeReminder(undefined, { sessionEditsDenied: editGuidance })
    if (reminder) stepNotes.push(reminder)
  }
  if (stepNotes.length > 0) {
    if (deliveredResults === 0) {
      // Every result of this step was already delivered, and its notes with it.
      trace(`continuation: host notes belong to an already delivered step; not injected again count=${stepNotes.length}`)
    } else if (session.stream.isClosed()) {
      // Cursor ended the Run while the host ran answered steps; its reply is
      // queued and its turn is over, so the notes ride the next user turn.
      if (session.openCodeSessionId) {
        appendUndeliveredHostNotes(session.openCodeSessionId, [{ notes: stepNotes, order: nextHostNoteOrder++ }])
      }
      trace(`continuation: Run already ended; kept ${stepNotes.length} host note(s) for the next user turn`)
    } else if (!(await injectHostNotes(session, stepNotes))) {
      return undefined
    }
  }
  if (deliveredResults > 0) recordSessionEditsGuidance(session.conversationId, delivery.sessionEditsDenied)
  return session
}

function conversationVideoInput(
  nativeMedia: NativeMediaOptions | undefined, limit: number, requestedFps: unknown,
): CursorSession["videoInput"] {
  const fps = requestedFps ?? nativeMedia?.videoFps
  return {
    limit,
    maxSeconds: nativeMedia?.videoInjectSeconds ?? DEFAULT_VIDEO_INJECT_SECONDS,
    ...(typeof fps === "number" && fps >= 0.25 && fps <= 20 ? { fps } : {}),
  }
}

/** Bytes of the graph Cursor holds for this conversation, plus clips attached since. */
function conversationGraphBytes(session: CursorSession): number {
  const checkpoint = session.resumeCheckpoint ?? getCheckpoint(session.conversationId)
  const stored = checkpoint ? inspectConversationBlobGraph(session.conversationId, checkpoint).bytes : 0
  return Math.max(stored, session.videoGraphBytes ?? 0)
}

function offerConversationVideo(session: CursorSession, toolCallId: string): void {
  const input = session.videoInput
  if (!input || input.maxSeconds <= 0) return
  const maxBytes = Math.min(input.limit, videoInjectionBudget(conversationGraphBytes(session)))
  offerVideoInjection(toolCallId, { ...input, maxBytes, sessionID: session.openCodeSessionId })
}

/**
 * Attach a staged clip to the running conversation, as the attachment of a
 * mid-turn user message. Returns a notice for the tool result when it was not sent.
 */
async function attachStagedVideo(
  session: CursorSession, clip: StagedVideo & { fps?: number },
): Promise<string | undefined> {
  const graph = conversationGraphBytes(session)
  if (session.stream.isClosed()) return videoNotAttachedNote(clip.path, "the Run had already ended")
  if (clip.data.length > videoInjectionBudget(graph)) {
    return videoNotAttachedNote(clip.path, "this conversation already holds too much video")
  }
  const injectionId = crypto.randomUUID()
  const messageId = crypto.randomUUID()
  try {
    await writeWithBackpressure(session.stream, encodeMessage("AgentClientMessage", {
      conversation_action: {
        inject_context_action: {
          injection_id: injectionId,
          ...(session.runId ? { expected_run_id: session.runId } : {}),
          user_context: { user_message: {
            text: `Video attached by ${WATCH_VIDEO_TOOL}: ${clip.path}`,
            message_id: messageId,
            selected_context: { selected_videos: [{
              uuid: crypto.randomUUID(), filename: clip.filename, mime_type: clip.mimeType, data: clip.data,
              materialize_to_filesystem: false, ...(clip.fps === undefined ? {} : { fps: clip.fps }),
            }] },
          } },
        },
      },
    }), "video attachment")
  } catch (error) {
    trace(`native video: attachment write failed: ${String(error)}`)
    return videoNotAttachedNote(clip.path, "sending it failed")
  }
  session.videoGraphBytes = graph + Math.ceil(clip.data.length * INJECTION_GRAPH_FACTOR)
  ;(session.videoInjections ??= new Map()).set(injectionId, {
    messageId, hash: imageContentHash(clip.data), path: clip.path, failed: false,
  })
  trace(`native video: attached id=${injectionId} bytes=${clip.data.length} graphBytes=${graph}`)
  return undefined
}

/** Reuse a digest only after checking the clip in its own top-level turn. */
function checkVideo(session: CursorSession, checkpoint: Uint8Array | undefined) {
  const attached = new Map<string, string>()
  const resolve = (id: Uint8Array) => session.blobs.get(Buffer.from(id).toString("hex")) ?? getConversationBlob(session.conversationId, id)
  for (const video of session.videoInjections?.values() ?? []) {
    if (!video.failed) attached.set(video.messageId, video.hash)
  }
  return (id: string, hashes: readonly string[]) => videoReceipt(checkpoint, id, hashes, resolve, session.videoFollowups, attached)
}

/**
 * The attached clips `checkpoint` holds, for the Run that resumes it. Each other
 * clip is lost with the cut Run: add a note for the model, once.
 */
function splitAttachedVideos(
  session: CursorSession, checkpoint: Uint8Array, notes: HostNoteBatch[],
): NonNullable<CursorSession["videoInjections"]> {
  const held: NonNullable<CursorSession["videoInjections"]> = new Map()
  const verify = checkVideo(session, checkpoint)
  for (const [id, video] of session.videoInjections ?? []) {
    if (video.failed) continue
    if (verify(video.messageId, [video.hash])) {
      held.set(id, video)
      continue
    }
    video.failed = true
    trace(`native video: attachment missing from the resumed checkpoint id=${id}`)
    notes.push({ notes: [videoNotAttachedNote(video.path, "the connection dropped before Cursor saved it")], order: nextHostNoteOrder++ })
  }
  return held
}

/** False when the checkpoint does not show every clip this Run sent as received. */
function videosConfirmed(session: CursorSession): boolean {
  const attached = [...(session.videoInjections?.values() ?? [])]
  if (!session.videoTurn && !attached.some(video => !video.failed)) return true
  const checkpoint = session.resumeCheckpoint ?? getCheckpoint(session.conversationId)
  const verify = checkVideo(session, checkpoint)
  let confirmed = true
  if (session.videoTurn) {
    const { messageId, hashes } = session.videoTurn
    confirmed = verify(messageId, hashes)
    trace(`native video: checkpoint matched=${confirmed} originals=${hashes.length}`)
  }
  for (const video of attached) {
    if (video.failed) continue
    const matched = verify(video.messageId, [video.hash])
    trace(`native video: checkpoint matched=${matched} attached=${video.messageId}`)
    confirmed &&= matched
  }
  return confirmed
}

/** Tell the model at once when Cursor did not take an attached clip into this turn. */
function applyVideoInjectionState(session: CursorSession, injectionId: string | undefined, kind: string): void {
  const video = injectionId ? session.videoInjections?.get(injectionId) : undefined
  if (!video || video.failed) return
  if (kind === "rejected" || kind === "cancelled" || kind === "queued_for_next_turn") {
    video.failed = true
    trace(`native video: attachment ${kind} id=${injectionId}`)
    if (!session.stream.isClosed()) void injectHostNotes(session, [videoNotAttachedNote(video.path, `Cursor reported ${kind}`)])
  }
}

// Cursor stores both host notes and user steers as later top-level messages.
// Replay consumes the echo before TurnEnded, so retain a bounded set of
// text digests with the video across tool steps and checkpoint resumes.
function trackVideoFollowup(session: CursorSession, messageId: string, text: string): void {
  if (!session.videoTurn && !session.videoInjections?.size) return
  const hashes = session.videoFollowups ??= new Map()
  if (hashes.size < MAX_RUN_INJECTIONS) hashes.set(messageId, imageContentHash(Buffer.from(text)))
}

/** Send a host note as Cursor SDK `Run.steer` does, and track it until checkpointed. */
async function writeHostNotes(session: CursorSession, notes: readonly string[], order = nextHostNoteOrder++): Promise<void> {
  const text = hostNoteText(notes)
  if (!text) return
  const injectionId = crypto.randomUUID()
  const messageId = crypto.randomUUID()
  const sessionKey = session.openCodeSessionId
  if (sessionKey) trackHostNoteInjection(sessionKey, injectionId, [...notes], session, order)
  trackVideoFollowup(session, messageId, text)
  trackRunInjection(session.injections ??= [], { kind: "note", injectionId, messageId, text, notes: [...notes] })
  await writeWithBackpressure(session.stream, encodeMessage("AgentClientMessage", {
    conversation_action: {
      inject_context_action: {
        injection_id: injectionId,
        ...(session.runId ? { expected_run_id: session.runId } : {}),
        user_context: { user_message: { text, message_id: messageId } },
      },
    },
  }), "host note injection")
  trace(`continuation: host notes injected id=${injectionId} count=${notes.length} chars=${text.length}`)
}

async function injectHostNotes(
  session: CursorSession, notes: readonly string[], order?: number,
): Promise<boolean> {
  try {
    await writeHostNotes(session, notes, order)
    return true
  } catch (error) {
    // The notes stay tracked against this closed Run and reach the next one.
    trace(`continuation: host note injection write failed: ${(error as Error).message}`)
    sessionManager.close(session, "result-write-failed", toCursorProviderError(error, {
      replaySafe: false, fallback: "Cursor host note injection write failed",
    }))
    return false
  }
}

function trackHostNoteInjection(
  sessionKey: string,
  injectionId: string,
  notes: string[],
  session: CursorSession,
  order: number,
  delivered = false,
): void {
  const entries = hostNoteInjectionsBySession.get(sessionKey) ?? new Map()
  entries.set(injectionId, { notes, session, order, delivered })
  rememberBounded(hostNoteInjectionsBySession, sessionKey, entries, MAX_TURN_STATE_SESSIONS)
}

/**
 * `InteractionUpdate.context_injection_state` (#23) for an injection this
 * provider sent. Same outcomes as Cursor SDK `Run.steer`: `delivered` hands
 * the notes to the turn; `queued` waits; `queued_for_next_turn`, `cancelled`
 * and `rejected` keep them for the session's next user turn.
 * A delivered note stays tracked until the Run stores a checkpoint after the
 * ack (`recordCheckpointedHostNotes`): the checkpoint stored before it lacks
 * the note, and while the Run waits on a host tool the next one sits unread in
 * `heldFrames`, so a restart saves the note with the deferred ones (#153).
 * Returns true when Cursor delivered an early steer: the model answers it next.
 */
function applyContextInjectionState(session: CursorSession, value: unknown): boolean {
  const update = value as { injection_id?: string; state?: Record<string, unknown> | null }
  const [kind, detail] = Object.entries(update.state ?? {}).find(([, v]) => v != null) ?? ["unknown", undefined]
  const reason = (detail as { reason?: string } | undefined)?.reason
  trace(
    `context_injection_state: id=${update.injection_id ?? ""} state=${kind}` +
      (reason ? ` reason=${JSON.stringify(reason)}` : ""),
  )
  const sessionKey = session.openCodeSessionId
  applyVideoInjectionState(session, update.injection_id, kind)
  if (kind === "delivered") markRunInjectionDelivered(session.injections, update.injection_id)
  if (kind === "delivered" && markEarlySteerDelivered(sessionKey, update.injection_id)) return true
  const entries = sessionKey ? hostNoteInjectionsBySession.get(sessionKey) : undefined
  const entry = update.injection_id ? entries?.get(update.injection_id) : undefined
  if (!sessionKey || !entries || !entry || kind === "queued" || kind === "unknown") return false
  if (kind === "delivered") {
    entry.delivered = true
    return false
  }
  entries.delete(update.injection_id!)
  if (entries.size === 0) hostNoteInjectionsBySession.delete(sessionKey)
  appendUndeliveredHostNotes(sessionKey, [{ notes: entry.notes, order: entry.order }])
  trace(`continuation: host note injection ${kind}; kept for the next user turn sessionKey=${sessionKey}`)
  return false
}

/**
 * `checkpoint`, about to be stored, holds the notes `session` delivered before
 * it, unless it only repeats the stored one.
 */
function recordCheckpointedHostNotes(session: CursorSession, checkpoint: Uint8Array): void {
  const sessionKey = session.openCodeSessionId
  const entries = sessionKey ? hostNoteInjectionsBySession.get(sessionKey) : undefined
  if (!sessionKey || !entries) return
  const stored = getCheckpoint(session.conversationId)
  if (stored && Buffer.compare(stored, checkpoint) === 0) return
  const held: HostNoteBatch[] = []
  for (const [injectionId, entry] of entries) {
    if (entry.session !== session || !entry.delivered) continue
    entries.delete(injectionId)
    held.push({ notes: entry.notes, order: entry.order })
    acknowledgeClassicShellNotes(sessionKey, entry.notes)
    trace(`continuation: delivered host notes checkpointed id=${injectionId}`)
  }
  if (entries.size === 0) hostNoteInjectionsBySession.delete(sessionKey)
  if (held.length > 0) {
    rememberCheckpointHostNotes(sessionKey, [...(checkpointHostNotesBySession.get(sessionKey) ?? []), ...held])
  }
}

/**
 * Keep the newest notes, and of a repeated note its latest place, so an older
 * state never follows a newer one. The provider states the session's edit rule
 * itself on each turn that needs it; an old statement must not come back.
 * Under the 64K cap, prefer instruction notes over background completion notices.
 */
function rememberCheckpointHostNotes(sessionKey: string, batches: readonly HostNoteBatch[]): void {
  const notes = [...batches].sort((a, b) => a.order - b.order)
    .flatMap(({ notes, order }) => notes.map((note) => ({ note, order })))
  const seen = new Set<string>()
  const kept: HostNoteBatch[] = []
  let chars = 0
  for (const { note, order } of notes.reverse()) {
    if (seen.has(note) || isSessionEditsReminder(note) || isBackgroundCompletionNote(note)) continue
    chars += note.length
    if (kept.length > 0 && chars > MAX_CHECKPOINT_HOST_NOTE_CHARS) break
    seen.add(note)
    kept.unshift({ notes: [note], order })
  }
  if (kept.length > 0) rememberBounded(checkpointHostNotesBySession, sessionKey, kept, MAX_TURN_STATE_SESSIONS)
  else checkpointHostNotesBySession.delete(sessionKey)
}

/**
 * Return unacknowledged injections to the next-user-turn store: those of
 * `owner` when its turn ended, else those whose Run has closed.
 */
function releaseHostNoteInjections(sessionKey: string, reason: string, owner?: CursorSession): void {
  const entries = hostNoteInjectionsBySession.get(sessionKey)
  if (!entries) return
  for (const [injectionId, entry] of entries) {
    if (owner ? entry.session !== owner : !entry.session.closed) continue
    entries.delete(injectionId)
    appendUndeliveredHostNotes(sessionKey, [{ notes: entry.notes, order: entry.order }])
    trace(`continuation: host note injection unacknowledged (${reason}); kept for the next user turn id=${injectionId}`)
  }
  if (entries.size === 0) hostNoteInjectionsBySession.delete(sessionKey)
}

/** Remove and return `owner`'s unacknowledged injections, oldest first. */
function takeHostNoteInjections(owner: CursorSession): HostNoteBatch[] {
  const sessionKey = owner.openCodeSessionId
  const entries = sessionKey ? hostNoteInjectionsBySession.get(sessionKey) : undefined
  if (!sessionKey || !entries) return []
  const notes: HostNoteBatch[] = []
  for (const [injectionId, entry] of entries) {
    if (entry.session !== owner) continue
    entries.delete(injectionId)
    notes.push({ notes: entry.notes, order: entry.order })
  }
  if (entries.size === 0) hostNoteInjectionsBySession.delete(sessionKey)
  return notes.sort((a, b) => a.order - b.order)
}

/** Notes the saved checkpoint holds, older than the deferred ones. */
export function restoreCheckpointHostNotes(sessionKey: string, persisted: string | undefined, deferred: string | undefined): void {
  const later = new Set(decodePersistedHostNotes(deferred))
  const notes = decodePersistedHostNotes(persisted).filter((note) => !later.has(note))
  rememberCheckpointHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
}

/**
 * Without the checkpoint that held them, instruction notes wait with the
 * deferred ones every snapshot saves. Completion notices a checkpoint already
 * held are not sent again (#150 / #238): a second report breaks one-per-shell.
 */
function deferCheckpointHostNotes(sessionKey: string): void {
  const held = checkpointHostNotesBySession.get(sessionKey)
  if (!held) return
  checkpointHostNotesBySession.delete(sessionKey)
  const waiting = new Set(undeliveredHostNotes(sessionKey))
  appendUndeliveredHostNotes(sessionKey, held.flatMap((batch) => {
    const notes = batch.notes.filter((note) => !isBackgroundCompletionNote(note) && !waiting.has(note))
    return notes.length > 0 ? [{ ...batch, notes }] : []
  }))
}

/**
 * A history import replaced the checkpoint that held the session's notes. Its
 * own checkpoint holds every note its seed carries, deferred ones included; the
 * others wait for the next user turn.
 */
function moveHostNotesToImport(sessionKey: string, seededText: string): void {
  deferCheckpointHostNotes(sessionKey)
  const pick = (seeded: boolean) => (undeliveredHostNotesBySession.get(sessionKey) ?? []).flatMap((batch) => {
    const notes = batch.notes.filter((note) => seededText.includes(note.trim()) === seeded)
    return notes.length > 0 ? [{ ...batch, notes }] : []
  })
  const seeded = pick(true)
  const missing = pick(false)
  if (seeded.length === 0) return
  rememberCheckpointHostNotes(sessionKey, seeded)
  if (missing.length > 0) rememberUndeliveredHostNotes(sessionKey, missing)
  else undeliveredHostNotesBySession.delete(sessionKey)
}

/** The user-role text of a seed, in which a note may sit inside a larger entry. */
function seededUserText(history: readonly SeedHistoryMessage[]): string {
  return history.filter((message) => message.role === "user").map((message) => message.content).join("\n\n")
}

/** Notes the restart snapshot kept for this session's next user turn. */
export function restorePersistedHostNotes(sessionKey: string, persisted: string | undefined): void {
  const notes = decodePersistedHostNotes(persisted)
  if (notes.length > 0) rememberUndeliveredHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
}

/**
 * Host notes a new Run's user turn carries, as `<system_reminder>` blocks:
 * notes no earlier Run delivered, then notes OpenCode placed before this user
 * message (they exist only in host history, which a checkpointed Run does not
 * resend). Call `sent()` with the Run once its request is written: the Run then
 * owns the carried notes until its checkpoint holds them.
 */
export function prepareUserTurnHostNotes(input: {
  sessionKey?: string
  prompt: LanguageModelV3CallOptions["prompt"]
  startedWithCheckpoint: boolean
  isCompaction: boolean
  ephemeralRun: boolean
  resuming: boolean
  /** The history actually seeded by a Run without a checkpoint. */
  seedHistory?: readonly SeedHistoryMessage[]
  /** Notes trailing the interrupted tool step in a history rebuild. */
  seededStepNotes?: readonly string[]
  /** Messages carried as the live action, rather than replayed in seed history. */
  liveTurnStart?: number
}): { reminders: string[]; carriedNotes: HostNoteBatch[]; sent: (run: CursorSession) => void } {
  const { sessionKey, startedWithCheckpoint, isCompaction, ephemeralRun, resuming } = input
  // Notes injected into a Run that closed without acknowledging them can no
  // longer be delivered there; a still-open Run keeps its own.
  if (sessionKey && !isCompaction && !ephemeralRun) releaseHostNoteInjections(sessionKey, "run-closed")
  // A Run on the checkpoint already holds its notes. A compaction's history
  // import leaves that checkpoint in place until it replaces the conversation,
  // so only its adoption moves them.
  if (sessionKey && !ephemeralRun && !isCompaction && !startedWithCheckpoint && !resuming) deferCheckpointHostNotes(sessionKey)
  // An interrupted-turn resume carries no user message; notes wait for the next one.
  const undelivered = isCompaction || ephemeralRun || resuming || !sessionKey
    ? undefined
    : undeliveredHostNotesBySession.get(sessionKey)
  // Compaction/history rewrites can remove notes, and ordinary seeds omit tool
  // results (including read instructions). Only omit a deferred note when its
  // text really reaches Cursor in this Run's seed. The seed merges adjacent
  // user-role entries and carries tool observations as user text, so a note
  // can sit inside a larger entry: match its text, not whole entries.
  const seededText = startedWithCheckpoint ? "" : seededUserText(input.seedHistory ?? extractPromptHistory(input.prompt))
  const turnBoundaryRaw = !isCompaction && !ephemeralRun && !resuming
    ? input.liveTurnStart !== undefined
      ? collectHostNoteBodies(input.prompt.slice(input.liveTurnStart).flatMap((message) => hostTailNote(message)?.notes ?? []))
      : startedWithCheckpoint ? hostNotesBeforeUserTurn(input.prompt) : []
    : []
  const turnBoundary = sessionKey
    ? filterHostBackgroundResultNotes(sessionKey, turnBoundaryRaw)
    : turnBoundaryRaw
  // The filter reports a completion once, so the host's copy is left out of a
  // retry. Until the Run's request is written, it waits with the deferred notes.
  const completions = turnBoundary.filter(isShellCompletionNote)
  const unsent = sessionKey && completions.length > 0 ? [{ notes: completions, order: nextHostNoteOrder++ }] : []
  if (sessionKey) appendUndeliveredHostNotes(sessionKey, unsent)
  // The host still holds a failed turn's notes before this message.
  const waiting = (undelivered ?? []).flatMap((batch) => {
    const notes = batch.notes.filter((note) => !turnBoundary.some((text) => text.includes(note.trim())))
    return notes.length > 0 ? [{ ...batch, notes }] : []
  })
  const deferred = waiting.flatMap((batch) => batch.notes).filter((note) => !seededText.includes(note.trim()))
  if (turnBoundary.length > 0) {
    trace(`fresh turn: ${turnBoundary.length} host note(s) before the user message ride with it`)
  }
  const carriedNotes = [
    ...waiting,
    ...(turnBoundary.length ? [{ notes: turnBoundary, order: nextHostNoteOrder++ }] : []),
  ]
  return {
    carriedNotes,
    reminders: [
      ...wrapHostNotesForCursor(deferred),
      ...wrapHostNotesForCursor(turnBoundary),
    ],
    sent: (run) => {
      if (sessionKey) {
        for (const { notes, order } of carriedNotes) trackHostNoteInjection(sessionKey, crypto.randomUUID(), notes, run, order, true)
        const seeded = input.seededStepNotes?.filter((note) =>
          isShellCompletionNote(note) && seededText.includes(note.trim())
          && !carriedNotes.some((batch) => batch.notes.includes(note)))
        if (seeded?.length) {
          // A rebuilt request can deliver the notice in its seed rather than
          // injecting it. Only report it once that request reached the Run.
          const notes = filterHostBackgroundResultNotes(sessionKey, seeded)
          if (notes.length) trackHostNoteInjection(sessionKey, crypto.randomUUID(), notes, run, nextHostNoteOrder++, true)
        }
      }
      const sentNotes = [...(undelivered ?? []), ...unsent]
      if (sessionKey && sentNotes.length > 0) {
        forgetUndeliveredHostNotes(sessionKey, sentNotes, startedWithCheckpoint ? "user-turn" : "seed-history")
      }
    },
  }
}

/**
 * An in-progress save's notes. One not yet in a stored checkpoint, acknowledged
 * or not, is deferred like one released from a closed Run.
 */
function heldRunHostNotes(session: CursorSession, sessionKey: string): { hostNote?: string; runHostNote?: string } {
  const injected = [...(hostNoteInjectionsBySession.get(sessionKey)?.values() ?? [])].filter((entry) => entry.session === session)
  const deferred = [...(undeliveredHostNotesBySession.get(sessionKey) ?? []), ...injected].sort((a, b) => a.order - b.order)
  return {
    ...sessionHostNotes(sessionKey),
    hostNote: encodePersistedHostNotes(deferred.flatMap((batch) => batch.notes)),
  }
}

/** The notes a save between Runs keeps. */
function sessionHostNotes(sessionKey: string): { hostNote?: string; runHostNote?: string } {
  return {
    hostNote: encodePersistedHostNotes(undeliveredHostNotes(sessionKey)),
    runHostNote: encodePersistedHostNotes((checkpointHostNotesBySession.get(sessionKey) ?? []).flatMap((batch) => batch.notes)),
  }
}

function undeliveredHostNotes(sessionKey: string): string[] {
  return (undeliveredHostNotesBySession.get(sessionKey) ?? []).flatMap((batch) => batch.notes)
}

function appendUndeliveredHostNotes(sessionKey: string, notes: readonly HostNoteBatch[]): void {
  if (notes.length === 0) return
  rememberUndeliveredHostNotes(sessionKey, [
    ...(undeliveredHostNotesBySession.get(sessionKey) ?? []),
    ...notes,
  ])
}

function collectHostNoteBodies(notes: ReadonlyArray<string | undefined>): string[] {
  return notes.filter((note): note is string => typeof note === "string" && note.length > 0)
}

function hostNoteHash(note: string): string {
  return createHash("sha256").update(note).digest("hex")
}

function discardQueuedShellNotes(sessionKey: string): void {
  dropQueuedShellCompletions(sessionKey)
  const batches = undeliveredHostNotesBySession.get(sessionKey)
  if (batches) {
    const waiting = batches.flatMap((batch) => {
      acknowledgeClassicShellNotes(sessionKey, batch.notes)
      const notes = batch.notes.filter((note) => !isShellCompletionNote(note))
      return notes.length ? [{ ...batch, notes }] : []
    })
    if (waiting.length) rememberUndeliveredHostNotes(sessionKey, waiting)
    else undeliveredHostNotesBySession.delete(sessionKey)
  }
  const inFlight = hostNoteInjectionsBySession.get(sessionKey)
  if (!inFlight) return
  for (const [id, batch] of inFlight) {
    if (batch.delivered) continue
    acknowledgeClassicShellNotes(sessionKey, batch.notes)
    batch.notes = batch.notes.filter((note) => !isShellCompletionNote(note))
    if (batch.notes.length === 0) inFlight.delete(id)
  }
  if (inFlight.size === 0) hostNoteInjectionsBySession.delete(sessionKey)
}

/** At turn_ended, keep this Run's unacknowledged host notes for the next user turn. */
function keepUndeliveredHostNotes(session: CursorSession): void {
  if (session.openCodeSessionId) releaseHostNoteInjections(session.openCodeSessionId, "turn-ended", session)
}

function rememberUndeliveredHostNotes(sessionKey: string, notes: readonly HostNoteBatch[]): void {
  rememberBounded(undeliveredHostNotesBySession, sessionKey, [...new Set(notes)].sort((a, b) => a.order - b.order), MAX_TURN_STATE_SESSIONS)
}

function forgetUndeliveredHostNotes(sessionKey: string, notes: readonly HostNoteBatch[], carrier: "user-turn" | "seed-history"): void {
  const current = undeliveredHostNotesBySession.get(sessionKey)
  if (!current) return
  const remaining = current.filter((batch) => !notes.includes(batch))
  if (remaining.length) undeliveredHostNotesBySession.set(sessionKey, remaining)
  else undeliveredHostNotesBySession.delete(sessionKey)
  trace(`continuation: undelivered host notes sent in the ${carrier} sessionKey=${sessionKey} count=${notes.length}`)
}

/** Runs whose `turn_ended` is being handled; a message injected now would never be delivered. */
const endingTurns = new WeakSet<CursorSession>()

/** Inject a message OpenCode holds until this step ends, while Cursor still works on the step. */
function injectHostSteer(session: CursorSession, steer: HostSteer): boolean {
  const { runId, stream } = session
  const takesSteers = () =>
    !session.closed && !session.hostInterrupted && !!session.runId && !endingTurns.has(session)
    && sessionManager.isActivelyPumping(session) && session.stream === stream && session.runId === runId
  if (!takesSteers()) return false
  const injectionId = crypto.randomUUID()
  if (!recordEarlySteer({
    ...steer, injectionId, run: session.sessionId, delivered: false, checkpointed: false, answered: false,
  })) {
    trace(`steer: too many early steers tracked for sessionID=${steer.sessionID}; left for the next step`)
    return false
  }
  const messageId = crypto.randomUUID()
  trackVideoFollowup(session, messageId, steer.text)
  trackRunInjection(session.injections ??= [], { kind: "steer", injectionId, messageId, text: steer.text })
  // While it waits behind another write, the host may withdraw it, or its Run may end or be replaced.
  writeWithBackpressure(stream, encodeMessage("AgentClientMessage", {
    conversation_action: {
      inject_context_action: {
        injection_id: injectionId,
        expected_run_id: runId,
        user_context: { user_message: { text: steer.text, message_id: messageId } },
      },
    },
  }), "steer injection", () => isEarlySteerTracked(steer.sessionID, injectionId) && takesSteers()).then((written) => {
    if (written) trace(`steer: injected a mid-step message runId=${runId} id=${injectionId} inboxID=${steer.inboxID}`)
    else forgetUndeliveredEarlySteer(steer.sessionID, injectionId)
  }, (error) => {
    // Bytes buffered before a failed drain may still reach Cursor; only a rejected write is certainly lost.
    if (!(error instanceof StreamWriteDrainError)) forgetUndeliveredEarlySteer(steer.sessionID, injectionId)
    trace(`steer: injection write failed id=${injectionId}: ${(error as Error).message}`)
  })
  return true
}

/** Match only wholly textual messages; keep attachment-bearing neighbors opaque and intact. */
function trailingUserTexts(prompt: LanguageModelV3CallOptions["prompt"]): {
  start: number
  texts: Array<{ index: number; text: string }>
  nonText: number[]
  notes: LanguageModelV3CallOptions["prompt"]
} | undefined {
  let start = prompt.length
  while (start > 0 && (prompt[start - 1].role === "user" || prompt[start - 1].role === "system")) start--
  if (start === prompt.length) return undefined
  const texts: Array<{ index: number; text: string }> = []
  const nonText: number[] = []
  const notes: LanguageModelV3CallOptions["prompt"] = []
  for (let index = start; index < prompt.length; index++) {
    const message = prompt[index]
    if (hostTailNote(message)) {
      notes.push(message)
      continue
    }
    if (message.role !== "user" || message.content.some((part) => part.type !== "text")) {
      nonText.push(index)
      continue
    }
    texts.push({ index, text: message.content.map((part) => (part as { text: string }).text).join("\n") })
  }
  return { start, texts, nonText, notes }
}

/**
 * The same host history boundary must scope both answered copies and already-promoted receipts.
 * OpenCode 2 lowers one message differently for a model request and for its compaction hook (tool
 * outputs, part metadata), so only its role, text and tool call ids identify it.
 */
export function steerHostTurn(prompt: LanguageModelV3CallOptions["prompt"], start: number): string {
  const message = prompt[start - 1]
  const content = typeof message?.content === "string" ? [message.content] : message?.content.flatMap((part) =>
    part.type === "tool-call" || part.type === "tool-result" ? [part.toolCallId]
      : part.type === "text" && part.text ? [part.text] : [])
  return createHash("sha256").update(JSON.stringify([message?.role, content])).digest("hex")
}

/**
 * The latest assistant step, if the import seeded it after trimming: its text,
 * or the results of every call when it is tool calls alone. Future host calls
 * still see this step in the transcript and must not read it as another model's.
 */
function importedAnswer(
  prompt: LanguageModelV3CallOptions["prompt"],
  seeds: ReadonlyMap<number, SeedHistoryMessage>,
  history: readonly SeedHistoryMessage[],
): ImportedStep | undefined {
  const index = prompt.map((message) => message.role).lastIndexOf("assistant")
  const step = prompt[index]
  if (step?.role !== "assistant") return undefined
  const kept = (at: number) => {
    const seed = seeds.get(at)
    return !!seed && history.includes(seed)
  }
  const results = new Set(prompt.flatMap((message, at) => at > index && message.role === "tool" && kept(at)
    ? message.content.flatMap((part) => part.type === "tool-result" ? [part.toolCallId] : []) : []))
  if (kept(index)) {
    const hosted = hostedResults(step.content)
    for (const part of step.content) if (part.type === "tool-result" && hosted.has(part)) results.add(part.toolCallId)
  }
  const calls = step.content.flatMap((part) => part.type === "tool-call" ? [part.toolCallId] : [])
  const toolCallIds = calls.filter((id) => results.has(id))
  const text = extractAssistantHistoryText(step)
  const seeded = text ? kept(index) : calls.length > 0 && toolCallIds.length === calls.length
  const request = stepRequest(prompt, index)
  return seeded ? { text, toolCallIds, ...(request ? { request } : {}) } : undefined
}

function compactionSteerCopies(
  prompt: LanguageModelV3CallOptions["prompt"],
  seeds: ReadonlyMap<number, SeedHistoryMessage>,
  history: readonly SeedHistoryMessage[],
  receipts: readonly EarlySteer[],
): Set<EarlySteer> {
  const kept = new Set(history)
  const copies: Array<{ text: string; hostTurn: string; trailing: boolean; kept: boolean }> = []
  const tail = trailingUserTexts(prompt)
  const tailStart = tail && ["assistant", "tool"].includes(prompt[tail.start - 1]?.role) ? tail.start : prompt.length
  let start = 0
  let hostTurn = ""
  for (const [index, message] of prompt.entries()) {
    if (message.role !== "user" && message.role !== "system") {
      start = index + 1
      hostTurn = ""
    }
    const seed = seeds.get(index)
    if (message.role !== "user" || !seed) continue
    if (start > 0) hostTurn ||= steerHostTurn(prompt, start)
    copies.push({ text: extractUserText(message), hostTurn, trailing: index >= tailStart, kept: kept.has(seed) })
  }

  const promoted = receipts.filter((steer) => steer.promoted && !steer.answered)
  // Matching text alone cannot identify a host copy that has yet to arrive.
  const answered = receipts.filter((steer) => steer.answered && steer.hostTurn)
  const covered = new Set<EarlySteer>()
  for (const steer of [...promoted, ...answered]) {
    const matching = copies.filter((copy) => (!steer.answered || copy.trailing) && carriesSteer(copy.text, steer.text))
    const copy = steer.hostTurn
      ? matching.find((candidate) => candidate.hostTurn === steer.hostTurn)
        // A receipt saved by an older version has another boundary hash.
        ?? (!steer.answered && matching.length === 1 ? matching[0] : undefined)
      : matching[0]
    if (copy) copies.splice(copies.indexOf(copy), 1)
    if (steer.answered) {
      if (copy?.kept) covered.add(steer)
    } else if (!copy?.kept) {
      throw new CursorSummarizeError("Cursor compaction would discard a promoted steer")
    }
  }
  return covered
}

type SnapshotSource = Parameters<typeof persistTerminalCheckpoint>[0]

/** What the Run that answered a session's early steers needs to save the session's snapshot. */
const steerAnsweringRuns = new Map<string, SnapshotSource>()

function rememberSteerAnsweringRun(sessionKey: string, session: SnapshotSource): void {
  const { openCodeSessionId, cacheDir, conversationId, requestContext, toolCatalog, postCompactionRebase, hostAgent, stableSystemPromptHash } = session
  rememberBounded(steerAnsweringRuns, sessionKey, {
    openCodeSessionId, cacheDir, conversationId, requestContext, toolCatalog, postCompactionRebase, hostAgent, stableSystemPromptHash,
  }, MAX_TURN_STATE_SESSIONS)
}

/**
 * OpenCode adds its own copy of an early steer once the model has answered it. A step made only of
 * such copies needs no Run (`"all"`); otherwise the copies are left out of the prompt.
 */
async function leaveOutAnsweredEarlySteers(
  prompt: LanguageModelV3CallOptions["prompt"],
  sessionKey: string | undefined,
): Promise<"all" | LanguageModelV3CallOptions["prompt"] | undefined> {
  if (!sessionKey || sessionManager.findOpenByOpenCodeSessionId(sessionKey)?.pending.size) return undefined
  const tail = trailingUserTexts(prompt)
  if (!tail || !["assistant", "tool"].includes(prompt[tail.start - 1]?.role)) return undefined
  if (prompt[tail.start - 1]?.role === "assistant" && detectForeignHistory({
    sessionKey, conversationId: peekConversationId(sessionKey), prompt,
  })) return undefined
  const hostTurn = steerHostTurn(prompt, tail.start)
  const notes = tail.notes.map(hostTailNote)
  const answered = answeredSteerCopies(sessionKey, tail.texts, hostTurn)
  if (answered.size === 0) return undefined
  const firstCopy = [...answered.values()].some((record) => !record.hostTurn)
  for (const record of answered.values()) record.hostTurn = hostTurn
  trace(
    `fresh turn: the model already answered ${answered.size} early steer(s) ` +
      `inboxIDs=${[...answered.values()].map((record) => record.inboxID).join(",")} — left out of this step`,
  )
  // Remove only matching copies. Preserve all other messages, their parts and their ordering.
  if (answered.size < tail.texts.length || tail.nonText.length || notes.some((note) => note?.media?.length)) {
    return prompt.filter((_message, index) => !answered.has(index))
  }
  const run = steerAnsweringRuns.get(sessionKey)
  // Host notes in this step reach Cursor with the next user turn instead.
  const noteTexts = filterHostBackgroundResultNotes(
    sessionKey,
    collectHostNoteBodies(notes.flatMap((note) => note?.notes ?? [])),
  )
  if (firstCopy && noteTexts.length > 0) {
    appendUndeliveredHostNotes(sessionKey, [{ notes: noteTexts, order: nextHostNoteOrder++ }])
  }
  if (run) await persistTerminalCheckpoint(run)
  return "all"
}

/** The answered early steer each trailing user message is the host's copy of, by prompt index. */
function answeredSteerCopies(
  sessionKey: string | undefined,
  texts: ReadonlyArray<{ index: number; text: string }>,
  hostTurn: string,
): Map<number, EarlySteer> {
  const answered = new Map<number, EarlySteer>()
  for (const { index, text } of texts) {
    const taken = [...answered.values()]
    const [record] = matchEarlySteers(sessionKey, [text], (candidate) =>
      candidate.answered && (!candidate.hostTurn || candidate.hostTurn === hostTurn) && !taken.includes(candidate))
    if (record) answered.set(index, record)
  }
  return answered
}

/**
 * Every user message the resumed checkpoint lacks, for a read-only Run: like
 * `leaveOutAnsweredEarlySteers`, but it changes no receipt.
 */
function unansweredUserText(
  prompt: LanguageModelV3CallOptions["prompt"],
  sessionKey: string | undefined,
  omitSummary: (text: string) => boolean,
): string | undefined {
  const tail = trailingUserTexts(prompt)
  if (!tail) return undefined
  // The last message is this call's own request, never a steer's copy.
  const earlier = tail.texts.filter(({ index }) => index < prompt.length - 1)
  const answered = answeredSteerCopies(sessionKey, earlier, steerHostTurn(prompt, tail.start))
  // OpenCode 2 session/generate.ts puts an optional instruction update before
  // the question. Keep it in order without consuming the ordinary turn's notes.
  // Only the history can contain host notes. The final request is literal.
  return prompt.slice(tail.start).flatMap((message, offset) => {
    const index = tail.start + offset
    if (message.role !== "user" || answered.has(index)) return []
    const text = extractUserText(message)
    if (index === prompt.length - 1) return [text]
    if (omitSummary(text)) return []
    const note = hostTailNote(message)
    return note ? wrapHostNotesForCursor(note.notes ?? []) : [text]
  }).join("\n\n")
}

function shellWakeNotes(prompt: LanguageModelV3CallOptions["prompt"]): string[] | undefined {
  const { end, notes, media } = liveTail(prompt)
  return notes.length > 0 && media.length === 0 && prompt[end - 1]?.role === "assistant" ? notes : undefined
}

/**
 * OpenCode 2 wakes an idle session for each background completion. When no
 * notice in the turn needs the model, a Run would hold an empty user message,
 * and the model answers that. Deferred notices ride with the next message.
 */
async function endQuietShellWake(callOptions: LanguageModelV3CallOptions): Promise<boolean> {
  const sessionKey = opencodeSessionKey(callOptions)
  const { prompt } = callOptions
  if (!sessionKey || sessionManager.findOpenByOpenCodeSessionId(sessionKey)
    || !computeAllowTools(extractTools(callOptions).length, callOptions.toolChoice)) return false
  const notes = shellWakeNotes(prompt)
  if (!notes || notes.some((note) => !quietShellNotice(sessionKey, note))) return false
  const conversationId = peekConversationId(sessionKey)
  if (detectForeignHistory({ sessionKey, conversationId, prompt })) return false
  if (notes.every((note) => quietShellNotice(sessionKey, note) === "drop")) return true
  // A superseded conversation applies nothing: the host's copy then reaches the next message's turn.
  await saveSettledToolReplay(sessionKey, conversationId, callOptions.abortSignal, () => {
    const deferred = notes.filter((note) => quietShellNotice(sessionKey, note) === "defer")
    for (const note of deferred) deferShellNotice(sessionKey, note)
    if (deferred.length === 0) return undefined
    appendUndeliveredHostNotes(sessionKey, [{ notes: deferred, order: nextHostNoteOrder++ }])
    return { hostNote: encodePersistedHostNotes(undeliveredHostNotes(sessionKey)) }
  })
  return true
}

const PLAN_INTERRUPTED_NOTICE = "Plan saving or review was interrupted. No implementation was approved. Send a new message to continue."

function interruptedPlanContinuation(prompt: LanguageModelV3CallOptions["prompt"], sessionKey: string | undefined, mayStartUserTurn: boolean): boolean {
  // Title/summary helpers may carry their parent's history while its plan
  // write is still live. The ordinary helper-isolation path owns those calls.
  if (sessionManager.findOpenByOpenCodeSessionId(sessionKey)) return false
  const incomplete = incompletePlanOperations(sessionKey)
  if (incomplete.length === 0) return false
  const calls = new Set(incomplete.map(plan => plan.hostCallId))
  let priorCall = -1
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index]
    if (message.role === "assistant" && message.content.some(part => part.type === "tool-call" && calls.has(part.toolCallId))) {
      priorCall = index
      break
    }
  }
  const live = liveUserTurn(prompt)
  if (priorCall >= 0 && live && live.text !== "." && live.start > priorCall) {
    if (mayStartUserTurn) clearPlanOperations(sessionKey)
    return false
  }
  return priorCall >= 0 || extractToolResults(prompt).some(result => calls.has(result.toolCallId))
}

function finishedHostStepStream(notice?: string): ReadableStream<V3Part> {
  return new ReadableStream<V3Part>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] } as V3Part)
      if (notice) {
        controller.enqueue({ type: "text-start", id: "finished-host-step" })
        controller.enqueue({ type: "text-delta", id: "finished-host-step", delta: notice })
        controller.enqueue({ type: "text-end", id: "finished-host-step" })
      }
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        usage: emptyLanguageModelV3Usage(),
        providerMetadata: { copilot: { totalNanoAiu: 0 }, cursor: { usageVersion: 3, occupancyOnly: true } },
      } as V3Part)
      controller.close()
    },
  })
}

/**
 * OpenCode adds its own copy of an early steer after the step's tool results. The held Run already
 * has it, so the step continues there without it instead of starting a new user turn.
 */
function continuationAfterEarlySteers(
  prompt: LanguageModelV3CallOptions["prompt"],
  sessionKey: string | undefined,
): { results: ExtractedToolResult[]; session: CursorSession } | undefined {
  const held = sessionKey ? sessionManager.findOpenByOpenCodeSessionId(sessionKey) : undefined
  if (!held || held.pending.size === 0) return undefined
  const tail = trailingUserTexts(prompt)
  if (!tail || tail.nonText.length || prompt[tail.start - 1]?.role !== "tool") return undefined
  const hostTurn = steerHostTurn(prompt, tail.start)
  const steers: EarlySteer[] = []
  const newTexts: string[] = []
  for (const { text } of tail.texts) {
    const [record] = matchEarlySteers(sessionKey, [text], (candidate) =>
      candidate.run === held.sessionId && !candidate.answered && !steers.includes(candidate))
    if (record) steers.push(record)
    else newTexts.push(text)
  }
  if (steers.length === 0) return undefined
  const results = extractTrailingToolResults([...prompt.slice(0, tail.start), ...tail.notes])
  if (results.length === 0 || findContinuationSession(results) !== held) return undefined
  // The host has already promoted these messages. Keep them for a follow-up after the held
  // turn, rather than superseding its tool results or dropping all but the last user message.
  const added: EarlySteer[] = []
  for (const text of newTexts) {
    const record: EarlySteer = {
      sessionID: sessionKey!, inboxID: crypto.randomUUID(), injectionId: crypto.randomUUID(),
      run: held.sessionId, text, delivered: false, checkpointed: false, answered: false, promoted: true, hostTurn,
    }
    if (!recordEarlySteer(record)) {
      forgetEarlySteerRecords(sessionKey!, added)
      return undefined
    }
    added.push(record)
  }
  for (const steer of steers) {
    steer.promoted = true
    steer.hostTurn = hostTurn
  }
  trace(
    `continuation: ${results.length} trailing tool result(s) before ${steers.length} early steer(s) ` +
      `the held Run already has inboxIDs=${steers.map((steer) => steer.inboxID).join(",")}`,
  )
  return { results, session: held }
}

/**
 * A history rebuild after completed tool results seeds `prompt` (every tool result and the trailing
 * user messages) as a new conversation. Each of the failed Run's own injections Cursor appended must
 * reach that conversation once:
 * - an early steer through OpenCode's promoted copy at the boundary it was promoted at
 *   (`handOverEarlySteers` then forgets the record, so nothing injects it again);
 * - a host note through the seeded text, or as an injection the Run still tracks, which the rebuild
 *   carries over unless the seed already holds it (`prepareUserTurnHostNotes`).
 * A steer appended in the cut step before OpenCode promoted it, or a note history no longer holds,
 * keeps the rebuild refused.
 */
function appendedInjectionsInRebuild(failed: CursorSession, prompt: LanguageModelV3CallOptions["prompt"]): boolean {
  const appended = failed.replaySafety?.appendedInjections
  if (!appended?.length) return true
  const sessionKey = failed.openCodeSessionId
  const copies = prompt.flatMap((message, index) => message.role === "user" && !message.content.some((part) => part.type !== "text")
    ? [{ index, text: extractUserText(message as unknown as Record<string, unknown>) }]
    : [])
  const blockStart = (index: number) => {
    while (index > 0 && (prompt[index - 1]!.role === "user" || prompt[index - 1]!.role === "system")) index--
    return index
  }
  const tracked = sessionKey ? hostNoteInjectionsBySession.get(sessionKey) : undefined
  // A failed replacement open leaves the notes `reopen` took from the Run in
  // this store. They still reach the next seed even when host history lost them.
  const deferred = sessionKey ? undeliveredHostNotes(sessionKey) : []
  let seeded: string | undefined
  for (const injection of appended) {
    if (injection.kind === "steer") {
      const record = findEarlySteer(sessionKey, injection.injectionId)
      const copy = record?.delivered && record.promoted && record.hostTurn
        ? copies.findIndex(({ index, text }) => carriesSteer(text, record.text)
          && steerHostTurn(prompt, blockStart(index)) === record.hostTurn)
        : -1
      if (copy === -1) {
        trace(`recovery: appended-not-in-history kind=steer injectionId=${injection.injectionId} ` +
          `promoted=${!!record?.promoted} sessionId=${failed.sessionId}`)
        return false
      }
      copies.splice(copy, 1)
      continue
    }
    if (tracked?.get(injection.injectionId)?.session === failed) continue
    if (injection.notes.every((note) => deferred.includes(note))) continue
    // The seed `startSession` builds for a completed-tool-results rebase.
    seeded ??= seededUserText(extractPromptHistory(prompt, { preserveTrailingUser: true, toolResults: "all" }))
    if (!injection.notes.every((note) => seeded!.includes(note.trim()))) {
      trace(`recovery: appended-not-in-history kind=note injectionId=${injection.injectionId} ` +
        `sessionId=${failed.sessionId}`)
      return false
    }
  }
  return true
}

async function loadAvailableModels(cacheDir: string, options: CreateCursorOptions): Promise<readonly ModelInfo[] | undefined> {
  // Another Location may replace the shared file before this Location's
  // picker accepts a refresh. Validate against the same published generation.
  const published = options.getPublishedModels?.()
  if (published?.length) return published
  const filePath = cacheFilePath(cacheDir)
  let generation = "missing"
  try {
    const stat = await fs.promises.stat(filePath)
    generation = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
  } catch {
    // A missing cache must not reuse another root's catalog.
  }
  if (availableModelsCache?.filePath === filePath && availableModelsCache.generation === generation) {
    return availableModelsCache.models
  }
  // readCache handles missing, unreadable and invalid files as absent metadata.
  const models = (await readCache(cacheDir))?.models
  availableModelsCache = { filePath, generation, models }
  // Return this read's snapshot; another request can load a different root
  // while this request awaits its agent origin or constructs its context.
  return models
}

function resolveApiBaseURL(options: CreateCursorOptions): string {
  return options.apiBaseURL ?? process.env.CURSOR_API_BASE_URL ?? `https://${CURSOR_API_HOST}`
}

function resolveTelemetryEnabled(options: CreateCursorOptions): boolean {
  return options.telemetryEnabled ?? isTruthyEnv(process.env.CURSOR_GET_SERVER_CONFIG_TELEMETRY)
}

function resolveExplicitAgentBaseURL(options: CreateCursorOptions): string | undefined {
  // Legacy `baseURL` aliases `agentBaseURL`; read it without the deprecated accessor.
  const raw = options.agentBaseURL ?? (options as { baseURL?: string }).baseURL
  if (!raw) return undefined
  const normalized = normalizeAgentRunOrigin(raw)
  if (!normalized) {
    throw new CursorProtocolError(
      "Invalid Cursor agent base URL override: expected https://*.cursor.sh",
    )
  }
  return normalized
}

function isTruthyEnv(value: string | undefined): boolean {
  return value === "1" || value === "true"
}

async function nextFrameWithSemanticDeadline(
  session: CursorSession,
): Promise<IteratorResult<Frame>> {
  const idleTimeout = () => new CursorTransportError(
    `Cursor Run sent no frames for ${session.policy.semanticIdleMs}ms`,
    { transient: true, replaySafe: true, code: "CURSOR_SEMANTIC_IDLE_TIMEOUT" },
  )
  // Cursor can echo an entire large attachment in one frame. That frame
  // takes longer than an idle interval on a slow link even while data flows.
  // Recheck only at the deadline. No chunks means no extra time, and Stop
  // still cancels the same read without losing the pending iterator value.
  const remaining = () => {
    const at = session.stream.partialFrameAt?.()
    const progress = at === undefined ? 0 : Math.min(at + session.policy.semanticIdleMs,
      session.lastInboundAt + session.policy.hardCapMs)
    return Math.max(session.semanticDeadlineAt, progress) - Date.now()
  }
  // A suspended process can already have a frame waiting. Give socket reads
  // one turn before timing out, without extending the partial-frame hard cap.
  const remainingMs = Math.max(0, remaining())
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectCancelled: ((error: CursorProviderError) => void) | undefined
  const deadline = new Promise<never>((_, reject) => {
    rejectCancelled = reject
    const check = () => {
      const ms = remaining()
      if (ms <= 0) return void setImmediate(() => reject(idleTimeout()))
      timer = setTimeout(check, ms)
      timer.unref?.()
    }
    // The server may legitimately be waiting for our child reply. Keep reading
    // controls and resume the idle deadline after the last reply drains.
    if (session.childWaits?.size) session.resumeAfterChildWait = check
    else {
      timer = setTimeout(check, remainingMs)
      timer.unref?.()
    }
  })
  session.semanticDeadlineCancel = () => {
    rejectCancelled?.(
      session.closeError ?? new CursorTransportError("Cursor semantic wait cancelled locally", {
        transient: false,
        replaySafe: false,
      }),
    )
  }
  try {
    const result = await readSessionFrameUntil(session, deadline)
    if ("timedOut" in result) throw idleTimeout()
    return result
  } finally {
    if (timer) clearTimeout(timer)
    session.resumeAfterChildWait = undefined
    session.semanticDeadlineCancel = null
  }
}

/**
 * Classic OpenCode 1.x fallback: hand a background or soft-background shell to
 * a supervised terminal record. OpenCode 2.x uses native tool args instead
 * (`nativeOpenCode2`); callers must skip this when that flag is set.
 * Where supervised storage is unavailable (native Windows, missing
 * terminals_folder), the request keeps the unmanaged background wrappers.
 */
function manageBackgroundShell(
  parsed: ParsedExecRequest,
  policy: CursorShellPolicy,
  context: Record<string, unknown> | undefined,
  sessionKey?: string,
  cacheDir?: string,
): void {
  const workspaceRoot = workspaceRootFromRequestContext(context)
  // The host runs the command in the directory its wrapper records, so
  // OpenCode 2's shell hook can correlate the two by command and directory.
  // Resolve against the workspace here: the hook sees the host's directory,
  // and a relative path resolved later would use the daemon's own cwd.
  policy.workingDirectory = path.resolve(workspaceRoot, policy.workingDirectory || ".")
  parsed.args.workdir = policy.workingDirectory
  parsed.resultMetadata = { ...parsed.resultMetadata, working_directory: policy.workingDirectory }
  const root = runtimeRootFromContext(context)
  const env = context?.env as Record<string, unknown> | undefined
  if (process.platform === "win32" || !root || env?.terminals_folder !== path.join(root, "terminals")) return
  let managed: ReturnType<typeof createManagedTerminal>
  try {
    policy.shellPath = resolveCursorShellPath(undefined, workspaceRoot)
    managed = createManagedTerminal(policy, root)
  } catch (error) {
    trace(`background shell: supervised terminal unavailable, keeping the unmanaged wrapper: ${(error as Error).message}`)
    return
  }
  // A spawn's host command is the launcher, which embeds the command verbatim
  // for approval. A soft-background command keeps its own text: shell hooks
  // substitute the launcher, and a host without them runs it in the foreground.
  // The launcher reports within its own startup deadline, so the host's
  // default timeout stays in place for a host that runs the command as is.
  if (policy.backgroundSpawn) parsed.args.command = managed.command
  parsed.resultMetadata = {
    ...parsed.resultMetadata,
    managed_command: managed.command,
    managed_job_directory: managed.directory,
    managed_terminal_file: managed.file,
    ...(cacheDir ? { classic_watch_cache: cacheDir } : {}),
    ...(sessionKey ? { session_key: sessionKey } : {}),
    managed_shell_path: policy.shellPath,
  }

}

/**
 * Read the held-open stream, emitting stream parts, until the turn boundary:
 *  - tool call(s) for one Cursor generation → emit each tool-call as it
 *    arrives; finish "tool-calls" once Cursor's listed count (field 27) is
 *    met (or immediately when the process has never seen field 27); KEEP the
 *    session open for results on the next doStream call;
 *  - turn_ended → finish "stop" and close the session;
 *  - transport EOF before turn_ended → throw for one fresh-Run recovery
 *    (after host tools were already emitted, finish "tool-calls" instead and
 *    let the continuation rebase).
 */
export async function pump(
  session: CursorSession,
  controller: ReadableStreamDefaultController<V3Part> | undefined,
  ids: {
    textId: string
    reasoningId: string
  },
  abortSignal?: AbortSignal,
  resumeText?: ResumeText,
): Promise<void> {
  sessionManager.registerSession(session)
  const cacheDiagnostics = session.cacheDiagnostics ??= {
    sessionKey: session.openCodeSessionId,
    conversationId: session.conversationId,
    priorTokenDetails: session.tokenDetails,
    startedWithCheckpoint: !!session.tokenDetails,
    requestContextReused: false,
    requestContextHash: "unavailable",
    ...emptyCacheCounters(),
  }
  cacheDiagnostics.pumpPasses++
  // Only the first pass of a fresh Run resumed from a stored checkpoint, before
  // anything but control frames (KV, heartbeat, checkpoint) arrived, may be
  // reseeded after Cursor asked for blobs this client does not hold.
  const checkpointRebaseCandidate = session.checkpointRebaseEligible === true
    && cacheDiagnostics.pumpPasses === 1
  let blobMiss = false
  let onlyControlFrames = true
  const finalizeFailure = (failure: CursorProviderError): CursorProviderError => {
    if (checkpointRebaseCandidate && blobMiss && onlyControlFrames && failure.transient) {
      trace(
        `checkpoint unusable: Run failed after missing KV blobs before any output ` +
          `sessionId=${session.sessionId} conversationId=${session.conversationId} err=${failure.message}`,
      )
      failure.replaySafe = true
      failure.checkpointUnusable = true
      return failure
    }
    return replaySafety.applyTo(failure, session.backgroundShellWake && !session.hostInterrupted
      && !session.pending.size && !session.unacknowledgedHostResults?.length
      && !session.checkpointRevokedByHostResult && !session.injections?.length)
  }
  const access = turnAccess(session)
  const { names: advertisedToolNames, hostNames: advertisedToolNameSet } = access
  // The binary write bridge is a host capability, not a tool for the model to invoke.
  // As with public tools, the current turn must still permit it before execution.
  // Only the provider's own saver may receive an image handle: a public host
  // tool that merely shares its name is advertised to the model and gets none.
  const imageSaveAvailable = !!access.saver
  const fileToolNames = (): ReadonlySet<string> => session.currentTools === undefined
    ? session.permittedToolNames ?? advertisedToolNameSet : advertisedToolNameSet
  let progressContinuationAttempts = 0
  let emittedHostTools = 0
  const earlyRows = new EarlyToolRows()
  let planTurnCancellationRequested = false
  const isPlanTurnEnding = () =>
    planTurnCancellationRequested
    || !!session.planReviewDeclined
    || isHostAgentHandoffPending(session.openCodeSessionId, session.sessionId)
  const replaySafety = new AttemptReplaySafety(session.sessionId, session.replaySafety ??= {})
  let reportedUnknownFrame = false
  const failRunProtocol = (message: string, code: string, cause?: unknown): never => {
    replaySafety.markBarrier("unknown-or-malformed-frame")
    const error = new CursorProtocolError(message, { code, cause,
      ...(code === "CURSOR_FRAME_SIZE_LIMIT" || code === RUN_REPLY_FAILED ? { retryable: false } : {}) })
    sessionManager.close(session, "remote-error", error)
    throw error
  }
  const rethrowTransportWriteFailure = (error: unknown): void => {
    if (error instanceof CursorProviderError && error.origin !== "protocol") throw error
  }
  const writeExecFrames = async (
    frames: Uint8Array[],
    operation: string,
    /** Cursor never reads this reply, so losing it to an ended Run is not a failure. */
    unread = false,
  ): Promise<boolean> => {
    try {
      for (const frame of frames) {
        await writeWithBackpressure(session.stream, frame, operation)
      }
      return true
    } catch (error) {
      if (unread && runEndedBeforeReply(session, error)) {
        trace(`exec: Cursor ended the Run before ${operation}; it never reads it`)
        return true
      }
      rethrowTransportWriteFailure(error)
      const wrapped = new Error(
        `Failed to ${operation}: ${(error as Error).message}`,
      )
      trace(`exec: reply FAILED ${wrapped.message}`)
      return failReply(wrapped)
    }
  }
  // OpenCode cancels the ReadableStream between turns (see the cancel handler
  // in doStreamImpl). The frames iterator can still yield a final `done` after
  // the cancel lands — controller.enqueue on a cancelled controller throws.
  // safeEnqueue swallows that throw and tracks the close so we stop pumping.
  let streamClosed = false
  const safeEnqueue = (part: V3Part, modelOutput = true): boolean => {
    if (streamClosed || !controller) return false
    try {
      controller.enqueue(part)
      if (modelOutput) settlement.record(part)
      if (session.openCodeSessionId) {
        recordEmittedPart(
          session.openCodeSessionId,
          session.conversationId,
          part as { type: string; delta?: unknown; toolCallId?: unknown },
        )
      }
      return true
    } catch (e) {
      streamClosed = true
      trace(`pump: enqueue on closed controller (suppressing) err=${(e as Error).message}`)
      return false
    }
  }
  const settlement = stepSettlement(session, part => safeEnqueue(part, false), scheduleHeldRunSave)
  const failReply = (err: Error): never => {
    if (controller && !streamClosed) closeOpenSpans()
    return failRunProtocol(err.message, RUN_REPLY_FAILED, err)
  }

  /** Reply on Cursor's correlated exec channel without exposing a host tool call. */
  const replyExecRefusal = async (
    parsed: ParsedExecRequest,
    reason: string,
    label: string,
    unread = false,
  ): Promise<boolean> => {
    const groundedReason = appendWorkspaceRootGrounding(
      reason,
      workspaceRootFromRequestContext(session.requestContext),
    )
    const ok = await writeExecFrames(
      buildExecClientMessages({
        execId: parsed.id,
        resultField: parsed.resultField,
        output: "",
        error: groundedReason,
        toolName: parsed.toolName,
        resultMetadata: parsed.resultMetadata,
        workspaceRoot: workspaceRootFromRequestContext(session.requestContext),
      }),
      `reject ${label} id=${parsed.id}`,
      unread,
    )
    if (ok) trace(`exec: REFUSED ${label} toolName=${parsed.toolName} id=${parsed.id} reason=${JSON.stringify(reason)}`)
    return ok
  }

  const ensureParallelStep = () => {
    if (!session.parallelStep) session.parallelStep = createParallelStep()
    return session.parallelStep
  }

  const clearParallelStep = () => {
    const step = session.parallelStep
    if (step) {
      const prior = session.priorParallelStepCallIds ??= new Set<string>()
      for (const callId of step.callIds) prior.add(callId)
      session.parallelStep = undefined
    }
  }

  /** End the host step on tool calls; a step of released calls books nothing. */
  const finishToolStep = () => {
    const unbilled = session.parallelStep?.unbilled === true
    clearParallelStep()
    emitFinish(undefined, { unified: "tool-calls", raw: undefined }, unbilled)
  }

  /** Record a final disposition for a Cursor call id (emit, refuse, or internal). */
  const disposeParallelCall = (callId: string | undefined, currentExec = false) => {
    if (!callId) return
    finishOrderedCall(session.stepOrder, callId)
    if (!currentExec && session.priorParallelStepCallIds?.has(callId)) return
    resolveParallelStepCall(
      ensureParallelStep(),
      callId,
      currentExec ? undefined : session.priorParallelStepCallIds,
    )
  }

  /**
   * After a refuse / server-side completion: finish the AI SDK step if host
   * tools were already emitted and the listed count is now met.
   */
  const closeIfParallelStepComplete = (): boolean => {
    const step = session.parallelStep
    if (!step || !parallelStepCountMet(step)) return false
    if (step.emitted === 0) {
      clearParallelStep()
      return false
    }
    finishToolStep()
    return true
  }

  /**
   * After emitting a host tool-call: finish the AI SDK step, or keep pumping
   * for more calls of this generation. Returns true when the caller must return
   * from pump.
   */
  const finishStepOrContinue = (options?: {
    callId?: string
    humanGated?: boolean
  }): boolean => {
    const step = ensureParallelStep()
    if (options?.callId) {
      // A new host emission owns this step even if its call id already ran a
      // prerequisite read or another phase. Only late display completions are old.
      resolveParallelStepCall(step, options.callId)
    }
    recordParallelStepEmission(step)
    if (shouldHoldParallelStep(step, { humanGatedWithoutCount: options?.humanGated })) {
      trace(
        `parallel-step: hold listed=${step.listedCount ?? "?"} ` +
          `resolved=${step.resolved.size} emitted=${step.emitted}`,
      )
      return false
    }
    finishToolStep()
    return true
  }

  /** Close a held step via the liveness guard (count unmet, no progress). */
  const guardCloseParallelStep = (): boolean => {
    const step = session.parallelStep
    if (!step || step.emitted === 0) {
      clearParallelStep()
      return false
    }
    trace(
      `parallel-step: guard-close listed=${step.listedCount ?? "?"} ` +
        `resolved=${step.resolved.size} emitted=${step.emitted}`,
    )
    finishToolStep()
    return true
  }

  /** Never reopen/replay a model attempt after emitting host side effects. */
  const finishInterruptedTools = (
    reason: "remote-error" | "remote-clean-close",
    error?: CursorProviderError,
  ): boolean => {
    if (emittedHostTools === 0) return false
    if (error) session.closeError = error
    session.deferredTerminalReason = reason
    finishToolStep()
    return true
  }

  /**
   * Cursor's streamed edit handshake needs the complete target before it sends
   * the replacement through write_args. OpenCode's ordinary read tool caps at
   * 50 KB, so forwarding this private prerequisite read teaches Cursor's editor
   * that a large file ends at the cap and produces a destructive replacement.
   *
   * Send existing targets through OpenCode's read executor, then upgrade a
   * successful correlated result to complete content up to Cursor's 50 MB edit
   * limit. Missing targets remain empty-file successes so creation can continue.
   */
  const recoverCorrelatedEditRead = async (
    parsed: ParsedExecRequest,
    displayCallId: string | undefined,
  ): Promise<boolean> => {
    if (
      !displayCallId ||
      parsed.resultField !== "read_result" ||
      parsed.toolName !== "read" ||
      // The follow-up write_args can be a targeted edit even when write is
      // withheld. Every permitted mutation route needs the complete read.
      !(fileToolNames().has("edit") || fileToolNames().has("write") || hostPatchTool(fileToolNames()))
    ) return false

    const stored = session.displayToolCalls.get(displayCallId)
    const display = parseDisplayToolCall(displayCallId, stored, undefined, access.lookup)
    if (display?.variant !== "edit_tool_call" || display.bridgeable === false) return false

    const requestedPath = opencodePathArg(parsed.args) ?? ""
    const editPath = typeof display.args.path === "string" ? display.args.path : ""
    if (!requestedPath || !editPath) return false

    // Prefer env.workspace_paths — project_folder / workspace_project_dir are
    // Cursor metadata roots under <host-cache>/projects/, not the git tree.
    const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
    const resolvePath = (value: string) => path.resolve(workspaceRoot, value)
    const absolutePath = resolvePath(requestedPath)
    if (absolutePath !== resolvePath(editPath)) return false

    const answer = cursorEditReadAnswer(absolutePath, workspaceRoot)
    if (answer === "external" || answer === "host-complete") {
      parsed.resultMetadata = {
        ...parsed.resultMetadata,
        correlatedEditCallId: displayCallId,
        correlatedEditReadIdentity: editReadIdentity(absolutePath),
      }
      return false
    }
    if (answer === "host") return false

    // "empty": a missing target.
    try {
      for (const frame of buildExecClientMessages({
        execId: parsed.id,
        resultField: parsed.resultField,
        output: "",
        toolName: parsed.toolName,
        resultMetadata: { path: requestedPath },
        workspaceRoot,
      })) {
        await writeWithBackpressure(session.stream, frame, "missing edit target reply")
      }
      replaySafety.recordProviderAnswer(parsed.id, "edit-handshake")
      trace(
        `exec: missing edit target treated as empty file id=${parsed.id} ` +
          `path=${JSON.stringify(requestedPath)}; awaiting write_args`,
      )
      return true
    } catch (e) {
      rethrowTransportWriteFailure(e)
      const error = new Error(
        `Failed to recover Cursor edit read: ${(e as Error).message}`,
      )
      trace(`exec: edit read recovery FAILED ${error.message}`)
      return failReply(error)
    }
  }

  /**
   * Cursor reads each Task attachment, tagged with the Task's call id, before
   * its subagent request. A host read would put the file in this session's
   * context instead of the child's, cost a step, and claim the display call
   * that carries the Task's title. Answer it here and keep the display call.
   * Returns undefined when this is not an attachment read, false when the
   * reply failed and the attempt was closed.
   */
  const answerTaskAttachmentRead = async (
    parsed: ParsedExecRequest,
    displayCallId: string | undefined,
  ): Promise<boolean | undefined> => {
    if (!displayCallId || parsed.resultField !== "read_result" || parsed.toolName !== "read") return undefined
    const display = parseDisplayToolCall(displayCallId, session.displayToolCalls.get(displayCallId), undefined, access.lookup)
    if (display?.variant !== "task_tool_call") return undefined
    const requested = opencodePathArg(parsed.args) ?? ""
    const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
    // Native file identity is independent of the slash style used for display.
    const localPath = (value: string) => path.normalize(resolveReadTargetPath(value, workspaceRoot))
    const target = localPath(requested)
    if (!taskToolCallAttachments(session.displayToolCalls.get(displayCallId)).some(
      (attachment) => localPath(attachment) === target,
    )) return undefined
    const ok = await writeExecFrames(
      buildTaskAttachmentReadMessages(parsed.id, target, requested),
      `reply to task attachment read id=${parsed.id}`,
    )
    if (!ok) return false
    replaySafety.recordProviderAnswer(parsed.id, "task-attachment")
    trace(`exec: task attachment read answered id=${parsed.id} callId=${displayCallId} path=${JSON.stringify(requested)}`)
    return true
  }

  /**
   * A read of a path that does not exist would otherwise reach OpenCode as a
   * real tool call and raise a permission prompt for a file the user never had.
   * Cursor's own LocalReadExecutor instead resolves the target against the
   * workspace, stats it, and returns a typed ReadResult (file_not_found /
   * invalid_file) before execution. Mirror that here: reply on the held-open
   * exec channel with the exact typed case so the model receives a structured
   * observation and the host surfaces no prompt.
   *
   * Read-only by construction — write/edit targets are never checked, so
   * legitimate file creation (path resolves, file absent) is never denied. Runs
   * after recoverCorrelatedEditRead, which has already converted the edit
   * handshake read into an empty-file success. EACCES/EPERM and other stat
   * errors fall through to OpenCode so a genuine permission decision stands.
   */
  /**
   * A read of a path Cursor was told holds an attachment copy this provider
   * did not save. With the attachment's bytes at hand the host read runs, and
   * authorizes it; its result is checked against the attachment
   * (`guardedReadOverride`). Without them, a missing file is answered here and
   * an existing one is refused after the host read unless it is the attachment.
   */
  const guardUnsavedCopyRead = async (parsed: ParsedExecRequest): Promise<boolean> => {
    if (parsed.toolName !== "read" || parsed.resultField !== "read_result") return false
    const requested = opencodePathArg(parsed.args) ?? ""
    if (!requested || isUriReadTarget(requested)) return false
    const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
    const absolutePath = resolveReadTargetPath(requested, workspaceRoot)
    const guard = echoGuardFor(session.openCodeSessionId, absolutePath)
    if (!guard) {
      // A guard this session let go may have covered this managed asset: the host read runs, and only a file this provider confirmed there passes.
      if (echoGuardsOverflowed(session.openCodeSessionId)) {
        // A resolved path is ambiguous only for case, which a guard's digest ignores on Windows.
        const target = classifyWriteTarget(absolutePath, { workspaceRoot, projectDir: opencodeProjectDir(path.resolve(workspaceRoot)) })
        if (target.kind === "managed-asset" || (target.kind === "suspect" && target.reason === "ambiguous")) {
          parsed.resultMetadata = { ...parsed.resultMetadata, echoGuardPath: absolutePath, echoGuardUncertain: true }
        }
      }
      return false
    }
    parsed.resultMetadata = { ...parsed.resultMetadata, echoGuardPath: absolutePath, echoGuardHash: guard.hash }
    if (guard.data || !classifyMissingReadTarget(absolutePath)) return false
    try {
      for (const frame of buildExecClientMessages({
        execId: parsed.id,
        resultField: parsed.resultField,
        output: "",
        error: unsavedCopyReadReason(requested),
        toolName: parsed.toolName,
        resultMetadata: parsed.resultMetadata,
        workspaceRoot,
      })) {
        await writeWithBackpressure(session.stream, frame, "unsaved attachment copy read reply")
      }
      replaySafety.recordProviderAnswer(parsed.id, "missing-read")
      trace(`exec: read of an unsaved attachment copy answered id=${parsed.id}`)
      return true
    } catch (e) {
      rethrowTransportWriteFailure(e)
      const error = new Error(`Failed to answer Cursor's read of an unsaved attachment copy: ${(e as Error).message}`)
      trace(`exec: unsaved copy read reply FAILED ${error.message}`)
      return failReply(error)
    }
  }

  const rejectMissingReadTarget = async (parsed: ParsedExecRequest): Promise<boolean> => {
    // This validation belongs to Cursor's native LocalReadExecutor contract.
    // MCP reads belong to the advertised OpenCode executor: both OpenCode
    // generations support directories and permission-gate missing paths.
    // Sending a typed ReadResult to an MCP call leaves it without mcp_result.
    if (parsed.toolName !== "read" || parsed.resultField !== "read_result") return false
    // A guarded copy's read goes to the host, which authorizes it; see guardUnsavedCopyRead.
    if (parsed.resultMetadata?.echoGuardHash !== undefined) return false
    const requested = opencodePathArg(parsed.args) ?? ""
    if (!requested) return false
    // A scheme-addressed target is the advertised host executor's to resolve,
    // not a local file to stat. Rejecting it here would make any URI-backed
    // capability permanently unreachable through this provider.
    if (isUriReadTarget(requested)) {
      trace(`exec: forwarding URI read target id=${parsed.id} target=${JSON.stringify(requested)}`)
      return false
    }
    const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
    const absolutePath = resolveReadTargetPath(requested, workspaceRoot)
    const readResult = classifyMissingReadTarget(absolutePath)
    if (!readResult) return false
    try {
      for (const frame of buildReadRejectionMessages(parsed.id, readResult)) {
        await writeWithBackpressure(session.stream, frame, "missing read target reply")
      }
      replaySafety.recordProviderAnswer(parsed.id, "missing-read")
      const kind = Object.keys(readResult)[0]
      trace(
        `exec: rejected missing read target id=${parsed.id} kind=${kind} ` +
          `path=${JSON.stringify(absolutePath)}`,
      )
      return true
    } catch (e) {
      rethrowTransportWriteFailure(e)
      const error = new Error(
        `Failed to reject Cursor read of a missing path: ${(e as Error).message}`,
      )
      trace(`exec: missing read rejection FAILED ${error.message}`)
      return failReply(error)
    }
  }

  // A metadata-free start is only a clock. Replay and billing depend on the
  // classified payload, including estimates for an import without a controller.
  // Side answers and direct video turns keep their text even with tools off.
  // Stream it now: a checkpoint resume replaces this display and its buffer.
  const mode = !controller ? "discard"
    : session.allowTools || session.readOnlyConversation || session.videoTurn ? "interactive" : "lifecycle"
  const display = new RunDisplay(ids, mode, (part, modelOutput) => {
    if (part.type === "text-delta" || part.type === "reasoning-delta") {
      if (controller && modelOutput) replaySafety.markBarrier(part.type === "text-delta" ? "visible-text" : "visible-reasoning")
      if (modelOutput) session.usageEstimate.outputTokens += estimateTokens(part.delta.length)
    }
    safeEnqueue(part, modelOutput)
  })
  const closeOpenSpans = () => display.close(!!session.hostInterrupted || abortSignal?.aborted)
  const owedPendingCount = (): number => {
    let owed = 0
    for (const pending of session.pending.values()) if (isOwedCursorExec(pending)) owed++
    return owed
  }
  // Both hosts persist tool-input-start. Keep predictions private until a
  // validated exec arrives. An outcome without an exec is a notice, not a
  // provider-executed tool for another model to replay. Track it in history
  // but never count it as generated text or trigger a progress-only retry.
  const emitEditNotice = (text: string) => {
    replaySafety.markBarrier("visible-tool-row")
    display.notice(text)
  }
  const closeEarlyRow = (row: EarlyToolRow, outcome = { text: EARLY_ROW_CLOSED, isError: true }) => {
    // A later Cursor completion must not report the same failed edit twice.
    if (outcome.isError) session.editToolCalls?.delete(row.cursorCallId)
    emitEditNotice(outcome.text)
  }
  /** Deferred edits can still execute in a later step. No visible outcome yet. */
  const settleOpenEarlyRows = (deferred = false) => {
    const rows = earlyRows.drain()
    if (!deferred) for (const row of rows) closeEarlyRow(row)
  }
  const planOutcomeNotice = () => {
    const write = session.planWrite
    if (write && !write.saved) {
      return write.reason ? `The plan file was not saved: ${write.reason}` : "The plan file was not saved."
    }
    if (session.planReviewDeclined) return "Plan execution was not approved."
    return write?.saved ? "Plan saved." : undefined
  }

  const reportQuietPlanOutcome = (): boolean => {
    const notice = planOutcomeNotice()
    if (!notice || display.assistantText.trim()) return false
    // This is the host-visible final step. Record it before saving provenance,
    // or a resumed process will mistake the notice for a different provider.
    if (controller) replaySafety.markBarrier("visible-text")
    display.text(notice, false)
    return true
  }
  const emitFinish = (
    te: Record<string, unknown> | undefined,
    reason: LanguageModelV3FinishReason,
    unbilled = false,
    settled?: LanguageModelV3Usage,
  ) => {
    settleOpenEarlyRows(reason.unified === "tool-calls" && emittedHostTools > 0)
    display.finish()
    if (reason.unified === "stop") {
      sessionManager.settleTurn(session, planOutcomeNotice() ?? "The previous tool step is already complete.")
    }
    settlement.finish(te, reason, unbilled, settled)
  }

  // The cancel path drains and closes the Run; a frame read here goes back to it.
  const stopForHostInterrupt = (read?: IteratorResult<Frame>): never => {
    if (read) returnFrame(session, read)
    closeOpenSpans()
    settleOpenEarlyRows()
    clearParallelStep()
    trace(`pump: host interrupted the turn sessionId=${session.sessionId} — leaving the cancelled Run to its drain`)
    throw new CursorLocalCancellationError("Cursor Run cancelled: the host stopped the turn")
  }

  // Stop can arrive during a read or a backpressured control reply. End the
  // clock immediately, even when the Run must remain held for a continuation.
  const stopDisplay = () => display.close(true)
  abortSignal?.addEventListener("abort", stopDisplay, { once: true })
  try {
  while (true) {
    if (session.hostInterrupted) stopForHostInterrupt()
    // Consumer cancelled / closed the ReadableStream. Stop reading Cursor
    // frames so a continuation doStream can resume the same iterator —
    // keeping the loop alive would discard frames the next pump needs.
    if (streamClosed) {
      trace(`pump: stream closed (consumer cancelled) pending=${session.pending.size}`)
      clearParallelStep()
      sessionManager.closeUnlessPending(session)
      return
    }
    if (abortSignal?.aborted) {
      // Stop feeding this ReadableStream, but keep the Run session if we still
      // owe Cursor an exec result (OpenCode aborts between tool-call turns).
      trace(`pump: abortSignal aborted pending=${session.pending.size}`)
      clearParallelStep()
      sessionManager.closeUnlessPending(session)
      return
    }
    // After a successful CreatePlan host write, emit the queued review (or show
    // the held plan) before waiting for another Cursor frame. Cursor is still
    // blocking on the interaction query.
    const queuedPlan = session.queuedCreatePlanAction
    if (queuedPlan) {
      session.queuedCreatePlanAction = undefined
      if (queuedPlan.planReview) display.plan(queuedPlan.planReview)
      if (queuedPlan.kind === "review") {
        const reviewTool = queuedPlan.toolName === "plan_exit" ? "plan_exit" : "question"
        // Re-check current permission evidence before offering execution.
        const refusal = session.sessionPermissionsUnavailable ? SESSION_PERMISSIONS_UNAVAILABLE_REASON
          : session.sessionEditsDenied ? createPlanSessionEditsDeniedReason(queuedPlan.planPath)
            : isPlanTurnEnding() ? CREATE_PLAN_NOT_APPROVED_REASON
              : !session.allowTools || !advertisedToolNameSet.has(reviewTool) || !fileToolNames().has(reviewTool)
                ? `CreatePlan review tool '${reviewTool}' is unavailable on this turn. No implementation was approved.`
                : undefined
        if (refusal) {
          try {
            await writeWithBackpressure(
              session.stream,
              buildCreatePlanInteractionReply(queuedPlan.interactionId, {
                error: { error: refusal },
                plan_uri: "",
              }),
              `create_plan review refused id=${queuedPlan.interactionId}`,
            )
          } catch (error) {
            rethrowTransportWriteFailure(error)
            failRunProtocol("Cursor interaction reply failed", RUN_REPLY_FAILED)
          }
          session.planReviewDeclined = true
          if (queuedPlan.receiptHostCallId) clearPlanOperation(session.openCodeSessionId, queuedPlan.receiptHostCallId)
          await persistPlanOperations(session)
          continue
        }
        const reviewExecId = session.nextBridgedExecId++
        sessionManager.registerPending(
          reviewExecId,
          session,
          CREATE_PLAN_RESULT_FIELD,
          reviewTool,
          false,
          {
            interactionId: queuedPlan.interactionId,
            createPlanToolCallId: queuedPlan.createPlanToolCallId,
            createPlanBridgeKind: queuedPlan.bridgeKind,
            createPlanPhase: "review",
            planOperationHostCallId: queuedPlan.receiptHostCallId,
            createPlanQuestion: queuedPlan.createPlanQuestion ?? "",
            planUri: queuedPlan.planUri,
            ...(queuedPlan.planPath ? { planPath: queuedPlan.planPath } : {}),
          },
        )
        const reviewToolCallId = `cursor_${session.sessionId}_${reviewExecId}`
        const input = reviewTool === "question"
          ? (queuedPlan.questionInput ?? createPlanApprovalQuestionInput(queuedPlan.planPath))
          : {}
        emittedHostTools++
        closeOpenSpans()
        safeEnqueue({
          type: "tool-call",
          toolCallId: reviewToolCallId,
          toolName: reviewTool,
          input: JSON.stringify(input),
        } as V3Part)
        if (finishStepOrContinue({
          callId: queuedPlan.createPlanToolCallId || reviewToolCallId,
          humanGated: true,
        })) return
        continue
      }
      // hold/ack replies were already written during write-result delivery.
      if (queuedPlan.kind === "hold") session.planReviewDeclined = true
      continue
    }

    // Calls held behind a file change: cancel those after a refused one, and
    // dispatch the rest again, in model order, once nothing blocks them. They
    // form a host step of their own, so wait for one in progress to end.
    const order = session.stepOrder
    if (order && order.held.length > 0) {
      // Control frames already received take effect before a held call can run.
      applyQueuedAborts(session)
      for (const held of takeCancelledExecs(order)) {
        const current = session.pending.get(held.execId)
        if (!current || current !== held.pending || current.state !== "pending" || current.aborted) continue
        const row = earlyRows.claim(held.callId)
        if (row) closeEarlyRow(row, cursorEditFailure(row.path, HELD_CALL_CANCELLED_REASON))
        if (!await replyExecRefusal(held.request, HELD_CALL_CANCELLED_REASON, "held call cancelled")) return
        sessionManager.resolve(session.sessionId, held.execId)
      }
      const released = session.parallelStep ? [] : takeReleasableExecs(order).filter((held) => {
        if (sessionManager.forgetHeldExec(session, held.execId, held.pending)) return true
        // Its pending entry is gone (the Run is stopping): it never runs and blocks nothing.
        finishOrderedCall(order, held.callId)
        return false
      })
      if (released.length > 0) {
        for (const held of released) {
          session.priorParallelStepCallIds?.delete(held.callId)
          redispatchedFrames.add(held.frame)
        }
        const step = createParallelStep()
        step.listedCount = released.length
        step.unbilled = true
        session.parallelStep = step
        requeueAhead(session, released.map((held) => held.frame))
        trace(`step-order: released ${released.length} held call(s) ` +
          `execIds=[${released.map((held) => held.execId).join(",")}] stillHeld=${order.held.length}`)
      }
    }

    let next: IteratorResult<Frame>
    try {
      if (!planTurnCancellationRequested && session.pending.size === 0
        && (session.planReviewDeclined || isHostAgentHandoffPending(session.openCodeSessionId, session.sessionId))
        && !session.stream.isClosed()) {
        // Approval is delivered before cancellation. The replacement agent
        // starts only after Cursor acknowledges the old Run's termination.
        session.heartbeatCancel?.()
        replaySafety.markBarrier("stateful-interaction")
        invalidateResumeCheckpoint(session)
        clearParallelStep()
        planTurnCancellationRequested = await writeWithBackpressure(session.stream, encodeMessage("AgentClientMessage", {
          conversation_action: { cancel_action: {
            reason: session.planReviewDeclined ? "plan_execution_declined" : "host_plan_agent_handoff",
          } },
        }), "plan agent handoff", () => !session.stream.isClosed())
        if (planTurnCancellationRequested) trace(session.planReviewDeclined
          ? "create_plan: cancelling Run after execution was declined"
          : "host-agent-mode: cancelling Run for plan handoff")
      }
      if (session.parallelStep && shouldHoldParallelStep(session.parallelStep)) {
        const step = session.parallelStep
        const remainingMs = Math.max(1, PARALLEL_STEP_IDLE_MS - (Date.now() - step.lastProgressAt))
        if (shouldGuardCloseParallelStep(step)) {
          if (guardCloseParallelStep()) return
          continue
        }
        const result = await readSessionFrame(session, remainingMs)
        if ("timedOut" in result) {
          if (guardCloseParallelStep()) return
          continue
        }
        next = result
      } else {
        next = session.pending.size === 0
          ? await nextFrameWithSemanticDeadline(session)
          : await readSessionFrame(session)
      }
    } catch (error) {
      closeOpenSpans()
      // Host tools already emitted for this step: finishing with tool-calls lets
      // the continuation rebase instead of replaying side effects.
      const failure = error instanceof CursorProviderError
        ? error
        : new CursorRunInterruptedError(
            `Cursor Run frame stream interrupted: ${(error as Error).message}`,
            { cause: error },
          )
      settleOpenEarlyRows()
      if (session.hostInterrupted) stopForHostInterrupt()
      if (finishInterruptedTools("remote-error", failure)) return
      throw finalizeFailure(failure)
    }
    if (session.hostInterrupted) stopForHostInterrupt(next)
    if (abortSignal?.aborted) {
      // A tool continuation still owns a frame received while Stop was pending.
      returnFrame(session, next)
      continue
    }
    if (next.done) {
      settleOpenEarlyRows()
      closeOpenSpans()
      if (streamClosed) {
        clearParallelStep()
        sessionManager.closeUnlessPending(session)
        return
      }
      trace("pump: frames iterator ended before turn_ended")
      if (finishInterruptedTools("remote-clean-close")) return
      const failure = new CursorRunInterruptedError()
      throw finalizeFailure(failure)
    }
    const frame = next.value as Frame
    // As in Cursor CLI, any inbound frame (heartbeats included) proves the Run is
    // alive: a model composing a large tool input sends only heartbeats or token
    // counts until the call arrives.
    sessionManager.recordSemanticProgress(session)
    const decoded = decodeServerFrame(frame)
    noteServerFrame(session, decoded, replaySafety)

    if (decoded.kind === "end-stream") {
      // A successful agent turn has an explicit turn_ended update before the
      // Connect envelope closes. Reaching end-stream here means the Run was
      // interrupted, even if the HTTP status itself was 200.
      if (decoded.undecodable) replaySafety.markBarrier("undecodable-frame")
      settleOpenEarlyRows()
      closeOpenSpans()
      const failure = decoded.text
        ? connectFrameError(decoded.text, session.mediaRequest)
        : new CursorRunInterruptedError()
      if (finishInterruptedTools("remote-error", failure)) return
      if (planTurnCancellationRequested && failure.origin === "server" && failure.code === "canceled"
        && (session.planReviewDeclined
          || (session.pending.size === 0 && isHostAgentHandoffPending(session.openCodeSessionId, session.sessionId)))) {
        // Cancellation is an explicit terminal acknowledgment, not TurnEnded.
        // Preserve its final checkpoint without inventing aggregate billing.
        reportQuietPlanOutcome()
        if (session.openCodeSessionId) finishEmittedStep(session.openCodeSessionId, session.conversationId)
        if (!session.readOnlyConversation) clearActiveTurnRequest(session.openCodeSessionId)
        await persistTerminalCheckpoint(session)
        trace(session.planReviewDeclined
          ? "create_plan: Run cancellation acknowledged after execution was declined"
          : "host-agent-mode: Run cancellation acknowledged for plan handoff")
        emitFinish(undefined, { unified: "stop", raw: undefined })
        // The Run still ends here; record its continuity without TurnEnded counters.
        trace(formatCursorCacheDiagnostics(
          undefined,
          session.tokenDetails,
          cacheDiagnostics.priorTokenDetails,
          cacheDiagnostics,
        ))
        sessionManager.close(session)
        return
      }
      throw finalizeFailure(failure)
    }

    // A corrupt gzip payload skips the frame rather than aborting the whole turn.
    if (decoded.kind === "gzip-failed") {
      if (decoded.error instanceof FrameSizeError) failRunProtocol(decoded.error.message, "CURSOR_FRAME_SIZE_LIMIT")
      display.complete()
      replaySafety.markBarrier("undecodable-frame")
      onlyControlFrames = false
      trace(`gunzip FAILED (skipping frame): flags=0x${frame.flags.toString(16)} len=${frame.payload.length} err=${decoded.error.message}`)
      continue
    }
    if (decoded.kind === "undecodable") {
      // A single malformed/truncated frame must not abort the whole turn
      // (protobufjs throws "index out of range: …" on length overruns). Log it
      // and keep pumping; an undecodable request still owes Cursor a failure.
      display.complete()
      replaySafety.markBarrier("undecodable-frame")
      onlyControlFrames = false
      const channel = responseRequiredChannel(decoded.payload)
      if (channel) {
        failRunProtocol(`Cursor ${channel} request could not be decoded`, RUN_REQUEST_DECODE_FAILED)
      }
      trace(`decode FAILED (skipping non-request frame): flags=0x${frame.flags.toString(16)} len=${decoded.payload.length}`)
      continue
    }
    const { payload } = decoded
    const { interactionUpdate: iu, execServerMessage: esm, kv, execControl, interactionQuery, checkpoint: checkpointRaw } = decoded.message
    const execDisplayId = esm ? extractExecDisplayCallId(esm) : undefined
    const topField = payload.length > 0 ? payload[0] >> 3 : 0
    const requiredChannel = responseRequiredChannel(payload)
    if (
      requiredChannel === "multiple" ||
      (requiredChannel === "exec" && !esm) ||
      (requiredChannel === "kv" && !kv) ||
      (requiredChannel === "interaction" && !interactionQuery)
    ) {
      failRunProtocol("Cursor response-requiring request could not be decoded", RUN_REQUEST_DECODE_FAILED)
    }
    // A held exec dispatched again was already accounted for when it arrived.
    const redispatched = redispatchedFrames.delete(frame)
    // Cursor can abort an exec after receiving its result (#286). Only
    // that exact, already-settled notification is a no-op. The original exec
    // remains a replay barrier and still needs its result in host history.
    const abortId = execControl ? soleExecAbortId(payload) : undefined
    if (abortId !== undefined && !session.pending.has(abortId)
      && replaySafety.isLateExecAbort(abortId, frameArrival(frame))) {
      trace(`recovery: late exec abort after delivery execId=${abortId} sessionId=${session.sessionId}`)
      continue
    }
    const replayFrame = redispatched ? undefined : analyzeReplayFrame(payload, {
      interactionUpdate: iu,
      exec: esm,
      kv,
      execControl,
      interactionQuery,
    }, envelopeFields(payload))
    if (replayFrame?.barrier === "unknown-or-malformed-frame" && !reportedUnknownFrame && isRecoveryDebugEnabled()) {
      // One bounded structural sample per pump. Never include field values or tool payloads.
      reportedUnknownFrame = true
      const layout = payload.length <= 65536 ? describeFrameLayout(payload).slice(0, 256) : "large"
      trace(`recovery: replay frame unknown: layout=${layout} bytes=${payload.length} sessionId=${session.sessionId}`)
    }
    if (replayFrame?.barrier === "display-tool-lifecycle") {
      replaySafety.recordToolLifecycle(replayFrame.toolLifecycle)
      acknowledgeHostResults(session, replayFrame.toolLifecycle, frame)
      if (!observedHeldShellWaits.delete(frame)) applyShellWaitLifecycle(session, replayFrame.toolLifecycle)
    } else if (iu?.user_message_appended && replayFrame?.barrier === "stateful-interaction") {
      const injection = takeAppendedInjection(session.injections, replayFrame.appendedUserMessage)
      // Field numbers and wire types only, so an unexpected echo shape can be compared.
      if (!injection) {
        trace(`recovery: appended-unmatched layout=${describeFrameLayout(payload, 4)} ` +
          `parsed=${!!replayFrame.appendedUserMessage} sessionId=${session.sessionId}`)
      }
      replaySafety.recordAppendedMessage(injection)
    } else if (replayFrame?.barrier) replaySafety.markBarrier(replayFrame.barrier, esm?.id)
    if (replayFrame?.barrier === "non-control-exec") {
      replaySafety.recordExec(esm?.id, execDisplayId, payload)
    }
    // Reseeding is allowed only while every frame so far was positively a
    // control frame. Anything else, including unknown top-level fields, may have
    // carried output or stateful activity.
    if (!isSoleControlFrame(payload)) onlyControlFrames = false

    {
      const iuKind = iu ? Object.keys(iu).find((k) => iu[k]) : undefined
      traceVerbose(
        `pump frame: topField=${topField} interaction_update=${iuKind ?? "-"} ` +
          `exec=${esm ? "yes" : "no"} kv=${kv ? "yes" : "no"} ` +
          `interaction_query=${interactionQuery ? "yes" : "no"} ` +
          `checkpoint=${checkpointRaw ? "yes" : "no"}`,
      )
    }

    const execVariant = esm ? detectExecVariantField(payload) : undefined
    const newExec = !!esm && !isExecRequestWithoutNewCall(execVariant)
    // Never match across a steer, tool, plan or visible progress note. Hidden
    // reasoning before a resumed answer is independent of the text stream.
    if (resumeText && (replayFrame?.barrier || interactionQuery || newExec || session.injections?.length
      || iu?.partial_tool_call || iu?.tool_call_delta || iu?.tool_requests_listed || iu?.turn_ended
      || (iu?.thinking_completed as { narration?: boolean } | undefined)?.narration
      || (iu?.thinking_delta && resumeText.pending))) {
      display.text(resumeText.stop(), false)
      resumeText = undefined
    }
    const breakBefore = display.breakPending
    if (iu?.tool_call_started || iu?.tool_call_completed || iu?.step_completed || interactionQuery || newExec) {
      display.breakParagraph()
    }

    if (
      session.parallelStep
      && isParallelStepProgressFrame({
        toolRequestsListed: !!iu?.tool_requests_listed,
        partialToolCall: !!iu?.partial_tool_call,
        toolCallDelta: !!iu?.tool_call_delta,
        toolCallStarted: !!iu?.tool_call_started,
        // Completions reset progress only when they resolve a new call below.
        // Setup probes and requests about a call already sent (Cursor retries
        // force-background while a held shell runs) are control traffic, like
        // heartbeat/KV.
        exec: newExec,
        interactionQuery: !!interactionQuery,
        textDelta: !!iu?.text_delta,
        thinkingDelta: !!iu?.thinking_delta,
      })
    ) {
      noteParallelStepProgress(session.parallelStep)
    }

    try {
    // CLI: conversationCheckpointUpdate → replace agentStore conversation state.
    // Store opaque bytes keyed by conversation_id; next Run echoes them.
    if (checkpointRaw != null) {
      const bytes = normalizeCheckpointBytes(checkpointRaw)
      if (bytes && bytes.length > 0) {
        const { rawTokenDetails, tokenDetails } = observeCheckpoint(session, bytes, frame, isPlanTurnEnding() ? "plan-ending" : "active")
        const context = rawTokenDetails
          ? ` context=${rawTokenDetails.usedTokens}/${rawTokenDetails.maxTokens} ` +
            `categories=${formatCursorTokenCategories(rawTokenDetails)} ` +
            `characters=${formatCursorCategoryCharacters(rawTokenDetails)}` +
            (tokenDetails?.rawUsedTokens !== undefined ? ` acceptedContext=${tokenDetails.usedTokens} source=checkpoint-held-spike` : "")
          : " context=unavailable"
        trace(
          `checkpoint: ${session.readOnlyConversation ? "observed (read-only)" : "stored"} ${bytes.length}B for conversationId=${session.conversationId}${context}`,
        )
        if (tokenDetails && !rulesCategoryChecked.has(session) && currentCursorTokenBreakdown(tokenDetails)) {
          rulesCategoryChecked.add(session)
          const warning = missingRulesWarning(
            tokenDetails,
            systemInstructionsRuleText(session.requestContext)?.length ?? 0,
            session.conversationId,
          )
          if (warning) trace(warning)
        }
      }
    }

    const malformed = replayFrame?.barrier === "unknown-or-malformed-frame"
    // Control probes and checkpoints are transparent. An interrupted block
    // stays reasoning; no later completion may classify it as a note.
    if (malformed || iu?.text_delta || iu?.tool_call_completed || iu?.user_message_appended
      || iu?.step_started || iu?.step_completed || iu?.summary_started || iu?.summary || iu?.summary_completed
      || iu?.partial_tool_call || iu?.tool_call_started || iu?.tool_call_delta
      || iu?.tool_requests_listed || iu?.turn_ended || interactionQuery || newExec) {
      display.complete()
    }
    if (iu?.text_delta && !session.planReviewDeclined) {
      const raw = ((iu.text_delta as Record<string, unknown>).text as string) ?? ""
      const comparing = resumeText?.comparing === true
      if (comparing && raw) {
        // Charge and classify the original delta once even if none reaches the
        // host. Only the visible suffix belongs in the host's step history.
        replaySafety.markBarrier("visible-text")
        session.usageEstimate.outputTokens += estimateTokens(raw.length)
        settlement.record({ type: "text-delta", id: ids.textId, delta: raw })
      }
      display.text(resumeText?.text(raw) ?? raw, !comparing)
    } else if (iu?.thinking_delta && !session.planReviewDeclined) {
      const { text } = iu.thinking_delta as { text?: string }
      if (typeof text === "string") display.thinking(text)
      if (malformed) display.complete()
    } else if (iu?.thinking_completed && !malformed) {
      display.complete((iu.thinking_completed as { narration?: boolean }).narration)
    } else if (iu?.turn_ended) {
      if (emittedHostTools > 0) {
        // Cursor ended before receiving the emitted calls' results. Let the
        // host complete the step and process this terminal update next pass.
        trace(`parallel-step: turn_ended with pending=${session.pending.size}; deferring terminal frame`)
        // The Run is terminal even though the host still owes other results.
        settleOpenEarlyRows()
        returnFrame(session, { done: false, value: frame })
        finishToolStep()
        return
      }
      // Include final edit notices in the snapshot used on a resumed conversation.
      settleOpenEarlyRows()
      const missingGeneration = missingGenerationNotice(session.nativeMedia)
      if (!session.hostInterrupted && !videosConfirmed(session)) emitEditNotice(VIDEO_UNVERIFIED_NOTICE)
      if (missingGeneration && !session.hostInterrupted && !isPlanTurnEnding()) emitEditNotice(missingGeneration)
      trace(`turn_ended raw wire fields: ${debugWalkTurnEnded(payload)}`)
      endFrameTurn(session)
      endingTurns.add(session)
      keepUndeliveredHostNotes(session)
      // A declined turn ends like a host Stop: its steers stay unanswered, so the
      // next user turn rebuilds them from host history (`needsHostHistory`)
      // instead of a follow-up Run continuing the declined turn.
      const steers = session.planReviewDeclined
        ? { answered: 0, undelivered: [], leftToHost: 0 }
        : settleEarlySteers(session.openCodeSessionId, session.sessionId)
      if (steers.answered && session.openCodeSessionId) {
        trace(`steer: the model answered ${steers.answered} early steer(s) in this turn`)
        rememberSteerAnsweringRun(session.openCodeSessionId, session)
      }
      const turnEnded = iu.turn_ended as Record<string, unknown>
      recordTurnEndedCost(session, turnEnded)
      // TurnEnded counts what this Run streamed; a reopened Run estimates only its own output.
      settlement.reset()
      const reportedPlanOutcome = reportQuietPlanOutcome()
      if (session.openCodeSessionId) finishEmittedStep(session.openCodeSessionId, session.conversationId)
      confirmRunImagesAtTurnEnd(session)
      if (!session.readOnlyConversation) clearActiveTurnRequest(session.openCodeSessionId)
      await persistTerminalCheckpoint(session)
      const checkpoint = session.resumeCheckpoint ?? getCheckpoint(session.conversationId)
      const nextRun = await reopenAfterTurn(session, {
        undelivered: steers.undelivered, leftToHost: steers.leftToHost, signal: abortSignal,
        canNudge: !!checkpoint?.length && !reportedPlanOutcome && !isPlanTurnEnding() && !session.nativeMedia?.command,
        advertisedToolCount: advertisedToolNames.length, assistantText: display.assistantText, emittedHostTools,
        continuationAttempts: progressContinuationAttempts,
      })
      if (nextRun) {
        invalidateResumeCheckpoint(session, nextRun.before)
        endingTurns.delete(session)
        if (nextRun.kind === "steer") display.breakParagraph()
        else {
          progressContinuationAttempts++
          display.followUp()
        }
        continue
      }
      // `session.generate` is one-shot, and OpenCode 2's warming check compares
      // `cache.read < cache.write` (`packages/core/src/plugin/warming.ts`). Report
      // Cursor's TurnEnded counters, not occupancy-shaped tokens, so a cache miss
      // still stops warming.
      emitFinish(
        turnEnded,
        { unified: "stop", raw: undefined },
        false,
        session.readOnlyConversation
          ? buildLanguageModelV3UsageFromCounters(cursorUsageCountersFromTurnEnded(turnEnded))
          : undefined,
      )
      sessionManager.close(session)
      return
    } else if (iu?.tool_call_started) {
      cacheDiagnostics.displayToolCalls++
      // Stash Cursor display ToolCall until exec claims it, or completed bridges it.
      const started = iu.tool_call_started as Record<string, unknown>
      const callId = typeof started.call_id === "string" ? started.call_id : ""
      const toolCall = started.tool_call as Record<string, unknown> | undefined
      if (callId && toolCall) {
        session.displayToolCalls.set(callId, toolCall)
        const command = session.nativeMedia?.command
        if (command && toolCall[`generate_${command.kind}_tool_call`]) {
          command.started = true
          command.callId ??= callId
        }
        const variant = Object.keys(toolCall).find((k) => k.endsWith("_tool_call")) ?? "?"
        const display = parseDisplayToolCall(callId, toolCall, undefined, access.lookup)
        const editPath = display?.variant === "edit_tool_call"
          && typeof display.args.path === "string"
          ? display.args.path
          : undefined
        if (editPath) {
          const editToolCalls = session.editToolCalls ?? (session.editToolCalls = new Map())
          editToolCalls.set(callId, { path: editPath })
        }
        // Resolve an MCP call's host tool as `parseExecServerMessage` resolves its exec.
        const mcpHostTool = display?.variant === "mcp_tool_call"
          ? mapCursorArgsToOpencode(display.preferredToolName, display.args, "mcp_args", session.hostToolDialect).toolName
          : undefined
        announceCall(session.stepOrder ??= createStepOrder(), callId, isFileChangeDisplay(toolCall, mcpHostTool))
        const callIdLog = callId.replace(/\r?\n/g, "\\n")
        let wireFields = ""
        if (variant === "?") {
          const toolBytes = extractProtobufSubmessage(payload, [1, 2, 2])
          if (toolBytes) {
            wireFields = ` wireFields=[${listProtobufFieldNumbers(toolBytes).join(",")}]`
          }
        }
        trace(`display tool_call_started: callId=${callIdLog} variant=${variant}${wireFields}`)
      }
    } else if (iu?.tool_call_completed) {
      const completed = iu.tool_call_completed as Record<string, unknown>
      if (session.nativeMedia) observeMediaWire(session.openCodeSessionId, "display", payload, completed.tool_call)
      const callId = typeof completed.call_id === "string" ? completed.call_id : ""
      if (callId) finishOrderedCall(session.stepOrder, callId)
      const earlyRow = earlyRows.claim(callId)
      // Still listed: no host mutation ran for this edit, so a failure is Cursor's own.
      const unwrittenEdit = callId ? session.editToolCalls?.get(callId) : undefined
      if (earlyRow) {
        const outcome = cursorEditOutcome(completed.tool_call, earlyRow.path)
        closeEarlyRow(earlyRow, outcome)
      } else if (unwrittenEdit && session.allowTools && !isPlanTurnEnding() && !session.hostInterrupted) {
        const outcome = cursorEditOutcome(completed.tool_call, unwrittenEdit.path)
        if (outcome?.isError) emitEditNotice(outcome.text)
      }
      const mediaNotice = session.nativeMedia && session.allowTools && generationNotice(session.nativeMedia, callId, completed.tool_call)
      if (mediaNotice && !session.hostInterrupted && !isPlanTurnEnding()) emitEditNotice(mediaNotice)
      const displayError = displayMcpToolError(completed.tool_call as Record<string, unknown> | undefined)
      if (displayError) {
        trace(`display tool_call_completed: ERROR variant=mcp_tool_call callId=${JSON.stringify(callId)} error=${JSON.stringify(displayError)}`)
      }
      const discoveryError = displayNativeDiscoveryError(completed.tool_call as Record<string, unknown> | undefined)
      if (discoveryError) {
        trace(`display tool_call_completed: ERROR variant=get_mcp_tools_tool_call callId=${JSON.stringify(callId)} error=${JSON.stringify(discoveryError)}`)
      }
      if (callId) session.editToolCalls?.delete(callId)
      // If exec already claimed this call_id, display map entry is gone — skip.
      if (callId && session.priorParallelStepCallIds?.has(callId)) {
        session.displayToolCalls.delete(callId)
        trace(`display tool_call_completed: ignore prior step callId=${callId}`)
      } else if (!callId || !session.displayToolCalls.has(callId)) {
        if (callId) {
          trace(`display tool_call_completed: ignore (exec-handled or unknown) callId=${callId}`)
          disposeParallelCall(callId)
          if (closeIfParallelStepComplete()) return
        }
      } else {
        const stored = session.displayToolCalls.get(callId)!
        session.displayToolCalls.delete(callId)
        const toolCall =
          (completed.tool_call as Record<string, unknown> | undefined) ?? stored
        if (!session.allowTools || isPlanTurnEnding()) {
          trace(`display tool_call_completed: SKIPPED (tools unavailable or agent handoff) callId=${callId}`)
          disposeParallelCall(callId)
          if (closeIfParallelStepComplete()) return
        } else {
          const display = parseDisplayToolCall(callId, toolCall, session.mirroredTodos, access.lookup)
          const advertised = [...advertisedToolNameSet]
          // A deferred CreatePlan recorded nothing: mirroring its todos would
          // overwrite the host's list with a plan that does not exist.
          const deferredPlan = display?.variant === "create_plan_tool_call"
            && session.deferredCreatePlanCalls?.delete(callId) === true
          const bridged = display && !deferredPlan
            ? resolveBridgedOpenCodeToolCall(display, advertised, session.hostToolDialect)
            : undefined
          if (deferredPlan) {
            trace(`display tool_call_completed: deferred create_plan not mirrored callId=${callId}`)
          } else if (!display) {
            const callIdLog = callId.replace(/\r?\n/g, "\\n")
            // AgentServerMessage.interaction_update(1).tool_call_completed(3).tool_call(2)
            const toolBytes = extractProtobufSubmessage(payload, [1, 3, 2])
            const wire = toolBytes
              ? ` wireFields=[${listProtobufFieldNumbers(toolBytes).join(",")}]`
              : ""
            trace(
              `display tool_call_completed: unparsed callId=${callIdLog} ` +
                `keys=[${Object.keys(toolCall).join(",")}]${wire}`,
            )
          } else if (!bridged) {
            // GetMcpTools / GetDynamicTools is executed by Cursor after mcp_state;
            // large catalogs then spill through write_args. Not a missing host tool.
            if (display.variant === "generate_video_tool_call" || display.variant === "generate_image_tool_call") {
              trace(`display tool_call_completed: native ${display.variant} (save receipt handled by binary write)`)
            } else if (isNativeDisplayToolCall(display.variant)) {
              const lookup = (toolCall as { get_mcp_tools_tool_call?: Record<string, any> })
                .get_mcp_tools_tool_call
              const lookupArgs = lookup?.args ?? {}
              const found = lookup?.result?.success
              trace(
                `display tool_call_completed: native ${display.preferredToolName} callId=${callId} ` +
                  `server=${JSON.stringify(lookupArgs.server ?? "")} ` +
                  `tool_name=${JSON.stringify(lookupArgs.tool_name ?? "")} ` +
                  `pattern=${JSON.stringify(lookupArgs.pattern ?? "")} ` +
                  `contentLen=${typeof found?.content === "string" ? found.content.length : 0} ` +
                  `spilled=${typeof found?.output_file_path === "string" && found.output_file_path !== ""} ` +
                  `(server-side catalog; spill uses write_args)`,
              )
            } else {
              trace(
                `display tool_call_completed: no advertised OpenCode tool ` +
                  `callId=${callId} variant=${display.variant} preferred=${display.preferredToolName} ` +
                  `advertised=[${advertised.join(",")}]`,
              )
            }
          } else {
            // Snapshot only Cursor todo writes (not create_plan's synthetic
            // "plan" prepend) so later merge patches apply onto a real list.
            if (bridged.toolName === "todowrite" && bridged.variant === "update_todos_tool_call") {
              const snapshot = snapshotMirroredTodos(bridged.args.todos)
              if (snapshot !== undefined) storeMirroredTodos(session, snapshot)
            }
            const execId = session.nextBridgedExecId++
            sessionManager.registerPending(
              execId,
              session,
              "bridged",
              bridged.toolName,
              true,
            )
            const toolCallId = `cursor_${session.sessionId}_${execId}`
            const input = JSON.stringify(bridged.args ?? {})
            trace(
              `display BRIDGED tool-call toolCallId=${toolCallId} toolName=${bridged.toolName} ` +
                `variant=${bridged.variant} callId=${callId} inputLen=${input.length}`,
            )
            emittedHostTools++
            closeOpenSpans()
            safeEnqueue({
              type: "tool-call",
              toolCallId,
              toolName: bridged.toolName,
              input,
            } as V3Part)
            if (finishStepOrContinue({ callId })) return
            continue
          }
          // Server-side completion with no host bridge: counts toward the listed total.
          disposeParallelCall(callId)
          if (closeIfParallelStepComplete()) return
        }
      }
    } else if (iu?.tool_requests_listed) {
      // Cursor listed how many tool calls this generation will send. OpenCode's
      // step boundary waits for that many dispositions before finish tool-calls.
      const listed = iu.tool_requests_listed as Record<string, unknown>
      const callCount = typeof listed.call_count === "number"
        ? listed.call_count
        : typeof listed.call_count === "string"
          ? Number(listed.call_count)
          : undefined
      noteToolRequestsListedSeen()
      if (callCount !== undefined && Number.isFinite(callCount)) {
        noteOrderedCallCount(session.stepOrder ??= createStepOrder(), callCount)
        noteListedCallCount(ensureParallelStep(), callCount)
        trace(`tool_requests_listed call_count=${callCount}`)
        if (closeIfParallelStepComplete()) return
      }
    } else if (iu?.step_started) {
      startOrderedStep(session.stepOrder)
      cacheDiagnostics.stepStarts++
    } else if (iu?.step_completed) {
      cacheDiagnostics.stepCompletes++
    } else if (iu?.context_injection_state) {
      if (applyContextInjectionState(session, iu.context_injection_state)) display.breakParagraph()
    } else if (esm) {
      if (!redispatched) cacheDiagnostics.execRequests++
      const esmId = (esm.id as number) ?? 0
      const control = await answerControl(session, esm, esmId, access.descriptors, (error, operation) => {
        rethrowTransportWriteFailure(error)
        return failRunProtocol(`Cursor ${operation} reply failed`, RUN_REPLY_FAILED)
      })
      if (!control) {
        replaySafety.markBarrier("non-control-exec", esmId)
        const displayCallId = execDisplayId
        const orderedCallId = displayCallId ?? `cursor_${session.sessionId}_${esmId}`
        const disposeExecCall = () => disposeParallelCall(displayCallId
          ?? (session.stepOrder?.calls.has(orderedCallId) ? orderedCallId : undefined), true)
        const wait = childWaitRequest(esm)
        if (wait) {
          const refusal = childWaitRefusal(session, esmId, wait)
          if (refusal) await writeExecFrames(refusal, `refuse subagent wait id=${esmId}`)
          else void awaitChildTask(session, esmId, wait, () => !isPlanTurnEnding() && advertisedToolNameSet.has("subagent"))
          if (displayCallId) session.displayToolCalls.delete(displayCallId)
          disposeExecCall()
          if (closeIfParallelStepComplete()) return
          continue
        }
        // A refused exec is final for its announced row, on every refusal path.
        const rejectExec = async (parsed: ParsedExecRequest, reason: string, label: string, unread = false) => {
          const row = earlyRows.claim(displayCallId)
          // The row is already failed, so Cursor's later completion adds no second one.
          if (row) closeEarlyRow(row, cursorEditFailure(row.path, reason))
          return replyExecRefusal(parsed, reason, label, unread)
        }
        // Share one parse across refusal, attachment, ordering and dispatch.
        // Releasing a held request starts a new pass with the current dialect.
        const parsed = parseExecServerMessage(esm, session.hostToolDialect, access.lookup)
        if (parsed && isPlanTurnEnding()) {
          if (!await rejectExec(parsed, session.planReviewDeclined
            ? CREATE_PLAN_NOT_APPROVED_REASON
            : "The host agent is switching. End this turn; the next agent continues the work.",
            session.planReviewDeclined ? "plan execution declined" : "agent handoff")) return
          disposeExecCall()
          if (closeIfParallelStepComplete()) return
          continue
        }
        // Task prerequisites take precedence over the runtime-file reader:
        // even a terminal/catalog attachment must keep its Task's display owner.
        if (session.allowTools && esm.read_args && parsed) {
          const attachmentRead = await answerTaskAttachmentRead(parsed, displayCallId)
          if (attachmentRead === false) return
          if (attachmentRead) continue
        }
        let completedTerminal: string | undefined
        const runtimeMessages = await runtimeExecMessages(
          esm, session.requestContext, session.allowTools, session.openCodeSessionId,
          (record) => { completedTerminal = record },
        )
        if (runtimeMessages) {
          // Stored or refused, and also when this reply is lost: the model learns nothing from it.
          if (isSpillWrite(esm, session.requestContext)) replaySafety.recordProviderAnswer(esmId, "spill-write")
          // Classify even a poll whose reply never makes it back to the server.
          const terminalRead = isTerminalRecordRead(esm, session.requestContext)
          if (terminalRead) {
            const polled = shellIdFromTerminalPath((esm.read_args as { path: string }).path)
            replaySafety.recordTerminalRead(esmId, completedTerminal !== undefined,
              wait => polled !== undefined && shellIdFromWaitArgs(wait) === polled)
          }
          for (const message of runtimeMessages) {
            await writeWithBackpressure(session.stream, message, `runtime metadata reply id=${esmId}`)
          }
          if (terminalRead) noteTerminalRead(session, completedTerminal)
          if (displayCallId) session.displayToolCalls.delete(displayCallId)
          disposeExecCall()
          if (closeIfParallelStepComplete()) return
          continue
        }
        if (parsed) {
          const decision = admitExec(session, frame, parsed, orderedCallId, redispatched)
          if (decision === "cancel") {
            if (!await rejectExec(parsed, HELD_CALL_CANCELLED_REASON, "after a refused file change")) return
            disposeExecCall()
          } else if (decision === "hold") disposeParallelCall(orderedCallId, true)
          if (decision !== "run") {
            if (closeIfParallelStepComplete()) return
            continue
          }
        }
        if (parsed) {
          // The model can reach the same internal file through an advertised
          // canonical read over MCP. It still must not ask the host to approve
          // access to provider-owned cache metadata.
          if (parsed.toolName === "read" && parsed.resultField === "mcp_result") {
            let completedTerminal: string | undefined
            const internalRead = await runtimeExecMessages({
              id: parsed.id,
              read_args: { ...parsed.args, path: opencodePathArg(parsed.args) },
            }, session.requestContext, session.allowTools, session.openCodeSessionId,
              (record) => { completedTerminal = record })
            if (internalRead) {
              const reply = decodeMessage<Record<string, any>>("AgentClientMessage", internalRead[0]!)
              const read = reply.exec_client_message.read_result as Record<string, any>
              const error = read.error?.error ?? (read.file_not_found ? "Runtime metadata file was not found" : undefined)
              const frames = buildExecClientMessages({
                execId: parsed.id, resultField: "mcp_result", toolName: "read",
                output: read.success?.content ?? "", error,
              })
              for (const message of frames) await writeWithBackpressure(session.stream, message, `runtime MCP read reply id=${esmId}`)
              noteTerminalRead(session, completedTerminal)
              if (displayCallId) session.displayToolCalls.delete(displayCallId)
              disposeExecCall()
              if (closeIfParallelStepComplete()) return
              continue
            }
          }
          const executableToolName = access.resolve(parsed.toolName, esm.mcp_args)
          if (!executableToolName) {
            if (!await rejectExec(parsed, "Tool namespace does not match the current catalog.", "wrong namespace")) return
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          if (executableToolName !== parsed.toolName) {
            trace(`web tool alias resolved: ${parsed.toolName} -> ${executableToolName}`)
            parsed.toolName = executableToolName
          }
          if (esm.subagent_args && videoTask(esm.subagent_args,
            displayCallId ? session.displayToolCalls.get(displayCallId) : undefined)) {
            if (!await rejectExec(parsed, "Native video delegation is unavailable. Use only an explicitly attached video on a supported model.", "native video task unavailable")) return
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          remapNativeSubagentForCatalog(parsed, advertisedToolNameSet, session.subagentCatalog)
          const childModel = (esm.subagent_args as { model_id?: string } | undefined)?.model_id
          if (childModel && childModel !== "default" && !parsed.localError && parsed.resultField === "subagent_result"
            && parsed.toolName === "subagent" && session.allowTools && advertisedToolNameSet.has("subagent")) {
            const choice = session.subagentCatalog?.acceptsModel && session.resolveChildModel
              ? await untilAborted(session.resolveChildModel(childModel), abortSignal).catch(() => undefined) : undefined
            if (session.hostInterrupted) stopForHostInterrupt()
            if (session.closed || abortSignal?.aborted) return
            if (choice) parsed.args.model = choice
            else parsed.localError = "The requested subagent model or variant is unavailable in the current OpenCode catalog."
          }
          // SubagentArgs has no description; Cursor's real title lives on the
          // correlated display TaskToolCall. Prefer that over the 5-word prompt slice.
          if (displayCallId && (parsed.toolName === "task" || parsed.toolName === "subagent")) {
            const stored = session.displayToolCalls.get(displayCallId)
            const display = parseDisplayToolCall(displayCallId, stored, undefined, access.lookup)
            if (display?.variant === "task_tool_call") {
              const description =
                typeof display.args.description === "string" ? display.args.description : undefined
              preferCorrelatedTaskDescription(parsed, description)
              appendTaskAttachments(
                parsed,
                taskToolCallAttachments(stored),
                workspaceRootFromRequestContext(session.requestContext),
              )
              if (description?.trim()) {
                trace(
                  `exec: preferred TaskToolCall description callId=${displayCallId} ` +
                    `description=${JSON.stringify(description.trim())}`,
                )
              }
            }
          }
          const editCall = displayCallId
            ? session.editToolCalls?.get(displayCallId)
            : undefined
          if (editCall && [...session.pending.values()].some(pending =>
            pending.resultMetadata?.correlatedEditCallId === displayCallId)) {
            if (!await rejectExec(parsed, "Wait for the host-authorized edit read before sending its replacement.",
              "edit read authorization pending")) return
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          // A complete correlated edit read is trusted provenance: unlike an
          // ordinary capped read it cannot have appended our warning marker,
          // and the source itself may legitimately contain the marker text.
          if (!editCall?.completeRead) rejectPartialReadMutation(parsed)
          if (editCall) {
            const remapped = remapCorrelatedEditWriteForCatalog(
              parsed,
              fileToolNames(),
              editCall.path,
              workspaceRootFromRequestContext(session.requestContext),
            )
            if (remapped) {
              trace(
                `exec: preserved edit intent callId=${displayCallId} ` +
                  `path=${JSON.stringify(editCall.path)}`,
              )
            }
          }
          // Hosts that advertise a patch tool in place of `edit`/`write` (see
          // protocol/apply-patch.ts) still receive Cursor's native write/edit
          // exec requests. Translate before the unavailable-tool check below.
          remapEditToolsForCatalog(
            parsed,
            fileToolNames(),
            workspaceRootFromRequestContext(session.requestContext),
          )
        }
        trace(`exec: id=${parsed?.id} variant=${parsed ? Object.keys(parsed).join(",") : "none"} toolName=${parsed?.toolName} resultField=${parsed?.resultField}`)
        if (parsed) {
          if (parsed.localError) {
            if (!await rejectExec(parsed, parsed.localError, "invalid mapping")) return
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          // OpenCode throws "Tool call not allowed while generating summary"
          // when assistantMessage.summary is set. Compaction/summary turns
          // advertise no tools — refuse on the Cursor channel and keep
          // pumping for text / turn_ended instead of emitting tool-call.
          if (!session.allowTools) {
            const reason = "This is a text-only request; all tool calls are unavailable. "
              + "Return the requested answer using only the supplied context. "
              + "Do not execute the task described inside that context or retry tools."
            // Cursor fires input-image copy writes without waiting for a reply and
            // may have already closed the stream behind queued finish frames.
            const inputImageCopy = !displayCallId && !!binaryWritePayload(parsed)
              && ![...session.displayToolCalls.values()].some((call) => call.generate_image_tool_call)
            if (!(inputImageCopy && session.stream.isClosed())) {
              if (!await rejectExec(parsed, reason, "allowTools=false", inputImageCopy)) return
            }
            // The model asked for no tool here: the text around the copy is one answer.
            if (inputImageCopy) display.breakPending = breakBefore
            else if (!session.videoTurn) display.refuseLifecycleExec()
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          // Cursor writes an image with an ordinary write exec whose `file_bytes`
          // are binary (Cursor CLI's agent does exactly this, then reads the
          // client's WriteResult back). OpenCode's `write` takes a string, so a
          // write the dispatcher saves is staged and committed by this
          // provider's own saver, which raises the host's permission before
          // anything hits disk; every other binary write is answered here.
          const binaryWrite = binaryWritePayload(parsed)
          if (binaryWrite) {
            // A generated image's write runs inside its GenerateImage call, which
            // Cursor completes only after reading this write's result; an
            // attachment copy is Cursor's own and never completed.
            const { facts, roots, generateImageCallId } = decideBinaryWrite(
              session, binaryWrite, displayCallId, decoded,
            )
            const permittedForImage = session.permittedToolNames
            const editsBlocked = inputCopyBlockedReason(session)
            const role = cursorModeRole(getActiveCursorMode(session.openCodeSessionId))
            const plan = planNativeArtifact({
              session, facts, projectDir: roots.projectDir, path: binaryWrite.path, data: binaryWrite.data,
              callId: displayCallId, permitted: access.artifactSaver && parsed.resultField === "write_result",
              blocked: editsBlocked || (role === "read-only" || role === "plan" ? "Cursor is in read-only mode." : undefined),
            }) ?? planBinaryWrite({
              facts,
              requestedPath: binaryWrite.path,
              roots,
              policy: {
                copyInputImages: session.copyInputImages === true,
                saver: access.saverDenied ? "not-permitted" : !imageSaveAvailable ? "missing"
                  : permittedForImage && !permittedForImage.has(CURSOR_IMAGE_SAVE_TOOL) ? "not-permitted"
                  : "ready",
                ...(editsBlocked ? { editsBlocked } : {}),
              },
            })
            noteWriteDecision(session, { execId: parsed.id, kind: plan.decision.kind, reason: plan.decision.reason })
            trace(`write decision: execId=${parsed.id} decision=${plan.decision.kind} reason=${plan.decision.reason} ` +
              `step=${facts.evidence.step} target=${facts.evidence.target.kind} attachment=${facts.evidence.attachment} ` +
              `sessionId=${session.sessionId}`)
            // An upload's host may still refer to its proposed name if the
            // write failed. Keep that name guarded even on refusal or abort.
            const media = session.nativeMedia
            if (media?.pdf && media.documents.some(file => file.hash === facts.hash)
              && path.isAbsolute(binaryWrite.path) && /\.pdf$/i.test(binaryWrite.path)
              && path.dirname(path.resolve(binaryWrite.path)) === path.resolve(roots.projectDir, "uploads")) {
              media.uploads.set(uploadKey(binaryWrite.path), { hash: facts.hash, saved: false })
            }
            let imageId = ""
            let refusal = plan.kind === "refuse" ? plan : undefined
            if (plan.kind === "save-image" || plan.kind === "save-artifact") {
              try {
                ensureOpencodeProjectDir(roots.workspaceRoot)
                const file = { path: plan.target, projectDir: roots.projectDir, data: binaryWrite.data }
                if (plan.kind === "save-artifact") {
                  if (!session.openCodeSessionId || !session.nativeMedia) throw new Error("Missing native artifact owner")
                  imageId = stageCursorArtifact({ ...file, mime: plan.mime, sessionId: session.openCodeSessionId })
                  if (plan.videoCallId) session.nativeMedia.claimedVideos.add(plan.videoCallId)
                  else if (plan.documentIndex !== undefined) session.nativeMedia.documents.splice(plan.documentIndex, 1)
                } else {
                  imageId = stageCursorImage({ ...file, mime: plan.mime, sessionId: session.openCodeSessionId })
                }
                // Cursor counts its copy as written before the save runs. Until a save puts these bytes at this
                // path, a read of it must not return another file; a declined, failed or renamed save keeps the guard.
                if (plan.inputCopy && session.openCodeSessionId) {
                  recordUnsavedEcho(session.openCodeSessionId, plan.target, plan.hash, binaryWrite.data, plan.mime)
                }
              } catch (error) {
                refusal = {
                  kind: "refuse",
                  decision: plan.decision,
                  reason: `${(error as Error).message} Nothing was written.`,
                  label: "binary write not staged",
                  inputCopy: plan.inputCopy,
                }
              }
            }
            if (plan.kind === "silent-echo" || refusal) {
              const silent = plan.kind === "silent-echo"
              const inputCopy = silent || refusal!.inputCopy
              const reason = silent ? SILENT_ECHO_REASON : refusal!.reason
              const label = silent ? "attachment copy skipped" : refusal!.label
              // Cursor told the model the copy exists at its path: a later read
              // of that path must not return another file of the same name.
              if (silent && session.openCodeSessionId) {
                recordUnsavedEcho(session.openCodeSessionId, plan.target, plan.hash, binaryWrite.data, plan.mime)
              } else if (inputCopy && session.openCodeSessionId
                && facts.evidence.target.kind === "managed-asset" && facts.evidence.content.kind === "image") {
                recordUnsavedEcho(
                  session.openCodeSessionId, facts.evidence.target.absolute, facts.hash, binaryWrite.data, facts.evidence.content.mime,
                )
              }
              const note = silent ? silentEchoNote(session)
                : inputCopy ? inputCopyNote(binaryWrite.path, { notSaved: refusal!.reason }) : undefined
              const row = earlyRows.claim(displayCallId)
              if (row) closeEarlyRow(row, cursorEditFailure(row.path, reason))
              const beforeReply = lastFrameArrival()
              let wroteToRun = false
              try {
                // Cursor ignores a copy's WriteResult. Track its notice before
                // replying so a write failure cannot lose the note as well.
                if (note) {
                  if (session.stream.isClosed()) {
                    if (session.openCodeSessionId) {
                      appendUndeliveredHostNotes(session.openCodeSessionId, [{ notes: [note], order: nextHostNoteOrder++ }])
                    }
                  } else {
                    await writeHostNotes(session, [note])
                    wroteToRun = true
                  }
                }
                if (!(inputCopy && session.stream.isClosed()) && claimFinalWriteResult(session, parsed.id)) {
                  if (!await writeExecFrames(
                    [writeRejectedFrame(parsed.id, reason), buildExecStreamClose(parsed.id)],
                    `refuse ${label} id=${parsed.id}`,
                  )) return
                  trace(`exec: REFUSED ${label} id=${parsed.id} decision=${plan.decision.kind} reason=${JSON.stringify(reason)}`)
                  // Only a skipped attachment copy ran nothing on the host. A
                  // refused write still needs its result in host history.
                  if (silent) replaySafety.recordProviderAnswer(parsed.id, "input-image-copy")
                  wroteToRun = true
                }
              } catch (error) {
                // Both sends are optional for an attachment copy once Cursor has
                // ended the response. Let the reader consume its queued finish
                // or report the interruption if Cursor sent no finish.
                if (error instanceof CursorProtocolError || !inputCopy || !runEndedBeforeReply(session, error)) throw error
              } finally {
                if (inputCopy && wroteToRun) invalidateResumeCheckpoint(session, beforeReply, true)
              }
              disposeExecCall()
              if (closeIfParallelStepComplete()) return
              continue
            }
            if (plan.kind !== "save-image" && plan.kind !== "save-artifact") continue
            const saveTool = plan.kind === "save-artifact" ? CURSOR_ARTIFACT_SAVE_TOOL : CURSOR_IMAGE_SAVE_TOOL
            const imageDisplay = displayCallId && session.displayToolCalls.get(displayCallId)?.generate_image_tool_call
            const generationId = plan.kind === "save-artifact" ? plan.videoCallId : imageDisplay ? displayCallId : generateImageCallId
            const generatedKind = plan.kind === "save-artifact" ? (plan.videoCallId ? "video" : undefined)
              : (!plan.inputCopy && (generationId || facts.evidence.step === "generate-image") ? "image" : undefined)
            // An attachment copy Cursor never waits for (`answered`): its receipt,
            // like a generated image's, is written only once the host's save has
            // actually run, and only if the Run can still take it.
            if (displayCallId) session.displayToolCalls.delete(displayCallId)
            // The write reaches the host as the save tool: Cursor's later outcome adds no row.
            if (displayCallId) session.editToolCalls?.delete(displayCallId)
            earlyRows.claim(displayCallId)
            sessionManager.registerPending(
              parsed.id,
              session,
              parsed.resultField,
              saveTool,
              false,
              {
                ...parsed.resultMetadata,
                path: plan.target,
                binaryWriteBytes: undefined,
                imageId,
                imageHash: plan.hash,
                imageByteLength: binaryWrite.data.length,
                // The path the model was given, for a note when the save landed elsewhere.
                requestedPath: binaryWrite.path,
                ...(generatedKind ? { generatedKind } : {}),
                ...(generationId && generatedKind === "video" ? { generateVideoCallId: generationId } : {}),
                ...(generationId && generatedKind === "image" ? { generateImageCallId: generationId } : {}),
                ...(plan.inputCopy ? { inputImage: true } : {}),
              },
              plan.inputCopy,
            )
            const toolCallId = `cursor_${session.sessionId}_${parsed.id}`
            trace(
              `exec: binary write STAGED toolCallId=${toolCallId} ` +
                `requested=${JSON.stringify(binaryWrite.path)} target=${JSON.stringify(plan.target)} ` +
                `bytes=${binaryWrite.data.length} decision=${plan.decision.kind}` +
                (generationId ? ` callId=${generationId.replace(/\r?\n/g, "\\n")}` : ""),
            )
            emittedHostTools++
            closeOpenSpans()
            safeEnqueue({
              type: "tool-call",
              toolCallId,
              toolName: saveTool,
              input: JSON.stringify(plan.kind === "save-artifact" ? { artifact_id: imageId } : { image_id: imageId }),
            } as V3Part)
            if (finishStepOrContinue({ callId: displayCallId ?? (plan.kind === "save-artifact" ? plan.videoCallId : undefined) ?? toolCallId })) return
            continue
          }
          // Cursor has native capabilities (Task, filesystem, shell, etc.) in
          // addition to the MCP descriptors sent by this provider. The model
          // can request one even when the current OpenCode agent omitted its
          // corresponding host tool. Emitting that request makes OpenCode
          // manufacture an `invalid` tool result. Refuse it on the held-open
          // Cursor exec channel instead, using the request's exact typed result.
          const unavailable = access.refusal(parsed.toolName)
          if (unavailable) {
            if (!await rejectExec(parsed, unavailable, "unavailable tool")) return
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          if (
            (parsed.toolName === "plan_exit" && (session.sessionEditsDenied || session.sessionPermissionsUnavailable))
            || (parsed.toolName === CURSOR_PLAN_STAGE_TOOL && session.sessionPermissionsUnavailable)
          ) {
            const reason = session.sessionPermissionsUnavailable
              ? SESSION_PERMISSIONS_UNAVAILABLE_REASON
              : SESSION_EDITS_DENIED_SWITCH_REASON
            if (!await rejectExec(parsed, reason, "plan exit blocked")) return
            session.planReviewDeclined = true
            if (displayCallId) session.displayToolCalls.delete(displayCallId)
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          if (await recoverCorrelatedEditRead(parsed, displayCallId)) continue
          if (await guardUnsavedCopyRead(parsed) || await rejectMissingReadTarget(parsed)) {
            if (displayCallId) session.displayToolCalls.delete(displayCallId)
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          const currentTool = access.definitions.get(parsed.toolName)
          if (misplacedShellCommand(currentTool, parsed.args)) {
            const reason = `Tool '${parsed.toolName}' does not accept a shell command. `
              + "No command was executed. Call the advertised `bash` or `shell` tool with `command`, "
              + "or use this tool's own input schema; do not retry the misplaced command."
            if (!await rejectExec(parsed, reason, "misplaced shell command")) return
            if (displayCallId) session.displayToolCalls.delete(displayCallId)
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          const missingArguments = missingRequiredToolArguments(currentTool, parsed.args)
          if (missingArguments.length > 0) {
            const reason = `Tool '${parsed.toolName}' is missing required arguments: `
              + `${missingArguments.join(", ")}. Obtain its current input schema and supply those `
              + "arguments before retrying. Do not retry the same incomplete arguments or invent required values."
            if (!await rejectExec(parsed, reason, "missing required arguments")) return
            if (displayCallId) session.displayToolCalls.delete(displayCallId)
            disposeExecCall()
            if (closeIfParallelStepComplete()) return
            continue
          }
          const shellPolicy = shellPolicyFromMetadata(parsed.resultMetadata)
          // OpenCode 2.x soft-bg / spawn use native tool args; skip the supervisor.
          if (
            shellPolicy
            && !shellPolicy.nativeOpenCode2
            && (shellPolicy.backgroundSpawn || shellPolicy.timeoutBehavior === CURSOR_TIMEOUT_BACKGROUND)
          ) {
            manageBackgroundShell(parsed, shellPolicy, session.requestContext, session.openCodeSessionId, session.cacheDir)
          }
          if (displayCallId) {
            session.displayToolCalls.delete(displayCallId)
            trace(`exec: claimed display callId=${displayCallId}`)
          }
          const boundEarly = earlyRows.claim(displayCallId)
          let earlyToolCallId: string | undefined
          if (boundEarly) {
            const predicted = hostToolForCursorEdit(
              boundEarly.path,
              fileToolNames(),
              workspaceRootFromRequestContext(session.requestContext),
            )
            if (parsed.toolName === boundEarly.toolName && predicted === boundEarly.toolName) {
              sessionManager.bindToolCall(boundEarly.toolCallId, session.sessionId, parsed.id)
              earlyToolCallId = boundEarly.toolCallId
            }
          }
          const built = buildToolCallPart(parsed, session.sessionId)
          const tc = earlyToolCallId ? { ...built, toolCallId: earlyToolCallId } : built
          if (isWatchVideoTool(tc.toolName, currentTool?.description)) offerConversationVideo(session, tc.toolCallId)
          if (
            parsed.resultField === "shell_stream"
            || parsed.resultField === "shell_result"
            || parsed.resultField === "background_shell_spawn_result"
            || shellPolicy !== undefined
          ) {
            const root = runtimeRootFromContext(session.requestContext)
            const terminalsFolder = root ? path.join(root, "terminals") : undefined
            const shellMeta = shellPolicy?.nativeOpenCode2 || shellPolicy?.mcpShell
              ? {
                  ...parsed.resultMetadata,
                  working_directory: path.resolve(workspaceRootFromRequestContext(session.requestContext), shellPolicy.workingDirectory || "."),
                  ...(terminalsFolder ? { terminals_folder: terminalsFolder } : {}),
                  ...(session.openCodeSessionId ? { session_key: session.openCodeSessionId } : {}),
                }
              : parsed.resultMetadata && session.openCodeSessionId
                ? { ...parsed.resultMetadata, session_key: session.openCodeSessionId }
                : parsed.resultMetadata
            registerCursorShellCall(tc.toolCallId, shellMeta)
            if (shellMeta) parsed.resultMetadata = shellMeta
          }
          // Keep the stream open; the result arrives on the next doStream call.
          sessionManager.registerPending(
            parsed.id,
            session,
            parsed.resultField,
            parsed.toolName,
            false,
            parsed.resultMetadata,
            false,
            earlyToolCallId,
          )
          // A direct host `todowrite` is a replace-all snapshot: it is the new
          // truth for later Cursor merge patches, which otherwise apply onto a
          // stale (or empty) mirrored list.
          if (parsed.toolName === "todowrite") {
            const snapshot = snapshotMirroredTodos(parsed.args.todos)
            if (snapshot !== undefined) {
              storeMirroredTodos(session, snapshot)
              trace(`exec: mirrored todowrite snapshot items=${snapshot.length}`)
            }
          }
          // tc.input is already a JSON string (LanguageModelV3ToolCall.input).
          trace(`exec: EMITTED tool-call toolCallId=${tc.toolCallId} toolName=${tc.toolName} inputLen=${tc.input.length}`)
          trace(`recovery: host-call-emitted hostSessionId=${session.openCodeSessionId} sessionId=${session.sessionId} toolCallId=${tc.toolCallId}`)
          // Kept until now so an edit whose write the provider refused still shows Cursor's failure.
          if (parsed.resultField === "write_result" && displayCallId) session.editToolCalls?.delete(displayCallId)
          if (!(session.parallelStep && shouldHoldParallelStep(session.parallelStep))) settleOpenEarlyRows(true)
          emittedHostTools++
          // Close open text/reasoning spans before tool-call (required by AI SDK V3).
          closeOpenSpans()
          if (earlyToolCallId) {
            replaySafety.markBarrier("visible-tool-row")
            safeEnqueue({ type: "tool-input-start", id: earlyToolCallId, toolName: tc.toolName })
            safeEnqueue({ type: "tool-input-end", id: earlyToolCallId })
          }
          safeEnqueue({
            type: "tool-call",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input,
          } as V3Part)
          if (finishStepOrContinue({ callId: displayCallId ?? tc.toolCallId })) return
          continue
        }
        // Known Cursor-native exec variants with no safe OpenCode bridge are
        // soft-denied with a populated typed result or throw, so the turn
        // continues with remaining tools. Unknown fields still hard-fail.
        const variantField = execVariant
        const variant = variantField !== undefined
          ? cursorExecVariantByRequestField(variantField)
          : undefined
        if (variant?.handling === "unsupported") {
          const advertised = advertisedToolNames.length > 0 ? advertisedToolNames.join(", ") : "none"
          const rawReason =
            `Cursor-native '${variant.requestName}' is not available on this host. Continue with listed tools: ${advertised}; do not retry '${variant.requestName}'.`
          const grounded = appendWorkspaceRootGrounding(
            rawReason,
            workspaceRootFromRequestContext(session.requestContext),
          )
          // Allowlist/status denies have no string channel; buildUnsupportedExecDeny
          // ignores `reason` for those shapes and still selects the typed oneof.
          const frames = buildUnsupportedExecDeny({ execId: esmId, variant, reason: grounded })
          try {
            for (const frame of frames) {
              await writeWithBackpressure(session.stream, frame, `unsupported deny ${variant.requestName} id=${esmId}`)
            }
          } catch (error) {
            rethrowTransportWriteFailure(error)
            failRunProtocol("Cursor unsupported exec deny reply failed", RUN_REPLY_FAILED)
          }
          // A request about a call already sent (force-background) is refused with a bare status:
          // nothing ran and the model was told nothing, so a history rebuild needs no result for it.
          if (isExecRequestWithoutNewCall(variantField)) replaySafety.recordProviderAnswer(esmId, "force-background")
          trace(`exec: SOFT-DENIED ${variant.requestName} id=${esmId}`)
          disposeExecCall()
          if (closeIfParallelStepComplete()) return
          continue
        }
        // Never guess a response type for an unknown exec variant. Request and
        // result field numbers are not universally identical; a structurally
        // wrong reply recreates the heartbeat-only deadlock. Fail promptly so
        // schema drift is actionable.
        const variantDescription = describeCursorExecVariant(variantField)
        const hex = bytesHex(payload.subarray(0, 48))
        trace(
          `exec UNMAPPED: id=${esmId} variant=${variantDescription} keys=[${Object.keys(esm).join(",")}] hex=${hex}`,
        )
        failRunProtocol(
          `Unsupported Cursor exec variant ${variantDescription} (id=${esmId})`,
          RUN_REQUEST_UNSUPPORTED,
        )
      }
    } else if (interactionQuery) {
      const action = await dispatchInteraction(session, interactionQuery, payload, access, {
        signal: abortSignal, ending: isPlanTurnEnding, persist: persistPlanOperations,
        barrier() {
          replaySafety.markBarrier("stateful-interaction")
          invalidateResumeCheckpoint(session)
        },
        review: text => display.plan(text),
        unsupported: () => failRunProtocol("Cursor interaction request could not be handled", RUN_REQUEST_UNSUPPORTED),
        replyFailed(error) {
          rethrowTransportWriteFailure(error)
          return failRunProtocol("Cursor interaction reply failed", RUN_REPLY_FAILED)
        },
      })
      if (session.hostInterrupted) stopForHostInterrupt()
      if (action.kind === "stop" || abortSignal?.aborted || session.closed) return
      if (action.kind === "host") {
        if (action.review) display.plan(action.review)
        emittedHostTools++
        closeOpenSpans()
        if (!action.humanGated) replaySafety.markBarrier("stateful-interaction")
        safeEnqueue({ type: "tool-call", toolCallId: action.toolCallId, toolName: action.toolName, input: action.input })
        if (finishStepOrContinue(action)) return
        continue
      }
      if (action.kind === "resolved") {
        disposeParallelCall(action.callId)
        if (closeIfParallelStepComplete()) return
      }
    } else if (execControl) {
      if (!malformed && abortId !== undefined) {
        // The wire shape alone cannot prove this was a completed call. A
        // withdrawal before its result, or for another Run, stays a barrier.
        if (!session.pending.has(abortId)) replaySafety.markBarrier("unmatched-tool-abort")
        applyExecControl(session, execControl, "pump")
      }
    } else if (kv) {
      // KV blob channel: ack set_blob / answer get_blob, then keep pumping.
      // Not replying hangs the turn — see protocol/kv.ts.
      traceVerbose(
        `kv frame raw: gunzippedLen=${payload.length} id=${kv.id ?? "?"} ` +
          `get=${!!kv.get_blob_args} set=${!!kv.set_blob_args} ` +
          `getBlobIdLen=${(kv.get_blob_args as any)?.blob_id?.length ?? "-"} ` +
          `setBlobIdLen=${(kv.set_blob_args as any)?.blob_id?.length ?? "-"} ` +
          `setDataLen=${(kv.set_blob_args as any)?.blob_data?.length ?? "-"}`,
      )
      const handled = handleKvServerMessage(kv, session)
      // Content-as-id reads are answered by echoing the id back (`echoed`); only a
      // hash we cannot serve means the checkpoint references state we lost.
      const missed = handled?.kind === "get" && !handled.found && !handled.echoed
      if (missed) blobMiss = true
      if (handled) {
        try {
          await writeWithBackpressure(
            session.stream,
            handled.reply,
            `KV ${handled.kind}_blob reply id=${handled.id}`,
          )
          ;(missed ? trace : traceVerbose)(
            `kv replied: kind=${handled.kind} id=${handled.id} blobId=${handled.blobIdHex.slice(0, 16)}… ` +
              `found=${handled.found} echoed=${!!handled.echoed} ` +
              `replyBytes=${handled.reply.length} replyBlobBytes=${handled.replyBlobBytes} ` +
              `sessionBlobs=${session.blobs.size} convBlobs=${conversationBlobCount(session.conversationId)}`,
          )
        } catch (error) {
          rethrowTransportWriteFailure(error)
          failRunProtocol("Cursor KV reply failed", RUN_REPLY_FAILED)
        }
      } else {
        failRunProtocol("Cursor KV request could not be handled", RUN_REQUEST_UNSUPPORTED)
      }
    }
    } catch (e) {
      if (e instanceof CursorProviderError) {
        const failure = finalizeFailure(e)
        settleOpenEarlyRows()
        if (finishInterruptedTools("remote-error", failure)) return
        throw failure
      }
      if (requiredChannel) {
        failRunProtocol(`Cursor ${requiredChannel} request could not be handled`, RUN_REQUEST_UNSUPPORTED)
      }
      // Any per-frame dispatch throw (e.g. protobufjs length overrun in
      // exec/args decode) must not abort the whole turn — log and skip.
      trace(`frame dispatch FAILED (skipping): topField=${topField}`)
    }
    const announced = iu?.partial_tool_call ? cursorEditAnnouncement(iu.partial_tool_call) : undefined
    if (
      announced
      && !earlyRows.seen(announced.callId)
      && shouldOpenEarlyRow({
        allowTools: session.allowTools && !isPlanTurnEnding(),
        hostInterrupted: !!session.hostInterrupted,
        holdingParallelStep: !!session.parallelStep && shouldHoldParallelStep(session.parallelStep),
        emittedHostTools,
        owedPending: owedPendingCount(),
      })
    ) {
      const workspaceRoot = workspaceRootFromRequestContext(session.requestContext)
      // An edit whose private read goes to the host gets that read as its first
      // exec, which would close the row as a failed edit.
      const toolName = cursorEditReadReachesHost(path.resolve(workspaceRoot, announced.path), workspaceRoot)
        ? undefined
        : hostToolForCursorEdit(announced.path, fileToolNames(), workspaceRoot)
      if (!toolName) earlyRows.skip(announced.callId)
      else {
        const row: EarlyToolRow = {
          cursorCallId: announced.callId,
          toolCallId: earlyRowToolCallId(session.sessionId, announced.callId),
          toolName,
          path: announced.path,
        }
        earlyRows.openRow(row)
      }
    }
    // heartbeat / step / tool-input deltas stay display-only. An edit
    // partial with a path may have opened a row above; the exec channel
    // still decides the call. Checkpoints and interaction queries are
    // handled above.
  }
  } finally {
    abortSignal?.removeEventListener("abort", stopDisplay)
    closeOpenSpans()
  }
}

/** Held exec frames dispatched again on release (`src/step-order.ts`). */
const redispatchedFrames = new WeakSet<Frame>()

/** Normalize protobufjs bytes / Buffer / number[] into a Uint8Array. */
function normalizeCheckpointBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw)
  if (Array.isArray(raw)) return Uint8Array.from(raw)
  if (raw && typeof raw === "object" && "type" in (raw as object) && "data" in (raw as object)) {
    // protobufjs sometimes yields { type: "Buffer", data: number[] }
    const data = (raw as { data: unknown }).data
    if (Array.isArray(data)) return Uint8Array.from(data)
  }
  return undefined
}

// ── Prompt extraction ──

type ToolResultContent = {
  toolCallId: string
  toolName: string
  output: string
  error?: string
  refusal?: ToolRefusal
  interrupted?: boolean
  /** Host media parts of this result (own content, or the trailing media message). */
  media?: unknown[]
  /** `media` decoded for the exec result, with content hashes in the same order. */
  images?: CursorImageInput[]
  imageHashes?: string[]
  /** Exactly one permission-checked native read; never an MCP image or text result. */
  pdfData?: Uint8Array
  /** Raw host note bodies that trailed the step (attached after typed result build). */
  notes?: string[]
  /** Notices about this result its typed shape cannot carry (hook context on this result). */
  notices?: string[]
}

type ExtractedToolResult = ToolResultContent & { sessionId: string; execId: number }

function correlateToolResults(results: ToolResultContent[]): ExtractedToolResult[] {
  return results.flatMap(result => {
    const parsed = parseExecIdFromToolCallId(result.toolCallId)
      ?? sessionManager.toolCallExec(result.toolCallId)
      ?? parseEarlyRowToolCallId(result.toolCallId)
    return parsed ? [{ ...result, ...parsed }] : []
  })
}

function extractToolResultContent(prompt: LanguageModelV3CallOptions["prompt"]): ToolResultContent[] {
  const out: ToolResultContent[] = []
  for (const msg of prompt) {
    if (msg.role !== "tool" || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      const p = part as unknown as Record<string, unknown>
      if (p.type !== "tool-result") continue
      const toolCallId = (p.toolCallId as string) ?? ""
      const failure = toolResultFailure(p.providerOptions, toolCallId)
      const normalized = toolResultOutputToText(withoutHostShellExitNotice(toolCallId, p.output), p.toolName)
      const text = failure?.text ?? normalized.text
      const isError = failure !== undefined || normalized.isError
      const media = isError ? [] : toolResultOutputMedia(p.output)
      const toolName = (p.toolName as string) ?? "mcp"
      const instruction = toolName === "read" && !isError ? extractOpenCodeReadInstruction(text) : undefined
      out.push({
        toolCallId,
        toolName,
        output: text,
        error: isError ? text || "OpenCode tool execution failed" : undefined,
        ...(failure?.refusal ? { refusal: failure.refusal } : {}),
        ...(failure?.type === "aborted" ? { interrupted: true } : {}),
        ...(media.length > 0 ? { media } : {}),
        ...(instruction ? { notes: [instruction] } : {}),
      })
    }
  }
  return out
}

function extractToolResults(prompt: LanguageModelV3CallOptions["prompt"]): ExtractedToolResult[] {
  return correlateToolResults(extractToolResultContent(prompt))
}

export function extractTrailingToolResults(
  prompt: LanguageModelV3CallOptions["prompt"],
): ExtractedToolResult[] {
  const { end, notes, media } = liveTail(prompt)
  let i = end - 1
  while (i >= 0 && prompt[i].role === "tool") i--
  // Continuations end with tool messages. Anything else (user/assistant)
  // means this is a fresh model call that merely carries tools in history.
  if (i === end - 1) return []
  const contents = extractToolResultContent(prompt.slice(i + 1, end))
  // Detached media includes host-owned calls too; filter correlation only
  // after attribution so their attachments cannot migrate to our execs.
  if (media.length > 0) attributeTrailingMedia(contents, media)
  const results = correlateToolResults(contents)
  // Read instructions occurred with their results, before the step's trailing
  // updates. Keep that order when the delivery injects their combined text.
  const last = results.at(-1)
  if (last && notes.length > 0) {
    results[results.length - 1] = { ...last, notes: [...(last.notes ?? []), ...notes] }
  }
  return results
}

// OpenCode 2 replaces a tool result that was only media with this text, and
// its read tool answers an image or PDF with one of the others plus one file.
// Since OpenCode 2.6 the read output also names the file and its MIME type:
// `PDF read successfully: <path> [application/pdf]`.
const TOOL_MEDIA_PLACEHOLDER = "Media attached in the following user message."
const READ_MEDIA_OUTPUT = /^(Image|PDF|Video) read successfully(?:: [^\r\n]*)?$/

/** Which media a host `read` result announces, from its output text. */
export function readMediaKind(output: string): "image" | "pdf" | "video" | undefined {
  const kind = READ_MEDIA_OUTPUT.exec(output)?.[1]
  return kind === "Image" ? "image" : kind === "PDF" ? "pdf" : kind === "Video" ? "video" : undefined
}

const isMediaReadOutput = (output: string) => {
  const kind = readMediaKind(output)
  return kind === "image" || kind === "pdf"
}

/**
 * Detached media loses tool ids. Only attribute slices whose boundaries are
 * uniquely determined by OpenCode's read/placeholder markers and result order.
 * Opaque tools may return any number of images; text alone proves no ownership.
 */
function attributeTrailingMedia(results: ToolResultContent[], media: unknown[]): void {
  if (results.length === 0) return
  if (results.length === 1) {
    if (results[0]!.error !== undefined) return
    if (results[0]!.toolName === "read" && !isMediaReadOutput(results[0]!.output)) return
    results[0]!.media = [...(results[0]!.media ?? []), ...media]
    return
  }
  const bounds = results.map(result => {
    if (result.error !== undefined) return { min: 0, max: 0 }
    if (result.toolName === "read") {
      const count = isMediaReadOutput(result.output) ? 1 : 0
      return { min: count, max: count }
    }
    if (result.output === TOOL_MEDIA_PLACEHOLDER) return { min: 1, max: media.length }
    // These canonical tools have text output only. Opaque MCP tools remain
    // unconstrained, even if another tool also returned descriptive text.
    if (["glob", "grep", "ls", "edit", "write", "todowrite", "todoread"].includes(result.toolName) || isHostPatchTool(result.toolName)) {
      return { min: 0, max: 0 }
    }
    return { min: 0, max: media.length }
  })
  const sumMin = bounds.reduce((sum, bound) => sum + bound.min, 0)
  const sumMax = bounds.reduce((sum, bound) => sum + bound.max, 0)
  if (sumMin > media.length || sumMax < media.length) {
    trace("continuation: detached media does not match result markers; retaining history fallback")
    return
  }
  let prefixMin = 0
  let prefixMax = 0
  results.forEach((result, index) => {
    const bound = bounds[index]!
    const suffixMin = sumMin - prefixMin - bound.min
    const suffixMax = sumMax - prefixMax - bound.max
    const startMin = Math.max(prefixMin, media.length - suffixMax - bound.max)
    const startMax = Math.min(prefixMax, media.length - suffixMin - bound.min)
    const endMin = Math.max(prefixMin + bound.min, media.length - suffixMax)
    const endMax = Math.min(prefixMax + bound.max, media.length - suffixMin)
    if (startMin === startMax && endMin === endMax && endMin > startMin) {
      result.media = [...(result.media ?? []), ...media.slice(startMin, endMin)]
    } else if (bound.max > 0 && (startMin !== startMax || endMin !== endMax)) {
      result.output += "\n\n[Detached tool media has ambiguous ownership; images remain available in history.]"
      trace(`continuation: ambiguous detached media owner tool=${result.toolName}`)
    }
    prefixMin += bound.min
    prefixMax += bound.max
  })
}

/** Decode media only for its pending owner, under one continuation-wide budget. */
export async function decodeTrailingToolImages(
  session: CursorSession,
  results: ExtractedToolResult[],
  signal?: AbortSignal,
  maxBytes = MAX_CURSOR_IMAGE_INPUT_BYTES,
): Promise<ExtractedToolResult[]> {
  const decoded: ExtractedToolResult[] = []
  let remaining = Math.min(MAX_CURSOR_IMAGE_INPUT_BYTES, Math.max(0, maxBytes))
  for (const result of results) {
    signal?.throwIfAborted()
    const pending = result.sessionId === session.sessionId ? session.pending.get(result.execId) : undefined
    if (result.error || result.refusal || result.interrupted || !pending || pending.bridged || pending.aborted
      || (pending.resultField !== "read_result" && pending.resultField !== "mcp_result")) {
      decoded.push(result)
      continue
    }
    if (session.nativeMedia && pending.resultField === "read_result" && pending.toolName === "read"
      && readMediaKind(result.output) === "video") {
      decoded.push({ ...result, error: "A host file read cannot deliver inline video. Use cursor_watch_video if it is available, or attach the original file on a model configured for video input." })
      continue
    }
    const pdfEnabled = session.nativeMedia?.pdf
    const containsPdf = result.media?.some(isPdfPart) || (pending.toolName === "read" && readMediaKind(result.output) === "pdf")
    const requested = pending.resultMetadata?.path
    const upload = pdfEnabled && typeof requested === "string" && path.isAbsolute(requested)
      ? session.nativeMedia?.uploads.get(uploadKey(requested)) : undefined
    const pages = session.nativeMedia?.pdfPages && pending.resultField === "mcp_result" && pending.toolName === "read"
    if (pdfEnabled && (pending.resultField === "read_result" || pages) && (containsPdf || upload)) {
      let pdfData: Uint8Array
      try {
        if (pending.toolName !== "read" || result.toolName !== "read" || result.media?.length !== 1
          || readMediaKind(result.output) === "image") throw new Error("Unattributed PDF read")
        // The reader's source can be a document already submitted on this
        // Run. Only the rendered pages consume the tool-image budget.
        const documents = pages ? session.nativeMedia?.documents : undefined
        pdfData = readPdfPart(result.media[0], documents?.length ? MAX_RUN_BYTES : remaining)
        if (pdfData.byteLength > remaining) {
          const hash = imageContentHash(pdfData)
          if (pdfData.byteLength <= HOST_INLINE_BYTES || !documents?.some(d => d.hash === hash))
            throw new Error("PDF does not belong to this request")
        }
        if (upload && (!upload.saved || upload.hash !== imageContentHash(pdfData))) {
          throw new Error("Unconfirmed upload")
        }
      } catch {
        decoded.push({ ...result, error: "The PDF read was unconfirmed, ambiguous, invalid or over the attachment budget." })
        continue
      }
      if (!pages) {
        remaining -= pdfData.byteLength
        decoded.push({ ...result, pdfData, ...(session.nativeMedia?.pdfPages ? { notices: [PDF_READ_GUIDANCE] } : {}) })
        continue
      }
      try {
        const { images, imageHashes, bytes, output } = await readPdfPages(pdfData, {
          pages: pending.resultMetadata?.pdfPages, format: pending.resultMetadata?.pdfFormat,
        }, remaining, signal)
        signal?.throwIfAborted()
        if (session.closed || pending.aborted || session.pending.get(result.execId) !== pending) {
          decoded.push({ ...result, error: "The PDF read was withdrawn." })
          continue
        }
        remaining -= bytes
        decoded.push({ ...result, output, images, imageHashes })
      } catch (error) {
        signal?.throwIfAborted()
        decoded.push({ ...result, error: error instanceof Error ? error.message : "PDF read failed" })
      }
      continue
    }
    if (!result.media?.length && !containsPdf) {
      decoded.push(result)
      continue
    }
    const { images, hashes, omittedCount } = await extractCursorToolResultImages(result.media ?? [], {
      signal, maxBytes: remaining, maxImages: pending.resultField === "read_result" ? 1 : undefined,
    })
    remaining -= images.reduce((total, image) => total + image.data.length, 0)
    const notice = [containsPdf ? "[PDF bytes unavailable on this tool channel.]" : "",
      omittedCount > 0 ? `[${omittedCount} tool-result image(s) omitted: decoding failed or the attachment budget was exceeded.]` : "",
    ].filter(Boolean).join("\n") || undefined
    // A read that kept an image is encoded from its bytes, so output text would
    // be dropped; its notice rides on that result as hook context instead.
    const noticeAsContext = notice !== undefined && pending.resultField === "read_result" && images.length > 0
    decoded.push({
      ...result, images, imageHashes: hashes,
      ...(notice && !noticeAsContext ? {
        output: `${result.output}\n\n${notice}`,
        ...(pending.resultField === "read_result" ? { error: notice } : {}),
      } : {}),
      ...(noticeAsContext ? { notices: [...(result.notices ?? []), notice] } : {}),
    })
  }
  return decoded
}

/** Debug summary of the last prompt messages: roles, part kinds, short text previews. */
export function describePromptTail(prompt: LanguageModelV3CallOptions["prompt"], count = 4): string {
  const preview = (text: string) => JSON.stringify(text.length > 60 ? `${text.slice(0, 60)}…` : text)
  return prompt.slice(Math.max(0, prompt.length - count)).map((m) => {
    if (!Array.isArray(m.content)) return `${m.role}:scalar${typeof m.content === "string" ? `(${preview(m.content)})` : ""}`
    const kinds = m.content.map((p) => {
      const part = p as unknown as Record<string, unknown>
      if (part.type === "tool-result") {
        const out = part.output as Record<string, unknown> | undefined
        const value = out?.value
        const nonText = Array.isArray(value)
          ? value.filter((item) => item && typeof item === "object" && (item as { type?: string }).type !== "text").length
          : 0
        return `tool-result(${part.toolName},${typeof out?.type === "string" ? out.type : "?"},mediaish=${nonText})`
      }
      if (part.type === "text" && typeof part.text === "string") return `text(${preview(part.text)})`
      return String(part.type ?? "?")
    })
    const options = (m as { providerOptions?: Record<string, unknown> }).providerOptions
    const marks = options ? `{${Object.entries(options).map(([k, v]) => `${k}:${JSON.stringify(v).slice(0, 80)}`).join(";")}}` : ""
    return `${m.role}${marks}:[${kinds.join(",")}]`
  }).join(" | ")
}

/** Detect a host-owned canonical plan review, excluding Cursor exec replies. */
export function hasApprovedUncorrelatedPlanStageResult(
  prompt: LanguageModelV3CallOptions["prompt"],
): boolean {
  const { end } = liveTail(prompt)
  if (end === 0 || prompt[end - 1].role !== "tool") return false
  for (let i = end - 1; i >= 0 && prompt[i].role === "tool"; i--) {
    const message = prompt[i]
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.toolName !== CURSOR_PLAN_STAGE_TOOL) continue
      if (parseExecIdFromToolCallId(part.toolCallId)) continue
      const result = toolResultOutputToText(part.output)
      return !result.isError && !toolResultFailure(part.providerOptions, part.toolCallId)
    }
  }
  return false
}

/**
 * Keep the workspace root on a checkpointed turn's live user message too, and
 * require absolute `path` arguments when that is the host's file-tool dialect.
 */
export function groundCheckpointTurnText(
  userText: string,
  checkpoint: boolean,
  workspaceRoot: string,
  tools: readonly { name?: string; inputSchema?: unknown }[],
): string {
  if (!checkpoint) return userText
  return appendCheckpointUserGrounding(userText, workspaceRoot, {
    requireAbsolutePathArg: hostToolDialectFromTools(tools).filePathKey === "path",
  })
}

function checkpointObservation(session: CursorSession, frame: Frame) {
  const arrived = frameArrival(frame)
  const mediaAfter = session.occupancyMediaAfterFrame
  return {
    // A pump can resume on a queued duplicate received before host results.
    // Only an inbound step-start or a different Run advances the observation.
    boundary: `${session.runId ?? session.sessionId}:${session.cacheDiagnostics?.stepStarts ?? 0}`,
    model: session.cacheDiagnostics?.modelId,
    // Like a resume checkpoint, only a later, acknowledged checkpoint holds the media.
    bypass: mediaAfter !== undefined && (arrived === undefined || arrived > mediaAfter)
      && !session.unacknowledgedHostResults?.length,
  }
}

/** The seed budget of a route with a measured silent cutoff, or undefined (no check, like Cursor CLI). */
export function measuredContextBudget(cursorModelId: string): number | undefined {
  return Object.hasOwn(CURSOR_EFFECTIVE_CONTEXT, cursorModelId)
    ? Math.floor(CURSOR_EFFECTIVE_CONTEXT[cursorModelId]! * MEASURED_CONTEXT_SHARE)
    : undefined
}

function seedTokens(history: readonly SeedHistoryMessage[], extraChars: number): number {
  return estimateTokens(history.reduce((sum, message) => sum + message.content.length, 0) + extraChars)
}

/**
 * Cursor CLI sends history without a size check and Cursor's harness
 * summarizes what does not fit. A route measured to drop older input silently
 * instead (`src/effective-context-data.ts`) would lose the oldest turns
 * without notice, so a seed over its budget fails before opening a Run with
 * the error hosts classify as context overflow (HTTP 413 + "prompt is too
 * long"), and the host compacts. Other models are not checked.
 */
export function assertMeasuredContextFits(input: {
  cursorModelId: string
  history: readonly SeedHistoryMessage[]
  systemPrompt: string | undefined
  userText: string
}): void {
  const budget = measuredContextBudget(input.cursorModelId)
  if (budget === undefined) return
  const tokens = seedTokens(input.history, (input.systemPrompt?.length ?? 0) + input.userText.length)
  if (tokens <= budget) return
  trace(`seed over measured context: model=${input.cursorModelId} estimatedTokens=${tokens} budget=${budget} ` +
    "→ requesting host compaction")
  const message = `prompt is too long: rebuilding this session on ${input.cursorModelId} needs ~${tokens} tokens, ` +
    `over the ${budget} its route reliably keeps`
  throw new APICallError({
    message,
    responseBody: JSON.stringify({ error: { message } }),
    url: "cursor://agent.v1.AgentService/Run",
    requestBodyValues: {},
    statusCode: 413,
    isRetryable: false,
  })
}

/**
 * The history-import turn of a compaction cannot refuse on size: compaction is
 * what has to shrink. On a route with a measured cutoff it keeps the newest
 * messages that fit and says, like Cursor's summarizer, how many it left out,
 * so the loss is explicit instead of silent.
 */
export function trimHistoryToMeasuredContext(
  cursorModelId: string,
  history: readonly SeedHistoryMessage[],
  extraChars: number,
): SeedHistoryMessage[] {
  const budget = measuredContextBudget(cursorModelId)
  if (budget === undefined || history.length === 0 || seedTokens(history, extraChars) <= budget) return [...history]
  const kept: SeedHistoryMessage[] = []
  let chars = extraChars
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!
    if (estimateTokens(chars + message.content.length) > budget) break
    kept.unshift(message)
    chars += message.content.length
  }
  const omitted = history.length - kept.length
  trace(`history import trimmed to measured context: model=${cursorModelId} omitted=${omitted} kept=${kept.length}`)
  return [
    { role: "user", content: `[${omitted} earlier message(s) omitted: over ${cursorModelId}'s measured context]` },
    ...kept,
  ]
}

/** OpenCode session id header, if present. */
export function opencodeSessionKey(callOptions: LanguageModelV3CallOptions): string | undefined {
  const h = callOptions.headers ?? {}
  // OpenCode 2.x sends x-session-id / x-session-affinity / x-opencode-session
  // as the parent (or fork source) session so subagents share prompt-cache
  // affinity. Only x-opencode-session-id names the requesting session; keying
  // on the others makes a subagent take over its parent's Cursor conversation.
  const raw =
    h["x-opencode-session-id"] ??
    h["x-session-id"] ??
    h["X-Session-Id"] ??
    h["x-session-affinity"] ??
    h["x-opencode-session"]
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim()
  return undefined
}

/**
 * Map OpenCode's session id header to the active Cursor conversation_id.
 * Compaction resets remint via bindConversationId; otherwise the binding is
 * sticky for the OpenCode session. Falls back to a random UUID with no header.
 */
export function resolveConversationId(callOptions: LanguageModelV3CallOptions): string {
  return bindConversationId(opencodeSessionKey(callOptions)).conversationId
}

export { sessionIdToUuid } from "./protocol/conversation-bind.js"

/**
 * The classic plugin marks OpenCode's agent="compaction" through chat.params.
 * OpenCode 2.0 removed that hook, so its plugin writes the same request-local
 * option from session hooks. The session marker is a fallback only when a
 * host does not preserve mutable options; explicit false prevents concurrent
 * title/generate calls from inheriting a compaction marker.
 * Do not infer this from tools/toolChoice: standalone no-tool calls are valid.
 */
function isCompactionCall(callOptions: LanguageModelV3CallOptions, sessionKey: string | undefined): boolean {
  const providerOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  const compactionOption = providerOptions?.[CURSOR_COMPACTION_OPTION]
  return compactionOption === true || (
    compactionOption === undefined && !!sessionKey && isCompactionSession(sessionKey)
  )
}

/**
 * OpenCode 2's `SessionGenerate.generate` (`packages/core/src/session/generate.ts`):
 * one-shot text from the session context that must not change session history
 * or run tools (warming pings and `/btw`).
 */
function isSessionGenerateCall(callOptions: LanguageModelV3CallOptions): boolean {
  const providerOptions = callOptions.providerOptions?.cursor as Record<string, unknown> | undefined
  return providerOptions?.[CURSOR_SESSION_GENERATE_OPTION] === true
}

/**
 * The sticky conversation and checkpoint a `session.generate` Run can resume
 * read-only, or `undefined` when it must run isolated from seeded host history
 * (held Run open, foreign history, incomplete checkpoint, or host tool results
 * the checkpoint lacks).
 */
function resolveWarmGenerateCandidate(input: {
  sessionKey: string | undefined
  cacheDir: string
  prompt: LanguageModelV3CallOptions["prompt"]
  historyRewrite: boolean
  videoSupported: boolean
}): { conversationId: string; checkpoint: Uint8Array } | undefined {
  const { sessionKey, cacheDir, prompt } = input
  if (!sessionKey || input.historyRewrite) return undefined
  if (
    sessionManager.findOpenByOpenCodeSessionId(sessionKey)
    || sessionManager.openSessionsStoppedWith(sessionKey).length > 0
    || sessionManager.hasOpenRunElsewhere(sessionKey)
    || postCompactionRebaseBySession.has(sessionKey)
    || pendingHostHistoryRewrite(cacheDir, sessionKey) !== undefined
    || needsHostHistory(sessionKey, undefined)
    || hasLostRequest(sessionKey)
  ) {
    return undefined
  }
  const conversationId = boundConversationId(sessionKey) ?? sessionIdToUuid(sessionKey)
  const checkpoint = getCheckpoint(conversationId)
  if (!checkpoint?.length) return undefined
  // A model without video must not resume a checkpoint that carries an inline video.
  if (!input.videoSupported && inspectConversationBlobGraph(conversationId, checkpoint).inlineVideo) return undefined
  const step = getTurnProvenance(sessionKey)
  if (
    step?.conversationId === conversationId
    && (step.checkpointIncomplete || step.unsavedResults || (step.toolCallIds.length > 0 && !step.imported))
  ) {
    return undefined
  }
  if (detectForeignHistory({ sessionKey, conversationId, prompt })) return undefined
  return { conversationId, checkpoint }
}

export function resolveTurnConversationReset(input: {
  sessionKey?: string
  /** The provider's history-import turn always starts a fresh conversation. */
  historyImport?: boolean
  historyRewrite?: boolean
  /** @deprecated Ignored — prompt identity never remints. Kept for call-site compat. */
  promptIdentity?: PromptIdentity
}): {
  reset: boolean
  reason?: "history-import" | "post-compaction-rebase" | "history-rewrite"
} {
  const { sessionKey } = input
  if (input.historyImport) {
    if (sessionKey) postCompactionRebaseBySession.delete(sessionKey)
    return { reset: true, reason: "history-import" }
  }
  if (input.historyRewrite) {
    if (sessionKey) postCompactionRebaseBySession.delete(sessionKey)
    return { reset: true, reason: "history-rewrite" }
  }

  // Diagnostics only: accept promptIdentity for remember without reminting.
  const legacyPromptIdentity = (input as { promptIdentity?: PromptIdentity }).promptIdentity
  if (sessionKey && legacyPromptIdentity) {
    const previous = promptIdentityBySession.get(sessionKey)
    rememberPromptIdentity(sessionKey, {
      ...previous,
      ...normalizePromptIdentity(legacyPromptIdentity),
    })
  }
  if (sessionKey && postCompactionRebaseBySession.delete(sessionKey)) {
    return { reset: true, reason: "post-compaction-rebase" }
  }
  return { reset: false }
}

export function resetTurnStateForTests(): void {
  summarizeReadIdleMsForTests = undefined
  resetRetryBudgetsForTests()
  resetToolRequestsListedSeenForTests()
  resetToolCatalogsForTests()
  postCompactionRebaseBySession.clear()
  answeredSummaryBySession.clear()
  promptIdentityBySession.clear()
  mirroredTodosBySession.clear()
  resetHeldHistoryImagesForTests()
  resetLostRunCallsForTests()
  undeliveredHostNotesBySession.clear()
  checkpointHostNotesBySession.clear()
  steerAnsweringRuns.clear()
  resetHostSteersForTests()
  hostNoteInjectionsBySession.clear()
  hostInterrupts.clear()
  resetContextEpochsForTests()
  resetFrozenRequestContextsForTests()
  resetSessionEditsGuidanceForTests()
  resetShellCompletionsForTests()
  installShellCompletionReadyHandler()
}

/**
 * When managed background shells finish, enqueue their notes as host notes.
 * A held Run is injected on the next continuation; an idle session uses the
 * plugin's synthetic / promptAsync deliverer when one is installed.
 */
function installShellCompletionReadyHandler(): void {
  setShellCompletionReadyHandler((sessionKey) => {
    const notes = takeReadyShellCompletionNotes(sessionKey)
    if (notes.length === 0) return
    const held = sessionManager.findOpenByOpenCodeSessionId(sessionKey)
    if (held && !held.closed && !held.hostInterrupted && !endingTurns.has(held) && !held.stream.isClosed()) {
      void injectHostNotes(held, notes)
      return
    }
    // A shell the session's own command killed is no news worth a turn.
    if (notes.every((note) => isQuietClassicNote(sessionKey, note))) {
      appendUndeliveredHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
      return
    }
    void deliverIdleShellCompletions(sessionKey, notes).then((delivered) => {
      if (!delivered) appendUndeliveredHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
    }, (error) => {
      appendUndeliveredHostNotes(sessionKey, [{ notes, order: nextHostNoteOrder++ }])
      trace(`shell-completion: idle deliver failed sessionKey=${sessionKey}: ${error instanceof Error ? error.message : error}`)
    })
  })
}

installShellCompletionReadyHandler()

function foldStreamParts(parts: V3Part[]): LanguageModelV3GenerateResult {
  const content: LanguageModelV3GenerateResult["content"] = []
  let span: { type: "text" | "reasoning"; text: string } | undefined
  let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: undefined }
  let providerMetadata: LanguageModelV3GenerateResult["providerMetadata"]
  let usage: LanguageModelV3Usage = {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  }

  for (const part of parts) {
    if (part.type === "text-delta" || part.type === "reasoning-delta") {
      const type = part.type === "text-delta" ? "text" : "reasoning"
      if (span?.type !== type) {
        span = { type, text: "" }
        content.push(span)
      }
      span.text += part.delta
    } else if (part.type === "text-end" || part.type === "reasoning-end") {
      span = undefined
    } else if (part.type === "tool-call") {
      if (part.providerExecuted) continue
      content.push({
        type: "tool-call",
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: part.input,
      })
    } else if (part.type === "finish") {
      finishReason = part.finishReason
      usage = part.usage
      providerMetadata = part.providerMetadata
    }
  }

  return {
    content,
    finishReason,
    usage,
    warnings: [],
    ...(providerMetadata ? { providerMetadata } : {}),
  }
}
