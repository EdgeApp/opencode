import { describe, expect } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Model } from "@opencode/schema/model"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Schema } from "effect"
import { ClaudeSessions } from "@opencode/core/plugin/provider/claude-agent/claude/sessions"
import { RequestKind } from "@opencode/core/plugin/provider/claude-agent/language-model/request-kind"
import { SessionRecord } from "@opencode/core/plugin/provider/claude-agent/sync/record"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { it } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { TestSessions } from "../lib/sessions"

const NATIVE = { harness: "native" }
const IMPORTED = "4f0c6a52-1f8b-4d7e-9a43-1d5c2b7e9f10"
const REPLY = "8d1e2f30-4a5b-4c6d-8e7f-90a1b2c3d4e5"
const CALL = "7c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f"

const claude = (messageID: string, sessionID = IMPORTED) => ({ "claude-agent": { sessionID, messageID } })

// OpenCode's prompt for an imported terminal session: the transcript's turns with Claude's IDs on each reply part,
// then the new question.
const imported = (question = "What was the code word?"): LanguageModelV3Prompt => [
  { role: "system", content: "You are a concise test assistant." },
  { role: "user", content: [{ type: "text", text: "Remember the code word MANGO" }] },
  {
    role: "assistant",
    content: [
      {
        type: "tool-call",
        toolCallId: "toolu_1",
        toolName: "read",
        input: { path: "README.md" },
        providerExecuted: true,
        providerOptions: claude(CALL),
      },
      {
        type: "tool-result",
        toolCallId: "toolu_1",
        toolName: "read",
        output: { type: "text", value: "# Project" },
        providerOptions: claude(CALL),
      },
      { type: "text", text: "Remembered: MANGO.", providerOptions: claude(REPLY) },
    ],
  },
  { role: "user", content: [{ type: "text", text: question }] },
]

const send = (model: Parameters<typeof TestSessions.reply>[0], prompt: LanguageModelV3Prompt, headers = {}) =>
  Effect.promise(async () => {
    const result = await model.doStream({
      prompt,
      headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary", ...headers },
    })
    return TestSessions.collect(result.stream)
  })

const sentText = (run: FakeClaude.Run) =>
  JSON.stringify(run.received.filter((message) => message.type === "user").map((message) => message.message.content))

// OpenCode's session metadata, kept as the server keeps it: each write replaces the whole value.
const metadataStore = (initial: Record<string, Record<string, unknown>> = {}) => {
  const data = new Map(Object.entries(initial))
  const writes: Array<{ sessionID: string; metadata: Record<string, unknown> }> = []
  const session: ClaudeSessions.AttachInput["session"] = {
    compact: () => Effect.void,
    synthetic: () => Effect.void,
    metadata: (sessionID) => Effect.sync(() => data.get(sessionID)),
    setMetadata: (sessionID, metadata) =>
      Effect.sync(() => {
        writes.push({ sessionID, metadata })
        data.set(sessionID, metadata)
      }),
  }
  return { data, writes, session }
}

const claudeSessionID = (run: FakeClaude.Run) =>
  run.args.find((arg) => arg.startsWith("--session-id=") || arg.startsWith("--resume="))!.split("=")[1]!

