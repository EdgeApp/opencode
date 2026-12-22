export * as ClaudeQueryOptions from "./query-options.js"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { Options, PostCompactHookInput } from "@anthropic-ai/claude-agent-sdk"
import { Result } from "effect"
import os from "node:os"
import path from "node:path"
import { ToolHooks } from "../tools/hooks.js"
import { NativePermission } from "../tools/native-permission.js"
import { ToolNames } from "../tools/names.js"
import type { PendingTools } from "../tools/pending.js"
import { ToolServer } from "../tools/server.js"
import type { ClaudeIO } from "./io.js"

const ISOLATION_ENV = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  DISABLE_AUTO_COMPACT: "1",
  // Even with auto-compaction disabled, this caps the capacity Claude reports in rawMaxTokens.
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined,
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
  ENABLE_TOOL_SEARCH: "false",
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  // Raised so opencode's own truncation applies instead
  MAX_MCP_OUTPUT_TOKENS: "200000",
  // OpenCode changes the system prompt and tools mid-session (agent switches, instruction edits). Without this,
  // Claude Code replays thinking bound to the old prompt and the API rejects the request.
  CLAUDE_CODE_POLISHED_DEWDROP: "drop",
  // The SDK's default `sdk-ts` label uses the 5-hour plan limit about 1.8x faster (anthropics/claude-code#97074)
  CLAUDE_CODE_ENTRYPOINT: "opencode",
  // Claude Code turns its scratchpad off only for sdk-* entrypoints, so the label above turns it back on;
  // disable it explicitly so Claude uses OpenCode's temporary directory instruction instead.
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  // Skips OAuth, so the subscription would not be used
  CLAUDE_CODE_SIMPLE: undefined,
  // A shell-level effort override would take precedence over OpenCode's live effort settings.
  CLAUDE_CODE_EFFORT_LEVEL: undefined,
  // Caps every OpenCode tool call, which would fail subagents and permission prompts that run longer
  MCP_TOOL_TIMEOUT: undefined,
}

// Native mode runs Claude Code as it runs in a terminal, so only the keys OpenCode itself needs stay. Claude Code's
// CLAUDE.md files, memory, compaction, tool search, advisor and scratchpad stay on, and nothing about its prompt or tools
// changes mid-session.
export const NATIVE_ENV = {
  CLAUDE_CODE_ENTRYPOINT: ISOLATION_ENV.CLAUDE_CODE_ENTRYPOINT,
  CLAUDE_CODE_SIMPLE: undefined,
  CLAUDE_CODE_EFFORT_LEVEL: undefined,
  MCP_TOOL_TIMEOUT: undefined,
  // An inherited value would move Claude's compaction point. The account's settings.json `env` still applies.
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined,
  // OpenCode has nowhere to show an away summary.
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
  // The stream converter reads streamed blocks.
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  // OpenCode records one model per assistant message.
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
}

export const PERMISSION_MODES = ["bypassPermissions", "default", "acceptEdits", "plan"] as const

// The `harness: "native"` settings. Only chat turns use them; titles and branches keep OpenCode's harness.
export interface Native {
  readonly permissionMode: (typeof PERMISSION_MODES)[number]
  readonly idleDays: number
  readonly maxProcesses: number
}

export const NATIVE_SETTING_SOURCES: NonNullable<Options["settingSources"]> = ["user", "project", "local"]
export const DAY_MS = 24 * 60 * 60_000

// Reads the provider's harness settings once. `undefined` is OpenCode's own harness.
export function native(settings: Readonly<Record<string, unknown>>): Result.Result<Native | undefined, Error> {
  const harness = settings.harness ?? "opencode"
  if (harness === "opencode") return Result.succeed(undefined)
  if (harness !== "native") return Result.fail(new Error('Claude Agent harness must be "opencode" or "native"'))
  const permissionMode = PERMISSION_MODES.find((mode) => mode === (settings.permissionMode ?? "bypassPermissions"))
  if (!permissionMode)
    return Result.fail(new Error(`Claude Agent permissionMode must be ${PERMISSION_MODES.join(", ")}`))
  const idleDays = settings.idleDays ?? 7
  if (typeof idleDays !== "number" || !(idleDays > 0))
    return Result.fail(new Error("Claude Agent idleDays must be a number of days above 0"))
  const maxProcesses = settings.maxProcesses ?? 8
  if (typeof maxProcesses !== "number" || !Number.isInteger(maxProcesses) || maxProcesses < 1)
    return Result.fail(new Error("Claude Agent maxProcesses must be a whole number of at least 1"))
  return Result.succeed({ permissionMode, idleDays, maxProcesses })
}

export function connectionEnv(connection: {
  readonly settings?: Readonly<Record<string, unknown>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
}): Record<string, string> {
  const env: Record<string, string> = {}
  const settings = connection.settings ?? {}
  if (typeof settings.baseURL === "string") env.ANTHROPIC_BASE_URL = settings.baseURL
  if (typeof settings.apiKey === "string") env.ANTHROPIC_API_KEY = settings.apiKey
  if (typeof settings.authToken === "string") env.ANTHROPIC_AUTH_TOKEN = settings.authToken
  if (typeof settings.headerTimeout === "number") env.API_TIMEOUT_MS = String(settings.headerTimeout)
  if (typeof settings.chunkTimeout === "number") env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = String(settings.chunkTimeout)
  // ClaudeAccounts picks the folder for each request. The login check and model list use the first.
  const dirs = configDirs(settings.configDir)
  if (dirs.length > 0) env.CLAUDE_CONFIG_DIR = dirs[0]
  const headers: string[] = []
  for (const [name, value] of Object.entries(connection.headers ?? {})) {
    headers.push(`${name}: ${value}`)
  }
  if (headers.length > 0) env.ANTHROPIC_CUSTOM_HEADERS = headers.join("\n")
  if (connection.body !== undefined && Object.keys(connection.body).length > 0) {
    env.CLAUDE_CODE_EXTRA_BODY = JSON.stringify(connection.body)
  }
  return env
}

