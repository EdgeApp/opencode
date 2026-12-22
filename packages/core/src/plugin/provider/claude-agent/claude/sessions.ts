export * as ClaudeSessions from "./sessions.js"

import type {
  Options,
  PostCompactHookInput,
  SDKMessage,
  SDKTaskNotificationMessage,
} from "@anthropic-ai/claude-agent-sdk"
import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3TextPart,
  LanguageModelV3ToolCallPart,
} from "@ai-sdk/provider"
import { Provider } from "@opencode/schema/provider"
import { Effect, Exit, Fiber, Scope, Semaphore } from "effect"
import { ClaudeIO } from "./io.js"
import { ClaudeProbe } from "./probe.js"
import type { ClaudeStatus } from "./status.js"
import { ClaudeQueryOptions } from "./query-options.js"
import { ClaudeSession } from "./session.js"
import { SessionRecord } from "../sync/record.js"
import { Checkpoints } from "../sync/checkpoints.js"
import { Fingerprint } from "../sync/fingerprint.js"
import { SyncDecision } from "../sync/decide.js"
import { CatchUp } from "../sync/catch-up.js"
import { ConvertToClaudeMessage } from "../language-model/convert-to-claude-message.js"
import type { CallLink } from "../tools/call-link.js"
import type { NativePermission } from "../tools/native-permission.js"
import { PendingTools } from "../tools/pending.js"
import { ToolNames } from "../tools/names.js"
import { ToolResult } from "../tools/result.js"

export const HANDOVER_MS = 10_000
// The key of a native chat's own data in a message's metadata
export const NOTICE_KEY = "claude-agent"
export const IDLE_MS = 5 * 60_000

export interface Request {
  // Only primary calls have one. Side calls run in a throwaway process.
  readonly sessionID?: string
  // Native OpenCode fork lineage, or the session supplying a compaction/generate snapshot.
  readonly sourceID?: string
  readonly model: string
  readonly effort?: Options["effort"]
  readonly maxOutputTokens?: number
  readonly connection?: Readonly<Record<string, string>>
  readonly system: NonNullable<Options["systemPrompt"]>
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly emit: (message: SDKMessage) => void
  // One of the step's streamed Claude turns ended before its last thing, its result withheld: a step has one finish.
  readonly turnEnded?: () => void
  // The step streamed nothing that ends it, so it ends with a finish of its own. `streamed` is false when none of its
  // turns emitted anything.
  readonly finish?: (streamed: boolean) => void
  // Chat turns on a native-harness provider
  readonly native?: ClaudeQueryOptions.Native
  // The turns Claude started on its own whose notices this step carries, by the uuid of each turn's first message, oldest
  // first. Each is streamed into the step.
  readonly claudeTurns?: readonly string[]
  // The step also carries input that is not one of those notices, such as a prompt steered in after one. It is sent to
  // Claude once its turns are streamed; without it, nothing is written to Claude.
  readonly claudeTurnInput?: boolean
}

// What the compaction hook knows of the chat, enough to resume its Claude session when no process is live
export type CompactRequest = Pick<Request, "model" | "effort" | "connection" | "native"> & { readonly sessionID: string }

// A synthetic input OpenCode admits for a turn Claude started on its own
export interface Notice {
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly metadata: Record<string, unknown>
}

interface Compaction {
  readonly summary: string
  // Unknown for a mark read back from the session record
  readonly trigger?: PostCompactHookInput["trigger"]
  // The compaction hook used the summary, so OpenCode's next history read starts at the compaction.
  recorded?: boolean
}

interface LiveProcess {
  readonly session: ClaudeSession.Interface
  readonly pending: PendingTools.Interface
  model: string
  effort?: Options["effort"]
  // Settings that need a new process to change. Model and effort change on the running one.
  readonly launch: string
  readonly native?: ClaudeQueryOptions.Native
  // Lets the location this process was opened through go once its last native process stops.
  readonly release: Effect.Effect<void>
  waiting?: string[]
}

interface ToolContinuation {
  readonly end: number
  readonly results: Array<{ id: string; result: ToolResult.Result }>
}

interface Entry {
  readonly lock: Semaphore.Semaphore
  process?: LiveProcess
  record?: SessionRecord.Record
  configDir?: string
  idle?: Fiber.Fiber<void, never>
  active?: Fiber.Fiber<unknown, unknown>
  // When a request last used the entry, to retire the least recently used native process first
  used: number
  // Picked to make room under the process cap and stopping
  retiring?: boolean
  // Claude compacted and its PostCompact hook gave this summary. Kept until a prompt starts at the recorded compaction.
  compacted?: Compaction
  // OpenCode was asked to record a compaction Claude made on its own and its compaction hook has not run yet. That
  // hook records the newest mark, so a compaction Claude makes meanwhile asks for no other. Cleared by that hook or by
  // the chat's next primary turn, since a compaction OpenCode drops never reaches the hook.
  ownCompaction?: boolean
  // A /compact this registry sent, waiting for Claude's compact_boundary
  compacting?: PromiseWithResolvers<void>
  // Background task notifications not yet published with the turn Claude starts for them
  notices: SDKTaskNotificationMessage[]
  // Commands of background Bash calls by tool use ID, to label their completion
  readonly shells: Map<string, string>
  // The notice text admitted for each turn Claude started on its own, by the turn's first message, so the step that
  // streams the turn leaves its notice out of what it sends Claude
  readonly noticeTexts: Map<string, string>
  // The notice texts of Claude's turns evicted unread, moved out of `noticeTexts` so newer turns never push them out,
  // with the Claude session that answered each. A step carrying one leaves its notice out of what it sends that
  // session. Another Claude session never saw the turn, so it is sent the notice.
  readonly evictedTexts: Map<string, { readonly text: string; readonly claudeSessionID: string }>
  // Tool use IDs of subagent calls Claude waits on, whose notifications belong to the turn that made them
  readonly subagents: Set<string>
  // The Claude session the entry's record was forked from, for the next session log line
  forkFrom?: string
  // The output budget of the chat's last turn, so a /compact that opens a process opens one its next turn can keep
  maxOutputTokens?: number
}

// The indexes at or after `start` of the user messages that are these notices, each text matched once.
function noticeIndexes(prompt: Request["prompt"], start: number, texts: readonly string[]) {
  const left = [...texts]
  const found = new Set<number>()
  prompt.forEach((message, index) => {
    if (index < start || message.role !== "user") return
    const text = message.content.map((part) => (part.type === "text" ? part.text : "\0")).join("")
    const at = left.indexOf(text)
    if (at < 0) return
    left.splice(at, 1)
    found.add(index)
  })
  return found
}

// The prompt without one new user message for each given notice text, so indexes before `start` keep their place.
export function withoutNotices(prompt: Request["prompt"], start: number, texts: readonly string[]): Request["prompt"] {
  const notices = noticeIndexes(prompt, start, texts)
  return prompt.filter((_, index) => !notices.has(index))
}

