import { describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { PermissionResult, PermissionUpdate, SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { Form } from "@opencode/core/form"
import { ConvertClaudeStream } from "@opencode/core/plugin/provider/claude-agent/language-model/convert-claude-stream"
import { CallLink } from "@opencode/core/plugin/provider/claude-agent/tools/call-link"
import { NativePermission } from "@opencode/core/plugin/provider/claude-agent/tools/native-permission"
import { NativeQuestion } from "@opencode/core/plugin/provider/claude-agent/tools/native-question"
import { AIError } from "@opencode/ai/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"

type AssertInput = Parameters<NativePermission.Bridge["assert"]>[0]
type AssertOptions = Parameters<NativePermission.Bridge["assert"]>[1]

const suggestions: PermissionUpdate[] = [
  { type: "addRules", rules: [{ toolName: "Write" }], behavior: "allow", destination: "session" },
]

// A bridge whose permission check answers with `outcome` and whose form answers with `form`, recording both.
function fake(
  input: {
    outcome?: Effect.Effect<void, Tool.Error>
    form?: Form.TerminalState
    link?: NativePermission.Bridge["link"]
  } = {},
) {
  const asserted: AssertInput[] = []
  const located: Array<AssertOptions | undefined> = []
  const forms: Form.CreateInput[] = []
  const bridge: NativePermission.Bridge = {
    sessionID: "ses_native",
    directory: "/tmp/project",
    link: input.link,
    assert: (request, assertOptions) =>
      Effect.suspend(() => {
        asserted.push(request)
        located.push(assertOptions)
        return input.outcome ?? Effect.void
      }),
    forms: {
      ask: (form) =>
        Effect.sync(() => {
          forms.push(form)
          return input.form ?? { status: "cancelled" }
        }),
    },
    run: (effect, signal) => Effect.runPromise(effect, { signal }),
  }
  return { bridge, asserted, located, forms, canUseTool: NativePermission.canUseTool(bridge) }
}

const options = (toolUseID = "toolu_1") => ({
  signal: new AbortController().signal,
  suggestions,
  toolUseID,
  requestId: "r",
})

const declined = Effect.die(new Error("Permission.DeclinedError"))

describe("native permission prompts", () => {
  test("each Claude tool asks with the action and resources of OpenCode's own tool of that kind", async () => {
    const cases: Array<[string, Record<string, unknown>, Partial<AssertInput>]> = [
      [
        "Edit",
        { file_path: "/tmp/project/src/a.ts", old_string: "a", new_string: "b" },
        { action: "edit", resources: ["src/a.ts"], save: ["*"] },
      ],
      [
        "Write",
        { file_path: "/tmp/project/hello.txt", content: "hi" },
        { action: "edit", resources: ["hello.txt"], save: ["*"] },
      ],
      ["Write", { file_path: "/etc/hosts", content: "" }, { action: "edit", resources: ["/etc/hosts"], save: ["*"] }],
      ["Write", { file_path: "notes/b.txt", content: "" }, { action: "edit", resources: ["notes/b.txt"], save: ["*"] }],
      [
        "Bash",
        { command: "ls -la", description: "List" },
        { action: "shell", resources: ["ls -la"], save: ["ls -la"] },
      ],
      [
        "WebFetch",
        { url: "https://example.com/a", prompt: "Summarize" },
        {
          action: "webfetch",
          resources: ["https://example.com/a"],
          save: ["https://example.com", "https://example.com/*"],
        },
      ],
      ["WebSearch", { query: "OpenCode" }, { action: "websearch", resources: ["OpenCode"], save: ["*"] }],
      ["Skill", { skill: "hello-check" }, { action: "skill", resources: ["hello-check"], save: ["hello-check"] }],
      // Fallbacks when the input lacks the field its resource comes from
      ["Bash", {}, { action: "shell", resources: ["Bash"], save: undefined }],
      ["Write", { file_path: "" }, { action: "edit", resources: ["Write"], save: ["*"] }],
      ["WebFetch", {}, { action: "webfetch", resources: ["WebFetch"], save: ["*"] }],
      ["Skill", {}, { action: "skill", resources: ["Skill"], save: undefined }],
      [
        "NotebookEdit",
        { notebook_path: "/tmp/project/a.ipynb" },
        { action: "NotebookEdit", resources: ["NotebookEdit"], save: ["*"] },
      ],
      ["mcp__docs__search", { q: "x" }, { action: "mcp__docs__search", resources: ["mcp__docs__search"], save: ["*"] }],
      ["ExitPlanMode", { plan: "1. Do it" }, { action: "ExitPlanMode", resources: ["plan"], save: undefined }],
    ]
    for (const [tool, input, expected] of cases) {
      const test = fake()
      const result = await test.canUseTool(tool, input, options())
      expect(result).toEqual({ behavior: "allow", updatedInput: input })
      expect(test.asserted).toHaveLength(1)
      const asked = test.asserted[0]!
      expect({ action: asked.action, resources: asked.resources, save: asked.save }).toEqual({
        action: expected.action!,
        resources: expected.resources!,
        save: expected.save,
      })
      expect(asked.sessionID).toBe("ses_native" as never)
      const claude = { tool, input, suggestions }
      // Mapped tools draw on OpenCode's own prompt; the rest show Claude's input as argument lines.
      const mapped = ["edit", "shell", "webfetch", "websearch", "skill"].includes(asked.action)
      expect(asked.metadata).toEqual(mapped ? { "claude-agent": claude } : { "claude-agent": claude, input })
      expect(test.forms).toEqual([])
    }
  })

  test("accepting a plan passes back the mode change Claude Code suggested, so it leaves plan mode", async () => {
    const leave: PermissionUpdate[] = [
      ...suggestions,
      { type: "setMode", mode: "acceptEdits", destination: "session" },
    ]
    const accepted = fake()
    const plan = { plan: "1. Do it" }
    expect(await accepted.canUseTool("ExitPlanMode", plan, { ...options(), suggestions: leave })).toEqual({
      behavior: "allow",
      updatedInput: plan,
      updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
    })
    // Other tools keep Claude Code's suggestions for an "always" saved through OpenCode's prompt.
    expect(await accepted.canUseTool("Bash", { command: "ls" }, { ...options(), suggestions: leave })).toEqual({
      behavior: "allow",
      updatedInput: { command: "ls" },
    })
    // With no mode change suggested, the plan is accepted as asked.
    expect(await accepted.canUseTool("ExitPlanMode", plan, options())).toEqual({ behavior: "allow", updatedInput: plan })
  })

  test("feedback or a deny rule denies with its reason, and a plain rejection stops Claude's turn", async () => {
    const corrected = fake({ outcome: Effect.fail(new Tool.Error({ message: "Use notes.txt instead" })) })
    expect(await corrected.canUseTool("Write", { file_path: "/tmp/project/a.txt" }, options())).toEqual({
      behavior: "deny",
      message: "Use notes.txt instead",
    })
    const rejected = fake({ outcome: declined })
    expect(await rejected.canUseTool("Write", { file_path: "/tmp/project/a.txt" }, options())).toEqual({
      behavior: "deny",
      message: NativePermission.REJECTED,
      interrupt: true,
    })
    // Claude Code stopped waiting for the answer
    const abort = new AbortController()
    abort.abort()
    const never = fake({ outcome: Effect.never })
    expect(
      await never.canUseTool("Bash", { command: "ls" }, { ...options("toolu_gone"), signal: abort.signal }),
    ).toEqual({
      behavior: "deny",
      message: NativePermission.REJECTED,
      interrupt: true,
    })
    // Remembered as a plain rejection, so Claude's stopped turn ends quietly
    expect(NativePermission.wasRejected("toolu_gone")).toBe(true)
    // A question Claude stopped waiting for is dismissed the same way; a subagent's is not remembered.
    expect(
      await never.canUseTool("AskUserQuestion", { questions: QUESTIONS }, { ...options("toolu_q_gone"), signal: abort.signal }),
    ).toEqual({ behavior: "deny", message: NativeQuestion.DISMISSED, interrupt: true })
    expect(NativeQuestion.wasDismissed("toolu_q_gone")).toBe(true)
    await never.canUseTool("Bash", { command: "ls" }, { ...options("toolu_sub"), agentID: "a1", signal: abort.signal })
    expect(NativePermission.wasRejected("toolu_sub")).toBe(false)
  })
})

describe("remembered answers", () => {
  test("rejections keep only the newest 256 calls, and a subagent's is still never kept", async () => {
    const rejecting = fake({ outcome: declined })
    // Claude stopped waiting before the ask could be served.
    const gone = NativePermission.canUseTool({ ...rejecting.bridge, run: () => Promise.reject(new Error("gone")) })
    const ids = Array.from({ length: 257 }, (_, index) => `toolu_bounded_rejection_${index}`)
    for (const [index, id] of ids.entries())
      await (index % 2 === 0 ? rejecting.canUseTool : gone)("Write", { file_path: "/tmp/project/a.txt" }, options(id))
    await gone("Bash", { command: "ls" }, { ...options("toolu_bounded_sub"), agentID: "a1" })
    expect(NativePermission.wasRejected(ids[0]!)).toBe(false)
    expect(NativePermission.wasRejected(ids[1]!)).toBe(true)
    expect(NativePermission.wasRejected(ids[256]!)).toBe(true)
    expect(NativePermission.wasRejected("toolu_bounded_sub")).toBe(false)
  })

  test("dismissals keep only the newest 256 calls", async () => {
    const plain = fake({ form: { status: "cancelled" } })
    const ids = Array.from({ length: 257 }, (_, index) => `toolu_bounded_dismissal_${index}`)
    for (const [index, id] of ids.entries())
      if (index % 2 === 0) NativeQuestion.dismiss(id)
      else await plain.canUseTool("AskUserQuestion", { questions: QUESTIONS }, options(id))
    expect(NativeQuestion.wasDismissed(ids[0]!)).toBe(false)
    expect(NativeQuestion.wasDismissed(ids[1]!)).toBe(true)
    expect(NativeQuestion.wasDismissed(ids[256]!)).toBe(true)
  })
})

const QUESTIONS = [
  {
    question: "Which language?",
    header: "Language",
    multiSelect: false,
    options: [
      { label: "Python", description: "Simplest" },
      { label: "Go", description: "One binary" },
    ],
  },
  {
    question: "Which extras?",
    header: "Extras",
    multiSelect: true,
    options: [{ label: "tests" }, { label: "README" }, { label: "Makefile" }],
  },
  { question: "Anything else?", header: "Notes", options: [] },
]

// A link lookup that counts its runs and finds `found`
function counting(found?: CallLink.Link) {
  const calls: string[] = []
  const link = (callID: string) =>
    Effect.sync(() => {
      calls.push(callID)
      return found
    })
  return { calls, link }
}

// A database whose every read fails, as a broken or closed SQLite file would
const brokenDatabase = {
  select: () => {
    throw new Error("disk I/O error")
  },
} as never

describe("native approvals carry their tool link", () => {
  test("a top-level approval asks with a lazy source for the message holding Claude's call", async () => {
    const lookup = counting({ messageID: "msg_bash", id: "toolu_bash" })
    const test = fake({ link: lookup.link })
    expect(await test.canUseTool("Bash", { command: "ls" }, options("toolu_bash"))).toEqual({
      behavior: "allow",
      updatedInput: { command: "ls" },
    })
    // The input is built as before, with no source; the permission service runs `locate` only when it asks.
    expect(test.asserted[0]!.source).toBeUndefined()
    expect(test.asserted[0]!.metadata).toEqual({
      "claude-agent": { tool: "Bash", input: { command: "ls" }, suggestions },
    })
    expect(lookup.calls).toEqual([])
    const locate = test.located[0]?.locate
    expect(locate).toBeDefined()
    expect(await Effect.runPromise(locate!)).toEqual({ type: "tool", messageID: "msg_bash", id: "toolu_bash" })
    expect(lookup.calls).toEqual(["toolu_bash"])
  })

  test("without a part, or after a database failure, the approval asks with no source", async () => {
    const missing = fake({ link: counting().link })
    await missing.canUseTool("Bash", { command: "ls" }, options())
    expect(await Effect.runPromise(missing.located[0]!.locate!)).toBeUndefined()

    const broken = fake({ link: (callID) => CallLink.locate(brokenDatabase, "ses_native", callID) })
    expect(await broken.canUseTool("Bash", { command: "ls" }, options())).toEqual({
      behavior: "allow",
      updatedInput: { command: "ls" },
    })
    expect(await Effect.runPromise(broken.located[0]!.locate!)).toBeUndefined()
  })

  test("a subagent's approval, or a bridge with no lookup, asks with no locate", async () => {
    const lookup = counting({ messageID: "msg_x", id: "toolu_x" })
    const subagent = fake({ link: lookup.link })
    await subagent.canUseTool("Bash", { command: "ls" }, { ...options(), agentID: "agent_1" })
    expect(subagent.located).toEqual([undefined])
    expect(lookup.calls).toEqual([])

    const unlinked = fake()
    await unlinked.canUseTool("Bash", { command: "ls" }, options())
    expect(unlinked.located).toEqual([undefined])
  })
})

describe("native questions", () => {
  test("AskUserQuestion checks the question permission, then asks one form field per question", async () => {
    const test = fake({
      form: { status: "answered", answer: { q0: "Go", q1: ["tests", "README"], q2: "Use Go 1.24" } },
    })
    const input = { questions: QUESTIONS }
    const result = await test.canUseTool("AskUserQuestion", input, options("toolu_q"))
    expect(test.asserted).toEqual([{ sessionID: "ses_native" as never, action: "question", resources: ["*"] }])
    expect(test.forms).toEqual([
      {
        sessionID: "ses_native",
        title: "Questions",
        metadata: { kind: "question", source: "claude-agent", toolUseID: "toolu_q" },
        fields: [
          {
            key: "q0",
            title: "Language",
            description: "Which language?",
            type: "string",
            options: [
              { value: "Python", label: "Python", description: "Simplest" },
              { value: "Go", label: "Go", description: "One binary" },
            ],
            custom: true,
          },
          {
            key: "q1",
            title: "Extras",
            description: "Which extras?",
            type: "multiselect",
            options: [
              { value: "tests", label: "tests", description: undefined },
              { value: "README", label: "README", description: undefined },
              { value: "Makefile", label: "Makefile", description: undefined },
            ],
            custom: true,
          },
          { key: "q2", title: "Notes", description: "Anything else?", type: "string", options: [], custom: true },
        ],
      },
    ])
    // Answers keyed by question text: a single choice, a multi-select joined, and a typed answer
    expect(result).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: QUESTIONS,
        answers: { "Which language?": "Go", "Which extras?": "tests, README", "Anything else?": "Use Go 1.24" },
      },
    })
    expect(NativeQuestion.wasDismissed("toolu_q")).toBe(false)
  })

  test("an unanswered question is left out of the answers", () => {
    expect(NativeQuestion.answers(QUESTIONS, { q1: ["Makefile"] })).toEqual({ "Which extras?": "Makefile" })
  })

  test("a dismissal with a message denies with it; a plain dismissal stops the turn and marks the call", async () => {
    const message = fake({ form: { status: "cancelled", message: "Not now, ask me tomorrow" } })
    expect(await message.canUseTool("AskUserQuestion", { questions: QUESTIONS }, options("toolu_m"))).toEqual({
      behavior: "deny",
      message: "Not now, ask me tomorrow",
    })
    expect(NativeQuestion.wasDismissed("toolu_m")).toBe(false)

    const plain = fake({ form: { status: "cancelled" } })
    expect(await plain.canUseTool("AskUserQuestion", { questions: QUESTIONS }, options("toolu_d"))).toEqual({
      behavior: "deny",
      message: NativeQuestion.DISMISSED,
      interrupt: true,
    })
    expect(NativeQuestion.DISMISSED).toBe("The user dismissed this question")
    expect(NativeQuestion.wasDismissed("toolu_d")).toBe(true)
    // Each part settles once
    expect(NativeQuestion.wasDismissed("toolu_d")).toBe(false)
  })

  test("a question deny rule denies without a form, and no question never opens one", async () => {
    const denied = fake({ outcome: Effect.fail(new Tool.Error({ message: "Permission denied: question" })) })
    expect(await denied.canUseTool("AskUserQuestion", { questions: QUESTIONS }, options())).toEqual({
      behavior: "deny",
      message: "Permission denied: question",
    })
    expect(denied.forms).toEqual([])
    // It never raises a prompt of another kind
    expect(denied.asserted.map((request) => request.action)).toEqual(["question"])

    const empty = fake()
    const result: PermissionResult = await empty.canUseTool("AskUserQuestion", { questions: [] }, options())
    expect(result.behavior).toBe("deny")
    expect(empty.asserted).toEqual([])
    expect(empty.forms).toEqual([])
  })

  test("a form that cannot be shown denies with the form's error", async () => {
    const test = fake()
    const bridge: NativePermission.Bridge = {
      ...test.bridge,
      forms: { ask: () => Effect.fail({ _tag: "Form.InvalidFormError", message: "Invalid form" } as never) },
    }
    expect(await NativePermission.canUseTool(bridge)("AskUserQuestion", { questions: QUESTIONS }, options())).toEqual({
      behavior: "deny",
      message: "Invalid form",
    })
  })
})