export function configDirs(value: unknown) {
  const dirs: string[] = []
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item !== "string") continue
    // Claude Code does not expand ~, so a configDir like ~/.claude-work would point inside the project.
    // An absolute path also means Claude Code and our own transcript lookups agree on the folder.
    const dir = item.startsWith("~/") ? path.join(os.homedir(), item.slice(2)) : item
    dirs.push(path.resolve(dir))
  }
  return dirs
}

// Claude Code keeps its state in ~/.claude.json only while CLAUDE_CONFIG_DIR is unset. Naming the default folder moves
// that to ~/.claude/.claude.json, which can hold an older model list, so the default folder is used by not naming it.
export function withoutDefaultFolder(connection: Readonly<Record<string, string>>, io: ClaudeIO.Interface) {
  if (connection.CLAUDE_CONFIG_DIR !== path.join(os.homedir(), ".claude")) return connection
  // With the variable already set for opencode, leaving it out would run that folder instead.
  if (io.env().CLAUDE_CONFIG_DIR !== undefined) return connection
  const { CLAUDE_CONFIG_DIR: _, ...rest } = connection
  return rest
}

export function base(input: {
  executable: string
  io: ClaudeIO.Interface
  connection?: Readonly<Record<string, string>>
}): Options {
  return {
    pathToClaudeCodeExecutable: input.executable,
    spawnClaudeCodeProcess: input.io.spawn,
    env: { ...input.io.env(), ...input.connection, ...ISOLATION_ENV },
    settingSources: [],
    settings: { disableAllHooks: true },
    // Without summaries, OpenCode has no reasoning text to display
    thinking: { type: "adaptive", display: "summarized" },
    strictMcpConfig: true,
    skills: [],
    tools: [],
    permissionMode: "dontAsk",
    allowedTools: ["mcp__opencode__*"],
    verbatimPrompts: true,
  }
}

export async function session(input: {
  readonly executable: string
  readonly io: ClaudeIO.Interface
  readonly connection?: Readonly<Record<string, string>>
  readonly directory: string
  readonly model: string
  readonly effort?: Options["effort"]
  readonly maxOutputTokens?: number
  readonly system: NonNullable<Options["systemPrompt"]>
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly pending: PendingTools.Interface
  // Side calls run without saving a transcript
  readonly persist: boolean
  readonly resume?: string
  // Chat turns in native mode: Claude Code's own prompt, tools, settings, hooks, MCP servers and skills, as in a terminal
  readonly native?: Native
  // Asks OpenCode for Claude Code's permission prompts and questions in native mode
  readonly bridge?: NativePermission.Bridge
  // Native mode: Claude Code compacted its context, by /compact, inside a turn or while idle
  readonly onCompact?: (input: PostCompactHookInput) => void
}): Promise<Options> {
  const turn = {
    cwd: input.directory,
    model: input.model,
    effort: input.effort,
    includePartialMessages: true,
  } satisfies Options
  const options: Options = input.native
    ? {
        ...turn,
        pathToClaudeCodeExecutable: input.executable,
        spawnClaudeCodeProcess: input.io.spawn,
        env: { ...input.io.env(), ...input.connection, ...NATIVE_ENV },
        settingSources: NATIVE_SETTING_SOURCES,
        // Without summaries, OpenCode has no reasoning text to display
        thinking: { type: "adaptive", display: "summarized" },
        systemPrompt: { type: "preset", preset: "claude_code" },
        tools: { type: "preset", preset: "claude_code" },
        permissionMode: input.native.permissionMode,
        // The Agent SDK requires this for bypassPermissions.
        allowDangerouslySkipPermissions: input.native.permissionMode === "bypassPermissions" ? true : undefined,
        // Every mode: bypass mode still asks for AskUserQuestion and ExitPlanMode, the others for what the account's
        // own allow and deny rules leave to the user.
        canUseTool: input.bridge && NativePermission.canUseTool(input.bridge),
        // Every chat is a transcript that `claude --resume` can open.
        persistSession: true,
        // Neither compact_boundary nor the result carries the summary, so OpenCode records it from this hook.
        hooks: {
          PostCompact: [
            {
              hooks: [
                async (hook) => {
                  if (hook.hook_event_name === "PostCompact") input.onCompact?.(hook)
                  return {}
                },
              ],
            },
          ],
        },
      }
    : {
        ...base(input),
        ...turn,
        systemPrompt: input.system,
        persistSession: input.persist,
        hooks: ToolHooks.make(input.pending),
        mcpServers: {},
      }
  if (input.maxOutputTokens !== undefined) {
    options.env = { ...options.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(input.maxOutputTokens) }
  }
  if (!input.native && input.tools.length > 0) {
    options.mcpServers = { opencode: await ToolServer.make(input.tools, input.pending) }
    options.toolAliases = {}
    for (const tool of input.tools) {
      const name = ToolNames.short(tool.name)
      if (!name.startsWith(ToolNames.PREFIX)) options.toolAliases[name] = ToolNames.PREFIX + name
    }
  }
  if (input.resume !== undefined) {
    options.resume = input.resume
    return options
  }
  options.sessionId = crypto.randomUUID()
  return options
}
