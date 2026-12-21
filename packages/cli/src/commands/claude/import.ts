export * as ClaudeImport from "./import"

import { OpenCode, type JsonValue, type OpenCodeClient } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { ClaudeNative } from "@opencode/util/claude-native"
import { readFile, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ClaudeAccounts } from "./accounts"

const PROVIDER = "claude-agent"
const AGENT = "build"
const PAGE = 200

export interface Options {
  readonly configDir?: string
  readonly project?: string
  readonly since?: string
  readonly model?: string
  /** The global `--server` URL. */
  readonly server?: string
  /** `OPENCODE_PASSWORD`, sent to `--server`. */
  readonly password?: string
  /** Where `claude accounts install` keeps `ports.json` and the password (default: its own default). */
  readonly stateDir?: string
}

/** A Claude Code session as the Agent SDK lists it. */
export interface Listed {
  readonly sessionId: string
  readonly summary: string
  readonly lastModified: number
  readonly firstPrompt?: string
  readonly cwd?: string
  readonly createdAt?: number
}

/** One message of a Claude Code transcript as the Agent SDK reads it. */
export interface Transcript {
  readonly type: "user" | "assistant" | "system"
  readonly uuid: string
  readonly session_id: string
  readonly message: unknown
  readonly parent_tool_use_id: string | null
  readonly timestamp?: string
}

export interface Endpoint {
  readonly url: string
  readonly password?: string
}

// Everything that reaches outside this module, so tests can stand in for it.
export interface Host {
  /** The login user's home, from `os.userInfo()`: a Claude Code session may run with `HOME` pointed elsewhere. */
  readonly home: string
  /** `CLAUDE_CONFIG_DIR` of the shell that runs the command. */
  readonly configDir?: string
  readonly listSessions: (configDir: string) => Promise<readonly Listed[]>
  readonly getSessionMessages: (sessionID: string, configDir: string, cwd?: string) => Promise<readonly Transcript[]>
  readonly client: (endpoint: Endpoint) => OpenCodeClient
  readonly print: (line: string) => void
  readonly warn: (line: string) => void
  /** Waits between reads of a model list that is still loading. */
  readonly sleep: (ms: number) => Promise<void>
}

export interface Result {
  readonly imported: readonly { readonly claudeSessionID: string; readonly sessionID: string }[]
  readonly held: number
  readonly skipped: number
  readonly read: number
  readonly failed: number
}

/** The account folder: `--config-dir`, else the shell's `CLAUDE_CONFIG_DIR`, else `~/.claude`, canonical. */
export async function folder(options: Options, host: Pick<Host, "home" | "configDir">) {
  const dir = options.configDir ?? host.configDir ?? path.join(host.home, ".claude")
  return realpath(dir).catch(() => {
    throw new Error(`Claude account folder not found: ${dir}`)
  })
}

/**
 * The account's server: `--server` with `OPENCODE_PASSWORD`, else the port `claude accounts install` recorded for the
 * folder, on this machine, with the password it wrote. Never the managed background service.
 */
export async function endpoint(options: Options, dir: string, home: string): Promise<Endpoint> {
  if (options.server) return { url: options.server, password: options.password }
  const state = ClaudeAccounts.stateDir(options, home)
  const port = (await ClaudeAccounts.readPorts(state))[dir]
  if (port === undefined)
    throw new Error(
      `No OpenCode server is recorded for ${dir}: run \`opencode claude accounts install\` or pass --server`,
    )
  const password = await readFile(path.join(state, "password"), "utf8").then(
    (text) => text.trim(),
    () => undefined,
  )
  return { url: `http://127.0.0.1:${port}`, password }
}

/** Every Claude session ID the server's sessions already carry, from one pass over `GET /api/session`. */
export async function held(client: OpenCodeClient) {
  const ids = new Set<string>()
  const page = async (cursor?: string): Promise<void> => {
    const response = await client.session.list(cursor ? { cursor } : { limit: PAGE })
    for (const session of response.data) {
      const id = claudeSessionID(session.metadata)
      if (id) ids.add(id)
    }
    const next = response.cursor.next
    if (next && response.data.length > 0) return page(next)
  }
  await page()
  return ids
}

function claudeSessionID(metadata: unknown) {
  if (!isRecord(metadata)) return
  const own = metadata[PROVIDER]
  if (!isRecord(own) || typeof own.sessionID !== "string") return
  return own.sessionID
}

/** How long a location the server has just opened may answer with no models while its plugins load. */
export const MODEL_WAIT = { attempts: 30, delay: 500 }

/**
 * `--model`, else the server's default model when it is a Claude Code one, else its first Claude Code model. A project
 * the server has never opened lists no models until its plugins load, so the lists are read again until one appears.
 */
