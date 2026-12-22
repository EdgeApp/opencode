import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Fingerprint } from "@opencode/core/plugin/provider/claude-agent/sync/fingerprint"
import { SyncDecision } from "@opencode/core/plugin/provider/claude-agent/sync/decide"
import { CatchUp } from "@opencode/core/plugin/provider/claude-agent/sync/catch-up"
import { Checkpoints } from "@opencode/core/plugin/provider/claude-agent/sync/checkpoints"
import { SessionRecord } from "@opencode/core/plugin/provider/claude-agent/sync/record"

type UserMessage = Extract<LanguageModelV3Prompt[number], { role: "user" }>
const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): LanguageModelV3Prompt[number] => ({
  role: "assistant",
  content: [{ type: "text", text }],
})
const past = [user("First marker"), assistant("COPPER-OTTER")]
const record = { claudeSessionID: "claude-a", history: Fingerprint.groups(past) }

// A native reply as OpenCode replays it: Claude Code's own calls and results inside the assistant message
const nativeReply = (texts: readonly string[]): LanguageModelV3Prompt[number] => ({
  role: "assistant",
  content: texts.flatMap((text, i) => [
    { type: "text" as const, text },
    ...(i < texts.length - 1
      ? [
          {
            type: "tool-call" as const,
            toolCallId: `native-${i}`,
            toolName: "read",
            input: { path: `${i}.md` },
            providerExecuted: true,
          },
          {
            type: "tool-result" as const,
            toolCallId: `native-${i}`,
            toolName: "read",
            output: { type: "text" as const, value: `file ${i}` },
          },
        ]
      : []),
  ]),
})

describe("Claude Code's own tool calls in history", () => {
  test("hash as the reply's text alone, while OpenCode's own calls still count", () => {
    const recorded = Fingerprint.groups([{ role: "assistant", content: [{ type: "text", text: "Reading.Done." }] }])
    expect(Fingerprint.groups([nativeReply(["Reading.", "Done."])])).toEqual(recorded)
    // A call OpenCode ran is part of the reply's hash.
    const opencode: LanguageModelV3Prompt[number] = {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        { type: "tool-call", toolCallId: "a", toolName: "read", input: { path: "a" } },
        { type: "text", text: "Done." },
      ],
    }
    expect(Fingerprint.groups([opencode])[0]!.hash).not.toBe(recorded[0]!.hash)
    // A reply of tool calls alone has nothing visible.
    const silent: LanguageModelV3Prompt[number] = {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "a", toolName: "read", input: { path: "a" }, providerExecuted: true },
        { type: "tool-result", toolCallId: "a", toolName: "read", output: { type: "text", value: "A" } },
      ],
    }
    expect(Fingerprint.groups([silent])).toEqual([])
    const input = [user("Read the files"), silent, user("Next")]
    expect(
      SyncDecision.decide(input, { claudeSessionID: "claude-a", history: Fingerprint.groups(input.slice(0, 1)) }),
    ).toEqual({
      kind: "continue",
      start: 2,
    })
  })

  test("a recorded reply with no visible text adds no checkpoint", () => {
    const input = [user("Read the files")]
    const build = (reply: Parameters<typeof Checkpoints.build>[0]["reply"]) =>
      Checkpoints.build({ prompt: input, reply, messageID: "reply-uuid", toolMessages: new Map() })
    expect(build([{ type: "text", text: "" }])).toEqual([{ hash: Fingerprint.groups(input)[0]!.hash }])
    expect(build([{ type: "text", text: "Done." }])).toHaveLength(2)
  })

  test("an interrupted native reply is Claude's own; one with an OpenCode call still needs its result", () => {
    const input = [...past, user("Read the files")]
    const saved = { claudeSessionID: "claude-a", history: Fingerprint.groups(input), interrupted: true }
    expect(SyncDecision.decide([...input, nativeReply(["Reading.", "Do"]), user("Next")], saved)).toEqual({
      kind: "continue",
      start: 4,
    })
    const opencode: LanguageModelV3Prompt[number] = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "a", toolName: "read", input: { path: "a" } }],
    }
    expect(SyncDecision.decide([...input, opencode, user("Next")], saved)).toEqual({ kind: "catch-up", start: 3 })
  })

  test("a fork point is not held by Claude Code's own call that has no stored result", () => {
    const cut: LanguageModelV3Prompt[number] = {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        { type: "tool-call", toolCallId: "cut", toolName: "read", input: { path: "a" }, providerExecuted: true },
      ],
    }
    const history = [...past, user("Read"), cut, user("Next")]
    const saved = {
      claudeSessionID: "source",
      history: Fingerprint.groups(history).map((group, i) => ({ hash: group.hash, claudeMessageID: `uuid-${i}` })),
    }
    expect(SyncDecision.boundary(history, saved)?.messageID).toBe("uuid-3")
    const opencode = { ...cut, content: [cut.content[0]!, { ...cut.content[1]!, providerExecuted: undefined }] }
    const held = [...past, user("Read"), opencode as LanguageModelV3Prompt[number], user("Next")]
    const heldSaved = {
      claudeSessionID: "source",
      history: Fingerprint.groups(held).map((group, i) => ({ hash: group.hash, claudeMessageID: `uuid-${i}` })),
    }
    expect(SyncDecision.boundary(held, heldSaved)?.messageID).toBe("uuid-2")
  })
})

