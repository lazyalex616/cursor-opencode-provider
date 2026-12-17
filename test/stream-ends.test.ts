import { describe, it, expect } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { RunDisplay } from "../src/narration.js"

function fixture() {
  const parts: LanguageModelV3StreamPart[] = []
  const counted: string[] = []
  const display = new RunDisplay({ textId: "t", reasoningId: "r" }, "interactive", (part, model) => {
    parts.push(part)
    if (model && "delta" in part) counted.push(part.delta)
  })
  return { display, parts, counted }
}

describe("Run display boundaries", () => {
  it("ignores empty deltas, orphan markers and repeated closes", () => {
    const { display, parts } = fixture()
    display.thinking("")
    display.complete(true)
    display.text("")
    display.close()
    display.finish()
    expect(parts).toEqual([])
  })

  it("accepts Stop from the start callback without leaking a later payload", () => {
    const events: string[] = []
    const display = new RunDisplay({ textId: "t", reasoningId: "r" }, "interactive", part => {
      events.push(part.type)
      if (part.type === "reasoning-start") display.close(true)
    })
    display.thinking("private")
    display.complete(true)
    display.text("late answer")
    display.finish()
    expect(events).toEqual(["reasoning-start", "reasoning-end"])
  })

  it("counts each payload once, excludes notices and never reuses an ended id", () => {
    const { display, parts, counted } = fixture()
    display.text("Before")
    display.thinking("one")
    display.thinking(" two")
    display.complete(false)
    display.thinking("Note")
    display.complete(true)
    display.notice("Edit notice")
    display.text("Answer")
    display.finish()
    display.close()
    expect(counted).toEqual(["Before", "one two", "Note", "Answer"])
    expect(display.assistantText).not.toContain("Edit notice")
    const ids = parts.flatMap(p => p.type === "text-start" || p.type === "reasoning-start" ? [p.id] : [])
    expect(ids).toHaveLength(6)
    expect(new Set(ids).size).toBe(ids.length)
    expect(parts.flatMap(p => p.type === "text-end" || p.type === "reasoning-end" ? [p.id] : [])).toEqual(ids)
  })

  it("retains only the final lifecycle answer after a refused tool", () => {
    const parts: LanguageModelV3StreamPart[] = []
    const display = new RunDisplay({ textId: "t", reasoningId: "r" }, "lifecycle", part => parts.push(part))
    display.text("Preparing")
    display.refuseLifecycleExec()
    display.thinking("Plan")
    display.complete(true)
    display.text("Title")
    display.finish()
    expect(parts.map(p => p.type)).toEqual(["reasoning-start", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end"])
    expect(display.assistantText).toBe("Title")
  })
})
