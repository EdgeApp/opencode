import { describe, expect, test } from "bun:test"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { ai, AI, Message, type StreamEvent } from "@opencode/ai/effect"
import { AISDK } from "@opencode/core/aisdk"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { ClaudeSession } from "@opencode/core/plugin/provider/claude-agent/claude/session"
import { ClaudeSessions } from "@opencode/core/plugin/provider/claude-agent/claude/sessions"
import { ClaudeAgentLanguageModel } from "@opencode/core/plugin/provider/claude-agent/language-model/claude-agent-language-model"
import { RequestKind } from "@opencode/core/plugin/provider/claude-agent/language-model/request-kind"
import { SyncDecision } from "@opencode/core/plugin/provider/claude-agent/sync/decide"
import { Fingerprint } from "@opencode/core/plugin/provider/claude-agent/sync/fingerprint"
import { SessionRecord } from "@opencode/core/plugin/provider/claude-agent/sync/record"
import { Provider } from "@opencode/core/provider"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSchema } from "@opencode/core/session/schema"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { DateTime, Effect, Fiber, Layer, Result, Stream } from "effect"
import { HttpClient } from "effect/http"
import { testEffect } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { FakeIO } from "../lib/fake-io"
import { Recorder } from "../lib/recorder"
import { TestSessions } from "../lib/sessions"

const it = testEffect(AISDK.locationLayer)
const RECORDING = "native-compact"
const NATIVE = { harness: "native" }
const native = Result.getOrThrow(ClaudeQueryOptions.native(NATIVE))
const created = DateTime.makeUnsafe(0)
const ref = Model.Ref.make({ id: Model.ID.make("haiku"), providerID: Provider.ID.make("claude-agent") })
const BOUNDARY = "f423c76e-9df1-4afc-b85a-f1adadf3965a"

// The recording's prompts: the code word, /compact, the recall after it, and the background Bash
const [REMEMBER, , RECALL, BACKGROUND] = Recorder.load(RECORDING).flatMap((line) =>
  line.from === "sdk" && line.message.type === "user" ? [line.message.message.content[0].text as string] : [],
)
const recorded = Recorder.load(RECORDING).flatMap((line) => (line.from === "claude" ? [line.message] : []))
const hookInput = recorded.find((message) => message.request?.subtype === "hook_callback").request.input
// The summary Claude's PostCompact hook received for the recorded /compact, without Claude's <summary> wrapper
const SUMMARY: string = ClaudeSessions.summaryText(hookInput.compact_summary)

const client = AI.layer.pipe(
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
)

