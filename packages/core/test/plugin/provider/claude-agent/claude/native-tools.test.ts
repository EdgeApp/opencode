import { describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { ai, AI, Message, type StreamEvent } from "@opencode/ai/effect"
import { AISDK } from "@opencode/core/aisdk"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { ClaudeSession } from "@opencode/core/plugin/provider/claude-agent/claude/session"
import type { ClaudeAgentLanguageModel } from "@opencode/core/plugin/provider/claude-agent/language-model/claude-agent-language-model"
import { RequestKind } from "@opencode/core/plugin/provider/claude-agent/language-model/request-kind"
import { SessionRecord } from "@opencode/core/plugin/provider/claude-agent/sync/record"
import { Provider } from "@opencode/core/provider"
import { SessionMessage } from "@opencode/core/session/message"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { DateTime, Effect, Fiber, Layer, Stream } from "effect"
import { HttpClient } from "effect/http"
import { testEffect } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { FakeIO } from "../lib/fake-io"
import { Recorder } from "../lib/recorder"
import { TestSessions } from "../lib/sessions"

const it = testEffect(AISDK.locationLayer)
const NATIVE = { harness: "native" }
const created = DateTime.makeUnsafe(0)
const ref = Model.Ref.make({ id: Model.ID.make("haiku"), providerID: Provider.ID.make("claude-agent") })

// The prompts of the native recordings, in order
const prompts = (recording: string) =>
  Recorder.load(recording).flatMap((line) =>
    line.from === "sdk" && line.message.type === "user" ? [line.message.message.content[0].text as string] : [],
  )

const client = AI.layer.pipe(
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
)

// Streams a chat turn the way OpenCode does: its stored messages lowered with toLLMMessages, then through core's
// AI SDK adapter, so the Claude model receives the V3 prompt OpenCode would send.
const turn = Effect.fn(function* (model: ClaudeAgentLanguageModel.Model, messages: readonly Message[]) {
  const aisdk = yield* AISDK.Service
  yield* aisdk.hook.sdk((event) => {
    event.sdk = { languageModel: () => model }
  })
  const resolved = yield* aisdk.model({
    ...Model.Info.make({
      ...Model.Info.default(ref.providerID, ref.id),
      package: Provider.aisdk("claude-agent"),
      limit: { context: 0, output: 0 },
    }),
    settings: {},
    headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
  })
  const events = yield* ai
    .stream(ai.request({ model: resolved, messages }))
    .pipe(Stream.runCollect, Effect.provide(client))
  return Array.from(events)
})

const user = (text: string) => Message.make({ role: "user", content: text })

// What OpenCode stores for one assistant step: its text, and each provider-executed call settled by its result.
function stored(events: readonly StreamEvent[], cut = false) {
  const content: SessionMessage.AssistantContent[] = []
  let text: { id: string; index: number } | undefined
  for (const event of events) {
    if (event.type === "text-delta") {
      const open =
        text?.id === event.id
          ? text
          : { id: event.id, index: content.push(SessionMessage.AssistantText.make({ type: "text", text: "" })) - 1 }
      text = open
      const before = content[open.index] as SessionMessage.AssistantText
      content[open.index] = SessionMessage.AssistantText.make({ type: "text", text: before.text + event.text })
      continue
    }
    if (event.type === "tool-call") {
      text = undefined
      content.push(
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: event.id,
          name: event.name,
          executed: event.providerExecuted,
          state: SessionMessage.ToolStateRunning.make({
            status: "running",
            input: event.input as Record<string, unknown>,
            metadata: {},
          }),
          time: { created, ran: created },
        }),
      )
      continue
    }
    if (event.type !== "tool-result") continue
    const index = content.findIndex((item) => item.type === "tool" && item.id === event.id)
    const tool = content[index] as SessionMessage.AssistantTool
    const result = event.result
    const settled =
      result.type === "content"
        ? (result.value as SessionMessage.ToolStateCompleted["content"])
        : ([{ type: "text", text: String(result.value) }] as const)
    content[index] = SessionMessage.AssistantTool.make({
      ...tool,
      state: SessionMessage.ToolStateCompleted.make({
        status: "completed",
        input: tool.state.input as Record<string, unknown>,
        content: settled,
      }),
      time: { created, ran: created, completed: created },
    })
  }
  return SessionMessage.Assistant.make({
    id: SessionMessage.ID.make("msg_native"),
    type: "assistant",
    agent: Agent.defaultID,
    model: ref,
    content,
    finish: cut ? undefined : "stop",
    error: cut ? { type: "aborted", message: "Aborted" } : undefined,
    time: { created, completed: created },
  })
}

