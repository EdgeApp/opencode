export * as ConvertClaudeStream from "./convert-claude-stream.js"

import type { LanguageModelV3FunctionTool, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { AIError } from "@opencode/ai/effect"
import { Provider } from "@opencode/schema/provider"
import { ClaudeNative } from "@opencode/util/claude-native"
import { ClaudeUsage } from "./usage.js"
import { NativePermission } from "../tools/native-permission.js"
import { NativeQuestion } from "../tools/native-question.js"
import { ToolNames } from "../tools/names.js"
import { ClaudeAgentError } from "./claude-agent-error.js"

// The raw finish reason of a step whose turns of Claude's own were all evicted unread
export const EVICTED_FINISH = "claude_turns_evicted"

// `native`: Claude Code runs its own tools, so its calls and results become provider-executed tool parts.
export function make(tools: readonly LanguageModelV3FunctionTool[], native = false) {
  const usage = ClaudeUsage.make()
  const failure = ClaudeAgentError.make()
  const streamed = new Set<string>()
  const blocks = new Map<number, "text" | "reasoning">()
  // Claude Code's own calls by ID, with the OpenCode name their results are reported under
  const nativeCalls = new Map<string, string>()
  let messageID = ""
  let calledTools = false
  // The user plainly rejected one of Claude's prompts or dismissed a question this turn.
  let stopped = false
  let metadata: Record<string, { sessionID: string; messageID: string }> | undefined
  // Plugins read plan usage from step metadata instead of polling Anthropic for it.
  let rateLimit: SDKRateLimitInfo | undefined
  // How the user answered a native call that stopped the turn, if they did
  const settled = (id: string, toolName: string) => {
    const answer =
      toolName === "question" && NativeQuestion.wasDismissed(id)
        ? "dismissed"
        : NativePermission.wasRejected(id)
          ? "rejected"
          : undefined
    if (answer) stopped = true
    return answer
  }
  const finishMetadata = () => (rateLimit ? { [Provider.ID.claudeAgent]: { rateLimit } } : undefined)
  // A rejection or dismissal interrupts Claude's turn, which can end without a result for that call.
  const settleTurn = (parts: LanguageModelV3StreamPart[]) => {
    for (const [id, toolName] of nativeCalls) {
      const answer = settled(id, toolName)
      if (!answer) continue
      nativeCalls.delete(id)
      if (answer === "dismissed") parts.push(dismissal(id))
    }
  }

  const convert = (message: SDKMessage): LanguageModelV3StreamPart[] => {
    const parts: LanguageModelV3StreamPart[] = []
    if (message.type === "result") settleTurn(parts)
    // A turn the user stopped by rejecting a prompt or dismissing a question ends as Claude ended it, not as a failure.
    const error =
      stopped && message.type === "result" && message.subtype === "error_during_execution"
        ? undefined
        : failure(message)
    // A spent plan is typed, so clients read the failure's kind and its reset from the error instead of its text.
    // Quota failures are never retried, which matters because the wait can be days.
    // A dismissed question this turn keeps its settled result ahead of the failure.
    if (error?.limited)
      return [
        ...parts,
        {
          type: "error",
          error: new AIError({
            reason: new AIError.QuotaExceeded({
              message: error.message,
              retryAfterMs: error.retryAfterMs,
              body: error.body,
            }),
          }),
        },
      ]
    if (error) return [...parts, { type: "error", error }]
    if (message.type === "rate_limit_event") rateLimit = message.rate_limit_info
    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      const event = message.event
      switch (event.type) {
        case "message_start":
          messageID = event.message.id
          metadata = undefined
          streamed.add(messageID)
          usage.update(messageID, event.message.usage)
          parts.push({ type: "response-metadata", id: messageID, modelId: event.message.model })
          break
        case "content_block_start": {
          const block = event.content_block
          const id = `${messageID}:${event.index}`
          if (block.type === "text") {
            blocks.set(event.index, "text")
            parts.push({ type: "text-start", id })
            if (block.text) parts.push({ type: "text-delta", id, delta: block.text })
            break
          }
          if (block.type === "thinking") {
            blocks.set(event.index, "reasoning")
            parts.push({ type: "reasoning-start", id })
            if (block.thinking) parts.push({ type: "reasoning-delta", id, delta: block.thinking })
          }
          break
        }
        case "content_block_delta": {
          const id = `${messageID}:${event.index}`
          const delta = event.delta
          if (delta.type === "text_delta") {
            parts.push({ type: "text-delta", id, delta: delta.text })
            break
          }
          if (delta.type === "thinking_delta" && delta.thinking) {
            parts.push({ type: "reasoning-delta", id, delta: delta.thinking })
          }
          break
        }
        case "content_block_stop": {
          const kind = blocks.get(event.index)
          if (kind) parts.push({ type: `${kind}-end`, id: `${messageID}:${event.index}`, providerMetadata: metadata })
          blocks.delete(event.index)
          break
        }
        case "message_delta":
          usage.update(messageID, event.usage)
          break
        case "message_stop":
          // Must match ClaudeSession.readStep's tool boundary, or OpenCode's step ends without a finish event.
          if (calledTools) {
            parts.push({
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_use" },
              usage: usage.snapshot(),
              providerMetadata: finishMetadata(),
            })
          }
          break
      }
    }
    if (message.type === "assistant" && message.parent_tool_use_id === null) {
      // Synthetic API errors are diagnostics, not assistant answers.
      if (message.error) return parts
      // Stream events carry API message IDs; only the complete assistant message carries the transcript UUID.
      metadata = { [Provider.ID.claudeAgent]: { sessionID: message.session_id, messageID: message.uuid } }
      usage.update(message.message.id, message.message.usage)
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue
        const toolName = ToolNames.original(block.name, tools)
        if (!toolName && native) {
          // Provider-executed calls are recorded without being run, and never end the step: Claude's result does.
          const call = ClaudeNative.tool(block.name, block.input)
          nativeCalls.set(block.id, call.name)
          parts.push({
            type: "tool-call",
            toolCallId: block.id,
            toolName: call.name,
            input: JSON.stringify(call.input),
            providerExecuted: true,
            providerMetadata: {
              [Provider.ID.claudeAgent]: {
                sessionID: message.session_id,
                messageID: message.uuid,
                nativeTool: block.name,
              },
            },
          })
          continue
        }
        if (!toolName) continue
        calledTools = true
        parts.push({
          type: "tool-call",
          toolCallId: block.id,
          toolName,
          input: JSON.stringify(block.input),
          providerMetadata: metadata,
        })
      }
      // Complete assistant messages repeat the streamed content. Only use them when nothing was streamed.
      if (!streamed.has(message.message.id)) {
        for (let i = 0; i < message.message.content.length; i++) {
          const block = message.message.content[i]!
          const id = `${message.uuid}:${i}`
          if (block.type === "text") {
            parts.push({ type: "text-start", id })
            parts.push({ type: "text-delta", id, delta: block.text })
            parts.push({ type: "text-end", id, providerMetadata: metadata })
            continue
          }
          if (block.type === "thinking") {
            parts.push({ type: "reasoning-start", id })
            parts.push({ type: "reasoning-delta", id, delta: block.thinking })
            parts.push({ type: "reasoning-end", id })
          }
        }
      }
    }
    // Subagent traffic stays inside its Agent call, whose result is the subagent's final answer.
    if (message.type === "user" && message.parent_tool_use_id === null && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== "tool_result") continue
        const toolName = nativeCalls.get(block.tool_use_id)
        if (!toolName) continue
        nativeCalls.delete(block.tool_use_id)
        // A plainly dismissed question settles as OpenCode's own does, whatever Claude wrote for it.
        if (settled(block.tool_use_id, toolName) === "dismissed") {
          parts.push(dismissal(block.tool_use_id))
          continue
        }
        parts.push({
          type: "tool-result",
          toolCallId: block.tool_use_id,
          toolName,
          result: toolResult(block),
          // V3 results carry no providerExecuted flag; core marks every streamed result as provider-executed.
          isError: block.is_error === true,
        })
      }
    }
    if (message.type === "result") {
      if (message.num_turns === 1) usage.result(message.usage)
      parts.push({
        type: "finish",
        finishReason: {
          unified: message.stop_reason === "max_tokens" ? "length" : "stop",
          raw: message.stop_reason ?? undefined,
        },
        usage: usage.snapshot(),
        providerMetadata: finishMetadata(),
      })
    }
    return parts
  }
  // One step can stream several of Claude's turns, and only the last one's result reaches `convert`. Each earlier turn
  // ends here instead: its calls settle, and a stop in it says nothing about how the next turn ends.
  const endTurn = (): LanguageModelV3StreamPart[] => {
    const parts: LanguageModelV3StreamPart[] = []
    settleTurn(parts)
    stopped = false
    return parts
  }
  // A step that streamed nothing ending it (its last turn of Claude's own was evicted unread) ends here. With nothing
  // streamed, the reason is a tool-calls finish without a tool part: OpenCode's runner follows a stop with no visible
  // output with a prompt asking for one, which would reach Claude.
  const finish = (streamed: boolean): LanguageModelV3StreamPart[] => {
    const parts: LanguageModelV3StreamPart[] = []
    settleTurn(parts)
    parts.push({
      type: "finish",
      finishReason: streamed
        ? { unified: "stop", raw: undefined }
        : { unified: "tool-calls", raw: EVICTED_FINISH },
      usage: usage.snapshot(),
      providerMetadata: finishMetadata(),
    })
    return parts
  }
  return Object.assign(convert, { endTurn, finish })
}

