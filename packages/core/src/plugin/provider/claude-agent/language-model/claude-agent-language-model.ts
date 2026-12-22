export * as ClaudeAgentLanguageModel from "./claude-agent-language-model.js"

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import type { ClaudeQueryOptions } from "../claude/query-options.js"
import type { ClaudeSessions } from "../claude/sessions.js"
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk"
import { Provider } from "@opencode/schema/provider"
import { ConvertClaudeStream } from "./convert-claude-stream.js"
import { RequestKind } from "./request-kind.js"
import { ClaudeSystemPrompt } from "./system-prompt.js"

// The request options the native `context` hook sets for a step carrying notices of turns Claude started on its own:
// the turns' uuids, oldest first, and whether the step also carries other input Claude has not received.
export const CLAUDE_TURN_OPTION = "claudeCodeTurn"
export const CLAUDE_TURN_INPUT_OPTION = "claudeCodeTurnInput"

export interface Dependencies {
  readonly run: (request: ClaudeSessions.Request, signal: AbortSignal) => Promise<void>
}

export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = Provider.ID.claudeAgent
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly dependencies: Dependencies,
    readonly connection: Readonly<Record<string, string>> = {},
    // The provider's native-harness settings, when it runs Claude Code natively
    readonly native?: ClaudeQueryOptions.Native,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Claude Agent models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const tools =
      options.toolChoice?.type === "none"
        ? []
        : (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
    const headers = options.headers ?? {}
    const kind = headers[RequestKind.HEADER]
    const session = headers[RequestKind.SESSION_HEADER]
    const settings = options.providerOptions?.[Provider.ID.claudeAgent]
    const role = settings?.[ClaudeSystemPrompt.AGENT_OPTION]
    const agent = typeof role === "string" ? role : undefined
    const loaded = settings?.[ClaudeSystemPrompt.INSTRUCTIONS_OPTION]
    const instructions = typeof loaded === "string" ? loaded : undefined
    const effort = parseEffort(settings?.effort)
    const primary = kind === "primary"
    const branch = kind === "generate" || kind === "compaction"
    const sessionID = primary ? session : undefined
    // Conversation branches copy their source session and keep the Claude prompt. OpenCode supplies their task as user input.
    const sourceID = primary ? headers[RequestKind.FORK_HEADER] : branch ? session : undefined
    // Branches offer the chat's tools and system prompt so Claude reuses the chat's prompt cache.
    const offered = primary || branch ? tools : []
    // Only the chat's own turns run natively. Titles and branches are OpenCode's own side calls.
    const native = primary ? this.native : undefined
    const turns = settings?.[CLAUDE_TURN_OPTION]
    const claudeTurns =
      native && Array.isArray(turns) ? turns.filter((turn): turn is string => typeof turn === "string") : undefined
    const claudeTurnInput = settings?.[CLAUDE_TURN_INPUT_OPTION] === true
    const convert = ConvertClaudeStream.make(offered, native !== undefined)
    // Titles are standalone tasks, so OpenCode's system prompt replaces Claude Code's.
    const system =
      primary || branch ? ClaudeSystemPrompt.make(agent, instructions) : ClaudeSystemPrompt.utility(options.prompt)
    let cancelled = false
    let task: Promise<void>
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        task = this.dependencies
          .run(
            {
              sessionID,
              sourceID,
              model: this.modelId,
              effort,
              maxOutputTokens: options.maxOutputTokens,
              connection: this.connection,
              system,
              prompt: options.prompt,
              tools: offered,
              native,
              claudeTurns,
              claudeTurnInput,
              emit: (message) => {
                if (cancelled) return
                for (const part of convert(message)) controller.enqueue(part)
              },
              turnEnded: () => {
                if (cancelled) return
                for (const part of convert.endTurn()) controller.enqueue(part)
              },
              finish: (streamed) => {
                if (cancelled) return
                for (const part of convert.finish(streamed)) controller.enqueue(part)
              },
            },
            signal,
          )
          .then(
            () => {
              if (!cancelled) controller.close()
            },
            (error) => {
              if (!cancelled) controller.error(error)
            },
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })
    return { stream }
  }
}

const EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"]

function parseEffort(value: unknown): EffortLevel | undefined {
  if (value === undefined) return undefined
  const effort = EFFORTS.find((effort) => value === effort)
  if (effort !== undefined) return effort
  throw new Error("Claude Agent effort must be low, medium, high, xhigh or max")
}