// The V3 parts a direct stream produced, as core's adapter turns them into events
function events(parts: readonly LanguageModelV3StreamPart[]) {
  return parts.flatMap((part): StreamEvent[] => {
    if (part.type === "text-delta") return [{ type: "text-delta", id: part.id, text: part.delta }]
    if (part.type === "tool-call")
      return [
        {
          type: "tool-call",
          id: part.toolCallId,
          name: part.toolName,
          input: JSON.parse(part.input),
          providerExecuted: part.providerExecuted,
        },
      ]
    if (part.type === "tool-result")
      return [
        {
          type: "tool-result",
          id: part.toolCallId,
          name: part.toolName,
          result: part.result,
          providerExecuted: true,
        } as StreamEvent,
      ]
    return []
  })
}

const userMessages = (run: FakeClaude.Run) => run.received.filter((message) => message.type === "user")

describe("Claude Code's own tool calls in native mode", () => {
  test("readStep reads through Claude's tool rounds to its result", async () => {
    const claude = FakeClaude.make([
      FakeClaude.expectStartup({ recording: "native-tools" }),
      FakeClaude.expectTurn({ recording: "native-tools" }),
      FakeClaude.expectInterrupt(),
    ])
    const session = await ClaudeSession.start({
      ...ClaudeQueryOptions.base({ executable: FakeIO.EXECUTABLE, io: FakeIO.make({ claude }) }),
      sessionId: crypto.randomUUID(),
    })
    const emitted: SDKMessage[] = []
    try {
      await session.ready
      session.begin([{ type: "text", text: prompts("native-tools")[0]! }])
      const outcome = await session.readStep((message) => emitted.push(message), [])
      expect(outcome).toMatchObject({ type: "result", subtype: "success" })
    } finally {
      await session.stop()
    }
    // Each of Claude's three API responses ended with message_stop; only the result ended the read.
    const stops = emitted.filter((message) => message.type === "stream_event" && message.event.type === "message_stop")
    expect(stops).toHaveLength(3)
    claude.check()
  })

  it.effect("a tool-using turn keeps the Claude session for the next prompt", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: "native-tools" }),
        FakeClaude.expectTurn({ recording: "native-tools" }),
        FakeClaude.expectTurn({ recording: "native-tools", index: 1 }),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      const [first, second] = prompts("native-tools")
      const history: Message[] = [user(first!)]
      const events = yield* turn(test.model, history)
      expect(events.filter((event) => event.type === "tool-call").map((event) => event.providerExecuted)).toEqual([
        true,
        true,
      ])
      expect(events.filter((event) => event.type === "finish")).toHaveLength(1)
      const before = (yield* SessionRecord.make(test.storage).get("session-a"))!
      // The user input and the reply's text, without Claude Code's own calls
      expect(before.history).toHaveLength(2)

      const reply = stored(events)
      const tools = reply.content.filter((item) => item.type === "tool")
      expect(tools.map((item) => [item.name, item.executed, item.state.status])).toEqual([
        ["read", true, "completed"],
        ["shell", true, "completed"],
      ])
      expect(tools[0]!.state.status === "completed" && tools[0]!.state.content[0]).toMatchObject({
        type: "file",
        mime: "image/png",
      })
      expect(tools[1]!.state.status === "completed" && tools[1]!.state.content).toEqual([
        { type: "text", text: "native-ok" },
      ])
      history.push(...toLLMMessages([reply], ref), user(second!))
      const next = yield* turn(test.model, history)
      expect(next.some((event) => event.type === "text-delta" && event.text === "OK")).toBe(true)

      // Continued on the same process and Claude session, with only the new input sent.
      expect(claude.runs).toHaveLength(1)
      expect(claude.forks).toEqual([])
      expect(userMessages(claude.runs[0]!)[1].message.content).toEqual([{ type: "text", text: second }])
      const after = (yield* SessionRecord.make(test.storage).get("session-a"))!
      expect(after.claudeSessionID).toBe(before.claudeSessionID)
      expect(claude.runs[0]!.args).toContain(`--session-id=${before.claudeSessionID}`)
      expect(after.history).toHaveLength(4)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a turn that ran tools and wrote no text records no reply and still continues", () =>
    Effect.gen(function* () {
      // The recorded turn without its text blocks
      const silent = FakeClaude.expectTurn({ recording: "native-tools" })
      const replies = silent.replies.filter(
        (message) =>
          !(
            message.type === "assistant" &&
            message.message.content.some((block: { type: string }) => block.type === "text")
          ) &&
          !(message.type === "stream_event" && message.event.content_block?.type === "text") &&
          !(message.type === "stream_event" && message.event.delta?.type === "text_delta"),
      )
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: "native-tools" }),
        { ...silent, replies },
        FakeClaude.expectTurn({ recording: "native-tools", index: 1 }),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      const [first, second] = prompts("native-tools")
      const history: Message[] = [user(first!)]
      const events = yield* turn(test.model, history)
      expect(events.some((event) => event.type === "text-delta")).toBe(false)
      const record = (yield* SessionRecord.make(test.storage).get("session-a"))!
      expect(record.history).toHaveLength(1)
      history.push(...toLLMMessages([stored(events)], ref), user(second!))
      yield* turn(test.model, history)
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(claude.runs[0]!)[1].message.content).toEqual([{ type: "text", text: second }])
      expect((yield* SessionRecord.make(test.storage).get("session-a"))!.claudeSessionID).toBe(record.claudeSessionID)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("an interrupted turn that ran a tool continues with only the new input", () =>
    Effect.gen(function* () {
      const drain = Promise.withResolvers<void>()
      const interrupt = FakeClaude.expectInterrupt({ recording: "native-interrupt", beforeResult: drain.promise })
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: "native-interrupt" }),
        FakeClaude.expectTurn({ recording: "native-interrupt" }),
        interrupt,
        FakeClaude.expectTurn({ recording: "native-interrupt", index: 1 }),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      const [first, second] = prompts("native-interrupt")
      const result = yield* TestSessions.stream(test.model, [
        { role: "user", content: [{ type: "text", text: first! }] },
      ])
      const reader = result.stream.getReader()
      // Read until Claude Code's own Read call has its result, then stop the turn.
      const parts = yield* Effect.promise(async () => {
        const seen: LanguageModelV3StreamPart[] = []
        for (;;) {
          const part = await reader.read()
          if (part.done) throw new Error("The turn ended before its tool result")
          seen.push(part.value)
          if (part.value.type === "tool-result") return seen
        }
      })
      const cancel = yield* Effect.promise(() => reader.cancel()).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.promise(() => claude.started(interrupt))
      drain.resolve()
      yield* Fiber.join(cancel)
      const saved = (yield* SessionRecord.make(test.storage).get("session-a"))!
      // Saved with an empty reply: the history ends at the input Claude received.
      expect(saved.interrupted).toBe(true)
      expect(saved.history).toHaveLength(1)

      // OpenCode's partial copy holds the provider-executed call and its result.
      const partial = stored(events(parts), true)
      expect(partial.content.map((item) => item.type === "tool" && [item.name, item.executed])).toEqual([
        ["read", true],
      ])
      const history = [user(first!), ...toLLMMessages([partial], ref), user(second!)]
      expect(history.map((message) => message.role)).toEqual(["user", "assistant", "user"])
      yield* turn(test.model, history)
      expect(claude.runs).toHaveLength(1)
      const sent = userMessages(claude.runs[0]!)[1].message.content
      expect(sent).toEqual([{ type: "text", text: second }])
      for (const tag of ["<conversation-checkpoint>", "<tool-call>", "<tool-result>"])
        expect(JSON.stringify(sent)).not.toContain(tag)
      const after = (yield* SessionRecord.make(test.storage).get("session-a"))!
      expect(after.interrupted).toBe(false)
      expect(after.claudeSessionID).toBe(saved.claudeSessionID)
      yield* test.registry.close()
      claude.check()
    }),
  )
})
