import { describe, expect } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AISDK } from "@opencode/core/aisdk"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { ClaudeSessions } from "@opencode/core/plugin/provider/claude-agent/claude/sessions"
import { ClaudeAgentLanguageModel } from "@opencode/core/plugin/provider/claude-agent/language-model/claude-agent-language-model"
import { RequestKind } from "@opencode/core/plugin/provider/claude-agent/language-model/request-kind"
import { Effect, Result } from "effect"
import { testEffect } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { Recorder } from "../lib/recorder"
import { TestSessions } from "../lib/sessions"

const it = testEffect(AISDK.locationLayer)
const RECORDING = "native-compact"
const NATIVE = { harness: "native" }
const native = Result.getOrThrow(ClaudeQueryOptions.native(NATIVE))
const UNLABELLED = "Claude Code started a turn on its own."

// The recording's prompts: the code word, /compact, the recall after it, and the background Bash
const [REMEMBER, , RECALL, BACKGROUND] = Recorder.load(RECORDING).flatMap((line) =>
  line.from === "sdk" && line.message.type === "user" ? [line.message.message.content[0].text as string] : [],
)
const recorded = Recorder.load(RECORDING).flatMap((line) => (line.from === "claude" ? [line.message] : []))
const hookInput = recorded.find((message) => message.request?.subtype === "hook_callback").request.input
const SUMMARY: string = ClaudeSessions.summaryText(hookInput.compact_summary)

// The background Bash turn up to its result, then the turn Claude starts on its own when the command finishes. That
// turn carries no stamp of a prompt.
const backgroundTurn = FakeClaude.expectTurn({ recording: RECORDING, index: 3 }).replies
const firstResult = backgroundTurn.findIndex((message) => message.type === "result")
const ownTurn = backgroundTurn.slice(firstResult + 1)
const ownEnd = ownTurn.findIndex((message) => message.type === "result")
const ownText = ownTurn
  .filter((message) => message.type === "assistant")
  .flatMap((message) => message.message.content.flatMap((part: any) => (part.type === "text" ? [part.text] : [])))
  .join("")
const notification = backgroundTurn.find((message) => message.subtype === "task_notification")
// The recall prompt's own turn, stamped with the prompt's uuid
const recalled = () => FakeClaude.expectTurn({ recording: RECORDING, index: 2 })

const opensTurn = (message: any) =>
  (message.type === "stream_event" || message.type === "assistant" || message.type === "user") &&
  message.parent_tool_use_id === null

// Claude's own turn again, with fresh uuids, and the uuid of its first message
function freshOwnTurn() {
  const ids = new Map<string, string>()
  const fresh = (uuid: string) => ids.get(uuid) ?? ids.set(uuid, crypto.randomUUID()).get(uuid)!
  const messages = ownTurn.map((message) => (message.uuid ? { ...message, uuid: fresh(message.uuid) } : message))
  return { messages, first: messages.find(opensTurn).uuid as string }
}

function unstamped(message: any) {
  const { user_message_uuid: _uuid, user_message_uuids: _uuids, ...rest } = message
  return rest
}

// OpenCode's session operations, recording each call
function operations() {
  const compacted: string[] = []
  const notices: ClaudeSessions.Notice[] = []
  const noticed = Promise.withResolvers<ClaudeSessions.Notice>()
  return {
    compacted,
    notices,
    noticed: noticed.promise,
    session: {
      compact: (sessionID: string) =>
        Effect.sync(() => {
          compacted.push(sessionID)
        }),
      synthetic: (notice: ClaudeSessions.Notice) =>
        Effect.sync(() => {
          notices.push(notice)
          noticed.resolve(notice)
        }),
    },
  }
}

const userMessages = (run: FakeClaude.Run) => run.received.filter((message) => message.type === "user")
const interrupts = (run: FakeClaude.Run) => run.received.filter((message) => message.request?.subtype === "interrupt")
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50))
const finishes = (parts: readonly LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "finish")
const errors = (parts: readonly LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "error")
const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): LanguageModelV3Prompt[number] => ({
  role: "assistant",
  content: [{ type: "text", text }],
})

// The step the native context hook runs for a notice of Claude's own turn
const ownStep = (model: ClaudeAgentLanguageModel.Model, prompt: LanguageModelV3Prompt, turn: string) =>
  Effect.promise(async () => {
    const result = await model.doStream({
      prompt,
      headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
      providerOptions: { "claude-agent": { [ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION]: [turn] } },
    })
    return TestSessions.collect(result.stream)
  })