// The prompt before the first of these notices at or after `start`
export function beforeNotices(prompt: Request["prompt"], start: number, texts: readonly string[]): Request["prompt"] {
  const notices = noticeIndexes(prompt, start, texts)
  return prompt.slice(0, notices.size === 0 ? start : Math.min(...notices))
}

// The hashes of the messages at or after `start` other than these notices: the input of a step that never sent it
function unsentHashes(prompt: Request["prompt"], start: number, texts: readonly string[]) {
  const notices = noticeIndexes(prompt, start, texts)
  return prompt.flatMap((message, index) =>
    index < start || notices.has(index) || message.role === "system" ? [] : [Fingerprint.message(message)],
  )
}

// Claude Code wraps its compact summary in <summary> tags, sometimes after an <analysis> block and before a sign-off.
// Markdown would take the opening tag and the paragraph after it as an HTML block and hide them, so OpenCode keeps the
// summary as Claude Code shows it: the analysis dropped and the tags replaced by their text.
export function summaryText(summary: string) {
  return summary
    .replace(/<analysis>[\s\S]*?<\/analysis>/, "")
    .replace(/<summary>\s*([\s\S]*?)\s*<\/summary>/, "$1")
    .trim()
}

// Bounds what is kept from messages that arrive between turns over a process's 7-day life.
const MAX_NOTICES = 16
const MAX_SHELLS = 64
const MAX_EVICTED = 64
// Claude Code's subagent tool, `Agent` (formerly `Task`)
const SUBAGENT_TOOLS = new Set(["Agent", "Task"])
const COMPACT_BOUNDARY_MS = 5_000

const SHELL_STATE = { completed: "completed", failed: "error", stopped: "cancelled" } as const

// As goal.ts labels its own synthetic notices
function label(text: string) {
  const line = (text.split("\n").find((line) => line.trim()) ?? "").replace(/\s+/g, " ").trim()
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

function userText(message: SDKMessage) {
  if (message.type !== "user") return
  const content = message.message.content
  if (typeof content === "string") return content
  const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  return text || undefined
}

// The Claude session and transcript message a native reply part came from, as the stream converter attaches it and
// `opencode claude import` writes it on an imported terminal session's replies.
function claudeData(part: { readonly providerOptions?: Record<string, unknown> }) {
  const data = part.providerOptions?.[Provider.ID.claudeAgent]
  if (typeof data !== "object" || data === null) return
  const sessionID = "sessionID" in data ? data.sessionID : undefined
  const messageID = "messageID" in data ? data.messageID : undefined
  if (typeof sessionID !== "string" || typeof messageID !== "string") return
  return { sessionID, messageID }
}

// A chat with no record whose last reply carries Claude's own IDs, as an imported terminal session's does: the record
// is rebuilt from them, each reply's checkpoint at its last Claude message, so the chat resumes that Claude session
// with its whole context instead of starting a new one from OpenCode's copy of the history.
export function importedRecord(prompt: LanguageModelV3Prompt): SessionRecord.Record | undefined {
  const end = prompt.findLastIndex((message) => message.role === "assistant")
  const last = prompt[end]
  if (!last || last.role !== "assistant") return
  const claudeSessionID = last.content.flatMap((part) => claudeData(part) ?? []).at(-1)?.sessionID
  if (!claudeSessionID) return
  const history = prompt.slice(0, end + 1)
  const groups = Fingerprint.groups(history)
  const checkpoints = Checkpoints.build({ prompt: history, reply: [], toolMessages: new Map() })
  return {
    claudeSessionID,
    history: checkpoints.map((checkpoint, index) => {
      const group = groups[index]!
      const replies = group.role === "assistant" ? history.slice(group.start, group.end) : []
      const claudeMessageID = replies
        .flatMap((message) => (message.role === "assistant" ? message.content : []))
        .flatMap((part) => {
          const data = claudeData(part)
          return data?.sessionID === claudeSessionID ? [data.messageID] : []
        })
        .at(-1)
      return { hash: checkpoint.hash, claudeMessageID: checkpoint.claudeMessageID ?? claudeMessageID }
    }),
  }
}

// OpenCode's prompt after a compaction opens with its checkpoint message, which carries the summary.
function startsAtCompaction(prompt: LanguageModelV3Prompt, summary: string) {
  const first = prompt.find((message) => message.role !== "system")
  if (first?.role !== "user") return
  const text = first.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
  if (!text.startsWith("<conversation-checkpoint>") || !text.includes(`<summary>\n${summary}\n</summary>`)) return
  return first
}

export interface AttachInput {
  readonly io: ClaudeIO.Interface
  readonly status: ClaudeStatus.Interface
  readonly storage: SessionRecord.Storage
  readonly directory: string
  // Keeps the location loaded while it has a live native process, as an open terminal does.
  readonly retain?: Effect.Effect<void, never, Scope.Scope>
  // OpenCode's permission check and form service, which native chats ask Claude Code's prompts and questions with
  readonly ask?: Pick<NativePermission.Bridge, "assert" | "forms"> & {
    // The OpenCode message and tool call holding a call Claude asks about in the session
    readonly link?: (sessionID: string, callID: string) => Effect.Effect<CallLink.Link | undefined>
  }
  // OpenCode's session operations: recording a compaction Claude made on its own, and admitting a turn Claude started
  readonly session?: {
    readonly compact: (sessionID: string) => Effect.Effect<unknown, unknown>
    readonly synthetic: (notice: Notice) => Effect.Effect<unknown, unknown>
    // The OpenCode session's metadata, read and replaced whole, where a native chat keeps its Claude session ID
    readonly metadata?: (sessionID: string) => Effect.Effect<Readonly<Record<string, unknown>> | undefined, unknown>
    readonly setMetadata?: (sessionID: string, metadata: Record<string, unknown>) => Effect.Effect<unknown, unknown>
  }
}

export interface Interface {
  readonly run: (request: Request) => Effect.Effect<void, Error>
  // OpenCode stopped running the session, so a turn still waiting for tool results will not get them.
  readonly idle: (sessionID: string) => Effect.Effect<void>
  // Stops the session's process in the background. Its saved Claude session stays, so the next request resumes it.
  readonly retire: (sessionID: string) => Effect.Effect<void>
  // OpenCode deleted the session, so nothing can resume it.
  readonly remove: (sessionID: string) => Effect.Effect<void>
  // The compaction hook in native mode: the summary of a compaction Claude made on its own, or of a /compact sent now
  readonly compact: (request: CompactRequest) => Effect.Effect<string, Error>
}

// Native mode sends neither OpenCode's system prompt nor its tools, so changing them keeps the process and its
// background work.
const launch = (request: Request) =>
  request.native
    ? JSON.stringify([request.maxOutputTokens, request.connection, request.native])
    : JSON.stringify([request.maxOutputTokens, request.connection, request.system, request.tools])

const idleDelay = (entry: Entry) =>
  entry.process?.native ? entry.process.native.idleDays * ClaudeQueryOptions.DAY_MS : IDLE_MS

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: toError })
const attemptSync = <A>(run: () => A) => Effect.try({ try: run, catch: toError })

