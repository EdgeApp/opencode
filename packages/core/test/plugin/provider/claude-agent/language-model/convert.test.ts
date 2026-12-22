import { describe, expect, test } from "bun:test"
import { ConvertClaudeStream } from "@opencode/core/plugin/provider/claude-agent/language-model/convert-claude-stream"
import { ConvertToClaudeMessage } from "@opencode/core/plugin/provider/claude-agent/language-model/convert-to-claude-message"
import { ClaudeSystemPrompt } from "@opencode/core/plugin/provider/claude-agent/language-model/system-prompt"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { NativeQuestion } from "@opencode/core/plugin/provider/claude-agent/tools/native-question"
import { Recorder } from "../lib/recorder"
import { TestTools } from "../lib/tools"

// The recorded first reply calls lookup twice.
function firstToolReply(tools: readonly LanguageModelV3FunctionTool[]) {
  const convert = ConvertClaudeStream.make(tools)
  const parts: LanguageModelV3StreamPart[] = []
  for (const line of Recorder.load("tools")) {
    if (line.from !== "claude" || line.message.type === "control_response") continue
    parts.push(...convert(line.message as SDKMessage))
    if (line.message.type === "stream_event" && line.message.event.type === "message_stop") break
  }
  return parts
}

// A native recording's first turn, through its result, as one chat turn converts it.
function nativeTurn(recording: string, native = true) {
  const convert = ConvertClaudeStream.make([], native)
  const parts: LanguageModelV3StreamPart[] = []
  for (const line of Recorder.load(recording)) {
    if (line.from !== "claude" || line.message.type === "control_response") continue
    parts.push(...convert(line.message as SDKMessage))
    if (line.message.type === "result") break
  }
  return parts
}

function toolResultMessage(content: unknown, isError?: boolean) {
  return {
    type: "user",
    parent_tool_use_id: null,
    session_id: "native",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content, is_error: isError }] },
  } as unknown as SDKMessage
}