const dismissal = (toolCallId: string): LanguageModelV3StreamPart => ({
  type: "tool-result",
  toolCallId,
  toolName: "question",
  result: { type: "error", value: NativeQuestion.DISMISSED },
  isError: true,
})

type ToolResultBlock = Extract<
  Exclude<SDKUserMessage["message"]["content"], string>[number],
  { readonly type: "tool_result" }
>

// OpenCode's own tool result value, so it is stored as written: text, or text and media for an image result.
function toolResult(block: ToolResultBlock) {
  const items =
    typeof block.content === "string"
      ? [{ type: "text" as const, text: block.content }]
      : (block.content ?? []).map(item)
  const text = items.flatMap((entry) => (entry.type === "text" ? [entry.text] : [])).join("\n")
  if (block.is_error === true) return { type: "error" as const, value: text }
  if (items.every((entry) => entry.type === "text")) return { type: "text" as const, value: text }
  return { type: "content" as const, value: items }
}

function item(block: Exclude<ToolResultBlock["content"], string | undefined>[number]) {
  if (block.type === "text") return { type: "text" as const, text: block.text }
  if (block.type === "image" && block.source.type === "base64")
    return {
      type: "file" as const,
      uri: `data:${block.source.media_type};base64,${block.source.data}`,
      mime: block.source.media_type,
    }
  return { type: "text" as const, text: JSON.stringify(block) }
}