describe("history reconciliation", () => {
  test("an interrupted reply continues after the submitted input without hiding earlier edits or missed turns", () => {
    const input = [...past, user("List animals")]
    const saved = { claudeSessionID: "claude-a", history: Fingerprint.groups(input), interrupted: true }
    expect(SyncDecision.decide([...input, assistant("1. Ot"), user("Stop")], saved)).toEqual({
      kind: "continue",
      start: 4,
    })
    // With no saved partial reply, the next user message must not merge into the submitted input.
    expect(SyncDecision.decide([...input, user("Stop")], saved)).toEqual({ kind: "continue", start: 3 })
    expect(
      SyncDecision.decide(
        [...input, assistant("1. Ot"), user("Other model"), assistant("New answer"), user("Back")],
        saved,
      ),
    ).toEqual({ kind: "catch-up", start: 4 })
    expect(SyncDecision.decide([past[0]!, assistant("Edited"), input[2]!, user("Stop")], saved).kind).toBe("changed")
  })

  test("input a stopped step never sent goes to Claude without the reply it streamed from Claude's own turn", () => {
    // The step streamed Claude's own turn for a notice and was stopped before it sent the prompt steered in with it.
    // Its record holds the whole prompt it was given and marks the prompt as never sent.
    const notice = user("Background task done")
    const saved = {
      claudeSessionID: "claude-a",
      history: Fingerprint.groups([...past, notice, user("Recall")]),
      interrupted: true,
      unsentMessages: [Fingerprint.message(user("Recall") as UserMessage)],
    }
    const kept = [...past, notice, user("Recall"), assistant("Claude's own turn")]
    const decision = SyncDecision.decide([...kept, user("Next")], saved)
    expect(decision).toEqual({ kind: "continue", start: 3, skip: [4] })
    // Claude gets the unsent prompt and the new one as prompts, not its own turn as unseen history.
    const skip = "skip" in decision ? decision.skip : undefined
    const sent = CatchUp.content(SyncDecision.withoutSkipped([...kept, user("Next")], skip), decision.start)
    expect(sent).toEqual([
      { type: "text", text: "Recall" },
      { type: "text", text: "Next" },
    ])
    // A reply with a call OpenCode ran is not Claude's own turn, so it still goes as history.
    const opencode: LanguageModelV3Prompt[number] = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "a", toolName: "read", input: { path: "a" } }],
    }
    expect(SyncDecision.decide([...past, notice, user("Recall"), opencode, user("Next")], saved)).toEqual({
      kind: "catch-up",
      start: 3,
    })
    // Without the mark, a record ending at the notice leaves the reply after it as history Claude has not seen.
    const old = { claudeSessionID: "claude-a", history: Fingerprint.groups([...past, notice]), interrupted: true }
    expect(SyncDecision.decide([...kept, user("Next")], old)).toEqual({ kind: "catch-up", start: 3 })
    // A record over the whole prompt without the mark is an ordinary stop: Claude received the prompt, so the reply
    // after it is Claude's own.
    expect(SyncDecision.decide([...kept, user("Next")], { ...saved, unsentMessages: undefined })).toEqual({
      kind: "continue",
      start: 5,
    })
  })

  test("input a stopped step never sent lines up with the prompt in either order and after a second stop", () => {
    const recall = user("Recall")
    const n1 = user("First task done")
    const n2 = user("Second task done")
    const t1 = assistant("Claude's first own turn")
    const t2 = assistant("Claude's second own turn")
    const unsentMessages = [Fingerprint.message(recall as UserMessage)]
    // The prompt before the notice: [RECALL, n1] stopped.
    const first = {
      claudeSessionID: "claude-a",
      history: Fingerprint.groups([...past, recall, n1]),
      interrupted: true,
      unsentMessages,
    }
    // The notice's next step and a new prompt each start at the unsent prompt and skip n1 and Claude's turn for it.
    expect(SyncDecision.decide([...past, recall, n1, t1, n2], first)).toEqual({ kind: "continue", start: 2, skip: [3, 4] })
    const next = [...past, recall, n1, t1, user("Next")]
    const decision = SyncDecision.decide(next, first)
    expect(decision).toEqual({ kind: "continue", start: 2, skip: [3, 4] })
    const skip = "skip" in decision ? decision.skip : undefined
    expect(CatchUp.content(SyncDecision.withoutSkipped(next, skip), decision.start)).toEqual([
      { type: "text", text: "Recall" },
      { type: "text", text: "Next" },
    ])

    // The prompt after the notice, [n1, RECALL] stopped, and then the step for n2 stopped too before it sent it.
    const second = {
      claudeSessionID: "claude-a",
      history: Fingerprint.groups([...past, n1, recall, t1, n2]),
      interrupted: true,
      unsentMessages,
    }
    expect(SyncDecision.decide([...past, n1, recall, t1, n2, t2, user("Next")], second)).toEqual({
      kind: "continue",
      start: 3,
      skip: [4, 5, 6],
    })

    // Claude's own turn with the same text as the unsent input is not that input: the search passes it.
    const same = assistant("Recall")
    const echoed = { ...second, history: Fingerprint.groups([...past, n1, recall, same, n2]) }
    expect(SyncDecision.decide([...past, n1, recall, same, n2, t2, user("Next")], echoed)).toEqual({
      kind: "continue",
      start: 3,
      skip: [4, 5, 6],
    })

    // An unsent message the prompt no longer holds is a changed history.
    const missing = { ...first, unsentMessages: [Fingerprint.message(user("Other") as UserMessage)] }
    expect(SyncDecision.decide(next, missing).kind).toBe("changed")
  })

  test("input a stopped step never sent that holds another model's reply goes to Claude as a catch-up", () => {
    // Steered in after a model switch, the unsent input carries the other model's reply as well as the prompt.
    const recall = user("Recall")
    const other = assistant("Another model's reply")
    const notice = user("Background task done")
    const saved = {
      claudeSessionID: "claude-a",
      history: Fingerprint.groups([...past, recall, other, notice]),
      interrupted: true,
      unsentMessages: [recall, other].map((message) => Fingerprint.message(message as UserMessage)),
    }
    const prompt = [...past, recall, other, notice, assistant("Claude's own turn"), user("Next")]
    expect(SyncDecision.decide(prompt, saved)).toEqual({ kind: "catch-up", start: 2, skip: [4, 5] })
  })

  test("a record saved with the old unsent mark is a changed history", async () => {
    const data = new Map<string, unknown>()
    const records = SessionRecord.make({
      get: (key) => Effect.sync(() => data.get(key)),
      set: (key, value) => Effect.sync(() => void data.set(key, value)),
      remove: (key) => Effect.sync(() => void data.delete(key)),
      scan: () => Effect.succeed({ entries: [] }),
    })
    const history = Fingerprint.groups(past).map((group) => ({ hash: group.hash }))
    data.set("sessions/session-a", { claudeSessionID: "claude-a", history, interrupted: true, unsent: true })
    expect(await Effect.runPromise(records.get("session-a"))).toEqual({
      claudeSessionID: "claude-a",
      history,
      interrupted: true,
      unsent: true,
    })
    // The former record of [n1, RECALL] stopped ends at the notice. Read as an ordinary stop, Claude's own turn after
    // RECALL would go back to Claude as history in a catch-up.
    const n1 = user("First task done")
    const legacy = { claudeSessionID: "claude-a", history: Fingerprint.groups([...past, n1]), interrupted: true }
    const prompt = [...past, n1, user("Recall"), assistant("Claude's own turn"), user("Next")]
    expect(SyncDecision.decide(prompt, legacy).kind).toBe("catch-up")
    expect(SyncDecision.decide(prompt, { ...legacy, unsent: true })).toEqual({ kind: "changed", start: 0 })
  })

  test("branches only at a matching checkpoint, never midway through a group of tool calls", () => {
    const history: LanguageModelV3Prompt = [
      ...past,
      user("Read two files"),
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "a", toolName: "read", input: { path: "a" } },
          { type: "tool-call", toolCallId: "b", toolName: "read", input: { path: "b" } },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "a", toolName: "read", output: { type: "text", value: "A" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "b", toolName: "read", output: { type: "text", value: "B" } }],
      },
      assistant("Read both"),
    ]
    const saved = {
      claudeSessionID: "source",
      history: Fingerprint.groups(history).map((group, i) => ({ hash: group.hash, claudeMessageID: `uuid-${i}` })),
    }
    expect(SyncDecision.boundary(history.slice(0, 1), saved)).toBeUndefined()
    expect(SyncDecision.boundary(history.slice(0, 3), saved)?.messageID).toBe("uuid-1")
    expect(SyncDecision.boundary(history.slice(0, 4), saved)?.messageID).toBe("uuid-2")
    expect(SyncDecision.boundary(history.slice(0, 5), saved)?.messageID).toBe("uuid-2")
    expect(SyncDecision.boundary(history, saved)?.messageID).toBe("uuid-6")
    expect(SyncDecision.boundary([user("Edited source"), ...history.slice(1)], saved)).toBeUndefined()
    const noBoundary = { ...saved, history: saved.history.map((checkpoint) => ({ hash: checkpoint.hash })) }
    expect(SyncDecision.boundary(history, noBoundary)).toBeUndefined()
  })

  test("chooses all four cases and never resumes a record without history", () => {
    expect(SyncDecision.decide([...past, user("Next")], record)).toEqual({ kind: "continue", start: 2 })
    expect(SyncDecision.decide([...past, user("Other model"), assistant("LILAC-HERON"), user("Next")], record)).toEqual(
      { kind: "catch-up", start: 2 },
    )
    expect(SyncDecision.decide([past[0]!, assistant("Edited"), user("Next")], record)).toEqual({
      kind: "changed",
      start: 0,
    })
    expect(SyncDecision.decide([past[0]!, user("Undo")], record).kind).toBe("fresh")
    expect(SyncDecision.decide([past[0]!], record).kind).toBe("changed")
    expect(SyncDecision.decide([user("Compacted summary"), user("Next")], record).kind).toBe("fresh")
    expect(SyncDecision.decide([...past, user("Next")], { claudeSessionID: "old" }).kind).toBe("fresh")
  })

  test("ignores thinking, metadata and reordered user notes, but notices changed visible text", () => {
    const original: LanguageModelV3Prompt = [user("Plan reminder"), ...past]
    const changed: LanguageModelV3Prompt = [
      past[0]!,
      user("Plan reminder"),
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Private reasoning" },
          { type: "text", text: "COPPER-", providerOptions: { another: { signature: "opaque" } } },
          { type: "text", text: "OTTER" },
        ],
      },
    ]
    const hashes = (prompt: LanguageModelV3Prompt) => Fingerprint.groups(prompt).map((group) => group.hash)
    expect(hashes(changed)).toEqual(hashes(original))
    expect(hashes([user("Changed reminder"), ...past])).not.toEqual(hashes(original))
  })

  test("compares tool inputs independent of key order and keeps tool images with their result", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call-a", toolName: "read", input: { path: "image.png", offset: 1 } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-a",
            toolName: "read",
            output: { type: "text", value: "Image follows" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Attached media from tool result:" },
          { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2]) },
        ],
      },
    ]
    const groups = Fingerprint.groups(prompt)
    expect(groups.map((group) => group.role)).toEqual(["assistant", "tool"])
    expect(groups[1]!.end).toBe(3)
    prompt[0] = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call-a", toolName: "read", input: { offset: 1, path: "image.png" } }],
    }
    prompt[2] = {
      role: "user",
      content: [
        { type: "text", text: "Attached media from tool result:" },
        { type: "file", mediaType: "image/png", data: "AQI=" },
      ],
    }
    expect(Fingerprint.groups(prompt)).toEqual(groups)
    prompt[1] = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-a",
          toolName: "read",
          output: { type: "text", value: "Edited output" },
        },
      ],
    }
    expect(Fingerprint.groups(prompt)[1]!.hash).not.toBe(groups[1]!.hash)
  })

  test("catch-up includes only missed turns and leaves the current request outside the checkpoint", () => {
    const prompt: LanguageModelV3Prompt = [
      ...past,
      user("Other model"),
      assistant("LILAC-HERON"),
      user("What happened?"),
    ]
    const blocks = CatchUp.content(prompt, 2)
    const text = JSON.stringify(blocks)
    expect(text).not.toContain("COPPER-OTTER")
    expect(text).toContain("LILAC-HERON")
    expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" })
    expect(blocks.at(-1)).toEqual({ type: "text", text: "What happened?" })
    expect(CatchUp.content(prompt, 4)).toEqual([{ type: "text", text: "What happened?" }])
  })

  test("catch-up preserves tool calls, results, images and PDFs, excluding reasoning", () => {
    const blocks = CatchUp.content([
      user("Read the files"),
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "PRIVATE" },
          { type: "tool-call", toolCallId: "a", toolName: "read", input: { path: "marker.txt" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "a",
            toolName: "read",
            output: { type: "text", value: "LEMON-IBIS\nSecond line" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Attached media from tool result:" },
          { type: "file", mediaType: "image/png", data: "AQI=", filename: "swatch.png" },
          { type: "file", mediaType: "application/pdf", data: "AwQ=" },
          { type: "file", mediaType: "image/bmp", data: "Qk0=" },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Continue" },
          { type: "file", mediaType: "image/png", data: "BQY=" },
        ],
      },
    ])
    expect(JSON.stringify(blocks)).toContain("marker.txt")
    expect(JSON.stringify(blocks)).toContain("LEMON-IBIS")
    expect(JSON.stringify(blocks)).not.toContain("PRIVATE")
    expect(blocks.slice(-9)).toEqual([
      { type: "text", text: "<tool>" },
      { type: "text", text: "Attached media from tool result:" },
      {
        type: "document",
        source: {
          type: "content",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AQI=" } }],
        },
        title: "swatch.png",
      },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "AwQ=" } },
      { type: "text", text: "[image/bmp was left out: Claude Code cannot read this file type.]" },
      { type: "text", text: "</tool>" },
      { type: "text", text: "</conversation-checkpoint>" },
      { type: "text", text: "Continue" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "BQY=" } },
    ])
  })
})

