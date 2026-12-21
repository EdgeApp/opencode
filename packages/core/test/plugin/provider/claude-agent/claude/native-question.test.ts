import { describe, expect } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { Form } from "@opencode/core/form"
import type { NativePermission } from "@opencode/core/plugin/provider/claude-agent/tools/native-permission"
import { NativeQuestion } from "@opencode/core/plugin/provider/claude-agent/tools/native-question"
import { Effect, Exit, Scope } from "effect"
import { it } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { TestSessions } from "../lib/sessions"

const NATIVE = { harness: "native" }

// The recording's steps: start-up, then for each prompt the user turn and the answer to Claude's question.
function script(dismissed: { readonly withoutResult?: boolean } = {}) {
  const [startup, answeredTurn, answer, dismissedTurn, dismissal] = FakeClaude.replay("native-question")
  if (!dismissal) throw new Error("native-question has two recorded questions")
  if (dismissed.withoutResult)
    // Claude can end the interrupted turn without a tool_result for the question.
    (dismissal as { replies: unknown[] }).replies = (dismissal as { replies: any[] }).replies.filter(
      (message) =>
        !(
          message.type === "user" &&
          Array.isArray(message.message.content) &&
          message.message.content.some((block: { type: string }) => block.type === "tool_result")
        ),
    )
  return {
    answered: [startup!, answeredTurn!, answer!, FakeClaude.expectInterrupt()],
    dismissed: [
      FakeClaude.expectStartup({ recording: "native-question" }),
      dismissedTurn!,
      dismissal,
      FakeClaude.expectInterrupt(),
    ],
  }
}

// OpenCode's permission check and form, answering every form with `state`
function ask(state: Form.TerminalState) {
  const forms: Form.CreateInput[] = []
  const value: Pick<NativePermission.Bridge, "assert" | "forms"> = {
    assert: () => Effect.void,
    forms: {
      ask: (form) =>
        Effect.sync(() => {
          forms.push(form)
          return state
        }),
    },
  }
  return { forms, value }
}

const question = (parts: readonly LanguageModelV3StreamPart[]) => ({
  call: parts.find((part) => part.type === "tool-call" && part.toolName === "question"),
  result: parts.find((part) => part.type === "tool-result" && part.toolName === "question"),
})

describe("Claude's questions in native mode", () => {
  it.effect("a recorded AskUserQuestion turn shows a question part, and Claude's reply uses the answers", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make(script().answered)
      const forms = ask({ status: "answered", answer: { q0: "Go", q1: ["tests", "README"] } })
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, forms.value)
      const parts = yield* TestSessions.reply(test.model, TestSessions.prompt("Ask me which language to use."))
      expect(forms.forms).toHaveLength(1)
      expect(forms.forms[0]!.sessionID).toBe("session-a")
      expect(forms.forms[0]!.fields.map((field) => [field.key, field.type])).toEqual([
        ["q0", "string"],
        ["q1", "multiselect"],
      ])
      const { call, result } = question(parts)
      expect(call).toMatchObject({ type: "tool-call", providerExecuted: true })
      expect(JSON.parse((call as { input: string }).input).questions[1].multiple).toBe(true)
      expect(result).toMatchObject({ isError: false, result: { type: "text" } })
      expect(TestSessions.text(parts)).toContain("Go, with tests and a README")
      // Claude Code read the answers keyed by question text.
      const sent = claude.runs[0]!.received.find(
        (message) => message.type === "control_response" && message.response.response?.behavior,
      )
      expect(sent.response.response.updatedInput.answers).toEqual({
        "Which language should the hello-world script use?": "Go",
        "Which extras do you want alongside the script?": "tests, README",
      })
      yield* test.registry.close()
      claude.check()
    }),
  )

  for (const withoutResult of [false, true])
    it.effect(
      `a plain dismissal settles the question as OpenCode's own dismissal${withoutResult ? " when the turn ends without a result for it" : ""}`,
      () =>
        Effect.gen(function* () {
          const claude = FakeClaude.make(script({ withoutResult }).dismissed)
          const forms = ask({ status: "cancelled" })
          const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE, undefined, forms.value)
          const parts = yield* TestSessions.reply(test.model, TestSessions.prompt("Ask me again."))
          expect(forms.forms).toHaveLength(1)
          const { call, result } = question(parts)
          expect(result).toEqual({
            type: "tool-result",
            toolCallId: (call as { toolCallId: string }).toolCallId,
            toolName: "question",
            result: { type: "error", value: NativeQuestion.DISMISSED },
            isError: true,
          })
          // The question settles, then the turn Claude stopped finishes without an error.
          expect(parts.some((part) => part.type === "error")).toBe(false)
          const finish = parts.findIndex((part) => part.type === "finish")
          expect(parts[finish]).toMatchObject({ finishReason: { unified: "stop", raw: "tool_use" } })
          expect(parts.indexOf(result!)).toBeLessThan(finish)
          expect(parts.filter((part) => part.type === "tool-result")).toHaveLength(1)
          const sent = claude.runs[0]!.received.find(
            (message) => message.type === "control_response" && message.response.response?.behavior,
          )
          expect(sent.response.response).toMatchObject({
            behavior: "deny",
            message: NativeQuestion.DISMISSED,
            interrupt: true,
          })
          yield* test.registry.close()
          claude.check()
        }),
    )

  it.effect("after a plugin reload, a live process asks with the services of the load serving its location", () =>
    Effect.gen(function* () {
      const [startup, answeredTurn, answer, dismissedTurn, dismissal] = FakeClaude.replay("native-question")
      const claude = FakeClaude.make([
        startup!,
        answeredTurn!,
        answer!,
        dismissedTurn!,
        dismissal!,
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      // The load that opens the process
      const before = ask({ status: "answered", answer: { q0: "Go", q1: ["tests", "README"] } })
      const load = yield* Scope.make()
      const opened = yield* test.registry.attach({ ...test.input, ask: before.value }).pipe(Scope.provide(load))
      const first = TestSessions.prompt("Ask me which language to use.")
      const parts = yield* TestSessions.reply(yield* TestSessions.model(opened, NATIVE), first)
      expect(before.forms).toHaveLength(1)

      // A config edit reloads the plugin: the next load attaches, then the old one closes.
      const after = ask({ status: "cancelled" })
      const reloaded = yield* test.registry.attach({ ...test.input, ask: after.value })
      yield* Scope.close(load, Exit.void)
      const again = [
        ...first,
        { role: "assistant" as const, content: [{ type: "text" as const, text: TestSessions.text(parts) }] },
        { role: "user" as const, content: [{ type: "text" as const, text: "Ask me again." }] },
      ]
      yield* TestSessions.reply(yield* TestSessions.model(reloaded, NATIVE), again)
      expect(claude.runs).toHaveLength(1)
      expect(before.forms).toHaveLength(1)
      expect(after.forms).toHaveLength(1)
      yield* test.registry.close()
      claude.check()
    }),
  )
})