// Streams a chat turn the way OpenCode does: stored messages lowered with toLLMMessages, then core's AI SDK adapter.
const turn = Effect.fn(function* (model: LanguageModelV3, messages: readonly Message[]) {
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

// The model as OpenCode's adapter calls it, keeping each V3 prompt. With `claudeTurn` set, as the native context hook
// leaves it for the step of a turn Claude started on its own, and `claudeTurnInput` when a prompt was steered in after
// its notice. Core's adapter keeps the first model a test resolves, so each test streams every turn through one spy.
function spy(model: Pick<ClaudeAgentLanguageModel.Model, keyof LanguageModelV3>) {
  const state: {
    prompts: LanguageModelV3Prompt[]
    claudeTurn?: string
    claudeTurnInput?: boolean
    model: LanguageModelV3
  } = {
    prompts: [],
    model: {
      specificationVersion: model.specificationVersion,
      provider: model.provider,
      modelId: model.modelId,
      supportedUrls: model.supportedUrls,
      doGenerate: (options) => model.doGenerate(options),
      doStream: (options: LanguageModelV3CallOptions) => {
        state.prompts.push(options.prompt)
        const claudeTurn = state.claudeTurn
        const claudeTurnInput = state.claudeTurnInput
        state.claudeTurn = undefined
        state.claudeTurnInput = undefined
        if (!claudeTurn) return model.doStream(options)
        return model.doStream({
          ...options,
          providerOptions: {
            ...options.providerOptions,
            "claude-agent": {
              ...options.providerOptions?.["claude-agent"],
              [ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION]: [claudeTurn],
              ...(claudeTurnInput ? { [ClaudeAgentLanguageModel.CLAUDE_TURN_INPUT_OPTION]: true } : {}),
            },
          },
        })
      },
    },
  }
  return state
}

const user = (text: string) => Message.make({ role: "user", content: text })
const said = (events: readonly StreamEvent[]) =>
  events.flatMap((event) => (event.type === "text-delta" ? [event.text] : [])).join("")

// OpenCode's stored reply for a step that wrote text
function reply(events: readonly StreamEvent[]) {
  return toLLMMessages(
    [
      SessionMessage.Assistant.make({
        id: SessionMessage.ID.make(`msg_${crypto.randomUUID()}`),
        type: "assistant",
        agent: Agent.defaultID,
        model: ref,
        content: [SessionMessage.AssistantText.make({ type: "text", text: said(events) })],
        finish: "stop",
        time: { created, completed: created },
      }),
    ],
    ref,
  )
}

// A real stored compaction, with recent context and a running background job, lowered as OpenCode sends it
function checkpoint(summary: string) {
  const messages = toLLMMessages(
    [
      SessionMessage.Compaction.make({
        id: SessionMessage.ID.make(`msg_${crypto.randomUUID()}`),
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary,
        metadata: {
          recent: `[User]: ${REMEMBER}`,
          background: [{ kind: "video", sessionID: SessionSchema.ID.make("ses_compaction"), path: "/tmp/clip.mp4" }],
        },
        time: { created },
      }),
    ],
    ref,
  )
  const text = JSON.stringify(messages)
  for (const part of ["<conversation-checkpoint>", "<recent-context>", "<background-work>"])
    expect(text).toContain(part)
  return messages
}

const userMessages = (run: FakeClaude.Run) => run.received.filter((message) => message.type === "user")
const record = (storage: ReturnType<typeof TestSessions.storage>) =>
  SessionRecord.make(storage)
    .get("session-a")
    .pipe(Effect.map((saved) => saved!))

// Claude's PostCompact hook call and compact boundary as it sends them for a compaction of its own
function ownCompaction(run: FakeClaude.Run, input: { summary: string; agent?: string; trigger?: string }) {
  const initialize = run.received.find((message) => message.request?.subtype === "initialize").request
  const sessionID = run.args.find((arg) => arg.startsWith("--session-id=") || arg.startsWith("--resume="))!.split("=")[1]
  return {
    hook: {
      type: "control_request",
      request_id: crypto.randomUUID(),
      request: {
        subtype: "hook_callback",
        callback_id: initialize.hooks.PostCompact[0].hookCallbackIds[0],
        input: {
          ...hookInput,
          session_id: sessionID,
          trigger: input.trigger ?? "auto",
          compact_summary: input.summary,
          ...(input.agent ? { agent_id: input.agent } : {}),
        },
      },
    },
    boundary: {
      ...recorded.find((message) => message.subtype === "compact_boundary"),
      uuid: crypto.randomUUID(),
      session_id: sessionID,
      ...(input.agent ? { parent_tool_use_id: "toolu_subagent" } : {}),
    },
  }
}

// OpenCode's session operations, recording each call
function operations() {
  const compacted: string[] = []
  const notices: ClaudeSessions.Notice[] = []
  const compactCalled = Promise.withResolvers<void>()
  const noticed = Promise.withResolvers<ClaudeSessions.Notice>()
  return {
    compacted,
    notices,
    compactCalled: compactCalled.promise,
    noticed: noticed.promise,
    session: {
      compact: (sessionID: string) =>
        Effect.sync(() => {
          compacted.push(sessionID)
          compactCalled.resolve()
        }),
      synthetic: (notice: ClaudeSessions.Notice) =>
        Effect.sync(() => {
          notices.push(notice)
          noticed.resolve(notice)
        }),
    },
  }
}

// The compact step with a result text unlike the summary, so the summary can only come from the PostCompact hook
function compactStep() {
  const step = FakeClaude.expectTurn({ recording: RECORDING, index: 1 })
  return {
    ...step,
    replies: step.replies.map((message) =>
      message.type === "result" ? { ...message, result: "Not the summary" } : message,
    ),
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50))

describe("compaction in native mode", () => {
  test("Claude's summary is kept without its <summary> wrapper, so its first section shows", () => {
    expect(hookInput.compact_summary.startsWith("<summary>\nSummary:\n1. Primary Request")).toBe(true)
    expect(SUMMARY.startsWith("Summary:\n1. Primary Request")).toBe(true)
    expect(SUMMARY).not.toContain("summary>")
    expect(ClaudeSessions.summaryText("Plain summary")).toBe("Plain summary")
    // As a live reply ends, with an analysis before the summary and the CLAUDE.md sign-off after it
    const live = "<analysis>\nNotes\n</analysis>\n\n<summary>\n1. Intent\n</summary>\n\nPINEAPPLE"
    expect(ClaudeSessions.summaryText(live)).toBe("1. Intent\n\nPINEAPPLE")
  })

  it.effect("/compact takes Claude's summary, and the next prompt continues from the recorded compaction", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        compactStep(),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      yield* turn(model.model, [user(REMEMBER!)])
      const before = yield* record(test.storage)
      expect(before.history).toHaveLength(2)

      const summary = yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })
      expect(summary).toBe(SUMMARY)
      expect(userMessages(claude.runs[0]!).map((message) => message.message.content)).toEqual([
        [{ type: "text", text: REMEMBER }],
        "/compact",
      ])
      // A compaction this registry asked for is no compaction of Claude's own to record again.
      expect(ops.compacted).toEqual([])
      const last = yield* Effect.promise(() => claude.lastMessage(before.claudeSessionID))
      expect(last).toBeDefined()
      expect(last).not.toBe(BOUNDARY)
      // Unchanged until a prompt starts at the compaction
      expect((yield* record(test.storage)).compactions).toBeUndefined()

      const history = [...checkpoint(summary), user(RECALL!)]
      const recall = yield* turn(model.model, history)
      expect(said(recall)).toContain("LANTERN")
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(claude.runs[0]!).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      const after = yield* record(test.storage)
      expect(after.claudeSessionID).toBe(before.claudeSessionID)
      expect(after.compactions).toEqual([2])
      expect(after.history!.slice(0, 2)).toEqual([...before.history!])
      expect(after.history![2]!.claudeMessageID).toBe(last!)
      expect(after.history).toHaveLength(5)
      // The recall prompt, against the rewritten record it was decided on
      const rewritten = { ...after, history: after.history!.slice(0, 3) }
      expect(SyncDecision.decide(model.prompts[1]!, rewritten)).toMatchObject({ kind: "continue", start: 1 })

      // The turn after that continues on the same segment.
      history.push(...reply(recall), user(BACKGROUND!))
      const started = yield* turn(model.model, history)
      expect(SyncDecision.decide(model.prompts.at(-1)!, after).kind).toBe("continue")
      expect(said(started)).toBe("STARTED")
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(claude.runs[0]!).at(-1).message.content).toEqual([{ type: "text", text: BACKGROUND }])
      const third = yield* record(test.storage)
      expect(third.compactions).toEqual([2])
      expect(third.history!.slice(0, 5)).toEqual([...after.history!])
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("Claude's own compaction between prompts is recorded, and each later compaction starts a new segment", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        compactStep(),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const first = yield* turn(model.model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const own = ownCompaction(run, { summary: "Claude's own summary" })
      yield* Effect.promise(async () => {
        await run.send(own.hook)
        await run.send(own.boundary)
      })
      yield* Effect.promise(() => ops.compactCalled)
      expect(ops.compacted).toEqual(["session-a"])

      // A prompt OpenCode prepared before it recorded the compaction keeps the mark and continues.
      const early = [user(REMEMBER!), ...reply(first), user(RECALL!)]
      const next = yield* turn(model.model, early)
      expect((yield* record(test.storage)).compactions).toBeUndefined()
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])

      // A primary turn ran since, so Claude's summary leaves it out: the compaction hook that comes after it sends
      // /compact and takes the summary of everything so far.
      const summary = yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })
      expect(summary).toBe(SUMMARY)
      expect(userMessages(run)).toHaveLength(3)
      expect(userMessages(run).at(-1).message.content).toBe("/compact")

      const history = [...checkpoint(summary), user("And now?")]
      yield* turn(model.model, history)
      const once = yield* record(test.storage)
      expect(once.compactions).toEqual([4])
      expect(once.history).toHaveLength(7)
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: "And now?" }])
      void next

      // A second compaction appends a second checkpoint group, and the next prompt is compared with it alone.
      const again = ownCompaction(run, { summary: "A later summary" })
      yield* Effect.promise(async () => {
        await run.send(again.hook)
        await run.send(again.boundary)
      })
      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe("A later summary")
      yield* turn(model.model, [...checkpoint("A later summary"), user("Still there?")])
      const twice = yield* record(test.storage)
      expect(twice.compactions).toEqual([4, 7])
      expect(twice.history!.slice(0, 7)).toEqual([...once.history!])
      expect(SessionRecord.current(twice).start).toBe(7)
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: "Still there?" }])
      expect(ops.compacted).toEqual(["session-a", "session-a"])
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("Claude compacting again before OpenCode records its first compaction asks for one record, never a /compact", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      yield* turn(spy(test.model).model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const first = ownCompaction(run, { summary: "First summary" })
      yield* Effect.promise(async () => {
        await run.send(first.hook)
        await run.send(first.boundary)
      })
      yield* Effect.promise(() => ops.compactCalled)
      // OpenCode has taken that request but its hook has not run when Claude compacts again.
      const second = ownCompaction(run, { summary: "Second summary" })
      yield* Effect.promise(async () => {
        await run.send(second.hook)
        await run.send(second.boundary)
        await settle()
      })
      expect(ops.compacted).toEqual(["session-a"])
      // The one hook call records the newest compaction as it is, without a /compact.
      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe("Second summary")
      expect(userMessages(run)).toHaveLength(1)
      expect((yield* record(test.storage)).compacted).toBe("Second summary")
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a compaction OpenCode drops before its hook runs leaves Claude's later compactions recorded", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        compactStep(),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const first = yield* turn(model.model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const dropped = ownCompaction(run, { summary: "Dropped summary" })
      yield* Effect.promise(async () => {
        await run.send(dropped.hook)
        await run.send(dropped.boundary)
      })
      yield* Effect.promise(() => ops.compactCalled)
      // OpenCode drops that compaction (the chat moved to another provider's model), and the next prompt runs.
      yield* turn(model.model, [user(REMEMBER!), ...reply(first), user(RECALL!)])
      // The dropped summary leaves out every turn since, so the user's /compact sends /compact and takes Claude's.
      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe(SUMMARY)
      expect(userMessages(run)).toHaveLength(3)
      expect(userMessages(run).at(-1).message.content).toBe("/compact")
      const later = ownCompaction(run, { summary: "Later summary" })
      yield* Effect.promise(async () => {
        await run.send(later.hook)
        await run.send(later.boundary)
        await settle()
      })
      // Claude's later compaction asks OpenCode to record it, and the hook takes it as it is.
      expect(ops.compacted).toEqual(["session-a", "session-a"])
      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe("Later summary")
      expect(userMessages(run)).toHaveLength(3)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a compaction OpenCode fails to record leaves no summary for a later /compact", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        compactStep(),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const failed = Promise.withResolvers<void>()
      const session = {
        ...ops.session,
        compact: () => Effect.sync(() => failed.resolve()).pipe(Effect.andThen(Effect.fail("busy"))),
      }
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, session)
      yield* turn(spy(test.model).model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const lost = ownCompaction(run, { summary: "Unrecorded summary" })
      yield* Effect.promise(async () => {
        await run.send(lost.hook)
        await run.send(lost.boundary)
        await failed.promise
        await settle()
      })
      // No prompt ran since, and still the user's /compact sends /compact rather than return the unrecorded summary.
      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe(SUMMARY)
      expect(userMessages(run).at(-1).message.content).toBe("/compact")
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("Claude's compaction inside a turn is recorded at once, and the next prompt from it continues", () =>
    Effect.gen(function* () {
      const drain = Promise.withResolvers<void>()
      const ops = operations()
      const inside = FakeClaude.expectTurn({ recording: RECORDING, index: 2 })
      const steps = [
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        { ...inside, beforeResult: drain.promise },
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ]
      const claude = FakeClaude.make(steps)
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const first = yield* turn(model.model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const history = [user(REMEMBER!), ...reply(first), user(RECALL!)]
      const running = yield* turn(model.model, history).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.promise(() => claude.started(steps[2]!))
      // A subagent compacting its own context sets nothing.
      const subagent = ownCompaction(run, { summary: "A subagent's summary", agent: "agent-1" })
      yield* Effect.promise(async () => {
        await run.send(subagent.hook)
        await run.send(subagent.boundary)
        await settle()
      })
      expect(ops.compacted).toEqual([])
      const own = ownCompaction(run, { summary: "Compacted mid-turn" })
      yield* Effect.promise(async () => {
        await run.send(own.hook)
        await run.send(own.boundary)
      })
      // OpenCode is told while the turn still runs.
      yield* Effect.promise(() => ops.compactCalled)
      expect(ops.compacted).toEqual(["session-a"])
      drain.resolve()
      yield* Fiber.join(running)
      // The turn's own prompt was prepared before the compaction, so the record is not rewritten.
      expect((yield* record(test.storage)).compactions).toBeUndefined()

      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe("Compacted mid-turn")
      expect(userMessages(run)).toHaveLength(2)
      yield* turn(model.model, [...checkpoint("Compacted mid-turn"), user("And now?")])
      const after = yield* record(test.storage)
      expect(after.compactions).toEqual([4])
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: "And now?" }])
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a subagent's compaction does not end the wait for /compact", () =>
    Effect.gen(function* () {
      const recordedStep = compactStep()
      // The subagent's hook and boundary come first; the chat's own boundary only after the result.
      const own = recordedStep.replies.filter((message) => message.subtype !== "compact_boundary")
      const steps = [
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        { ...recordedStep, replies: own },
        FakeClaude.expectInterrupt(),
      ]
      const claude = FakeClaude.make(steps)
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      yield* turn(spy(test.model).model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const subagent = ownCompaction(run, { summary: "A subagent's summary", agent: "agent-1" })
      const compacting = yield* test.sessions
        .compact({ sessionID: "session-a", model: "haiku", native })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.promise(async () => {
        await claude.started(steps[2]!)
        await run.send(subagent.hook)
        await run.send(subagent.boundary)
        await claude.reached(steps[2]!)
        await settle()
      })
      expect(compacting.pollUnsafe()).toBeUndefined()
      const boundary = recorded.find((message) => message.subtype === "compact_boundary")
      yield* Effect.promise(() => run.send({ ...boundary, session_id: subagent.boundary.session_id }))
      expect(yield* Fiber.join(compacting)).toBe(SUMMARY)
      expect(ops.compacted).toEqual([])
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a compaction OpenCode recorded survives a restart, so the next prompt continues the same Claude session", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        compactStep(),
        FakeClaude.expectInterrupt(),
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const storage = TestSessions.storage()
      const first = yield* TestSessions.start(claude, storage, NATIVE)
      // Core's adapter keeps the first model, so the spy forwards to whichever server is running.
      let target = first.model
      const model = spy({
        ...first.model,
        doGenerate: (options) => target.doGenerate(options),
        doStream: (options) => target.doStream(options),
      })
      yield* turn(model.model, [user(REMEMBER!)])
      const before = yield* record(storage)
      const summary = yield* first.sessions.compact({ sessionID: "session-a", model: "haiku", native })
      expect((yield* record(storage)).compacted).toBe(summary)
      yield* first.registry.close()

      // OpenCode restarts before the next prompt.
      const second = yield* TestSessions.start(claude, storage, NATIVE)
      target = second.model
      const recall = yield* turn(model.model, [...checkpoint(summary), user(RECALL!)])
      expect(said(recall)).toContain("LANTERN")
      expect(claude.runs).toHaveLength(2)
      expect(claude.runs[1]!.args).toContain(`--resume=${before.claudeSessionID}`)
      const after = yield* record(storage)
      expect(after.claudeSessionID).toBe(before.claudeSessionID)
      expect(after.compactions).toEqual([2])
      expect(after.compacted).toBeUndefined()
      yield* second.registry.close()
      claude.check()
    }),
  )

  it.effect("/compact for a chat with no Claude session yet is refused and opens nothing", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([])
      const written: unknown[] = []
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, {
        ...operations().session,
        metadata: () => Effect.succeed({ "claude-agent": { sessionID: "imported-claude-session" } }),
        setMetadata: (_, metadata) => Effect.sync(() => void written.push(metadata)),
      })
      const error = yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native }).pipe(Effect.flip)
      expect(error.message).toContain("no Claude Code session to compact")
      expect(claude.runs).toHaveLength(0)
      // The imported chat keeps naming its Claude session.
      expect(written).toEqual([])
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("/compact with no live process resumes the chat's Claude session first", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        compactStep(),
        FakeClaude.expectInterrupt(),
      ])
      const storage = TestSessions.storage()
      const claudeSessionID = crypto.randomUUID()
      yield* SessionRecord.make(storage).set("session-a", {
        claudeSessionID,
        history: [{ hash: "a".repeat(64), claudeMessageID: crypto.randomUUID() }],
      })
      const test = yield* TestSessions.start(claude, storage, NATIVE)
      expect(yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })).toBe(SUMMARY)
      expect(claude.runs).toHaveLength(1)
      expect(claude.runs[0]!.args).toContain(`--resume=${claudeSessionID}`)
      expect(userMessages(claude.runs[0]!).map((message) => message.message.content)).toEqual(["/compact"])
      yield* test.registry.close()
      claude.check()
    }),
  )
})