export async function model(
  client: OpenCodeClient,
  requested: string | undefined,
  directory: string | undefined,
  sleep: Host["sleep"],
) {
  if (requested) return requested
  const location = directory ? { directory } : undefined
  const seconds = (MODEL_WAIT.attempts * MODEL_WAIT.delay) / 1000
  for (let attempt = 1; ; attempt++) {
    const fallback = await client.model.default({ location })
    if (fallback.data?.providerID === PROVIDER) return fallback.data.id
    const listed = await client.model.list({ location })
    const found = listed.data.find((item) => item.providerID === PROVIDER && item.enabled)
    if (found) return found.id
    if (attempt >= MODEL_WAIT.attempts)
      throw new Error(
        `The server offered no claude-agent model for ${directory ?? "its default project"} within ${seconds} s; ` +
          "check that the account is connected, or pass --model",
      )
    await sleep(MODEL_WAIT.delay)
  }
}

function inside(dir: string, project: string) {
  const relative = path.relative(project, dir)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

function since(value: string | undefined) {
  if (value === undefined) return
  const time = Date.parse(value)
  if (Number.isNaN(time)) throw new Error(`Not a date: ${value}`)
  return time
}

type Block = Readonly<Record<string, unknown>>

function blocks(message: unknown): readonly Block[] {
  if (!isRecord(message)) return []
  const content = message.content
  if (typeof content === "string") return [{ type: "text", text: content }]
  return Array.isArray(content) ? content.filter(isRecord) : []
}

function resultText(block: Block) {
  const content = block.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter(isRecord)
    .map((item) => (item.type === "text" && typeof item.text === "string" ? item.text : JSON.stringify(item)))
    .join("\n")
}

type Text = { type: "text"; text: string; native: Native }
type Tool = {
  type: "tool"
  id: string
  name: string
  executed: true
  native: Native
  state:
    | { status: "completed"; input: Input; content: [{ type: "text"; text: string }] }
    | {
        status: "error"
        input: Input
        error: { type: string; message: string }
        content?: [{ type: "text"; text: string }]
      }
  time: { created: number; ran?: number; completed?: number }
}
type Native = { sessionID: string; messageID: string }
type Input = { readonly [key: string]: JsonValue }

export type Message =
  | { id: string; type: "user"; text: string; time: { created: number } }
  | {
      id: string
      type: "assistant"
      agent: string
      model: { providerID: string; id: string }
      finish: "stop"
      content: Array<Text | Tool>
      time: { created: number; completed: number }
    }

/**
 * A Claude Code transcript as OpenCode's messages: each prompt a user message, and everything Claude did for it one
 * assistant message of its text and its own tool calls with their results, as a live native chat records them. Each
 * text and tool part carries the Claude session and transcript message it came from, as the stream converter writes
 * them, so the chat resumes that session. Subagent traffic, thinking and tool-result-only turns are left out.
 */
export function convert(
  transcript: readonly Transcript[],
  input: { readonly model: string; readonly time: number; readonly id?: () => string },
): Message[] {
  const id = input.id ?? (() => SessionMessage.ID.create())
  const messages: Message[] = []
  const calls = new Map<string, Tool>()
  let reply: Extract<Message, { type: "assistant" }> | undefined
  for (const entry of transcript) {
    if (entry.parent_tool_use_id !== null) continue
    const time = entry.timestamp ? Date.parse(entry.timestamp) || input.time : input.time
    const native = { sessionID: entry.session_id, messageID: entry.uuid }
    if (entry.type === "user") {
      for (const block of blocks(entry.message)) {
        if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue
        const call = calls.get(block.tool_use_id)
        if (!call) continue
        const text = resultText(block)
        call.state =
          block.is_error === true
            ? {
                status: "error",
                input: call.state.input,
                error: { type: "tool.execution", message: text },
                content: [{ type: "text", text }],
              }
            : { status: "completed", input: call.state.input, content: [{ type: "text", text }] }
        call.time = { ...call.time, ran: time, completed: time }
        if (reply) reply.time.completed = Math.max(reply.time.completed, time)
      }
      const text = blocks(entry.message)
        .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
        .join("\n")
      if (!text.trim()) continue
      reply = undefined
      messages.push({ id: id(), type: "user", text, time: { created: time } })
      continue
    }
    if (entry.type !== "assistant") continue
    for (const block of blocks(entry.message)) {
      if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
        reply = reply ?? open(messages, id, input.model, time)
        reply.content.push({ type: "text", text: block.text, native })
      }
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        reply = reply ?? open(messages, id, input.model, time)
        const mapped = ClaudeNative.tool(block.name, block.input)
        // A call the transcript holds no result for was cut off, as an interrupted live turn leaves it.
        const call: Tool = {
          type: "tool",
          id: block.id,
          name: mapped.name,
          executed: true,
          native,
          state: {
            status: "error",
            // The input was read from the transcript's JSON, so it is JSON.
            input: isRecord(mapped.input) ? (mapped.input as Input) : {},
            error: { type: "tool.execution", message: "Interrupted" },
          },
          time: { created: time },
        }
        calls.set(block.id, call)
        reply.content.push(call)
      }
      if (reply) reply.time.completed = Math.max(reply.time.completed, time)
    }
  }
  return messages
}