// The background prompt answered, its shell's notification read, then `next` answers the recall prompt.
const start = Effect.fn(function* (
  next: FakeClaude.Step,
  options?: { readonly strip?: boolean; readonly stops?: boolean; readonly after?: readonly FakeClaude.Step[] },
) {
  const background = FakeClaude.expectTurn({ recording: RECORDING, index: 3 })
  const first = backgroundTurn.slice(0, firstResult + 1)
  const claude = FakeClaude.make(
    [
      FakeClaude.expectStartup({ recording: RECORDING }),
      { ...background, replies: options?.strip ? first.map(unstamped) : first },
      next,
      ...(options?.after ?? []),
      FakeClaude.expectInterrupt(),
    ],
    { stops: options?.stops },
  )
  const ops = operations()
  const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
  const prompt = TestSessions.prompt(BACKGROUND!)
  const started = TestSessions.text(yield* TestSessions.reply(test.model, prompt))
  expect(started).toBe("STARTED")
  return { claude, ops, test, run: claude.runs[0]!, history: [...prompt, assistant(started)] }
})

describe("a prompt's turn opens at Claude Code's stamp of that prompt", () => {
  it.effect("a turn Claude starts just before a prompt reaches it stays Claude's own", () =>
    Effect.gen(function* () {
      const own = freshOwnTurn()
      const recall = recalled()
      const { claude, ops, test, run, history } = yield* start({
        ...recall,
        replies: [...own.messages, ...recall.replies],
      })
      const asked = [...history, user(RECALL!)]
      const answer = yield* TestSessions.reply(test.model, asked)
      // Only the prompt's own reply
      expect(TestSessions.text(answer)).toContain("LANTERN")
      expect(TestSessions.text(answer)).not.toContain(ownText)
      yield* Effect.promise(settle)
      // One notice, for Claude's turn, labelled by the shell that finished
      expect(ops.notices).toHaveLength(1)
      expect(ops.notices[0]).toMatchObject({
        text: notification.summary,
        description: "sleep 3 && echo done",
        metadata: { [ClaudeSessions.NOTICE_KEY]: { claudeTurn: own.first }, source: "shell", state: "completed" },
      })
      expect(ops.notices.map((notice) => notice.text)).not.toContain(UNLABELLED)
      // The notice's step streams Claude's turn to its result.
      const parts = yield* ownStep(
        test.model,
        [...asked, assistant(TestSessions.text(answer)), user(ops.notices[0]!.text)],
        own.first,
      )
      expect(TestSessions.text(parts)).toBe(ownText)
      expect(errors(parts)).toEqual([])
      expect(finishes(parts)).toMatchObject([{ finishReason: { unified: "stop" } }])
      expect(userMessages(run)).toHaveLength(2)
      expect(claude.runs).toHaveLength(1)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a prompt Claude folds into a turn of its own takes that turn over from the stamped message on", () =>
    Effect.gen(function* () {
      const own = freshOwnTurn()
      const recall = recalled()
      // Claude's turn opens unstamped and has no result before the prompt's stamped messages begin.
      const { claude, ops, test, run, history } = yield* start({
        ...recall,
        replies: [...own.messages.slice(0, ownEnd), ...recall.replies],
      })
      const asked = [...history, user(RECALL!)]
      const answer = yield* TestSessions.reply(test.model, asked)
      expect(TestSessions.text(answer)).toContain("LANTERN")
      expect(TestSessions.text(answer)).not.toContain(ownText)
      expect(finishes(answer)).toHaveLength(1)
      yield* Effect.promise(settle)
      expect(ops.notices).toHaveLength(1)
      expect(ops.notices[0]!.metadata).toMatchObject({ [ClaudeSessions.NOTICE_KEY]: { claudeTurn: own.first } })
      // Claude's part of the turn, ended where the prompt took it over, with one finish of the step's own
      const parts = yield* ownStep(
        test.model,
        [...asked, assistant(TestSessions.text(answer)), user(ops.notices[0]!.text)],
        own.first,
      )
      expect(TestSessions.text(parts)).toBe(ownText)
      expect(errors(parts)).toEqual([])
      expect(finishes(parts)).toHaveLength(1)
      expect(userMessages(run)).toHaveLength(2)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("without stamps, the first turn-opening message after a prompt is the prompt's", () =>
    Effect.gen(function* () {
      const own = freshOwnTurn()
      const recall = recalled()
      const { claude, ops, test } = yield* start(
        { ...recall, replies: [...own.messages, ...recall.replies].map(unstamped) },
        { strip: true },
      )
      const answer = yield* TestSessions.reply(test.model, [
        ...TestSessions.prompt(BACKGROUND!),
        assistant("STARTED"),
        user(RECALL!),
      ])
      // As before stamps: the prompt's step takes Claude's turn, and the prompt's own turn is read as Claude's.
      expect(TestSessions.text(answer)).toBe(ownText)
      yield* Effect.promise(settle)
      expect(ops.notices).toHaveLength(1)
      expect(ops.notices[0]!.metadata).not.toMatchObject({ [ClaudeSessions.NOTICE_KEY]: { claudeTurn: own.first } })
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a step stopped while its prompt waits behind Claude's own turn withdraws it", () =>
    Effect.gen(function* () {
      const own = freshOwnTurn()
      const release = Promise.withResolvers<void>()
      const recall = recalled()
      const step = { ...recall, replies: [...own.messages, ...recall.replies], beforeResult: release.promise }
      const { claude, ops, test, run, history } = yield* start(step, { stops: true, after: [recalled()] })
      const asked = [...history, user(RECALL!)]
      const asking = yield* TestSessions.stream(test.model, asked)
      yield* Effect.promise(() => ops.noticed)
      yield* Effect.promise(settle)
      // The prompt was sent and waits behind Claude's turn; the user stops its step.
      expect(userMessages(run)).toHaveLength(2)
      yield* Effect.promise(() => asking.stream.cancel())
      yield* Effect.promise(settle)
      // Claude's own turn is not the step's to interrupt.
      expect(interrupts(run)).toHaveLength(0)
      release.resolve()
      yield* Effect.promise(() => claude.reached(step))
      yield* Effect.promise(settle)
      // The turn Claude opens late for the withdrawn prompt is interrupted once and admits no notice.
      expect(interrupts(run)).toHaveLength(1)
      expect(ops.notices).toHaveLength(1)
      // Claude's turn streams whole in its notice's step.
      const noticed = [...asked, user(ops.notices[0]!.text)]
      const parts = yield* ownStep(test.model, noticed, own.first)
      expect(TestSessions.text(parts)).toBe(ownText)
      expect(errors(parts)).toEqual([])
      // The next prompt gets its own reply from the same process.
      const next = yield* TestSessions.reply(test.model, [...noticed, assistant(ownText), user(RECALL!)])
      expect(TestSessions.text(next)).toContain("LANTERN")
      expect(TestSessions.text(next)).not.toContain(ownText)
      expect(interrupts(run)).toHaveLength(1)
      expect(claude.runs).toHaveLength(1)
      expect(userMessages(run).at(-1).message.content).toEqual([{ type: "text", text: RECALL }])
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a withdrawn prompt's late turn reads the notifications queued before it", () =>
    Effect.gen(function* () {
      const own = freshOwnTurn()
      const wake = freshOwnTurn()
      const release = Promise.withResolvers<void>()
      const recall = recalled()
      // A shell's notification arrives after Claude's own turn and before the late turn, then Claude wakes on its own.
      const stale = { ...notification, uuid: crypto.randomUUID(), summary: "STALE NOTICE" }
      const step = {
        ...recall,
        replies: [...own.messages, stale, ...recall.replies, ...wake.messages],
        beforeResult: release.promise,
      }
      const { claude, ops, test, run, history } = yield* start(step, { stops: true })
      const asking = yield* TestSessions.stream(test.model, [...history, user(RECALL!)])
      yield* Effect.promise(() => ops.noticed)
      yield* Effect.promise(settle)
      yield* Effect.promise(() => asking.stream.cancel())
      yield* Effect.promise(settle)
      release.resolve()
      yield* Effect.promise(() => claude.reached(step))
      yield* Effect.promise(settle)
      expect(interrupts(run)).toHaveLength(1)
      // The late turn's model call read the notification, so Claude's next turn of its own is not labelled with it.
      expect(ops.notices).toHaveLength(2)
      expect(ops.notices[1]).toMatchObject({
        text: UNLABELLED,
        metadata: { [ClaudeSessions.NOTICE_KEY]: { claudeTurn: wake.first } },
      })
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a /compact's unstamped messages are not read as a turn of Claude's own", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING, index: 1 }),
        FakeClaude.expectInterrupt(),
      ])
      const ops = operations()
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, undefined, ops.session)
      yield* TestSessions.reply(test.model, TestSessions.prompt(REMEMBER!))
      const summary = yield* test.sessions.compact({ sessionID: "session-a", model: "haiku", native })
      expect(summary).toBe(SUMMARY)
      // A compaction this registry asked for is not recorded again as Claude's own.
      expect(ops.compacted).toEqual([])
      expect(ops.notices).toEqual([])
      yield* test.registry.close()
      claude.check()
    }),
  )
})
