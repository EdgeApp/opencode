export * as ClaudeSessionHooks from "./session.js"

import { AssistantMessage, ToolMessage } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionRequest, SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Effect, Option, Result, Schema } from "effect"
import { Config } from "../../../config.js"
import { ClaudeAccounts } from "./claude/accounts.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import { ClaudeSessions } from "./claude/sessions.js"
import { ClaudeAgentLanguageModel } from "./language-model/claude-agent-language-model.js"
import { RequestKind } from "./language-model/request-kind.js"
import { ClaudeProvider } from "./provider.js"

export const REVERT_REFUSAL = "Undo is off for Claude Code sessions. Fork the chat at an earlier message instead."

// The turn Claude started on its own that a notice was admitted for
const ClaudeTurn = Schema.Struct({ [ClaudeSessions.NOTICE_KEY]: Schema.Struct({ claudeTurn: Schema.String }) })

// OpenCode records stopped tools (including a plain permission rejection) with this structured error.
const isAborted = Schema.is(Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }))

// Hooks see provider metadata as `providerMetadata`.
type ToolResultPart = Extract<SessionRequestMessage["content"][number], { readonly type: "tool-result" }>

const flagToolError = (part: ToolResultPart): ToolResultPart => {
  if (part.result.type !== "error") return part
  const flags = {
    ...part.providerMetadata?.[ClaudeProvider.ID],
    toolError: true,
    toolAborted: isAborted(part.result.value),
  }
  return { ...part, providerMetadata: { ...part.providerMetadata, [ClaudeProvider.ID]: flags } }
}

export const register = Effect.fn("ClaudeSessionHooks.register")(function* (
  ctx: Context,
  sessions: Pick<ClaudeSessions.Interface, "compact">,
) {
  // The provider's harness settings when it runs Claude Code natively
  const native = Effect.gen(function* () {
    const provider = yield* ctx.provider.get({ providerID: ClaudeProvider.ID }).pipe(Effect.option)
    if (Option.isNone(provider)) return
    return Result.getOrUndefined(ClaudeQueryOptions.native(provider.value.data.settings ?? {}))
  })

  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.gen(function* () {
        event.headers[RequestKind.HEADER] = event.kind
        if (event.kind !== "primary") return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.orDie)
        if (session.fork) event.headers[RequestKind.FORK_HEADER] = session.fork.sessionID
      }),
    { providerID: ClaudeProvider.ID },
  )

  const config = yield* Config.Service
  const omitFallback = (event: SessionRequest) =>
    Effect.gen(function* () {
      // The fallback and an explicit limit can both be 32k. Keep the fitted budget only for configured limits.
      let output = 0
      for (const entry of yield* config.entries()) {
        if (entry.type !== "document") continue
        output = entry.info.providers?.[event.model.providerID]?.models?.[event.model.id]?.limit?.output ?? output
      }
      if (output <= 0) delete event.options.maxTokens
    })
  for (const kind of ["context", "compaction"] as const)
    yield* ctx.session.hook(kind, omitFallback, { providerID: ClaudeProvider.ID })

  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.sync(() => {
        // Preserve tool error status before the AI SDK bridge flattens error results to plain text.
        event.messages = event.messages.map((message) => {
          if (message.role === "tool")
            return new ToolMessage({ ...message, content: message.content.map(flagToolError) })
          if (message.role !== "assistant") return message
          const content = message.content.map((part) => (part.type === "tool-result" ? flagToolError(part) : part))
          return new AssistantMessage({ ...message, content })
        })
      }),
    { providerID: ClaudeProvider.ID },
  )
  // A native chat runs Claude Code with its own tools, so OpenCode offers none of its own. A step carrying notices of
  // turns Claude started on its own streams those turns; any other new input (a prompt steered in with them) is sent
  // after them. A system message (an instruction file Claude edited) is not input: Claude Code is never sent one.
  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.gen(function* () {
        if (!(yield* native)) return
        event.tools = {}
        const fresh = event.messages.slice(event.messages.findLastIndex((message) => message.role === "assistant") + 1)
        const turns = fresh.flatMap((message) =>
          Option.match(Schema.decodeUnknownOption(ClaudeTurn)(message.metadata), {
            onNone: () => [],
            onSome: (turn) => [turn[ClaudeSessions.NOTICE_KEY].claudeTurn],
          }),
        )
        if (turns.length === 0) return
        event.options[ClaudeAgentLanguageModel.CLAUDE_TURN_OPTION] = turns
        const input = fresh.filter((message) => message.role !== "system")
        if (turns.length < input.length) event.options[ClaudeAgentLanguageModel.CLAUDE_TURN_INPUT_OPTION] = true
      }),
    { providerID: ClaudeProvider.ID },
  )
  // Claude Code owns a native chat's context. A compaction records the one Claude made on its own, or sends /compact;
  // either way the summary is Claude's and OpenCode makes no model request of its own. The compaction agent can name
  // another provider's model, so the chat's own model decides, not the compaction request's.
  yield* ctx.session.hook("compaction", (event) =>
    Effect.gen(function* () {
      const chat = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
      const model = Option.getOrUndefined(chat)?.model ?? event.model
      if (model.providerID !== ClaudeProvider.ID) return
      const settings = yield* native
      if (!settings) return
      // With several account folders, the chat's transcript is in the one its turns last ran in.
      const connection = yield* ClaudeProvider.connection(ctx)
      const folder = yield* ctx.storage.get(ClaudeAccounts.key(event.sessionID))
      const summary = yield* sessions
        .compact({
          sessionID: event.sessionID,
          model: model.id,
          connection: typeof folder === "string" ? { ...connection, CLAUDE_CONFIG_DIR: folder } : connection,
          native: settings,
        })
        .pipe(Effect.orDie)
      event.result = { summary }
    }),
  )
  // Claude's transcript cannot be rewound, so undo is refused; a fork continues from an earlier message instead.
  yield* ctx.session.hook(
    "experimental.revert",
    (event) =>
      Effect.gen(function* () {
        if (yield* native) event.refuse = REVERT_REFUSAL
      }),
    { providerID: ClaudeProvider.ID },
  )
  // Claude Code already retries API failures. Replaying the whole turn here also retries permanent billing errors.
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: ClaudeProvider.ID },
  )
})