function open(messages: Message[], id: () => string, model: string, time: number) {
  const reply: Extract<Message, { type: "assistant" }> = {
    id: id(),
    type: "assistant",
    agent: AGENT,
    model: { providerID: PROVIDER, id: model },
    finish: "stop",
    content: [],
    time: { created: time, completed: time },
  }
  messages.push(reply)
  return reply
}

export function title(listed: Listed) {
  const text = (listed.summary || listed.firstPrompt || "").replace(/\s+/g, " ").trim()
  if (!text) return "Claude Code session"
  return text.length > 100 ? `${text.slice(0, 99)}…` : text
}

/**
 * Imports each Claude Code session of the folder the account's server does not hold yet. Only the sessions that
 * survive the held, `--project` and `--since` filters are read.
 */
export async function run(options: Options, host: Host): Promise<Result> {
  const dir = await folder(options, host)
  const project = options.project === undefined ? undefined : path.resolve(options.project)
  const after = since(options.since)
  const target = await endpoint(options, dir, host.home)
  const client = host.client(target)
  const ids = await held(client)
  const listed = await host.listSessions(dir)
  const wanted = listed.filter(
    (session) =>
      !ids.has(session.sessionId) &&
      session.cwd !== undefined &&
      (project === undefined || inside(session.cwd, project)) &&
      (after === undefined || session.lastModified >= after),
  )
  const counts = { held: listed.filter((session) => ids.has(session.sessionId)).length, failed: 0 }
  const imported: Array<{ claudeSessionID: string; sessionID: string }> = []
  const chosen = wanted.length > 0 ? await model(client, options.model, project ?? wanted[0]!.cwd, host.sleep) : ""
  for (const session of wanted) {
    const cwd = session.cwd!
    const transcript = await host.getSessionMessages(session.sessionId, dir, cwd)
    const created = session.createdAt ?? session.lastModified
    const messages = convert(transcript, { model: chosen, time: created })
    if (messages.length === 0) {
      host.warn(`skipped ${session.sessionId}: no messages`)
      continue
    }
    const sessionID = Session.ID.create()
    const info = await client.experimental.session
      .import({
        info: {
          id: sessionID,
          // The server resolves the project from the location.
          projectID: "global",
          agent: AGENT,
          model: { providerID: PROVIDER, id: chosen },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created, updated: session.lastModified },
          title: title(session),
          metadata: { [PROVIDER]: { sessionID: session.sessionId } },
          location: { directory: cwd },
        },
        messages,
        location: { directory: cwd },
      })
      .then(
        (result) => result,
        (cause: unknown) => {
          counts.failed++
          host.warn(`failed ${session.sessionId}: ${cause instanceof Error ? cause.message : String(cause)}`)
          return undefined
        },
      )
    if (!info) continue
    imported.push({ claudeSessionID: session.sessionId, sessionID: info.id })
    host.print(`imported ${session.sessionId} as ${info.id}: ${title(session)} (${cwd})`)
  }
  const result = {
    imported,
    held: counts.held,
    skipped: listed.length - wanted.length - counts.held,
    read: wanted.length,
    failed: counts.failed,
  }
  host.print(
    `Imported ${result.imported.length} of ${listed.length} Claude sessions in ${dir}: ${result.held} already imported, ${result.skipped} outside the filters, ${result.read} transcripts read, ${result.failed} failed`,
  )
  return result
}

export function host(): Host {
  return {
    home: os.userInfo().homedir,
    configDir: process.env.CLAUDE_CONFIG_DIR,
    // The Agent SDK reads the folder from CLAUDE_CONFIG_DIR when it is called.
    listSessions: async (configDir) => {
      const sdk = await import("@anthropic-ai/claude-agent-sdk")
      process.env.CLAUDE_CONFIG_DIR = configDir
      return sdk.listSessions()
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    getSessionMessages: async (sessionID, configDir, cwd) => {
      const sdk = await import("@anthropic-ai/claude-agent-sdk")
      process.env.CLAUDE_CONFIG_DIR = configDir
      return (await sdk.getSessionMessages(sessionID, { dir: cwd })) as Transcript[]
    },
    client: (endpoint) =>
      OpenCode.make({
        baseUrl: endpoint.url,
        headers: Service.headers({
          url: endpoint.url,
          auth: endpoint.password ? { type: "basic", username: "opencode", password: endpoint.password } : undefined,
        }),
      }),
    print: (line) => process.stdout.write(line + os.EOL),
    warn: (line) => process.stderr.write(line + os.EOL),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
