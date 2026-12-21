import { describe, expect, test } from "bun:test"
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { HookInput, PostCompactHookInput } from "@anthropic-ai/claude-agent-sdk"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import type { NativePermission } from "@opencode/core/plugin/provider/claude-agent/tools/native-permission"
import { PendingTools } from "@opencode/core/plugin/provider/claude-agent/tools/pending"
import { Effect } from "effect"
import { FakeClaude } from "../lib/fake-claude"
import { FakeIO } from "../lib/fake-io"

// Set in the shell opencode was started from
const INHERITED = {
  PATH: "/usr/bin",
  CLAUDE_CODE_SIMPLE: "1",
  CLAUDE_CODE_EFFORT_LEVEL: "max",
  MCP_TOOL_TIMEOUT: "1000",
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "50000",
}

const tool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "read",
  description: "Read a file.",
  inputSchema: { type: "object", properties: {} },
}

const bridge: NativePermission.Bridge = {
  sessionID: "ses_native",
  directory: "/tmp/project",
  assert: () => Effect.void,
  forms: { ask: () => Effect.die("unused") },
  run: (effect) => Effect.runPromise(effect),
}

const options = (
  input: {
    native?: ClaudeQueryOptions.Native
    tools?: LanguageModelV3FunctionTool[]
    bridge?: NativePermission.Bridge
    onCompact?: (input: PostCompactHookInput) => void
  } = {},
) =>
  ClaudeQueryOptions.session({
    executable: FakeIO.EXECUTABLE,
    io: FakeIO.make({ claude: FakeClaude.make([]), env: INHERITED }),
    connection: { CLAUDE_CONFIG_DIR: "/claude-work" },
    directory: "/tmp/project",
    model: "sonnet",
    effort: "high",
    maxOutputTokens: 4096,
    system: { type: "preset", preset: "claude_code", append: "OPENCODE-PROMPT" },
    tools: input.tools ?? [tool],
    pending: PendingTools.make(),
    persist: true,
    resume: "claude-session",
    native: input.native,
    bridge: input.bridge,
    onCompact: input.onCompact,
  })

const native = (permissionMode: ClaudeQueryOptions.Native["permissionMode"] = "bypassPermissions") =>
  options({ native: { permissionMode, idleDays: 7, maxProcesses: 8 } })

