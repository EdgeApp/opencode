export * as NativeQuestion from "./native-question.js"

import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import type { Form } from "../../../../form.js"
import type { NativePermission } from "./native-permission.js"

// Claude Code's multiple-choice question tool
export const TOOL = "AskUserQuestion"
// The text of OpenCode's own QuestionTool.CancelledError, so the row shows the same quiet dismissed line.
export const DISMISSED = "The user dismissed this question"

interface Question {
  readonly question: string
  readonly header?: string
  readonly multiSelect?: boolean
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
}

// Plainly dismissed calls, until the stream settles their part. Claude's tool use IDs are unique across sessions.
const dismissed = new Set<string>()
// Answers are read back within their own turn's stream, so this many is far past any real backlog.
const MAX_REMEMBERED = 256

// Keeps the call, dropping the oldest past the bound so a server's long run cannot grow the set.
function remember(set: Set<string>, toolUseID: string) {
  set.add(toolUseID)
  if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value!)
}

// Marks a call whose question went unanswered and stopped Claude's turn, so its part settles as dismissed.
export function dismiss(toolUseID: string) {
  remember(dismissed, toolUseID)
}

// Whether the call was plainly dismissed. The first check forgets it, since each part settles once.
export function wasDismissed(toolUseID: string) {
  return dismissed.delete(toolUseID)
}

// One field per question, exactly as OpenCode's own question tool builds them.
export function field(question: Question, index: number): Form.Field {
  return {
    key: `q${index}`,
    title: question.header,
    description: question.question,
    type: question.multiSelect === true ? "multiselect" : "string",
    options: (question.options ?? []).map((option) => ({
      value: option.label,
      label: option.label,
      description: option.description,
    })),
    custom: true,
  }
}

// Claude Code reads each answer under its question's text; a multi-select answer is the labels joined.
export function answers(questions: readonly Question[], answer: Form.Answer) {
  const result: Record<string, string> = {}
  questions.forEach((question, index) => {
    const value = answer[`q${index}`]
    if (value === undefined) return
    result[question.question] = Array.isArray(value) ? value.join(", ") : String(value)
  })
  return result
}

export const ask = (
  bridge: NativePermission.Bridge,
  input: Record<string, unknown>,
  options: NativePermission.Options,
): Effect.Effect<PermissionResult> =>
  Effect.gen(function* () {
    const questions = (Array.isArray(input.questions) ? input.questions : []) as Question[]
    const [first, ...rest] = questions
    if (!first) return { behavior: "deny", message: "AskUserQuestion needs at least one question" } as PermissionResult
    const sessionID = Session.ID.make(bridge.sessionID)
    // The same check OpenCode's own question tool makes, so a `question` deny rule still applies.
    const denied = yield* bridge.assert({ sessionID, action: "question", resources: ["*"] }).pipe(
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(error.message)),
    )
    if (denied !== undefined) return { behavior: "deny", message: denied } satisfies PermissionResult
    // Every question is shown, so it links to the message holding its call. A subagent's call never reaches the stream.
    const link = options.agentID === undefined && bridge.link ? yield* bridge.link(options.toolUseID) : undefined
    const state = yield* bridge.forms.ask({
      sessionID,
      title: "Questions",
      metadata: {
        kind: "question",
        source: Provider.ID.claudeAgent,
        toolUseID: options.toolUseID,
        ...(link && { tool: { messageID: link.messageID, id: link.id } }),
      },
      fields: [field(first, 0), ...rest.map((question, index) => field(question, index + 1))],
    })
    if (state.status === "answered")
      return {
        behavior: "allow",
        updatedInput: { ...input, questions, answers: answers(questions, state.answer) },
      } satisfies PermissionResult
    if (state.message !== undefined) return { behavior: "deny", message: state.message } satisfies PermissionResult
    if (options.agentID === undefined) remember(dismissed, options.toolUseID)
    return { behavior: "deny", message: DISMISSED, interrupt: true } satisfies PermissionResult
  }).pipe(Effect.catch((error) => Effect.succeed({ behavior: "deny", message: error.message } as PermissionResult)))