function nativeCall() {
  const convert = ConvertClaudeStream.make([], true)
  convert({
    type: "assistant",
    uuid: "assistant-a",
    session_id: "native",
    parent_tool_use_id: null,
    message: {
      id: "msg_a",
      type: "message",
      role: "assistant",
      model: "haiku",
      content: [{ type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "false" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  } as unknown as SDKMessage)
  return convert
}

describe("Claude Code's own tools in native mode", () => {
  test("each call is a provider-executed tool call on OpenCode's tool, and only the result ends the step", () => {
    const parts = nativeTurn("native-tools")
    const calls = parts.filter((part) => part.type === "tool-call")
    expect(calls.map((part) => [part.toolName, part.providerExecuted, part.providerMetadata])).toEqual([
      [
        "read",
        true,
        { "claude-agent": { sessionID: expect.any(String), messageID: expect.any(String), nativeTool: "Read" } },
      ],
      [
        "shell",
        true,
        { "claude-agent": { sessionID: expect.any(String), messageID: expect.any(String), nativeTool: "Bash" } },
      ],
    ])
    expect(JSON.parse(calls[0]!.input)).toEqual({ path: "/tmp/opencode/red.png" })
    expect(JSON.parse(calls[1]!.input)).toEqual({ command: "echo native-ok", description: expect.any(String) })
    const finishes = parts.filter((part) => part.type === "finish")
    expect(finishes).toHaveLength(1)
    expect(finishes[0]).toMatchObject({ finishReason: { unified: "stop" } })
    expect(parts.at(-1)?.type).toBe("finish")
    const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
    expect(text).toBe("Starting.The image is a solid, pure red.Done.")
  })

  test("each result settles its call, with text, image content and errors as Claude Code reported them", () => {
    const parts = nativeTurn("native-tools")
    const calls = parts.filter((part) => part.type === "tool-call")
    const results = parts.filter((part) => part.type === "tool-result")
    expect(results.map((part) => [part.toolCallId, part.toolName])).toEqual(
      calls.map((part) => [part.toolCallId, part.toolName]),
    )
    expect(results[0]).toMatchObject({
      isError: false,
      result: {
        type: "content",
        value: [{ type: "file", mime: "image/png", uri: expect.stringMatching(/^data:image\/png;base64,iVBOR/) }],
      },
    })
    expect(results[1]).toMatchObject({ isError: false, result: { type: "text", value: "native-ok" } })
    // Each result follows its call, before the text Claude wrote after it.
    const order = parts.flatMap((part) => (part.type === "tool-call" || part.type === "tool-result" ? [part.type] : []))
    expect(order).toEqual(["tool-call", "tool-result", "tool-call", "tool-result"])

    expect(nativeCall()(toolResultMessage("Exit code 1", true))).toEqual([
      {
        type: "tool-result",
        toolCallId: "toolu_a",
        toolName: "shell",
        result: { type: "error", value: "Exit code 1" },
        isError: true,
      },
    ])
    expect(
      nativeCall()(
        toolResultMessage([
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ]),
      ),
    ).toMatchObject([{ result: { type: "text", value: "one\ntwo" }, isError: false }])
    const document = { type: "document", source: { type: "text", media_type: "text/plain", data: "doc" } }
    expect(nativeCall()(toolResultMessage([document]))).toMatchObject([
      { result: { type: "text", value: JSON.stringify(document) } },
    ])
    expect(nativeCall()(toolResultMessage(undefined))).toMatchObject([{ result: { type: "text", value: "" } }])
    // A result for a call this turn did not report, or reported twice, is not Claude's own tool result.
    const convert = nativeCall()
    expect(convert(toolResultMessage("once"))).toHaveLength(1)
    expect(convert(toolResultMessage("again"))).toEqual([])
  })

  test("subagent messages emit nothing; the Agent call and its final report show once on the generic row", () => {
    const parts = nativeTurn("native-agent")
    const calls = parts.filter((part) => part.type === "tool-call")
    expect(calls.map((part) => part.toolName)).toEqual(["Agent", "skill"])
    expect(JSON.parse(calls[0]!.input)).toMatchObject({ subagent_type: "general-purpose", run_in_background: false })
    expect(JSON.parse(calls[1]!.input)).toEqual({ id: "hello-check" })
    const results = parts.filter((part) => part.type === "tool-result")
    expect(results.map((part) => part.toolName)).toEqual(["Agent", "skill"])
    expect(JSON.stringify(results[0]!.result)).toContain("sub-ok")
    // The subagent's own Bash call and its reply text stay inside the Agent call.
    const subagent = Recorder.load("native-agent").flatMap((line) =>
      line.from === "claude" && line.message.type === "assistant" && line.message.parent_tool_use_id
        ? line.message.message.content.flatMap((block: { type: string; id?: string }) =>
            block.type === "tool_use" ? [block.id] : [],
          )
        : [],
    )
    expect(subagent).toHaveLength(1)
    expect(parts.some((part) => "toolCallId" in part && subagent.includes(part.toolCallId))).toBe(false)
    expect(parts.filter((part) => part.type === "text-delta" && part.delta === "sub-ok")).toEqual([])
  })

  test("the default harness leaves Claude Code's own calls out of the stream", () => {
    const parts = nativeTurn("native-tools", false)
    expect(parts.some((part) => part.type === "tool-call" || part.type === "tool-result")).toBe(false)
  })
})

describe("Claude conversions", () => {
  test("calls to tools we did not offer are left to Claude Code and do not end the step", () => {
    const offered = firstToolReply(TestTools.tools)
    expect(offered.filter((part) => part.type === "tool-call")).toHaveLength(2)
    expect(offered.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    const unknown = firstToolReply(TestTools.tools.filter((tool) => tool.name !== "lookup"))
    expect(unknown.some((part) => part.type === "tool-call" || part.type === "finish")).toBe(false)
  })

  test("a step that streamed nothing ending it finishes with its settled calls and the step's plan usage", () => {
    const rateLimit = { status: "allowed", rateLimitType: "five_hour", resetsAt: 1 }
    const step = (id: string) => {
      const convert = ConvertClaudeStream.make([], true)
      convert({ type: "rate_limit_event", uuid: "r1", session_id: "native", rate_limit_info: rateLimit } as unknown as SDKMessage)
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
      return convert
    }
    const streamed = step("toolu_finish_streamed").finish(true)
    expect(streamed).toMatchObject([
      { type: "tool-result", toolCallId: "toolu_finish_streamed", isError: true },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        providerMetadata: { "claude-agent": { rateLimit } },
      },
    ])
    expect(streamed).toHaveLength(2)
    expect(step("toolu_finish_evicted").finish(false).at(-1)).toMatchObject({
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "claude_turns_evicted" },
    })
    expect(ConvertClaudeStream.make([], true).finish(false)).toMatchObject([{ type: "finish", providerMetadata: undefined }])
  })

  test("a step's finish carries the plan usage Claude Code reported during it", () => {
    const recorded = Recorder.load("tools").find(
      (line) => line.from === "claude" && line.message.type === "rate_limit_event",
    )
    if (recorded?.from !== "claude" || recorded.message.type !== "rate_limit_event")
      throw new Error("Expected a recorded rate limit event")
    expect(firstToolReply(TestTools.tools).at(-1)).toMatchObject({
      type: "finish",
      providerMetadata: { "claude-agent": { rateLimit: recorded.message.rate_limit_info } },
    })
    expect(ConvertClaudeStream.make([])(Recorder.result("text")).at(-1)).toMatchObject({
      type: "finish",
      providerMetadata: undefined,
    })
  })

  test("utility calls keep system instructions separate from conversation content and omit thinking", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "Summarize this conversation." },
      { role: "system", content: "Use one sentence." },
      { role: "user", content: [{ type: "text", text: "First question" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Private reasoning" },
          { type: "text", text: "First answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Follow-up" }] },
    ]
    expect(ClaudeSystemPrompt.utility(prompt)).toBe("Summarize this conversation.\n\nUse one sentence.")
    expect(ConvertToClaudeMessage.content(prompt)).toEqual([
      { type: "text", text: "<user>" },
      { type: "text", text: "First question" },
      { type: "text", text: "</user>" },
      { type: "text", text: "<assistant>" },
      { type: "text", text: "First answer" },
      { type: "text", text: "</assistant>" },
      { type: "text", text: "<user>" },
      { type: "text", text: "Follow-up" },
      { type: "text", text: "</user>" },
    ])
  })

  test("preserves byte/base64/URL image and PDF attachments", () => {
    const bytes = new Uint8Array([1, 2, 3])
    const blocks = ConvertToClaudeMessage.content([
      {
        role: "user",
        content: [
          { type: "text", text: "/compact @README.md are literal text" },
          { type: "file", mediaType: "image/png", data: bytes, filename: "chart.png" },
          { type: "file", mediaType: "application/pdf", data: "cGRm", filename: "report.pdf" },
          { type: "file", mediaType: "image/jpeg", data: new URL("https://example.com/photo.jpg") },
        ],
      },
    ])
    expect(blocks).toEqual([
      { type: "text", text: "/compact @README.md are literal text" },
      { type: "text", text: "Attached image: chart.png" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
        title: "report.pdf",
      },
      { type: "image", source: { type: "url", url: "https://example.com/photo.jpg" } },
    ])
  })
})