describe("Claude query options", () => {
  // The options OpenCode's own harness sent before the native harness existed.
  test("OpenCode's harness keeps its isolated options", async () => {
    const result = await options()
    expect(result).toEqual({
      pathToClaudeCodeExecutable: FakeIO.EXECUTABLE,
      spawnClaudeCodeProcess: expect.any(Function),
      env: {
        PATH: "/usr/bin",
        CLAUDE_CONFIG_DIR: "/claude-work",
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        DISABLE_AUTO_COMPACT: "1",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined,
        CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
        ENABLE_TOOL_SEARCH: "false",
        CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
        CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
        MAX_MCP_OUTPUT_TOKENS: "200000",
        CLAUDE_CODE_POLISHED_DEWDROP: "drop",
        CLAUDE_CODE_ENTRYPOINT: "opencode",
        CLAUDE_CODE_DISABLE_ARTIFACT: "1",
        CLAUDE_CODE_SIMPLE: undefined,
        CLAUDE_CODE_EFFORT_LEVEL: undefined,
        MCP_TOOL_TIMEOUT: undefined,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096",
      },
      settingSources: [],
      settings: { disableAllHooks: true },
      thinking: { type: "adaptive", display: "summarized" },
      strictMcpConfig: true,
      skills: [],
      tools: [],
      permissionMode: "dontAsk",
      allowedTools: ["mcp__opencode__*"],
      verbatimPrompts: true,
      cwd: "/tmp/project",
      model: "sonnet",
      effort: "high",
      systemPrompt: { type: "preset", preset: "claude_code", append: "OPENCODE-PROMPT" },
      includePartialMessages: true,
      persistSession: true,
      hooks: { PreToolUse: [{ hooks: [expect.any(Function)] }], PostToolUse: [{ hooks: [expect.any(Function)] }] },
      mcpServers: { opencode: expect.objectContaining({ type: "sdk", name: "opencode" }) },
      toolAliases: { read: "mcp__opencode__read" },
      resume: "claude-session",
    })
  })

  test("native chat turns use Claude Code's own prompt, tools and settings, and save a transcript", async () => {
    const result = await native()
    expect(result).toEqual({
      pathToClaudeCodeExecutable: FakeIO.EXECUTABLE,
      spawnClaudeCodeProcess: expect.any(Function),
      env: expect.any(Object),
      settingSources: ["user", "project", "local"],
      thinking: { type: "adaptive", display: "summarized" },
      systemPrompt: { type: "preset", preset: "claude_code" },
      tools: { type: "preset", preset: "claude_code" },
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      cwd: "/tmp/project",
      model: "sonnet",
      effort: "high",
      includePartialMessages: true,
      persistSession: true,
      // Claude Code's PostCompact hook is the only one OpenCode adds; the account's own hooks still load.
      hooks: { PostCompact: [{ hooks: [expect.any(Function)] }] },
      resume: "claude-session",
    })
    for (const key of [
      "mcpServers",
      "toolAliases",
      "allowedTools",
      "disallowedTools",
      "verbatimPrompts",
      "settings",
      "strictMcpConfig",
      "skills",
    ])
      expect(Object.hasOwn(result, key) && result[key as keyof typeof result] !== undefined).toBe(false)
    // A new chat gets its own Claude session ID.
    const fresh = await ClaudeQueryOptions.session({
      executable: FakeIO.EXECUTABLE,
      io: FakeIO.make({ claude: FakeClaude.make([]) }),
      directory: "/tmp/project",
      model: "sonnet",
      system: "unused",
      tools: [],
      pending: PendingTools.make(),
      persist: false,
      native: { permissionMode: "default", idleDays: 7, maxProcesses: 8 },
    })
    expect(fresh.sessionId).toEqual(expect.any(String))
    expect(fresh.persistSession).toBe(true)
    expect(fresh.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBeUndefined()
  })

  test("the native environment leaves Claude Code's own features on and clears inherited overrides", async () => {
    const env = (await native()).env!
    for (const key of [
      "CLAUDE_CODE_DISABLE_CLAUDE_MDS",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
      "DISABLE_AUTO_COMPACT",
      "ENABLE_TOOL_SEARCH",
      "CLAUDE_CODE_DISABLE_ADVISOR_TOOL",
      "CLAUDE_CODE_DISABLE_ARTIFACT",
      "MAX_MCP_OUTPUT_TOKENS",
      "CLAUDE_CODE_POLISHED_DEWDROP",
    ]) {
      expect(Object.hasOwn(ClaudeQueryOptions.NATIVE_ENV, key)).toBe(false)
      expect(Object.hasOwn(env, key)).toBe(false)
    }
    expect(env).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/claude-work",
      CLAUDE_CODE_ENTRYPOINT: "opencode",
      CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
      CLAUDE_CODE_SIMPLE: undefined,
      CLAUDE_CODE_EFFORT_LEVEL: undefined,
      MCP_TOOL_TIMEOUT: undefined,
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096",
    })
  })

  test("bypassPermissions also allows skipping permissions; other modes pass through without it", async () => {
    expect((await native()).allowDangerouslySkipPermissions).toBe(true)
    for (const mode of ["default", "acceptEdits", "plan"] as const) {
      const result = await native(mode)
      expect(result.permissionMode).toBe(mode)
      expect(result.allowDangerouslySkipPermissions).toBeUndefined()
    }
  })

  test("only native mode installs canUseTool, in every permission mode", async () => {
    const opencode = await options({ bridge })
    expect(opencode.canUseTool).toBeUndefined()
    expect(opencode.permissionMode).toBe("dontAsk")
    for (const permissionMode of ClaudeQueryOptions.PERMISSION_MODES) {
      const result = await options({ bridge, native: { permissionMode, idleDays: 7, maxProcesses: 8 } })
      expect(result.permissionMode).toBe(permissionMode)
      expect(result.canUseTool).toEqual(expect.any(Function))
    }
  })

  test("native options hand Claude Code's compactions to OpenCode through the PostCompact hook", async () => {
    const compacted: PostCompactHookInput[] = []
    const result = await options({
      native: { permissionMode: "bypassPermissions", idleDays: 7, maxProcesses: 8 },
      onCompact: (input) => compacted.push(input),
    })
    const callback = result.hooks!.PostCompact![0]!.hooks[0]!
    const hook = {
      session_id: "claude-session",
      transcript_path: "/tmp/t.jsonl",
      cwd: "/tmp/project",
      hook_event_name: "PostCompact",
      trigger: "auto",
      compact_summary: "SUMMARY",
    } satisfies PostCompactHookInput
    const signal = new AbortController().signal
    expect(await callback(hook, undefined, { signal })).toEqual({})
    // Another event on the same callback is not a compaction.
    await callback({ ...hook, hook_event_name: "PreCompact" } as unknown as HookInput, undefined, { signal })
    expect(compacted).toEqual([hook])
  })
})
