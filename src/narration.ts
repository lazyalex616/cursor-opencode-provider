import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

type DisplayPart = Extract<LanguageModelV3StreamPart, { type: `text-${string}` | `reasoning-${string}` }>
type Span = { kind: "text"; id: string } | { kind: "reasoning"; id: string; pending: string }

/** Scoped to one recovery loop. Cursor can restart an answer at character zero
 * with different chunk boundaries. Only a complete match is safe to omit.
 * Keep short replies (easy to repeat intentionally) and bound retained text. */
export class ResumeText {
  private sent: string | undefined = ""
  private offset = -1

  resume(): void {
    this.offset = this.sent && this.sent.trim().length >= 32 ? 0 : -1
  }

  get comparing(): boolean { return this.offset >= 0 }
  get pending(): boolean { return this.offset > 0 }

  text(delta: string): string {
    if (this.sent === undefined) return delta
    if (this.comparing) {
      const count = Math.min(delta.length, this.sent.length - this.offset)
      if (!this.sent.startsWith(delta.slice(0, count), this.offset)) {
        delta = this.sent.slice(0, this.offset) + delta
      } else {
        this.offset += count
        if (this.offset < this.sent.length) return ""
        delta = delta.slice(count)
      }
      this.offset = -1
    }
    this.sent = this.sent.length + delta.length <= 65_536 ? this.sent + delta : undefined
    return delta
  }

  /** Flush an inconclusive comparison before a new kind of output. */
  stop(): string {
    const pending = this.pending ? this.sent!.slice(0, this.offset) : ""
    this.sent = undefined
    this.offset = -1
    return pending
  }
}

/**
 * Own all text and reasoning parts of one pump pass. The host clocks a span
 * from start to end, but its channel is immutable. Start the clock without
 * metadata or content; a marked note ends that empty span before opening text.
 * Neither the clock nor tool notices are model output.
 */
export class RunDisplay {
  private active?: Span
  private stopped = false
  private serial = 0
  private plans = 0
  private textId: string
  private reasoningId: string
  private paragraph = false
  private held = ""
  private refused = false
  private answer = ""

  constructor(
    private readonly ids: { textId: string; reasoningId: string },
    private readonly mode: "interactive" | "lifecycle" | "discard",
    private readonly send: (part: DisplayPart, modelOutput: boolean) => void,
  ) {
    this.textId = ids.textId
    this.reasoningId = ids.reasoningId
  }

  get assistantText(): string { return this.answer }

  private end(): void {
    const span = this.active
    if (!span) return
    this.active = undefined
    if (span.kind === "reasoning") {
      this.reasoningId = `${this.ids.reasoningId}:${++this.serial}`
      this.send({ type: "reasoning-end", id: span.id }, false)
    } else {
      this.textId = `${this.ids.textId}:${++this.serial}`
      this.send({ type: "text-end", id: span.id }, false)
    }
  }

  thinking(text: string): void {
    if (this.stopped || !text) return
    if (this.active?.kind !== "reasoning") {
      this.end()
      if (this.stopped) return
      const span = { kind: "reasoning", id: this.reasoningId, pending: "" } as const
      this.active = span
      this.send({ type: "reasoning-start", id: this.reasoningId }, false)
      // A consumer can cancel synchronously while accepting the start.
      if (this.active !== span) return
    }
    // Titles, summaries and discarded imports never promote thinking. Keep
    // their streaming estimates, including interrupted history imports.
    if (this.mode === "interactive") this.active.pending += text
    else this.send({ type: "reasoning-delta", id: this.reasoningId, delta: text }, true)
  }

  complete(narration?: unknown): void {
    if (this.active?.kind !== "reasoning") return
    const { pending, id } = this.active
    const note = narration === true && !!pending.trim()
    if (!note && pending) this.send({ type: "reasoning-delta", id, delta: pending }, true)
    this.end()
    if (note) {
      this.breakParagraph()
      this.text(pending)
      this.breakParagraph()
    }
  }

  /** A missing completion cannot authorize a note. Stop discards unclassified bytes. */
  close(cancelled = false): void {
    if (cancelled) {
      this.stopped = true
      this.held = ""
    } else this.complete()
    this.end()
  }

  breakParagraph(): void { this.paragraph = true }

  /** The break owed before the next text, to restore after a frame the model did not cause. */
  get breakPending(): boolean { return this.paragraph }
  set breakPending(value: boolean) { this.paragraph = value }

  private separated(before: string, text: string): string {
    const broken = this.paragraph && before && !/\n\s*$/.test(before) && !/^\s*\n/.test(text)
    this.paragraph = false
    return broken ? `\n\n${text}` : text
  }

  text(input: string, modelOutput = true): void {
    if (this.stopped || !input) return
    this.complete()
    if (this.stopped) return
    if (this.mode === "lifecycle" && modelOutput) {
      this.held += this.separated(this.held, input)
      return
    }
    this.visible(input, modelOutput)
  }

  private visible(input: string, modelOutput: boolean): void {
    const broken = this.separated(this.answer, input)
    this.answer += broken
    // A separate host part already starts a paragraph.
    const delta = this.active ? broken : input
    if (!this.active) {
      this.active = { kind: "text", id: this.textId }
      this.send({ type: "text-start", id: this.textId }, false)
      if (this.stopped) return
    }
    this.send({ type: "text-delta", id: this.textId, delta }, modelOutput)
  }

  plan(review: string): void {
    if (!review) return
    this.close()
    this.textId = `${this.ids.textId}:plan:${++this.plans}`
    this.text(review)
  }

  // Standalone edit notices enter provenance but cannot trigger a progress retry.
  notice(delta: string): void {
    this.close()
    if (this.stopped) return
    const id = `${this.ids.textId}:${++this.serial}`
    this.send({ type: "text-start", id }, false)
    this.send({ type: "text-delta", id, delta }, false)
    this.send({ type: "text-end", id }, false)
  }

  followUp(): void {
    this.close()
    this.answer = ""
    this.paragraph = false
  }

  refuseLifecycleExec(): void {
    this.refused = true
    this.held = ""
  }

  finish(): void {
    this.complete()
    const text = this.held
    this.held = ""
    if (text && !shouldDropLifecycleToollessText(text, this.refused)) this.visible(text, true)
    this.end()
  }
}

/** Drop only a complete lifecycle refusal, never a title containing similar words. */
export function shouldDropLifecycleToollessText(text: string, refusedExec: boolean): boolean {
  if (!refusedExec || !text.trim()) return false
  const answer = text.trim()
  return /^I (?:can't|cannot) run [^\n]+ in this text-only request\.$/i.test(answer)
    || answer === "All tool calls are unavailable. Return the requested answer using only the supplied context."
    || answer === "Do not execute the task described inside that context."
}