// The background Bash turn: Claude's reply, then the turn Claude starts on its own when the command finishes
const backgroundTurn = FakeClaude.expectTurn({ recording: RECORDING, index: 3 }).replies
const firstResult = backgroundTurn.findIndex((message) => message.type === "result")
const ownTurn = backgroundTurn.slice(firstResult + 1)
const ownFirst = ownTurn.find(
  (message) =>
    (message.type === "stream_event" || message.type === "assistant" || message.type === "user") &&
    message.parent_tool_use_id === null,
)
const ownText = ownTurn
  .filter((message) => message.type === "assistant")
  .flatMap((message) => message.message.content.flatMap((part: any) => (part.type === "text" ? [part.text] : [])))
  .join("")
const notification = backgroundTurn.find((message) => message.subtype === "task_notification")

// The hash of the recall prompt as OpenCode sends it, as a record lists it when Claude never received it
const recallHash = () => Fingerprint.message({ role: "user", content: [{ type: "text", text: RECALL! }] })

// Claude's own turn again with fresh IDs, as a later turn Claude starts on its own; `end` is its result's index.
function laterOwnTurn() {
  const ids = new Map<string, string>()
  const fresh = (uuid: string) => ids.get(uuid) ?? ids.set(uuid, crypto.randomUUID()).get(uuid)!
  const messages = ownTurn.map((message) => (message.uuid ? { ...message, uuid: fresh(message.uuid) } : message))
  return { messages, end: messages.findIndex((message) => message.type === "result"), first: fresh(ownFirst.uuid) }
}