describe("history after Claude compacts", () => {
  const checkpointMessage = (summary: string) =>
    user(`<conversation-checkpoint>\nRecord.\n\n<summary>\n${summary}\n</summary>\n</conversation-checkpoint>`)
  const ids = (prompt: LanguageModelV3Prompt, prefix: string, previous: readonly { hash: string }[] = []) =>
    Fingerprint.groups(prompt, previous.length ? previous : undefined).map((group, i) => ({
      hash: group.hash,
      claudeMessageID: `${prefix}-${i}`,
    }))
  // Two turns, a compaction, then one turn on the compacted segment
  const before = [...past, user("Second"), assistant("Two")]
  const first = ids(before, "a")
  const marker = checkpointMessage("Earlier turns")
  const checkpoint = { hash: Fingerprint.groups([marker])[0]!.hash, claudeMessageID: "summary" }
  const after = [marker, user("Third"), assistant("Three")]
  const second = ids(after, "b", [checkpoint]).slice(1)
  const compacted = {
    claudeSessionID: "claude-a",
    history: [...first, checkpoint, ...second],
    compactions: [4],
  }

  test("a prompt from the checkpoint is compared with the current segment, and its input never folds into it", () => {
    expect(SyncDecision.decide([...after, user("Next")], compacted)).toEqual({ kind: "continue", start: 3 })
    // Just after the compaction was recorded, the checkpoint group alone is the segment.
    const fresh = { ...compacted, history: [...first, checkpoint] }
    expect(SyncDecision.decide([marker, user("Third")], fresh)).toEqual({ kind: "continue", start: 1 })
    // A prompt from the first message no longer lines up with the record.
    expect(SyncDecision.decide([...before, user("Next")], compacted).kind).not.toBe("continue")
    // Another summary is a different segment.
    expect(SyncDecision.decide([checkpointMessage("Other"), user("Next")], compacted).kind).toBe("fresh")
  })

  test("a fork point on either side of the compaction keeps the segments inside the forked history", () => {
    // Before the compaction: the prompt runs from the first message.
    const early = SyncDecision.boundary([...past, user("Fork here")], compacted)
    expect(early).toEqual({ messageID: "a-1", start: 2, history: first.slice(0, 2) })
    // After it: the prompt starts at the checkpoint message followed by a user message.
    const late = SyncDecision.boundary([...after, user("Fork here")], compacted)
    expect(late).toEqual({
      messageID: "b-2",
      start: 3,
      history: compacted.history.slice(0, 7),
      compactions: [4],
    })
    // At the checkpoint group itself
    expect(SyncDecision.boundary([marker, user("Fork here")], compacted)).toMatchObject({
      messageID: "summary",
      compactions: [4],
    })
    expect(SyncDecision.boundary([checkpointMessage("Other"), user("Fork here")], compacted)).toBeUndefined()
  })

  test("a rebuilt record keeps every checkpoint before the compaction with its Claude message ID", () => {
    const prompt = [...after, user("Fourth")]
    const history = Checkpoints.build({
      prompt,
      previous: compacted,
      userID: "new-user",
      reply: [{ type: "text", text: "Four" }],
      messageID: "new-reply",
      toolMessages: new Map(),
    })
    expect(history.slice(0, 7)).toEqual(compacted.history)
    expect(history.slice(7).map((checkpoint) => checkpoint.claudeMessageID)).toEqual(["new-user", "new-reply"])
    const record = { ...compacted, history }
    expect(SyncDecision.decide([...prompt, assistant("Four"), user("Fifth")], record)).toEqual({
      kind: "continue",
      start: 5,
    })
  })

  test("a long-lived chat keeps only its last MAX_SEGMENTS segments, and forks still line up with the oldest kept", () => {
    const max = SessionRecord.MAX_SEGMENTS
    let saved: SessionRecord.Record = { claudeSessionID: "claude-a", history: ids(past, "s") }
    const turns: LanguageModelV3Prompt[] = []
    for (let n = 1; n <= max + 2; n++) {
      const marker = checkpointMessage(`Summary ${n}`)
      saved = SessionRecord.afterCompaction(saved, {
        hash: Fingerprint.groups([marker])[0]!.hash,
        claudeMessageID: `c${n}`,
      })
      const turn = [marker, user(`Turn ${n}`), assistant(`Reply ${n}`)]
      saved = { ...saved, history: [...saved.history!, ...ids(turn, `t${n}`, [saved.history!.at(-1)!]).slice(1)] }
      turns.push(turn)
    }
    // Each segment is its checkpoint and one turn; the record holds max of them, behind an empty segment 0.
    expect(saved.history).toHaveLength(max * 3)
    expect(saved.compactions).toEqual(Array.from({ length: max }, (_, index) => index * 3))
    expect(SessionRecord.segments(saved)).toHaveLength(max + 1)
    // The current segment continues.
    expect(SyncDecision.decide([...turns.at(-1)!, user("Next")], saved)).toEqual({ kind: "continue", start: 3 })
    // The oldest kept segment, which starts at a checkpoint group, still gives a fork point.
    const oldest = max + 2 - max + 1
    expect(SyncDecision.boundary([...turns[oldest - 1]!, user("Fork here")], saved)).toEqual({
      messageID: `t${oldest}-2`,
      start: 3,
      history: saved.history!.slice(0, 3),
      compactions: [0],
    })
    // A fork before it starts a fresh Claude session.
    expect(SyncDecision.boundary([...turns[0]!, user("Fork here")], saved)).toBeUndefined()
    expect(SyncDecision.boundary([...past, user("Fork here")], saved)).toBeUndefined()
  })

  test("a record under MAX_SEGMENTS keeps its whole history", () => {
    const next = checkpointMessage("Later")
    const grown = SessionRecord.afterCompaction(compacted, { hash: Fingerprint.groups([next])[0]!.hash })
    expect(grown.history!.slice(0, compacted.history.length)).toEqual(compacted.history)
    expect(grown.compactions).toEqual([4, compacted.history.length])
  })
})