// One plugin load's view of a location: its inputs and the services its effects run with
interface Host {
  readonly input: AttachInput
  readonly context: Effect.Success<ReturnType<typeof Effect.context<never>>>
}

export function registry() {
  const entries = new Map<string, Entry>()
  // The load serving each location now. A native process outlives the load that opened it (a reload hands it on within
  // HANDOVER_MS), so its callbacks reach the location's current load, never the closed one that opened it.
  const hosts = new Map<string, Host>()
  // Side calls share startup/draining with chat, but are tracked only until their request ends.
  const temporary = new Set<Entry>()
  let owners = 0
  let handover: Fiber.Fiber<void, never> | undefined
  let uses = 0

  // With `owned`, only the turn it names is interrupted, and none when it names none; the step's state is reset either way.
  const interrupt = Effect.fn("ClaudeSessions.interrupt")(function* (
    entry: Entry,
    owned?: { readonly turn: ClaudeSession.TurnRef | undefined },
  ) {
    const process = entry.process
    if (!process) return
    if (!owned) yield* attempt(() => process.session.interrupt())
    else if (owned.turn) yield* attempt(() => process.session.interrupt(owned.turn))
    process.pending.clear()
    process.waiting = undefined
  }, Effect.uninterruptible)

  const stop = Effect.fn("ClaudeSessions.stop")(function* (entry: Entry) {
    const process = entry.process
    if (!process) return
    yield* attempt(() => process.session.stop()).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.pending.clear()
          entry.process = undefined
          entry.retiring = undefined
        }).pipe(Effect.andThen(process.release)),
      ),
    )
  }, Effect.uninterruptible)

  // Background work Claude started (shells, monitors, wake-ups) or a turn Claude is running keeps its process past an
  // early retirement (the process cap, a finished subagent); the full idle timer takes over again then, and is armed
  // afresh when that work ends. A full idle period stops the process whatever it still runs, so a shell that never
  // exits (a dev server, `tail -f`) cannot keep it, and the location it holds, forever.
  // Typed, since a skipped early retirement arms the full timer through it again.
  const armIdle: (entry: Entry, delay?: number) => Effect.Effect<void> = Effect.fn("ClaudeSessions.armIdle")(function* (
    entry: Entry,
    delay = idleDelay(entry),
  ) {
    if (entry.idle) yield* Fiber.interrupt(entry.idle)
    entry.idle = yield* Effect.sleep(delay).pipe(
      Effect.andThen(
        entry.lock.withPermit(
          Effect.suspend(() => {
            const session = entry.process?.session
            if (delay > 0 || (!session?.background && !session?.ownTurn)) return stop(entry)
            entry.retiring = undefined
            // This fiber is the entry's timer: forget it so arming the full one does not interrupt it.
            entry.idle = undefined
            return armIdle(entry)
          }),
        ),
      ),
      Effect.catch((error) => Effect.logWarning(error)),
      Effect.forkDetach,
    )
  })

  const closeEntry = Effect.fn("ClaudeSessions.closeEntry")(function* (entry: Entry) {
    if (entry.active) yield* Fiber.interrupt(entry.active)
    // The active turn's finalizer can install a new idle timer.
    if (entry.idle) yield* Fiber.interrupt(entry.idle)
    yield* entry.lock.withPermit(stop(entry)).pipe(Effect.catch((error) => Effect.logWarning(error)))
  })

  const closeEntries = Effect.fn("ClaudeSessions.closeEntries")(function* () {
    for (const entry of [...entries.values(), ...temporary]) yield* closeEntry(entry)
    entries.clear()
  })

  const cancelHandover = Effect.fn("ClaudeSessions.cancelHandover")(function* () {
    if (!handover) return
    yield* Fiber.interrupt(handover)
    handover = undefined
  })

  const close = Effect.fn("ClaudeSessions.close")(function* () {
    yield* cancelHandover()
    yield* closeEntries()
  })

  const attach = Effect.fn("ClaudeSessions.attach")(function* (input: AttachInput) {
    const scope = yield* Effect.scope
    const own: Host = { input, context: yield* Effect.context<never>() }
    hosts.set(input.directory, own)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (hosts.get(input.directory) === own) hosts.delete(input.directory)
      }),
    )
    const serving = () => hosts.get(input.directory) ?? own
    const runFork = <A, E>(effect: Effect.Effect<A, E>) => Effect.runForkWith(serving().context)(effect)
    const ask = input.ask
    // The callback lives as long as the Claude process, so it outlasts the request that started it, and the plugin load
    // too: each ask reads the permission and form services of the load serving the location then.
    const bridge = ({ native, sessionID }: Request): NativePermission.Bridge | undefined =>
      native && sessionID && ask
        ? {
            sessionID,
            directory: input.directory,
            get assert() {
              return (serving().input.ask ?? ask).assert
            },
            get forms() {
              return (serving().input.ask ?? ask).forms
            },
            link: (callID) => {
              const link = (serving().input.ask ?? ask).link
              return link ? link(sessionID, callID) : Effect.succeed(undefined)
            },
            run: (effect, signal) => Effect.runPromiseWith(serving().context)(effect, { signal }),
          }
        : undefined
    const records = SessionRecord.make(input.storage)
    let retained = 0
    let hold: Scope.Closeable | undefined

    const retainLocation = Effect.fn("ClaudeSessions.retainLocation")(function* () {
      const retain = input.retain
      if (!retain) return Effect.void
      if (retained++ === 0) {
        hold = yield* Scope.make()
        yield* retain.pipe(Scope.provide(hold))
      }
      return Effect.suspend(() => {
        if (--retained > 0 || !hold) return Effect.void
        const held = hold
        hold = undefined
        return Scope.close(held, Exit.void)
      })
    })

    // Over the cap, retire the least recently used idle native processes. Busy ones (a turn, a permission prompt or
    // question, background work) never stop for this. Their chats resume from Claude's transcript on the next prompt.
    const makeRoom = Effect.fn("ClaudeSessions.makeRoom")(function* (entry: Entry, max: number) {
      const live = [...entries.values()].filter((other) => other !== entry && other.process?.native && !other.retiring)
      if (live.length < max) return
      const idle = live
        .filter(
          (other) =>
            !other.active &&
            !other.process?.waiting &&
            !other.process?.session.background &&
            !other.process?.session.ownTurn,
        )
        .sort((a, b) => a.used - b.used)
        .slice(0, live.length - max + 1)
      for (const other of idle) {
        other.retiring = true
        yield* armIdle(other, 0)
      }
      if (idle.length < live.length - max + 1)
        yield* Effect.logWarning("claude-agent native process cap reached, every live process is busy", {
          maxProcesses: max,
          live: live.length - idle.length,
        })
    })

    // Background work ended: the idle timer starts now, unless a turn or prompt is still holding the process.
    const backgroundDone = (entry: Entry) =>
      Effect.suspend(() => {
        const process = entry.process
        if (!process || entry.active || process.waiting || process.session.background || process.session.ownTurn)
          return Effect.void
        return armIdle(entry)
      })

    // Native mode reads what it needs from each message Claude sends and keeps nothing else.
    const observe = (entry: Entry, message: SDKMessage) => {
      if (message.type === "system" && message.subtype === "compact_boundary") {
        // A subagent's boundary is its own context's, and ends no /compact wait.
        if (!(message as { readonly parent_tool_use_id?: string | null }).parent_tool_use_id) entry.compacting?.resolve()
        return
      }
      if (message.type === "system" && message.subtype === "task_notification") {
        // A synchronous subagent's result is read by the turn that called it, so it starts no turn of Claude's own.
        if (message.tool_use_id && entry.subagents.delete(message.tool_use_id)) return
        entry.notices.push(message)
        if (entry.notices.length > MAX_NOTICES) entry.notices.shift()
        return
      }
      if (
        message.type === "stream_event" &&
        message.parent_tool_use_id === null &&
        message.event.type === "message_start"
      ) {
        // The model call starting now reads every notification so far, so Claude starts no turn of its own for them.
        for (const item of takeNotices(entry)) if (item.tool_use_id) entry.shells.delete(item.tool_use_id)
        return
      }
      if (message.type !== "assistant" || message.parent_tool_use_id !== null) return
      for (const part of message.message.content) {
        if (part.type !== "tool_use") continue
        const call = part.input as { readonly command?: unknown; readonly run_in_background?: unknown }
        if (SUBAGENT_TOOLS.has(part.name) && call.run_in_background !== true) {
          entry.subagents.add(part.id)
          if (entry.subagents.size > MAX_SHELLS) entry.subagents.delete(entry.subagents.values().next().value!)
          continue
        }
        if (part.name !== "Bash") continue
        if (call.run_in_background !== true || typeof call.command !== "string") continue
        entry.shells.set(part.id, call.command)
        if (entry.shells.size > MAX_SHELLS) entry.shells.delete(entry.shells.keys().next().value!)
      }
    }

    // Claude compacted, by a /compact sent here, inside a turn, or while idle. A compaction Claude made on its own is
    // recorded in OpenCode at once: OpenCode's runner takes it ahead of any queued prompt.
    const compacted = (entry: Entry, sessionID: string, hook: PostCompactHookInput) => {
      // A subagent compacting its own context leaves Claude's main session as it was.
      if (hook.agent_id) return
      entry.compacted = { summary: summaryText(hook.compact_summary), trigger: hook.trigger }
      if (entry.compacting || entry.ownCompaction) return
      entry.ownCompaction = true
      runFork(
        Effect.gen(function* () {
          yield* Effect.logInfo("claude-agent native compaction", {
            sessionID,
            claudeSessionID: hook.session_id,
            trigger: hook.trigger,
          })
          const session = serving().input.session
          if (session) yield* session.compact(sessionID)
          else forgetOwnCompaction(entry)
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => forgetOwnCompaction(entry)).pipe(Effect.andThen(Effect.logWarning(cause))),
          ),
        ),
      )
    }

    // OpenCode will not record Claude's own compaction (it was not asked, or it dropped the request), so its summary
    // goes too: a later /compact must send /compact, not return a summary that leaves out every turn since.
    const forgetOwnCompaction = (entry: Entry) => {
      entry.ownCompaction = undefined
      if (entry.compacted && !entry.compacted.recorded) entry.compacted = undefined
    }

    // The task notifications seen since Claude last called the model, forgotten here: a turn Claude starts on its own is
    // labelled with them, and a model call inside a turn reads them, so none labels a later turn.
    const takeNotices = (entry: Entry) => {
      const notices = entry.notices
      entry.notices = []
      return notices
    }

    // A turn of Claude's own went unread past the process's buffer. Its notice text is still among the newest kept.
    const evictText = (entry: Entry, uuid: string, claudeSessionID: string) => {
      const text = entry.noticeTexts.get(uuid)
      entry.noticeTexts.delete(uuid)
      if (text === undefined) return
      entry.evictedTexts.set(uuid, { text, claudeSessionID })
      if (entry.evictedTexts.size > MAX_EVICTED) entry.evictedTexts.delete(entry.evictedTexts.keys().next().value!)
    }

    // Claude started a turn of its own, for a finished background task or a wake-up. OpenCode admits a notice for it,
    // and the step it runs streams Claude's turn instead of sending a prompt.
    const claudeStarted = Effect.fn("ClaudeSessions.claudeStarted")(function* (
      entry: Entry,
      sessionID: string,
      first: SDKMessage & { readonly uuid: string },
      notices: readonly SDKTaskNotificationMessage[],
    ) {
      // A finished background shell's notice wins, so its turn draws as OpenCode's own finished shell.
      const notice = notices.find((item) => item.tool_use_id && entry.shells.has(item.tool_use_id)) ?? notices[0]
      const command = notice?.tool_use_id ? entry.shells.get(notice.tool_use_id) : undefined
      for (const item of notices) if (item.tool_use_id) entry.shells.delete(item.tool_use_id)
      const text = notice?.summary ?? userText(first) ?? "Claude Code started a turn on its own."
      const claudeTurn = { [NOTICE_KEY]: { claudeTurn: first.uuid } }
      entry.noticeTexts.set(first.uuid, text)
      if (entry.noticeTexts.size > MAX_NOTICES) entry.noticeTexts.delete(entry.noticeTexts.keys().next().value!)
      // A finished background Bash draws as OpenCode's own finished shell; anything else as a labelled text notice.
      const fields =
        notice && command !== undefined
          ? {
              description: command,
              metadata: { ...claudeTurn, source: "shell", shellID: notice.task_id, state: SHELL_STATE[notice.status] },
            }
          : { description: label(text), metadata: claudeTurn }
      const admit =
        serving().input.session?.synthetic({ sessionID, text, ...fields }) ?? Effect.fail("no session operations")
      yield* admit.pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logWarning(cause)
            // No step will stream the turn, so its buffer goes and the process can idle again.
            entry.process?.session.dropTurn(first.uuid)
            entry.noticeTexts.delete(first.uuid)
            yield* backgroundDone(entry)
          }),
        ),
      )
    })
    owners++
    yield* cancelHandover()
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        owners--
        if (owners !== 0) return
        if (entries.size === 0 && temporary.size === 0) return
        handover = yield* Effect.sleep(HANDOVER_MS).pipe(Effect.andThen(closeEntries()), Effect.forkDetach)
      }),
    )

    // Every native chat names its Claude session in the OpenCode session's metadata, merged into what is there, when it
    // opens, forks or branches to another Claude session. A branch also lists every session the chat used before in
    // `sessionIDs`, current last, so `opencode claude import` skips each of them, an imported terminal session too.
    const recordClaudeSession = Effect.fn("ClaudeSessions.recordClaudeSession")(function* (
      sessionID: string,
      claudeSessionID: string,
    ) {
      const read = serving().input.session?.metadata
      const write = serving().input.session?.setMetadata
      if (!read || !write) return
      const metadata = (yield* read(sessionID)) ?? {}
      const current = metadata[NOTICE_KEY]
      const own = typeof current === "object" && current !== null && !Array.isArray(current) ? current : {}
      if ("sessionID" in own && own.sessionID === claudeSessionID) return
      const listed = "sessionIDs" in own && Array.isArray(own.sessionIDs) ? own.sessionIDs : []
      const earlier = [...listed, ...("sessionID" in own ? [own.sessionID] : [])].filter(
        (id): id is string => typeof id === "string" && id !== claudeSessionID,
      )
      const used = earlier.length > 0 ? { sessionIDs: [...new Set(earlier), claudeSessionID] } : {}
      yield* write(sessionID, { ...metadata, [NOTICE_KEY]: { ...own, sessionID: claudeSessionID, ...used } })
    }, Effect.catch((error) => Effect.logWarning("claude-agent native session metadata", error)))

    const open = Effect.fn("ClaudeSessions.open")(function* (entry: Entry, request: Request) {
      const starting = !entry.process
      // A cancel can only land while waiting for ready, so a started process is always recorded and stopped.
      const opened = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!entry.process) {
            const executable = input.io.which()
            if (!executable) {
              yield* input.status.report({ type: "missing" })
              return yield* Effect.fail(new Error("Install Claude Code and run `claude auth login` first"))
            }
            if (request.native) yield* makeRoom(entry, request.native.maxProcesses)
            const pending = PendingTools.make()
            const sessionID = request.sessionID
            const native = request.native && sessionID !== undefined
            const session = yield* attempt(async () =>
              ClaudeSession.start(
                await ClaudeQueryOptions.session({
                  executable,
                  io: input.io,
                  connection: request.connection,
                  directory: input.directory,
                  model: request.model,
                  effort: request.effort,
                  maxOutputTokens: request.maxOutputTokens,
                  system: request.system,
                  tools: request.tools,
                  pending,
                  persist: request.sessionID !== undefined,
                  resume: entry.record?.claudeSessionID,
                  native: request.native,
                  bridge: bridge(request),
                  onCompact: native ? (hook) => compacted(entry, sessionID, hook) : undefined,
                }),
                {
                  background: (busy) => {
                    if (!busy) runFork(backgroundDone(entry))
                  },
                  message: native ? (message) => observe(entry, message) : undefined,
                  // Taken as the turn opens, before its own model call clears them
                  turn: native
                    ? (first) => runFork(claudeStarted(entry, sessionID, first, takeNotices(entry)))
                    : undefined,
                  evicted: native ? (uuid, claudeSessionID) => evictText(entry, uuid, claudeSessionID) : undefined,
                },
                request.native !== undefined,
              ),
            )
            entry.process = {
              session,
              pending,
              model: request.model,
              effort: request.effort,
              launch: launch(request),
              native: request.native,
              release: request.native ? yield* retainLocation() : Effect.void,
            }
            if (request.native) {
              const resume = entry.record?.claudeSessionID
              const forkFrom = entry.forkFrom
              entry.forkFrom = undefined
              yield* Effect.logInfo("claude-agent native session", {
                sessionID: request.sessionID,
                claudeSessionID: session.id,
                ...(forkFrom ? { forkFrom } : resume ? { resume } : {}),
                settingSources: ClaudeQueryOptions.NATIVE_SETTING_SOURCES.join(","),
              })
            }
          }
          const process = entry.process
          const probe = yield* restore(
            attempt(() => process.session.ready).pipe(
              Effect.timeoutOrElse({
                duration: "60 seconds",
                orElse: () => Effect.fail(new Error("claude did not start within 60 seconds")),
              }),
            ),
          ).pipe(Effect.onError(() => stop(entry).pipe(Effect.ignore)))
          return { process, probe }
        }),
      )
      const process = opened.process
      if (starting && request.native && request.sessionID)
        yield* recordClaudeSession(request.sessionID, process.session.id)
      // Apply controls before sending input or releasing parked tool results.
      const switching = process.model !== request.model
      if (switching) {
        yield* attempt(() => process.session.setModel(request.model))
        process.model = request.model
      }
      if (starting || switching) {
        const configDir = request.connection?.CLAUDE_CONFIG_DIR
        const loggedIn = ClaudeProbe.isLoggedIn(opened.probe.account)
        const report = (window?: number) => {
          const context = window ? { id: request.model, window } : undefined
          if (starting)
            return input.status.report({ type: "ready", probe: opened.probe, configDir, fromChat: true, context })
          if (context) return input.status.report({ type: "context", configDir, context })
          return Effect.void
        }
        if (request.sessionID && loggedIn && ClaudeProbe.supportsContext(opened.probe.version)) {
          // Start the control on the selected model, but don't hold the prompt for its reply.
          yield* attempt(process.session.contextWindow).pipe(
            Effect.timeout("1 second"),
            Effect.orElseSucceed(() => undefined),
            Effect.flatMap(report),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        } else {
          yield* report()
        }
        // Fail before sending the prompt, because Claude Code's own error does not say which folder needs a login.
        if (!loggedIn) {
          yield* stop(entry)
          return yield* Effect.fail(new Error(ClaudeProbe.loginMessage(configDir)))
        }
      }
      if (process.effort !== request.effort) {
        yield* attempt(() => process.session.setEffort(request.effort))
        process.effort = request.effort
      }
      return process
    })

    const turn = Effect.fn("ClaudeSessions.turn")(function* (
      entry: Entry,
      request: Request,
      start: number,
      continuation?: ToolContinuation,
      skip?: readonly number[],
    ) {
      const build = (prompt: Request["prompt"]) => {
        if (request.sessionID || entry.record) return CatchUp.content(prompt, continuation?.end ?? start)
        return ConvertToClaudeMessage.content(prompt)
      }
      // What Claude is sent leaves out what a step stopped before it sent its input left behind it: the notices of the
      // turns it streamed and the replies Claude wrote to them.
      const prompt = SyncDecision.withoutSkipped(request.prompt, skip)
      // Validate before opening a process: a rejected rebuild must not pair an empty process with the old record.
      let content = yield* attemptSync(() => build(prompt))
      const live = yield* open(entry, request)
      const session = live.session
      // Claude's own turns are already in its transcript; their step streams them. One evicted unread was answered too,
      // with nothing left to stream, in the Claude session that evicted it. Without the process that ran one (a
      // restart), or once the chat moved to another Claude session, its notice is sent as a prompt instead.
      const asked = request.claudeTurns ?? []
      const claudeTurns = asked.filter((uuid) => session.hasTurn(uuid))
      const evicted = asked.filter(
        (uuid) => !session.hasTurn(uuid) && entry.evictedTexts.get(uuid)?.claudeSessionID === session.id,
      )
      for (const uuid of asked) if (!session.hasTurn(uuid)) entry.noticeTexts.delete(uuid)
      // Input steered in with them goes to Claude without the notices of the turns streamed or evicted, which Claude
      // wrote.
      const streamed = [
        ...claudeTurns.flatMap((uuid) => {
          const text = entry.noticeTexts.get(uuid)
          return text === undefined ? [] : [text]
        }),
        ...evicted.map((uuid) => entry.evictedTexts.get(uuid)!.text),
      ]
      const from = continuation?.end ?? start
      if (streamed.length > 0) content = yield* attemptSync(() => build(withoutNotices(prompt, from, streamed)))
      // Input from before the notices that Claude has not received: a step stopped before it sent what was steered in
      // with earlier notices left it, so the decision starts before them. It goes to Claude after the streamed turns.
      const before = streamed.length > 0 ? yield* attemptSync(() => build(beforeNotices(prompt, from, streamed))) : []
      const earlier = before.length > 0
      // Every new message is the notice of a turn streamed here, so Claude is sent nothing. Input that leaves nothing
      // to send once those notices are out (only system messages, which Claude Code is never sent) counts as none.
      const noticesOnly =
        asked.length > 0 &&
        claudeTurns.length + evicted.length === asked.length &&
        !earlier &&
        (!request.claudeTurnInput || (streamed.length > 0 && content.length === 0))

      const addsUserMessage = !noticesOnly && (!continuation || content.length > 0)
      // The record's checkpoint for the input is the user message Claude received. Notices alone give Claude none: the
      // first message of its own turn can be a stream event its transcript never holds, so no fork can start there.
      const userID = (addsUserMessage ? crypto.randomUUID() : undefined) as
        | ReturnType<typeof crypto.randomUUID>
        | undefined

      const reply: Array<LanguageModelV3TextPart | LanguageModelV3ToolCallPart> = []
      const toolMessages = new Map<string, string>()
      const seen = new Set<string>()
      let messageID: string | undefined
      const waiting: string[] = []

      const emit = (message: SDKMessage) => {
        // A native process has no OpenCode tool server.
        if (message.type === "system" && message.subtype === "init" && request.tools.length > 0 && !request.native) {
          const connected = message.mcp_servers.some(
            (server) => server.name === "opencode" && server.status === "connected",
          )
          if (!connected) throw new Error("The OpenCode tool server did not connect to Claude Code")
        }
        if (
          message.type === "assistant" &&
          message.parent_tool_use_id === null &&
          !message.error &&
          !seen.has(message.uuid)
        ) {
          seen.add(message.uuid)
          messageID = message.uuid
          for (const part of message.message.content) {
            if (part.type === "text") {
              reply.push({ type: "text", text: part.text })
              continue
            }
            if (part.type !== "tool_use") continue
            const name = ToolNames.original(part.name, request.tools)
            if (!name && part.name.startsWith(ToolNames.PREFIX)) {
              // A tool removed after this process started is still on its tool server; answer here so the turn goes on.
              live.pending.expect(part.id, part.name)
              live.pending.resolve(part.id, {
                mcp: { isError: true, content: [{ type: "text", text: "This tool is no longer available." }] },
                replacement: undefined,
              })
            }
            if (!name) continue
            live.pending.expect(part.id, part.name)
            waiting.push(part.id)
            reply.push({ type: "tool-call", toolCallId: part.id, toolName: name, input: part.input })
          }
        }
        if (message.type === "user" && message.uuid && Array.isArray(message.message.content)) {
          for (const part of message.message.content) {
            if (part.type === "tool_result") toolMessages.set(part.tool_use_id, message.uuid)
          }
        }
        request.emit(message)
      }

      let completed = false
      let interrupted = false
      let started = false
      // Whether Claude received the input: a step stopped while it waits behind a turn of Claude's own never sends it.
      let sent = false
      let parked = false
      // The turn this step began or is streaming. Claude can open a turn of its own once that one's result arrives, before
      // the step ends, and only this one is the step's to interrupt.
      const owned: { turn: ClaudeSession.TurnRef | undefined } = { turn: undefined }
      const step = Effect.gen(function* () {
        // Whether the last turn's result ended the step
        let ended = false
        for (const [index, uuid] of claudeTurns.entries()) {
          owned.turn = session.turnOf(uuid)
          // A step has one finish: only the last thing it streams ends it.
          const last = noticesOnly && index === claudeTurns.length - 1
          const outcome = yield* attempt(() =>
            session.readTurn(uuid, (message) => {
              started = true
              if (last || message.type !== "result") emit(message)
              else request.turnEnded?.()
            }),
          )
          // Evicted while an earlier turn streamed: nothing of it to stream, so it ends as a withheld result does.
          if (outcome === undefined && !last) request.turnEnded?.()
          if (outcome !== undefined && last) ended = true
        }
        if (noticesOnly) {
          // Nothing streamed ends the step, so it ends here; a step that streamed nothing saves no record.
          if (!ended) request.finish?.(started)
          completed = true
          live.waiting = undefined
          return
        }
        // Waits while Claude runs a turn of its own, so this prompt gets its own reply.
        while (!continuation && !session.begin(content, userID)) yield* attempt(() => session.ownTurnEnded())
        sent = true
        if (continuation) {
          if (userID !== undefined) session.addUser(content, userID)
          for (const item of continuation.results) {
            live.pending.resolve(item.id, item.result)
          }
        }
        started = true
        owned.turn = session.current
        const outcome = yield* attempt(() => session.readStep(emit, request.tools))
        parked = outcome === "tools"
        completed = true
        live.waiting = parked ? waiting : undefined
      })

      // A tool boundary ends only the OpenCode step; the Claude turn waits for the results. Anything else interrupts and drains it.
      const interruptUnlessParked = Effect.gen(function* () {
        if (parked) return
        yield* interrupt(entry, owned).pipe(Effect.orDie)
      })

      const saveRecord = Effect.gen(function* () {
        if (!request.sessionID || !session.persisted || !started) return
        // The record holds the whole prompt, as OpenCode replays it, and names the input Claude never received, so the
        // next prompt's decision sends it.
        const unsent = userID !== undefined && !sent && interrupted && !completed
        const history =
          completed || interrupted
            ? Checkpoints.build({
                prompt: request.prompt,
                previous: entry.record,
                userID: sent ? userID : undefined,
                reply: completed ? reply : [],
                messageID: completed ? messageID : undefined,
                toolMessages,
              })
            : undefined
        const compactions = history ? entry.record?.compactions : undefined
        const mark = entry.compacted?.recorded ? entry.compacted.summary : undefined
        entry.record = {
          claudeSessionID: session.id,
          history,
          interrupted: interrupted && !completed,
          ...(unsent ? { unsentMessages: unsentHashes(prompt, from, streamed) } : {}),
          ...(compactions ? { compactions } : {}),
          ...(mark !== undefined ? { compacted: mark } : {}),
        }
        yield* records.set(request.sessionID, entry.record, request.connection?.CLAUDE_CONFIG_DIR)
      })

      yield* step.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted = true
          }),
        ),
        Effect.ensuring(interruptUnlessParked),
        Effect.ensuring(saveRecord),
      )
    })

    const release = Effect.fn("ClaudeSessions.release")(function* (entry: Entry, request: Request) {
      entry.active = undefined
      if (!request.sessionID) {
        yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
        const sessionID = entry.record?.claudeSessionID
        if (sessionID)
          yield* attempt(() => input.io.remove(sessionID, request.connection?.CLAUDE_CONFIG_DIR)).pipe(
            Effect.catch((error) => Effect.logWarning(error)),
          )
        temporary.delete(entry)
        return
      }
      // A turn waiting for tool results is still busy. Subagents, permission prompts and questions can take longer
      // than IDLE_MS, so idle() starts the timer once OpenCode stops running the session.
      if (entry.process?.waiting) return
      yield* armIdle(entry)
    })

    const branch = Effect.fn("ClaudeSessions.branch")(function* (
      entry: Entry,
      request: Request,
      source?: SessionRecord.Record,
    ) {
      const boundary = SyncDecision.boundary(request.prompt, source)
      if (!source || !boundary) return 0
      const fork = yield* attempt(() =>
        input.io.fork(source.claudeSessionID, boundary.messageID, request.connection?.CLAUDE_CONFIG_DIR),
      )
      if (!fork) return 0
      const history = boundary.history.map((checkpoint) => ({
        hash: checkpoint.hash,
        claudeMessageID: checkpoint.claudeMessageID ? fork.messages.get(checkpoint.claudeMessageID) : undefined,
      }))
      // The compactions inside the forked history keep their segments in the child.
      entry.record = {
        claudeSessionID: fork.sessionID,
        history,
        ...(boundary.compactions ? { compactions: boundary.compactions } : {}),
      }
      entry.forkFrom = source.claudeSessionID
      return boundary.start
    }, Effect.uninterruptible)

    const snapshot = Effect.fn("ClaudeSessions.snapshot")(function* (entry: Entry, request: Request) {
      const sourceID = request.sourceID
      if (!sourceID) return 0
      const source = entries.get(sourceID)
      const copy = Effect.gen(function* () {
        const configDir = request.connection?.CLAUDE_CONFIG_DIR
        const record =
          source?.record && source.configDir === configDir ? source.record : yield* records.get(sourceID, configDir)
        return yield* branch(entry, request, record)
      })
      // Hold the source only while copying its settled prefix, never during side-call inference.
      if (!source) return yield* copy
      return yield* source.lock.withPermit(copy)
    })

    // The first prompt that starts at a compaction OpenCode recorded appends its checkpoint message as a group of its own,
    // at the last message of Claude's compacted session. Every earlier checkpoint keeps its Claude message ID, and the
    // index starts the record's current segment. A prompt built before the recording keeps the mark for a later one.
    const recordCompaction = Effect.fn("ClaudeSessions.recordCompaction")(function* (
      entry: Entry,
      request: Request,
      configDir?: string,
    ) {
      const mark = entry.compacted
      const record = entry.record
      if (!request.native || !request.sessionID || !mark?.recorded || !record) return
      const checkpoint = startsAtCompaction(request.prompt, mark.summary)
      const group = checkpoint && Fingerprint.groups([checkpoint])[0]
      if (!group) return
      const claudeMessageID = yield* attempt(() => input.io.lastMessage(record.claudeSessionID, configDir))
      entry.record = SessionRecord.afterCompaction(record, { hash: group.hash, claudeMessageID })
      entry.compacted = undefined
      yield* records.set(request.sessionID, entry.record, configDir)
    })

    const prepare = Effect.fn("ClaudeSessions.prepare")(function* (entry: Entry, request: Request) {
      // Retire an exited or incompatible process first: once we continue its parked turn, open() must not replace it.
      // A launch change waits for a parked turn to end: stopping it makes Claude Code record the waiting tool calls as
      // refused by the user. A step without tools (the step limit) still stops it, since the old process offers them.
      if (entry.process) {
        const parked = entry.process.waiting && entry.process.session.running && request.tools.length > 0
        const needsRestart = entry.process.session.ended || (entry.process.launch !== launch(request) && !parked)
        if (needsRestart) yield* stop(entry)
      }

      if (!request.sessionID) {
        const start = yield* snapshot(entry, request)
        return { start, continuation: undefined }
      }

      const configDir = request.connection?.CLAUDE_CONFIG_DIR
      if (entry.configDir !== configDir) entry.record = undefined
      entry.configDir = configDir
      if (!entry.record) entry.record = yield* records.get(request.sessionID, configDir)
      // A compaction OpenCode recorded before a restart waits in the record for the prompt that starts at it.
      if (!entry.compacted && entry.record?.compacted !== undefined)
        entry.compacted = { summary: entry.record.compacted, recorded: true }
      // A fork's copied replies carry its source's IDs too; it forks from the source's record instead.
      if (!entry.record && request.native && !request.sourceID) entry.record = importedRecord(request.prompt)
      yield* recordCompaction(entry, request, configDir)
      const decision = SyncDecision.decide(request.prompt, entry.record)
      const start = yield* Effect.gen(function* () {
        if (decision.kind === "fresh" || decision.kind === "changed") {
          yield* stop(entry)
          const previous = entry.record
          entry.record = undefined
          if (decision.kind === "changed") return yield* branch(entry, request, previous)
          if (!previous) return yield* snapshot(entry, request)
          return decision.start
        }
        if (entry.process || !entry.record) return decision.start
        const sessionID = entry.record.claudeSessionID
        const exists = yield* attempt(() => input.io.sessionExists(sessionID, configDir))
        if (exists) return decision.start
        entry.record = undefined
        return 0
      })

      // The notices and replies around a stopped step's unsent input are Claude's own, when the decision's start stands.
      const skip = entry.record && start === decision.start && "skip" in decision ? decision.skip : undefined
      const live = entry.process
      if (!live || !live.session.running || !live.waiting) return { start, continuation: undefined, skip }
      const collected = yield* attemptSync(() => ToolResult.collect(request.prompt, start))
      const continuation: ToolContinuation = { end: collected.end, results: [] }
      for (const id of live.waiting) {
        const result = collected.results.get(id)
        if (!result) {
          yield* stop(entry)
          entry.record = undefined
          return { start: 0, continuation: undefined }
        }
        continuation.results.push({ id, result })
      }
      if (collected.aborted) {
        // A stopped OpenCode turn needs a fresh Claude turn; addUser would only steer the old one.
        // After a launch change it also needs a new process.
        yield* live.launch === launch(request) ? interrupt(entry) : stop(entry)
        return { start, continuation: undefined, skip }
      }
      return { start, continuation }
    })

    const newEntry = (): Entry => ({
      lock: Semaphore.makeUnsafe(1),
      used: 0,
      notices: [],
      shells: new Map(),
      noticeTexts: new Map(),
      evictedTexts: new Map(),
      subagents: new Set(),
    })

    const entryFor = (request: Pick<Request, "sessionID">) => {
      if (request.sessionID) {
        const existing = entries.get(request.sessionID)
        if (existing) return existing
        const entry = newEntry()
        entries.set(request.sessionID, entry)
        return entry
      }
      const entry = newEntry()
      temporary.add(entry)
      return entry
    }

    const run = Effect.fn("ClaudeSessions.run")(function* (asked: Request) {
      const connection = asked.connection && ClaudeQueryOptions.withoutDefaultFolder(asked.connection, input.io)
      const request = { ...asked, connection }
      const entry = entryFor(request)
      entry.used = ++uses
      if (request.sessionID) entry.maxOutputTokens = request.maxOutputTokens
      yield* entry.lock.withPermit(
        Effect.gen(function* () {
          if (entry.idle) {
            yield* Fiber.interrupt(entry.idle)
            entry.idle = undefined
            entry.retiring = undefined
          }
          entry.active = yield* Effect.withFiber(Effect.succeed)
          // OpenCode takes a compaction it was asked for ahead of the next prompt, or drops it. Either way a primary turn
          // means no hook is still coming for it, so Claude's next compaction of its own asks again, and its summary
          // is not the one a later /compact returns.
          if (request.sessionID) forgetOwnCompaction(entry)
          const prepared = yield* prepare(entry, request)
          const skip = "skip" in prepared ? prepared.skip : undefined
          yield* turn(entry, request, prepared.start, prepared.continuation, skip)
        }).pipe(Effect.ensuring(release(entry, request))),
      )
    })

    // Once OpenCode records a compaction, the mark waits in the session record too, so a restart before the next prompt
    // still lines that prompt up with the compaction instead of starting a new Claude session.
    const keepMark = Effect.fn("ClaudeSessions.keepMark")(function* (entry: Entry, sessionID: string, mark: Compaction) {
      mark.recorded = true
      if (!entry.record) return
      entry.record = { ...entry.record, compacted: mark.summary }
      yield* records.set(sessionID, entry.record, entry.configDir)
    })

    // Claude's own compaction is already done, so its summary is recorded as it is. Otherwise /compact goes to the
    // chat's Claude process, resumed first when none is live, and the summary comes from its PostCompact hook.
    const compact = Effect.fn("ClaudeSessions.compact")(function* (asked: CompactRequest) {
      const existing = entries.get(asked.sessionID)
      const own = existing?.compacted
      // Only while OpenCode is recording Claude's own compaction: any other summary left unrecorded is stale.
      if (existing?.ownCompaction && own && !own.recorded) {
        existing.ownCompaction = undefined
        yield* keepMark(existing, asked.sessionID, own)
        return own.summary
      }
      const connection = asked.connection && ClaudeQueryOptions.withoutDefaultFolder(asked.connection, input.io)
      const entry = entryFor(asked)
      const live = entry.process
      const request: Request = {
        ...asked,
        // The chat's own output budget, so its next turn keeps a process this opens
        maxOutputTokens: entry.maxOutputTokens,
        // A live process compacts on the model and effort the chat last used.
        model: live?.model ?? asked.model,
        effort: live ? live.effort : asked.effort,
        connection,
        // Native mode sends neither OpenCode's system prompt nor its tools.
        system: { type: "preset", preset: "claude_code" },
        prompt: [],
        tools: [],
        emit: () => {},
      }
      entry.used = ++uses
      return yield* entry.lock.withPermit(
        Effect.gen(function* () {
          if (entry.idle) {
            yield* Fiber.interrupt(entry.idle)
            entry.idle = undefined
            entry.retiring = undefined
          }
          entry.active = yield* Effect.withFiber(Effect.succeed)
          const configDir = connection?.CLAUDE_CONFIG_DIR
          if (entry.configDir !== configDir) entry.record = undefined
          entry.configDir = configDir
          if (!entry.record) entry.record = yield* records.get(asked.sessionID, configDir)
          if (entry.process?.session.ended) yield* stop(entry)
          // Without a Claude session to resume, /compact would open an empty one and replace the chat's (an imported
          // chat's before its first prompt). Its first prompt resumes or starts one; compaction can follow.
          if (!entry.record && !entry.process)
            return yield* Effect.fail(new Error("This chat has no Claude Code session to compact yet. Send a message first."))
          const opened = yield* open(entry, request)
          const boundary = Promise.withResolvers<void>()
          entry.compacting = boundary
          entry.compacted = undefined
          yield* Effect.gen(function* () {
            while (!opened.session.begin("/compact")) yield* attempt(() => opened.session.ownTurnEnded())
            yield* attempt(() => opened.session.readStep(() => {}, []))
            yield* attempt(() => boundary.promise).pipe(
              Effect.timeoutOrElse({
                duration: COMPACT_BOUNDARY_MS,
                orElse: () => Effect.fail(new Error("Claude Code did not compact the session")),
              }),
            )
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                entry.compacting = undefined
              }),
            ),
          )
          const mark = entry.compacted as Compaction | undefined
          if (!mark) return yield* Effect.fail(new Error("Claude Code compacted the session without a summary"))
          yield* keepMark(entry, asked.sessionID, mark)
          yield* Effect.logInfo("claude-agent native compaction", {
            sessionID: asked.sessionID,
            claudeSessionID: opened.session.id,
            trigger: mark.trigger,
          })
          return mark.summary
        }).pipe(Effect.ensuring(release(entry, request))),
      )
    })

    const idle = Effect.fn("ClaudeSessions.idle")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      // Other processes already have a timer, and a running request starts one when it ends.
      if (!entry?.process?.waiting || entry.active) return
      yield* armIdle(entry)
    })

    const retire = Effect.fn("ClaudeSessions.retire")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      if (!entry || entry.active) return
      // Runs as the idle timer, so the caller does not wait for the process to exit and a new request cancels it.
      yield* armIdle(entry, 0)
    })

    const remove = Effect.fn("ClaudeSessions.remove")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      entries.delete(sessionID)
      if (entry) yield* closeEntry(entry)
      yield* records.remove(sessionID)
    })

    return { run, idle, retire, remove, compact } satisfies Interface
  })

  return { attach, close }
}