// Starts a step that streams Claude's turn `claudeTurn` with the prompt steered in after its notice, and stops it once
// it waits for Claude's next turn to end.
const stopWaiting = Effect.fn(function* (
  model: LanguageModelV3,
  prompt: LanguageModelV3Prompt,
  claudeTurn: string,
) {
  const asking = yield* Effect.promise(() =>
    model.doStream({
      prompt,
      headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
      providerOptions: {
        "claude-agent": {
          [ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION]: [claudeTurn],
          [ClaudeAgentLanguageModel.CLAUDE_TURN_INPUT_OPTION]: true,
        },
      },
    }),
  )
  yield* Effect.promise(settle)
  yield* Effect.promise(() => asking.stream.cancel())
  yield* Effect.promise(settle)
})

const text = (value: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text: value }] })

describe("turns Claude starts on its own in native mode", () => {
  it.effect("a finished background shell is admitted as OpenCode's notice, and its step streams Claude's turn", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      expect(said(started)).toBe("STARTED")
      const notice = yield* Effect.promise(() => ops.noticed)
      expect(notice).toEqual({
        sessionID: "session-a",
        text: notification.summary,
        description: "sleep 3 && echo done",
        metadata: {
          [ClaudeSessions.NOTICE_KEY]: { claudeTurn: ownFirst.uuid },
          source: "shell",
          shellID: notification.task_id,
          state: "completed",
        },
      })
      const before = yield* record(test.storage)

      const history = [user(BACKGROUND!), ...reply(started), user(notice.text)]
      model.claudeTurn = ownFirst.uuid
      const own = yield* turn(model.model, history)
      expect(said(own)).toBe(ownText)
      // Nothing was written to Claude for it.
      expect(userMessages(claude.runs[0]!)).toHaveLength(1)
      expect(SyncDecision.decide(model.prompts[1]!, before).kind).toBe("continue")
      const after = yield* record(test.storage)
      expect(after.claudeSessionID).toBe(before.claudeSessionID)
      // The notice gave Claude no message, so no fork starts at it; Claude's reply to it is the next fork point.
      expect(after.history!.at(-2)!.claudeMessageID).toBeUndefined()
      expect(after.history!.at(-1)!.claudeMessageID).toBe(
        ownTurn.findLast((message) => message.type === "assistant").uuid,
      )

      history.push(...reply(own), user(RECALL!))
      yield* turn(model.model, history)
      expect(SyncDecision.decide(model.prompts[2]!, after).kind).toBe("continue")
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(claude.runs[0]!).map((message) => message.message.content)).toEqual([
        [{ type: "text", text: BACKGROUND }],
        [{ type: "text", text: RECALL }],
      ])
      expect(ops.notices).toHaveLength(1)
      yield* test.registry.close()
      claude.check()
    }),
  )

  for (const shell of [true, false])
    it.effect(
      `a synchronous subagent's result inside a turn does not stand in for a later turn's notice (shell: ${shell})`,
      () =>
        Effect.gen(function* () {
          // Turn one also calls a subagent and waits for it; its notification arrives while that turn is open.
          const call = backgroundTurn.find(
            (message) =>
              message.type === "assistant" && message.message.content.some((part: any) => part.type === "tool_use"),
          )
          const agent = {
            ...call,
            uuid: crypto.randomUUID(),
            message: {
              ...call.message,
              content: [
                {
                  type: "tool_use",
                  id: "toolu_subagent",
                  name: "Agent",
                  input: { description: "Reply", prompt: "Reply 'sub ok'.", run_in_background: false },
                },
              ],
            },
          }
          const subagent = { ...notification, task_id: "a-subagent", tool_use_id: "toolu_subagent", summary: "sub ok" }
          const result = backgroundTurn.find(
            (message) =>
              message.type === "user" && message.message.content.some?.((part: any) => part.type === "tool_result"),
          )
          const replies = (shell: boolean) => [
            ...backgroundTurn.slice(0, firstResult).filter((message) => shell || message !== notification),
            agent,
            { ...subagent, uuid: crypto.randomUUID() },
            {
              ...result,
              uuid: crypto.randomUUID(),
              message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "toolu_subagent", content: "sub ok" }],
              },
            },
            ...backgroundTurn.slice(firstResult),
          ]
          const background = FakeClaude.expectTurn({ recording: RECORDING, index: 3 })
          const claude = FakeClaude.make([
            FakeClaude.expectStartup({ recording: RECORDING }),
            { ...background, replies: replies(shell) },
            FakeClaude.expectInterrupt(),
          ])
          const ops = operations()
          const test = yield* TestSessions.start(
            claude,
            TestSessions.storage(),
            NATIVE,
            undefined,
            undefined,
            ops.session,
          )
          yield* turn(spy(test.model).model, [user(BACKGROUND!)])
          const notice = yield* Effect.promise(() => ops.noticed)
          // With the shell's notification, its notice; without one, Claude's own turn is labelled by what it says.
          if (shell)
            expect(notice).toMatchObject({
              text: notification.summary,
              description: "sleep 3 && echo done",
              metadata: { source: "shell", shellID: notification.task_id, state: "completed" },
            })
          else expect([notice.text, notice.description]).not.toContain("sub ok")
          yield* test.registry.close()
        }),
    )

  it.effect("a prompt cancelled while it waits for Claude's own turn leaves that turn running", () =>
    Effect.gen(function* () {
      const background = FakeClaude.expectTurn({ recording: RECORDING, index: 3 })
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        { ...background, replies: backgroundTurn.slice(0, firstResult + 1) },
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const run = claude.runs[0]!
      const end = ownTurn.findIndex((message) => message.type === "result")
      yield* Effect.promise(async () => {
        for (const message of ownTurn.slice(0, end)) await run.send(message)
      })
      const notice = yield* Effect.promise(() => ops.noticed)
      const asking = yield* TestSessions.stream(test.model, [
        ...model.prompts[0]!,
        { role: "assistant", content: [{ type: "text", text: said(started) }] },
        { role: "user", content: [{ type: "text", text: RECALL! }] },
      ])
      yield* Effect.promise(settle)
      yield* Effect.promise(() => asking.stream.cancel())
      yield* Effect.promise(settle)
      // The cancelled step began no turn, so Claude's turn is not its to interrupt.
      expect(run.received.filter((message) => message.request?.subtype === "interrupt")).toHaveLength(0)
      expect(userMessages(run)).toHaveLength(1)
      yield* Effect.promise(async () => {
        for (const message of ownTurn.slice(end)) await run.send(message)
      })
      model.claudeTurn = ownFirst.uuid
      const own = yield* turn(model.model, [user(BACKGROUND!), ...reply(started), user(notice.text)])
      expect(said(own)).toBe(ownText)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a prompt steered in after a notice streams Claude's turn, then goes to Claude in the same step", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      model.claudeTurn = ownFirst.uuid
      model.claudeTurnInput = true
      const step = yield* turn(model.model, [user(BACKGROUND!), ...reply(started), user(notice.text), user(RECALL!)])
      // Claude's own reply, then its answer to the prompt, in one step
      expect(said(step).startsWith(ownText)).toBe(true)
      expect(said(step).slice(ownText.length)).toContain("LANTERN")
      const run = claude.runs[0]!
      expect(userMessages(run)).toHaveLength(2)
      // Only the prompt: the notice is of the turn this step streamed, which Claude wrote and must not answer again.
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      expect(JSON.stringify(userMessages(run).at(-1).message.content)).not.toContain(notice.text)
      // The input's checkpoint is the user message Claude received.
      const after = yield* record(test.storage)
      expect(after.history!.at(-2)!.claudeMessageID).toBe(userMessages(run).at(-1).uuid)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a step whose only input after a notice is a system message streams Claude's turn and sends nothing", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      // A step marked as carrying input whose only message after the notice is a system message, which Claude Code is
      // never sent: what is left once the notice is out is nothing.
      const asking = yield* Effect.promise(() =>
        test.model.doStream({
          prompt: [
            ...model.prompts[0]!,
            { role: "assistant", content: [{ type: "text", text: said(started) }] },
            { role: "user", content: [{ type: "text", text: notice.text }] },
            { role: "system", content: "Instructions updated: AGENTS.md" },
          ],
          headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
          providerOptions: {
            "claude-agent": {
              [ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION]: [ownFirst.uuid],
              [ClaudeAgentLanguageModel.CLAUDE_TURN_INPUT_OPTION]: true,
            },
          },
        }),
      )
      expect(TestSessions.text(yield* Effect.promise(() => TestSessions.collect(asking.stream)))).toBe(ownText)
      const run = claude.runs[0]!
      // No empty user message: Claude received only the first prompt.
      expect(userMessages(run)).toHaveLength(1)
      // The notice's checkpoint names no user message, as Claude received none.
      const after = yield* record(test.storage)
      expect(after.history!.at(-2)!.claudeMessageID).toBeUndefined()
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a step stopped while its prompt waits behind Claude's next turn leaves that prompt to the next", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      const run = claude.runs[0]!
      // Claude starts another turn of its own before the step for the first one's notice runs.
      const ids = new Map<string, string>()
      const fresh = (uuid: string) => ids.get(uuid) ?? ids.set(uuid, crypto.randomUUID()).get(uuid)!
      const next = ownTurn.map((message) => (message.uuid ? { ...message, uuid: fresh(message.uuid) } : message))
      const end = next.findIndex((message) => message.type === "result")
      yield* Effect.promise(async () => {
        for (const message of next.slice(0, end)) await run.send(message)
        await settle()
      })
      expect(ops.notices).toHaveLength(2)
      const prompt: LanguageModelV3Prompt = [
        ...model.prompts[0]!,
        { role: "assistant", content: [{ type: "text", text: said(started) }] },
        { role: "user", content: [{ type: "text", text: notice.text }] },
        { role: "user", content: [{ type: "text", text: RECALL! }] },
      ]
      const asking = yield* Effect.promise(() =>
        test.model.doStream({
          prompt,
          headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
          providerOptions: {
            "claude-agent": {
              [ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION]: [ownFirst.uuid],
              [ClaudeAgentLanguageModel.CLAUDE_TURN_INPUT_OPTION]: true,
            },
          },
        }),
      )
      yield* Effect.promise(settle)
      // The notice's turn has streamed; the prompt waits in begin while Claude's next turn runs, and the user stops it.
      expect(userMessages(run)).toHaveLength(1)
      yield* Effect.promise(() => asking.stream.cancel())
      yield* Effect.promise(settle)
      expect(userMessages(run)).toHaveLength(1)
      // The record holds the whole prompt and marks the prompt as never sent, so its group names no Claude message.
      const stopped = yield* record(test.storage)
      expect(stopped.interrupted).toBe(true)
      expect(stopped.unsentMessages).toEqual([recallHash()])
      expect(stopped.history!.at(-1)!.claudeMessageID).toBeUndefined()
      yield* Effect.promise(async () => {
        for (const message of next.slice(end)) await run.send(message)
        await settle()
      })
      // OpenCode keeps the stopped step's reply, Claude's first turn, after the prompt. The next step is the second
      // notice's own (nothing follows its notice, so it carries no input), and it streams Claude's second turn.
      model.claudeTurn = next.find((message) => message.uuid === fresh(ownFirst.uuid))!.uuid
      const resumed = yield* turn(model.model, [
        user(BACKGROUND!),
        ...reply(started),
        user(notice.text),
        user(RECALL!),
        { role: "assistant", content: [{ type: "text", text: ownText }] },
        user(ops.notices[1]!.text),
      ])
      // Then it sends the prompt the stopped step never sent, as a prompt, not showing Claude its own first turn again.
      expect(said(resumed)).toContain("LANTERN")
      expect(userMessages(run)).toHaveLength(2)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      expect(claude.runs).toHaveLength(1)
      // The record now holds the prompt as received.
      expect(JSON.stringify(userMessages(run))).not.toContain("<conversation-checkpoint>")
      const after = yield* record(test.storage)
      expect(after.unsentMessages).toBeUndefined()
      expect(after.history!.at(-2)!.claudeMessageID).toBe(userMessages(run).at(-1).uuid)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a step stopped with its prompt before the notice leaves that prompt to the same Claude session", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      const run = claude.runs[0]!
      const second = laterOwnTurn()
      yield* Effect.promise(async () => {
        for (const message of second.messages.slice(0, second.end)) await run.send(message)
        await settle()
      })
      expect(ops.notices).toHaveLength(2)
      // OpenCode put the prompt before the notice: [RECALL, n1]. The step streams Claude's first turn and is stopped
      // while the prompt waits behind Claude's second.
      yield* stopWaiting(
        test.model,
        [
          ...model.prompts[0]!,
          { role: "assistant", content: [{ type: "text", text: said(started) }] },
          text(RECALL!),
          text(notice.text),
        ],
        ownFirst.uuid,
      )
      expect(userMessages(run)).toHaveLength(1)
      const stopped = yield* record(test.storage)
      expect(stopped.interrupted).toBe(true)
      expect(stopped.unsentMessages).toEqual([recallHash()])
      expect(stopped.history!.at(-1)!.claudeMessageID).toBeUndefined()
      yield* Effect.promise(async () => {
        for (const message of second.messages.slice(second.end)) await run.send(message)
        await settle()
      })
      // The second notice's step streams Claude's second turn, then sends the prompt as a prompt to the same process.
      model.claudeTurn = second.first
      const resumed = yield* turn(model.model, [
        user(BACKGROUND!),
        ...reply(started),
        user(RECALL!),
        user(notice.text),
        { role: "assistant", content: [{ type: "text", text: ownText }] },
        user(ops.notices[1]!.text),
      ])
      expect(said(resumed)).toContain("LANTERN")
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run)).toHaveLength(2)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      expect(JSON.stringify(userMessages(run))).not.toContain("<conversation-checkpoint>")
      const after = yield* record(test.storage)
      expect(after.unsentMessages).toBeUndefined()
      expect(after.history!.at(-2)!.claudeMessageID).toBe(userMessages(run).at(-1).uuid)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a prompt left unsent by two stopped steps goes to the same Claude session with the next prompt", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      const run = claude.runs[0]!
      const send = (messages: readonly unknown[]) =>
        Effect.promise(async () => {
          for (const message of messages) await run.send(message)
          await settle()
        })
      const second = laterOwnTurn()
      const third = laterOwnTurn()
      const prefix: LanguageModelV3Prompt = [
        ...model.prompts[0]!,
        { role: "assistant", content: [{ type: "text", text: said(started) }] },
      ]
      // [n1, RECALL] stopped while the prompt waits behind Claude's second turn
      yield* send(second.messages.slice(0, second.end))
      const first: LanguageModelV3Prompt = [...prefix, text(notice.text), text(RECALL!)]
      yield* stopWaiting(test.model, first, ownFirst.uuid)
      yield* send(second.messages.slice(second.end))
      // The second notice's step streams Claude's second turn and is stopped too, behind Claude's third turn.
      yield* send(third.messages.slice(0, third.end))
      expect(ops.notices).toHaveLength(3)
      const resumed: LanguageModelV3Prompt = [
        ...first,
        { role: "assistant", content: [{ type: "text", text: ownText }] },
        text(ops.notices[1]!.text),
      ]
      yield* stopWaiting(test.model, resumed, second.first)
      expect(userMessages(run)).toHaveLength(1)
      const stopped = yield* record(test.storage)
      expect(stopped.interrupted).toBe(true)
      expect(stopped.unsentMessages).toEqual([recallHash()])
      expect(SyncDecision.decide([...resumed, { role: "assistant", content: [{ type: "text", text: ownText }] }], stopped)
        .kind).toBe("continue")
      yield* send(third.messages.slice(third.end))
      // The next prompt, steered in after the third notice, streams Claude's third turn and sends the prompt never sent
      // and then its own, as prompts to the same process.
      model.claudeTurn = third.first
      model.claudeTurnInput = true
      const next = yield* turn(model.model, [
        user(BACKGROUND!),
        ...reply(started),
        user(notice.text),
        user(RECALL!),
        { role: "assistant", content: [{ type: "text", text: ownText }] },
        user(ops.notices[1]!.text),
        { role: "assistant", content: [{ type: "text", text: ownText }] },
        user(ops.notices[2]!.text),
        user("Next"),
      ])
      expect(said(next)).toContain("LANTERN")
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run)).toHaveLength(2)
      expect(userMessages(run).at(-1).message.content).toEqual([
        { type: "text", text: RECALL },
        { type: "text", text: "Next" },
      ])
      expect(JSON.stringify(userMessages(run))).not.toContain("<conversation-checkpoint>")
      expect((yield* record(test.storage)).unsentMessages).toBeUndefined()
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a step that streams Claude's turn before a steered prompt marks where that turn ended", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      let ended = 0
      const counted = yield* TestSessions.rotating(
        {
          ...test.accounts,
          run: (request, dirs) =>
            test.accounts.run(
              {
                ...request,
                turnEnded: () => {
                  ended++
                  request.turnEnded?.()
                },
              },
              dirs,
            ),
        },
        NATIVE,
      )
      const model = spy(counted)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      expect(ended).toBe(0)
      model.claudeTurn = ownFirst.uuid
      model.claudeTurnInput = true
      const step = yield* turn(model.model, [user(BACKGROUND!), ...reply(started), user(notice.text), user(RECALL!)])
      expect(said(step)).toContain("LANTERN")
      // Claude's own turn ended inside the step; the prompt's turn ends the step with its result.
      expect(ended).toBe(1)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a notification a model call inside OpenCode's turn read never labels a later turn of Claude's own", () =>
    Effect.gen(function* () {
      // The shell finishes before the turn's second model call, which reads its notification.
      const earlier = backgroundTurn.slice(0, firstResult).filter((message) => message !== notification)
      const at = earlier.findLastIndex(
        (message) => message.type === "stream_event" && message.event.type === "message_start",
      )
      const background = FakeClaude.expectTurn({ recording: RECORDING, index: 3 })
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        {
          ...background,
          replies: [...earlier.slice(0, at), notification, ...earlier.slice(at), ...backgroundTurn.slice(firstResult)],
        },
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      yield* turn(spy(test.model).model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      expect(notice.description).not.toBe("sleep 3 && echo done")
      expect(notice.text).not.toBe(notification.summary)
      expect(notice.metadata).toEqual({ [ClaudeSessions.NOTICE_KEY]: { claudeTurn: ownFirst.uuid } })
      yield* test.registry.close()
    }),
  )

  it.effect("a prompt sent while Claude runs a turn of its own waits for it and gets its own reply", () =>
    Effect.gen(function* () {
      const background = FakeClaude.expectTurn({ recording: RECORDING, index: 3 })
      const answer = FakeClaude.expectTurn({ recording: RECORDING, index: 2 })
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        { ...background, replies: backgroundTurn.slice(0, firstResult + 1) },
        answer,
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const run = claude.runs[0]!
      const end = ownTurn.findIndex((message) => message.type === "result")
      yield* Effect.promise(async () => {
        for (const message of ownTurn.slice(0, end)) await run.send(message)
      })
      yield* Effect.promise(() => ops.noticed)
      const asking = yield* turn(model.model, [user(BACKGROUND!), ...reply(started), user(RECALL!)]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* Effect.promise(settle)
      // Held back in begin until Claude's turn ends
      expect(userMessages(run)).toHaveLength(1)
      expect(asking.pollUnsafe()).toBeUndefined()
      yield* Effect.promise(async () => {
        for (const message of ownTurn.slice(end)) await run.send(message)
      })
      const answered = yield* Fiber.join(asking)
      expect(said(answered)).toContain("LANTERN")
      expect(said(answered)).not.toContain(ownText)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      yield* test.registry.close()
      claude.check()
    }),
  )

  // Turns of Claude's own past the process's unread buffer (MAX_UNREAD_TURNS, 8): the first prompt's turn, then
  // `count` copies of it with fresh uuids, each finished. Returns the copies' first uuids.
  const ownTurns = (run: FakeClaude.Run, count: number) =>
    Effect.promise(async () => {
      const firsts: string[] = []
      for (let index = 0; index < count; index++) {
        const ids = new Map<string, string>()
        const fresh = (uuid: string) => ids.get(uuid) ?? ids.set(uuid, crypto.randomUUID()).get(uuid)!
        for (const message of ownTurn) await run.send(message.uuid ? { ...message, uuid: fresh(message.uuid) } : message)
        firsts.push(fresh(ownFirst.uuid))
      }
      await settle()
      return firsts
    })

  // A step as the native context hook leaves it for these turns' notices
  const ownStep = (
    model: ClaudeAgentLanguageModel.Model,
    prompt: LanguageModelV3Prompt,
    turns: readonly string[],
    input = false,
  ) =>
    Effect.promise(async () => {
      const result = await model.doStream({
        prompt,
        headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
        providerOptions: {
          "claude-agent": {
            [ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION]: [...turns],
            ...(input ? { [ClaudeAgentLanguageModel.CLAUDE_TURN_INPUT_OPTION]: true } : {}),
          },
        },
      })
      return TestSessions.collect(result.stream)
    })

  // With `asks`, Claude then answers RECALL.
  const startEvicted = Effect.fn(function* (count: number, asks = true) {
    const claude = FakeClaude.make([
      FakeClaude.expectStartup({ recording: RECORDING }),
      FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
      ...(asks ? [FakeClaude.expectTurn({ recording: RECORDING, index: 2 })] : []),
      FakeClaude.expectInterrupt(),
    ])
    const ops = operations()
    const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
    const model = spy(test.model)
    const started = yield* turn(model.model, [user(BACKGROUND!)])
    const notice = yield* Effect.promise(() => ops.noticed)
    const run = claude.runs[0]!
    const newer = yield* ownTurns(run, count)
    expect(ops.notices).toHaveLength(count + 1)
    // The prompt as OpenCode sends it once the first turn's notice was admitted
    const prompt: LanguageModelV3Prompt = [
      ...model.prompts[0]!,
      { role: "assistant", content: [{ type: "text", text: said(started) }] },
      { role: "user", content: [{ type: "text", text: notice.text }] },
    ]
    return { claude, test, run, prompt, newer }
  })

  it.effect("the step for a turn Claude evicted unread writes nothing to Claude and ends with one quiet finish", () =>
    Effect.gen(function* () {
      const { claude, test, run, prompt } = yield* startEvicted(8)
      const before = yield* record(test.storage)
      const parts = yield* ownStep(test.model, prompt, [ownFirst.uuid])
      expect(userMessages(run)).toHaveLength(1)
      expect(TestSessions.text(parts)).toBe("")
      expect(parts.filter((part) => part.type === "error")).toEqual([])
      expect(parts.filter((part) => part.type === "finish")).toMatchObject([
        { type: "finish", finishReason: { unified: "tool-calls", raw: "claude_turns_evicted" } },
      ])
      // No record: the step gave Claude nothing and streamed nothing.
      expect(yield* record(test.storage)).toEqual(before)
      // OpenCode drops the empty reply, so the next prompt lists the notice again; only the prompt reaches Claude.
      const next = yield* ownStep(
        test.model,
        [...prompt, { role: "user", content: [{ type: "text", text: RECALL! }] }],
        [ownFirst.uuid],
        true,
      )
      expect(TestSessions.text(next)).toContain("LANTERN")
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run)).toHaveLength(2)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      yield* test.registry.close()
      claude.check()
    }),
  )

  for (const count of [8, 19])
    it.effect(`a prompt steered in after an evicted turn's notice goes to Claude alone (${count + 1} turns)`, () =>
      Effect.gen(function* () {
        // Past MAX_NOTICES (16) turns, the evicted turn's text is no longer among the newest notice texts.
        const { claude, test, run, prompt } = yield* startEvicted(count)
        const parts = yield* ownStep(
          test.model,
          [...prompt, { role: "user", content: [{ type: "text", text: RECALL! }] }],
          [ownFirst.uuid],
          true,
        )
        expect(TestSessions.text(parts)).toContain("LANTERN")
        expect(userMessages(run)).toHaveLength(2)
        expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
        const after = yield* record(test.storage)
        expect(after.history!.at(-2)!.claudeMessageID).toBe(userMessages(run).at(-1).uuid)
        yield* test.registry.close()
        claude.check()
      }),
    )

  it.effect("a chat moved to another Claude session after an eviction sends that session the evicted turn's notice", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make(
        [
          FakeClaude.expectStartup({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING, index: 3 }),
          FakeClaude.expectStartup({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        ],
        { stops: true },
      )
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const started = yield* turn(model.model, [user(BACKGROUND!)])
      const notice = yield* Effect.promise(() => ops.noticed)
      yield* ownTurns(claude.runs[0]!, 8)
      // The first message was edited, so the chat starts a new Claude session that never saw the evicted turn.
      const prompt: LanguageModelV3Prompt = [
        { role: "user", content: [{ type: "text", text: `${BACKGROUND} (edited)` }] },
        { role: "assistant", content: [{ type: "text", text: said(started) }] },
        { role: "user", content: [{ type: "text", text: notice.text }] },
        { role: "user", content: [{ type: "text", text: RECALL! }] },
      ]
      yield* ownStep(test.model, prompt, [ownFirst.uuid], true)
      expect(claude.runs).toHaveLength(2)
      const sent = userMessages(claude.runs[1]!)
      expect(sent).toHaveLength(1)
      expect(JSON.stringify(sent[0].message.content)).toContain(JSON.stringify(notice.text).slice(1, -1))
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a step for an evicted turn and a buffered one streams the buffered turn and ends with its result", () =>
    Effect.gen(function* () {
      const { claude, test, run, prompt, newer } = yield* startEvicted(8, false)
      const parts = yield* ownStep(
        test.model,
        [...prompt, { role: "user", content: [{ type: "text", text: "A newer notice" }] }],
        [ownFirst.uuid, newer[0]!],
      )
      expect(TestSessions.text(parts)).toBe(ownText)
      expect(parts.filter((part) => part.type === "error")).toEqual([])
      expect(parts.filter((part) => part.type === "finish")).toMatchObject([
        { type: "finish", finishReason: { unified: "stop" } },
      ])
      expect(userMessages(run)).toHaveLength(1)
      yield* test.registry.close()
      claude.check()
    }),
  )

  test("nothing Claude sends between turns is kept, and a Claude-started turn's buffer goes once it is streamed", async () => {
    const claude = FakeClaude.make([
      FakeClaude.expectStartup({ recording: RECORDING }),
      FakeClaude.expectTurn({ recording: RECORDING }),
      FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
      FakeClaude.expectInterrupt(),
    ])
    const turns: string[] = []
    const session = await ClaudeSession.start(
      {
        ...ClaudeQueryOptions.base({ executable: FakeIO.EXECUTABLE, io: FakeIO.make({ claude }) }),
        sessionId: crypto.randomUUID(),
      },
      { turn: (first) => turns.push(first.uuid) },
      true,
    )
    try {
      await session.ready
      session.begin([{ type: "text", text: REMEMBER! }])
      await session.readStep(() => {}, [])
      const run = claude.runs[0]!
      const sessionID = session.id
      const noise = (index: number): any => {
        const uuid = `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`
        const kinds = [
          { type: "system", subtype: "task_progress", task_id: "agent-1", description: "Working", uuid },
          { type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status: "running" }, uuid },
          { type: "system", subtype: "hook_started", hook_id: "h", hook_name: "Stop", hook_event: "Stop", uuid },
          { type: "system", subtype: "status", status: null, uuid },
        ]
        return { ...kinds[index % kinds.length], session_id: sessionID }
      }
      const subagent = (index: number): any => {
        const uuid = `11111111-0000-4000-8000-${index.toString().padStart(12, "0")}`
        return index % 2
          ? {
              type: "stream_event",
              event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
              parent_tool_use_id: "toolu_subagent",
              uuid,
              session_id: sessionID,
            }
          : {
              type: "assistant",
              message: { ...recorded.find((message) => message.type === "assistant").message },
              parent_tool_use_id: "toolu_subagent",
              uuid,
              session_id: sessionID,
            }
      }
      for (let index = 0; index < 5_000; index++) await run.send(noise(index))
      const tasks = [{ task_id: "agent-1", task_type: "local_agent", description: "Subagent", start_time: 0 }]
      await run.send({ type: "system", subtype: "background_tasks_changed", tasks, uuid: crypto.randomUUID(), session_id: sessionID })
      for (let index = 0; index < 5_000; index++) await run.send(subagent(index))
      await settle()
      expect(session.running).toBe(false)
      expect(session.ownTurn).toBe(false)
      expect(turns).toEqual([])
      expect(session.background).toBe(true)

      const emitted: SDKMessage[] = []
      session.begin([{ type: "text", text: RECALL! }])
      const outcome = await session.readStep((message) => emitted.push(message), [])
      expect(outcome).toMatchObject({ type: "result", subtype: "success" })
      expect(emitted.some((message) => "parent_tool_use_id" in message && message.parent_tool_use_id)).toBe(false)
      expect(emitted.some((message) => message.uuid?.startsWith("00000000-") || message.uuid?.startsWith("11111111-"))).toBe(false)

      // A turn Claude starts on its own is buffered only until its step streams it.
      for (const message of ownTurn) await run.send({ ...message, session_id: sessionID })
      await settle()
      expect(turns).toEqual([ownFirst.uuid])
      // Finished, it holds the process no longer, but stays for its step.
      expect(session.ownTurn).toBe(false)
      expect(session.hasTurn(ownFirst.uuid)).toBe(true)
      const streamed: SDKMessage[] = []
      await session.readTurn(ownFirst.uuid, (message) => streamed.push(message))
      expect(streamed.at(-1)).toMatchObject({ type: "result" })
      expect(session.ownTurn).toBe(false)
      expect(session.hasTurn(ownFirst.uuid)).toBe(false)
    } finally {
      await session.stop()
    }
    claude.check()
  })
})