// One native Write that Claude Code asked about, its error result, and the result that ends the turn
function stoppedMessages(id: string, withResult = true) {
  return [
    {
      type: "assistant",
      parent_tool_use_id: null,
      session_id: "native",
      uuid: "a1",
      message: {
        id: "msg_1",
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "tool_use", id, name: "Write", input: { file_path: "/tmp/project/bye.txt", content: "" } }],
      },
    },
    ...(withResult
      ? [
          {
            type: "user",
            parent_tool_use_id: null,
            session_id: "native",
            message: {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: id, content: "The user doesn't want to proceed", is_error: true },
              ],
            },
          },
        ]
      : []),
    {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] result_type=user"],
      stop_reason: "tool_use",
      num_turns: 2,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  ]
}

function stoppedTurn(id: string, withResult = true) {
  const convert = ConvertClaudeStream.make([], true)
  return stoppedMessages(id, withResult).flatMap((message) => convert(message as unknown as SDKMessage))
}

describe("turns the user stopped", () => {
  test("a plain rejection ends Claude's turn without an error, and Claude's result settles the call", async () => {
    const test = fake({ outcome: declined })
    await test.canUseTool("Write", { file_path: "/tmp/project/bye.txt" }, options("toolu_rejected"))
    const parts = stoppedTurn("toolu_rejected")
    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(parts.find((part) => part.type === "tool-result")).toMatchObject({
      toolName: "write",
      isError: true,
      result: { type: "error", value: "The user doesn't want to proceed" },
    })
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "tool_use" } })
    expect(NativePermission.wasRejected("toolu_rejected")).toBe(false)
  })

  test("a rejection Claude left without a result still ends the turn quietly", async () => {
    const test = fake({ outcome: declined })
    await test.canUseTool("Write", { file_path: "/tmp/project/bye.txt" }, options("toolu_open"))
    const parts = stoppedTurn("toolu_open", false)
    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(parts.at(-1)).toMatchObject({ type: "finish" })
  })

  test("a stop in an earlier turn of the step leaves a later turn's failure an error", async () => {
    const test = fake({ outcome: declined })
    await test.canUseTool("Write", { file_path: "/tmp/project/bye.txt" }, options("toolu_earlier"))
    const convert = ConvertClaudeStream.make([], true)
    const [call, rejection, result] = stoppedMessages("toolu_earlier")
    // Claude's own turn, stopped by the rejection; the step withholds its result and marks where it ended.
    for (const message of [call, rejection]) convert(message as unknown as SDKMessage)
    expect(convert.endTurn()).toEqual([])
    // The prompt steered in after it then fails on its own.
    expect(convert(result as unknown as SDKMessage).at(-1)).toMatchObject({ type: "error" })
  })

  test("a dismissed question in an earlier turn of the step settles when that turn ends", async () => {
    const convert = ConvertClaudeStream.make([], true)
    convert({
      type: "assistant",
      parent_tool_use_id: null,
      session_id: "native",
      uuid: "a1",
      message: {
        id: "msg_1",
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "tool_use", id: "toolu_question", name: NativeQuestion.TOOL, input: { questions: [] } }],
      },
    } as unknown as SDKMessage)
    NativeQuestion.dismiss("toolu_question")
    expect(convert.endTurn()).toMatchObject([{ type: "tool-result", toolCallId: "toolu_question", isError: true }])
  })

  test("a dismissed question keeps its result when Claude's turn fails for another reason", () => {
    const parts = dismissedThenFailed("toolu_dismissed_failed", {
      subtype: "error_max_turns",
      is_error: true,
      errors: [],
      stop_reason: "tool_use",
    })
    expect(parts).toEqual([dismissal("toolu_dismissed_failed"), { type: "error", error: expect.any(Error) }])
  })

  test("a dismissed question keeps its result when Claude's plan is spent", () => {
    const parts = dismissedThenFailed(
      "toolu_dismissed_quota",
      { subtype: "success", is_error: true, result: "", api_error_status: 429, stop_reason: "end_turn" },
      true,
    )
    expect(parts).toHaveLength(2)
    expect(parts[0]).toEqual(dismissal("toolu_dismissed_quota"))
    const error = parts[1]?.type === "error" ? parts[1].error : undefined
    if (!(error instanceof AIError)) throw new Error("Expected a typed limit error")
    expect(error.reason._tag).toBe("QuotaExceeded")
  })

  test("a failed turn nobody stopped stays an error, and a subagent's rejection is not remembered", async () => {
    const parts = stoppedTurn("toolu_other")
    expect(parts.at(-1)).toMatchObject({ type: "error" })
    const test = fake({ outcome: declined })
    await test.canUseTool("Bash", { command: "ls" }, { ...options("toolu_sub"), agentID: "agent-1" })
    expect(NativePermission.wasRejected("toolu_sub")).toBe(false)
  })
})

function dismissal(id: string): LanguageModelV3StreamPart {
  return {
    type: "tool-result",
    toolCallId: id,
    toolName: "question",
    isError: true,
    result: { type: "error", value: NativeQuestion.DISMISSED },
  }
}

// A turn whose question the user dismissed, ended by a failure the dismissal did not cause.
function dismissedThenFailed(id: string, result: Record<string, unknown>, spent = false) {
  const convert = ConvertClaudeStream.make([], true)
  if (spent)
    convert({
      type: "rate_limit_event",
      uuid: crypto.randomUUID(),
      session_id: "native",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: Math.floor(Date.now() / 1000) + 3_600,
      },
    } as unknown as SDKMessage)
  convert({
    type: "assistant",
    parent_tool_use_id: null,
    session_id: "native",
    uuid: "a1",
    message: {
      id: "msg_1",
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "tool_use", id, name: NativeQuestion.TOOL, input: { questions: [] } }],
    },
  } as unknown as SDKMessage)
  NativeQuestion.dismiss(id)
  return convert({
    type: "result",
    session_id: "native",
    num_turns: 2,
    usage: { input_tokens: 1, output_tokens: 1 },
    ...result,
  } as unknown as SDKMessage)
}