describe("imported terminal sessions", () => {
  it.effect("an imported reply keeps its claude-agent data through OpenCode's history replay", () =>
    Effect.sync(() => {
      const model = Schema.decodeUnknownSync(Model.Ref)({ providerID: "claude-agent", id: "sonnet" })
      const decode = Schema.decodeUnknownSync(SessionMessage.Info)
      const messages = [
        decode({ id: "msg_user", type: "user", text: "Remember the code word MANGO", time: { created: 1 } }),
        decode({
          id: "msg_reply",
          type: "assistant",
          agent: "build",
          model,
          finish: "stop",
          content: [
            {
              type: "tool",
              id: "toolu_1",
              name: "read",
              executed: true,
              native: { sessionID: IMPORTED, messageID: CALL },
              state: { status: "completed", input: { path: "README.md" }, content: [{ type: "text", text: "# P" }] },
              time: { created: 1, ran: 1, completed: 2 },
            },
            { type: "text", text: "Remembered: MANGO.", native: { sessionID: IMPORTED, messageID: REPLY } },
          ],
          time: { created: 1, completed: 2 },
        }),
      ]
      const reply = toLLMMessages(messages, model).find((message) => message.role === "assistant")!
      expect(reply.content.map((part) => ("native" in part ? part.native : undefined))).toEqual([
        claude(CALL),
        claude(CALL),
        claude(REPLY),
      ])
    }),
  )

  it.effect("a native request with no record rebuilds it from the imported data and resumes that Claude session", () =>
    Effect.gen(function* () {
      const fake = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn({ recording: "text-resume" })], {
        stops: true,
      })
      const store = metadataStore()
      const test = yield* TestSessions.start(fake, TestSessions.storage(), NATIVE, undefined, undefined, store.session)
      yield* send(test.model, imported())
      expect(fake.runs).toHaveLength(1)
      expect(fake.runs[0]!.args).toContain(`--resume=${IMPORTED}`)
      // Only the new question goes to Claude: the resumed transcript already holds the rest.
      expect(sentText(fake.runs[0]!)).toContain("What was the code word?")
      expect(sentText(fake.runs[0]!)).not.toContain("Remember the code word MANGO")
      const record = (yield* SessionRecord.make(test.storage).get("session-a"))!
      expect(record.claudeSessionID).toBe(IMPORTED)
      expect(record.history?.map((checkpoint) => checkpoint.claudeMessageID).slice(0, 2)).toEqual([undefined, REPLY])
      expect(store.writes).toEqual([{ sessionID: "session-a", metadata: { "claude-agent": { sessionID: IMPORTED } } }])
      yield* test.registry.close()
    }),
  )

  it.effect("an imported compacted session, opening with Claude's summary, resumes that Claude session", () =>
    Effect.gen(function* () {
      const model = Schema.decodeUnknownSync(Model.Ref)({ providerID: "claude-agent", id: "haiku" })
      // As `opencode claude import` writes a compacted session, the summary is a compaction, which OpenCode's history
      // replay opens with as its checkpoint message.
      const [checkpoint] = toLLMMessages(
        [
          Schema.decodeUnknownSync(SessionMessage.Info)({
            id: "msg_compaction",
            type: "compaction",
            status: "completed",
            reason: "auto",
            summary: "This session is being continued.\n\nSummary:\n1. The code word is MANGO.",
            time: { created: 1 },
          }),
        ],
        model,
      )
      const text = checkpoint!.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
      expect(text).toContain("<conversation-checkpoint>")
      const history: LanguageModelV3Prompt = [
        imported()[0]!,
        { role: "user", content: [{ type: "text", text }] },
        ...imported().slice(1),
      ]
      const fake = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn({ recording: "text-resume" })], {
        stops: true,
      })
      const store = metadataStore()
      const test = yield* TestSessions.start(fake, TestSessions.storage(), NATIVE, undefined, undefined, store.session)
      yield* send(test.model, history)
      expect(fake.runs).toHaveLength(1)
      expect(fake.runs[0]!.args).toContain(`--resume=${IMPORTED}`)
      expect(sentText(fake.runs[0]!)).toContain("What was the code word?")
      expect(sentText(fake.runs[0]!)).not.toContain("The code word is MANGO")
      expect((yield* SessionRecord.make(test.storage).get("session-a"))!.claudeSessionID).toBe(IMPORTED)
      yield* test.registry.close()
    }),
  )

  it.effect("a request with no record and no Claude data starts a fresh session from the whole history", () =>
    Effect.gen(function* () {
      const fake = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn()], { stops: true })
      const test = yield* TestSessions.start(fake, TestSessions.storage(), NATIVE)
      const plain = imported().map((message) =>
        message.role === "assistant"
          ? { role: "assistant" as const, content: [{ type: "text" as const, text: "Remembered: MANGO." }] }
          : message,
      )
      yield* send(test.model, plain)
      expect(fake.runs[0]!.args.some((arg) => arg.startsWith("--resume="))).toBe(false)
      expect(fake.runs[0]!.args.some((arg) => arg.startsWith("--session-id="))).toBe(true)
      expect(sentText(fake.runs[0]!)).toContain("Remember the code word MANGO")
      yield* test.registry.close()
    }),
  )

  it.effect("the default harness never rebuilds a record from Claude data", () =>
    Effect.gen(function* () {
      const fake = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn()], { stops: true })
      const test = yield* TestSessions.start(fake)
      yield* send(test.model, imported())
      expect(fake.runs[0]!.args.some((arg) => arg.startsWith("--resume="))).toBe(false)
      yield* test.registry.close()
    }),
  )

  it.effect("a native chat names its Claude session in its metadata, merged, and a fork names the forked one", () =>
    Effect.gen(function* () {
      const fake = FakeClaude.make(
        [
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectTurn({ index: 1 }),
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
        ],
        { stops: true },
      )
      const store = metadataStore({ "session-a": { title: "kept", "claude-agent": { note: "kept" } } })
      const test = yield* TestSessions.start(fake, TestSessions.storage(), NATIVE, undefined, undefined, store.session)
      const first = TestSessions.prompt("Remember the marker COPPER-OTTER. Reply only with that marker.")
      yield* send(test.model, first)
      const parent = claudeSessionID(fake.runs[0]!)
      expect(store.data.get("session-a")).toEqual({
        title: "kept",
        "claude-agent": { note: "kept", sessionID: parent },
      })
      // The same process serves the next turn, so nothing is written again.
      yield* send(test.model, TestSessions.followup())
      expect(store.writes).toHaveLength(1)

      // The fork's copy of the parent's reply carries the parent's Claude IDs, as live replies do; it still forks.
      const copied = TestSessions.followup("A forked question")
      copied[2] = {
        role: "assistant",
        content: [{ type: "text", text: "COPPER-OTTER", providerOptions: claude("parent-reply", parent) }],
      }
      yield* send(test.model, copied, {
        [RequestKind.SESSION_HEADER]: "child-a",
        [RequestKind.FORK_HEADER]: "session-a",
      })
      expect(fake.forks).toHaveLength(1)
      expect(store.data.get("child-a")).toEqual({ "claude-agent": { sessionID: fake.forks[0]!.sessionID } })
      yield* test.registry.close()
    }),
  )

  it.effect("a branch to a new Claude session names the new one; a failed metadata write only logs", () =>
    Effect.gen(function* () {
      const fake = FakeClaude.make(
        [
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
        ],
        { stops: true },
      )
      const store = metadataStore()
      const test = yield* TestSessions.start(fake, TestSessions.storage(), NATIVE, undefined, undefined, store.session)
      yield* send(test.model, TestSessions.prompt("Remember the marker COPPER-OTTER. Reply only with that marker."))
      const before = claudeSessionID(fake.runs[0]!)
      // A changed history, as after an edit of the first message, needs another Claude session.
      yield* send(test.model, TestSessions.prompt("Remember the marker AMBER-FOX. Reply only with that marker."))
      const after = claudeSessionID(fake.runs[1]!)
      expect(after).not.toBe(before)
      // Every session the chat used stays named, so an import re-run skips the one it branched from.
      expect(store.data.get("session-a")).toEqual({ "claude-agent": { sessionID: after, sessionIDs: [before, after] } })

      const failing = metadataStore()
      const broken = yield* TestSessions.start(fake, TestSessions.storage(), NATIVE, undefined, undefined, {
        ...failing.session!,
        setMetadata: () => Effect.fail(new Error("metadata store is down")),
      })
      const parts = yield* send(broken.model, TestSessions.prompt("Remember the marker COPPER-OTTER."))
      expect(TestSessions.text(parts)).toContain("COPPER-OTTER")
      yield* test.registry.close()
      yield* broken.registry.close()
    }),
  )
})