describe("forks of a compacted native chat", () => {
  it.effect("fork at a reply before or after Claude's compaction, and start fresh before the first reply", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make(
        [
          FakeClaude.expectStartup({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
          FakeClaude.expectStartup({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
          FakeClaude.expectStartup({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
          FakeClaude.expectStartup({ recording: RECORDING }),
          FakeClaude.expectTurn({ recording: RECORDING, index: 2 }),
        ],
        { stops: true },
      )
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      const model = spy(test.model)
      const first = yield* turn(model.model, [user(REMEMBER!)])
      const run = claude.runs[0]!
      const own = ownCompaction(run, { summary: "Claude's own summary" })
      yield* Effect.promise(async () => {
        await run.send(own.hook)
        await run.send(own.boundary)
      })
      const summary = yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })
      const recall = yield* turn(model.model, [...checkpoint(summary), user(RECALL!)])
      const parent = yield* record(test.storage)
      expect(parent.compactions).toEqual([2])

      const fork = (sessionID: string, prompt: LanguageModelV3Prompt) =>
        Effect.promise(async () => {
          const result = await test.model.doStream({
            prompt,
            headers: {
              [RequestKind.HEADER]: "primary",
              [RequestKind.SESSION_HEADER]: sessionID,
              [RequestKind.FORK_HEADER]: "session-a",
            },
          })
          return TestSessions.collect(result.stream)
        })
      const answer = (text: string): LanguageModelV3Prompt[number] => ({
        role: "assistant",
        content: [{ type: "text", text }],
      })
      const ask = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })

      // Before the compaction: the child's prompt runs from the first message.
      yield* fork("child-a", [...model.prompts[0]!, answer(said(first)), ask("Fork early")])
      expect(claude.forks[0]).toMatchObject({ source: parent.claudeSessionID, boundary: parent.history![1]!.claudeMessageID })
      expect(claude.runs[1]!.args).toContain(`--resume=${claude.forks[0]!.sessionID}`)
      const early = (yield* SessionRecord.make(test.storage).get("child-a"))!
      expect(early.claudeSessionID).toBe(claude.forks[0]!.sessionID)
      expect(early.compactions).toBeUndefined()
      expect(userMessages(claude.runs[1]!).map((message) => message.message.content)).toEqual([
        [{ type: "text", text: "Fork early" }],
      ])

      // After it: the child's prompt starts with the checkpoint message, then a user message that must not fold into it.
      yield* fork("child-b", [...model.prompts[1]!, answer(said(recall)), ask("Fork late")])
      expect(claude.forks[1]).toMatchObject({ source: parent.claudeSessionID, boundary: parent.history![4]!.claudeMessageID })
      expect(claude.runs[2]!.args).toContain(`--resume=${claude.forks[1]!.sessionID}`)
      const late = (yield* SessionRecord.make(test.storage).get("child-b"))!
      expect(late.compactions).toEqual([2])
      expect(late.history).toHaveLength(7)
      expect(userMessages(claude.runs[2]!).map((message) => message.message.content)).toEqual([
        [{ type: "text", text: "Fork late" }],
      ])

      // A fork point before the first reply shares nothing, so the child starts a fresh Claude session.
      yield* fork("child-c", [ask("A question of its own")])
      expect(claude.forks).toHaveLength(2)
      expect(claude.runs[3]!.args.some((arg) => arg.startsWith("--resume="))).toBe(false)
      yield* test.registry.close()
      claude.check()
    }),
  )
})
