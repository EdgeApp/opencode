export * as ClaudeSession from "./session.js"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { Options, SDKMessage, SDKResultMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import { ToolNames } from "../tools/names.js"
import { ClaudeProbe } from "./probe.js"
import { ClaudeSDK } from "./sdk.js"

interface Turn {
  readonly drained: PromiseWithResolvers<void>
  readonly messages: SDKMessage[]
  wake?: () => void
  finished: boolean
  // A step is streaming it, so eviction passes it over.
  reading?: boolean
  // A turn Claude started on its own (a finished background task, a wake-up), keyed by its first message's uuid
  readonly claude?: string
  // An OpenCode turn: the uuid of the prompt it answers, and whether Claude Code has stamped a frame with it yet
  readonly prompt?: string
  answered?: boolean
  // A turn of Claude's own that Claude ended by folding the waiting prompt into it. It has no result of its own.
  handedOver?: boolean
  // A prompt withdrawn while it waited behind a turn of Claude's own. Its step was stopped; it reads nothing more.
  withdrawn?: boolean
  // The turn Claude opened for a withdrawn prompt: its messages are dropped, and it is interrupted once.
  readonly discard?: boolean
}

export interface Observer {
  // Called when the process starts or stops having background work Claude Code counts as activity.
  readonly background?: (busy: boolean) => void
  // Native mode: every message Claude Code sends, after the turn it opens is reported and before it is routed, except
  // the frames of a withdrawn prompt's late turn other than its status messages and the start of each model call. Keep
  // only what is needed.
  readonly message?: (message: SDKMessage) => void
  // Native mode: Claude started a turn with no OpenCode prompt. Its messages wait for `readTurn`.
  readonly turn?: (first: SDKMessage & { readonly uuid: string }) => void
  // Native mode: a finished turn of Claude's own went unread past `MAX_UNREAD_TURNS`. Claude answered it in the Claude
  // session this process runs, `claudeSessionID`; no step streams it.
  readonly evicted?: (uuid: string, claudeSessionID: string) => void
}

export type Interface = Awaited<ReturnType<typeof start>>

// Names one turn for `interrupt`.
export type TurnRef = Pick<Readonly<Turn>, "finished">

// Finished turns of Claude's own kept for a step to stream. One whose notice never reaches a step (removed from
// OpenCode's queue) goes once newer ones push past this.
const MAX_UNREAD_TURNS = 8
// Uuids of prompts withdrawn while they waited, kept so the turn Claude opens for one late is interrupted
const MAX_WITHDRAWN = 64

// Messages that open a turn Claude starts on its own. Status, hook, progress and background subagent messages do not.
const opensTurn = (message: SDKMessage): message is SDKMessage & { readonly uuid: string } =>
  (message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
  message.parent_tool_use_id === null &&
  typeof message.uuid === "string"

// Whether Claude Code stamped the message with the uuid of the prompt its turn answers
const stamped = (message: SDKMessage, uuid: string | undefined) => {
  if (uuid === undefined) return false
  const stamp = message as { readonly user_message_uuid?: unknown; readonly user_message_uuids?: unknown }
  return (
    stamp.user_message_uuid === uuid ||
    (Array.isArray(stamp.user_message_uuids) && stamp.user_message_uuids.includes(uuid))
  )
}

const carriesStamp = (message: SDKMessage) => "user_message_uuid" in message || "user_message_uuids" in message

// The model frames of a turn: a top-level stream event other than a ping, an assistant message or a result. Claude Code
// stamps the first of a prompt's turn with the prompt's uuid; a turn Claude starts on its own carries no stamp.
const modelFrame = (message: SDKMessage) =>
  message.type === "result" ||
  (message.type === "assistant" && message.parent_tool_use_id === null) ||
  (message.type === "stream_event" && message.parent_tool_use_id === null && (message.event.type as string) !== "ping")

// The start of a top-level model call
const modelCall = (message: SDKMessage) =>
  message.type === "stream_event" && message.parent_tool_use_id === null && message.event.type === "message_start"

export async function start(
  options: Options,
  observer: Observer = {},
  // In native mode a turn closes at its result, and messages outside a turn are routed instead of buffered.
  native = false,
) {
  const { query } = await ClaudeSDK.load()
  // The Claude session this process runs
  const id = options.resume ?? options.sessionId!
  let input!: ReadableStreamDefaultController<SDKUserMessage>
  const prompt = new ReadableStream<SDKUserMessage>({
    start(controller) {
      input = controller
    },
  })
  const session = query({ prompt, options })
  const aliases = options.toolAliases ?? {}
  let turn: Turn | undefined
  // The OpenCode turn the last `begin` opened, which its step reads
  let begun: Turn | undefined
  // An OpenCode turn whose prompt Claude has queued behind a turn of its own, open in `turn`
  let waiting: Turn | undefined
  // Claude Code stamps each prompt's turn with the prompt's uuid. An older one does not, and the first turn-opening
  // message after `begin` is the prompt's.
  let stamps = false
  // Insertion-ordered, the oldest dropped past MAX_WITHDRAWN
  const withdrawn = new Set<string>()
  let initialized = false
  let ended = false
  let failure: unknown
  let stopping: Promise<void> | undefined
  let persisted = false
  let background = false
  // Claude-started turns not yet streamed, in order. A step streams one and drops it.
  const claudeTurns = new Map<string, Turn>()
  const ready = session.initializationResult().then((init): ClaudeProbe.Result => {
    const error = ClaudeProbe.versionError(init.claude_code_version)
    if (error) throw error
    initialized = true
    return { version: init.claude_code_version!, account: init.account, models: init.models }
  })
  // A cancel during startup can stop the session before anything awaits ready.
  ready.catch(() => {})

  function finish(item: Turn | undefined) {
    if (!item) return
    item.finished = true
    item.drained.resolve()
  }

  function finishTurn() {
    finish(turn)
  }

  // Native mode: routes a message to the OpenCode turn whose prompt Claude has not yet stamped, or moves that turn aside
  // for a turn Claude starts on its own before it, or hands it the turn Claude folded its prompt into.
  function route(message: SDKMessage) {
    const pending = waiting ?? (turn?.prompt !== undefined && !turn.answered && !turn.finished ? turn : undefined)
    if (!pending || !stamps || !modelFrame(message)) return
    if (stamped(message, pending.prompt)) {
      pending.answered = true
      if (!waiting) return
      // Claude answers the queued prompt inside its own turn: that turn ends here with no result of its own.
      if (turn) {
        turn.handedOver = true
        finishTurn()
        turn.wake?.()
      }
      turn = waiting
      waiting = undefined
      return
    }
    if (waiting || message.type === "result") return
    // The first frame of a turn of Claude's own, ahead of the prompt Claude has queued
    waiting = turn
    turn = undefined
  }

  // Opens a turn Claude started with no OpenCode turn open. One for a withdrawn prompt is dropped and interrupted.
  function open(message: SDKMessage & { readonly uuid: string }) {
    const late = [...withdrawn].find((uuid) => stamped(message, uuid))
    if (late !== undefined) {
      withdrawn.delete(late)
      turn = { drained: Promise.withResolvers<void>(), messages: [], finished: false, discard: true }
      session.interrupt().catch(() => {})
      return
    }
    turn = { drained: Promise.withResolvers<void>(), messages: [], finished: false, claude: message.uuid }
    claudeTurns.set(message.uuid, turn)
    for (const [uuid, unread] of claudeTurns) {
      if (claudeTurns.size <= MAX_UNREAD_TURNS) break
      if (unread.finished && !unread.reading) evict(uuid)
    }
    observer.turn?.(message)
  }

  // The only reader of the SDK iterator, including while a turn is being cancelled.
  async function readAll() {
    try {
      for await (const message of session) {
        // With no turn open, only a top-level message starts one, Claude's own. Nothing else is kept between turns.
        // The turn is reported before its first message is observed. A prompt's turn opens at Claude Code's stamp of
        // the prompt, so a turn Claude starts on its own just before it stays Claude's.
        if (native) {
          if (!stamps && carriesStamp(message)) stamps = true
          route(message)
          if (!turn && opensTurn(message)) open(message)
        }
        // A withdrawn prompt's late turn is neither kept nor reported. Status messages that arrive meanwhile, such as a
        // background task's notification, are Claude's session's, not the turn's, so they are still observed. So is
        // the start of each of its model calls: like any other, it reads every notification queued before it.
        const discarding = !!turn?.discard
        if (native && (!discarding || message.type === "system" || modelCall(message))) observer.message?.(message)
        if (turn && !discarding) {
          turn.messages.push(message)
          turn.wake?.()
        }
        if (message.type === "system" && message.subtype === "background_tasks_changed") {
          // Each message replaces the whole set. Ambient tasks, such as watchers, are not activity.
          const busy = message.tasks.some((task) => !task.ambient)
          if (busy !== background) {
            background = busy
            observer.background?.(busy)
          }
        }
        if (message.type === "assistant" || message.type === "result") persisted = true
        if (message.type === "result") {
          finishTurn()
          if (native) {
            // The prompt queued behind Claude's own turn is next.
            turn = waiting
            waiting = undefined
          }
        }
      }
    } catch (error) {
      failure = error
    } finally {
      ended = true
      finishTurn()
      turn?.wake?.()
      finish(waiting)
      waiting?.wake?.()
    }
  }
  const pump = readAll()

  // With `only`, a turn from `current` or `turnOf`, interrupts that turn alone: a turn Claude opened after it ended
  // keeps running.
  async function interrupt(only?: TurnRef) {
    // A prompt still queued behind a turn of Claude's own is withdrawn; that turn is not the step's to interrupt.
    if (waiting && (only === undefined || only === waiting)) withdraw(waiting)
    const active = turn
    if (!active || active.finished || ended) return
    if (only !== undefined && active !== only) return
    await session.interrupt()
    // interrupt() resolves before the result and transcript flush, so wait for the drain before another turn starts.
    await active.drained.promise
  }

  async function shutdown() {
    try {
      if (initialized && !ended) {
        await session.interrupt()
        if (turn && !turn.finished) await turn.drained.promise
      }
      input.close()
      // An uninitialized process has no conversation to flush.
      if (!initialized) session.close()
      await pump
    } finally {
      session.close()
    }
  }

  function stop() {
    if (!stopping) stopping = shutdown()
    return stopping
  }

  function withdraw(item: Turn) {
    waiting = undefined
    item.withdrawn = true
    item.messages.length = 0
    finish(item)
    item.wake?.()
    if (item.prompt === undefined) return
    withdrawn.add(item.prompt)
    if (withdrawn.size > MAX_WITHDRAWN) withdrawn.delete(withdrawn.keys().next().value!)
  }

  // A turn of Claude's own, or one it opened for a withdrawn prompt, is running.
  const ownRunning = () => !!turn && !turn.finished && (turn.claude !== undefined || !!turn.discard)

  // False, sending nothing, while Claude runs a turn of its own: a prompt sent then would be read as that turn's reply.
  // Wait with `ownTurnEnded` and try again.
  function begin(content: SDKUserMessage["message"]["content"], uuid = crypto.randomUUID()) {
    if (ended || stopping) throw failure ?? new Error("Claude Code session has stopped")
    if (ownRunning()) return false
    if (turn && !turn.finished) throw new Error("Claude Code is still finishing the previous turn")
    turn = { drained: Promise.withResolvers<void>(), messages: [], finished: false, prompt: uuid, answered: false }
    begun = turn
    input.enqueue({ type: "user", uuid, message: { role: "user", content }, parent_tool_use_id: null })
    return true
  }

  function ownTurnEnded() {
    return ownRunning() ? turn!.drained.promise : Promise.resolve()
  }

  // Streams a turn Claude started on its own to its result, from its buffer and then as it arrives. Undefined when the
  // turn has no buffer (evicted unread, or never known to this process), or once Claude handed it over to a prompt.
  async function readTurn(uuid: string, emit: (message: SDKMessage) => void) {
    const active = claudeTurns.get(uuid)
    if (!active) return
    active.reading = true
    try {
      return await read(active, emit, [])
    } finally {
      claudeTurns.delete(uuid)
      active.messages.length = 0
    }
  }

  // Claude's turns that no step will stream, such as one whose notice OpenCode could not admit.
  function dropTurn(uuid: string) {
    const active = claudeTurns.get(uuid)
    claudeTurns.delete(uuid)
    if (active) active.messages.length = 0
  }

  function evict(uuid: string) {
    dropTurn(uuid)
    observer.evicted?.(uuid, id)
  }

  async function readStep(
    emit: (message: SDKMessage) => void,
    tools: readonly LanguageModelV3FunctionTool[],
  ): Promise<SDKResultMessage | "tools"> {
    const active = begun
    if (!active) throw new Error("No Claude turn to read")
    const outcome = await read(active, emit, tools)
    // Only a withdrawn prompt's turn, whose step was stopped, ends with nothing.
    if (outcome === undefined) throw new Error("The prompt was withdrawn before Claude Code answered it")
    return outcome
  }

  async function read(
    active: Turn,
    emit: (message: SDKMessage) => void,
    tools: readonly LanguageModelV3FunctionTool[],
  ): Promise<SDKResultMessage | "tools" | undefined> {
    let calledTools = false
    while (true) {
      const message = active.messages.shift()
      if (!message) {
        // Handed over or withdrawn: it ends with no result of its own.
        if (active.finished && (active.handedOver || active.withdrawn)) return
        if (ended || active.finished) throw failure ?? new Error("Claude Code stopped before finishing its reply")
        await new Promise<void>((resolve) => {
          active.wake = resolve
        })
        continue
      }
      if (message.type === "assistant" && message.parent_tool_use_id === null) {
        for (const part of message.message.content) {
          if (part.type !== "tool_use") continue
          // Claude Code resolves aliases for hooks and MCP, but the assistant message keeps the model's spelling.
          if (Object.hasOwn(aliases, part.name)) part.name = aliases[part.name]
          // Calls to tools we did not offer get Claude Code's own error, and the turn continues without OpenCode.
          if (ToolNames.original(part.name, tools)) calledTools = true
        }
      }
      emit(message)
      const replyEnded =
        message.type === "stream_event" && message.parent_tool_use_id === null && message.event.type === "message_stop"
      if (calledTools && replyEnded) return "tools"
      if (message.type === "result") return message
    }
  }

  return {
    id,
    ready,
    get ended() {
      return ended
    },
    get persisted() {
      return persisted
    },
    get background() {
      return background
    },
    get running() {
      return (!!turn && !turn.finished) || (!!waiting && !waiting.finished)
    },
    // Claude is running a turn of its own that no step has finished streaming. A finished one waiting for its step only
    // holds its messages, so it keeps the process from no retirement.
    get ownTurn() {
      for (const item of claudeTurns.values()) if (!item.finished) return true
      return false
    },
    hasTurn: (uuid: string) => claudeTurns.has(uuid),
    // The turn open now, and a Claude-started turn by its uuid, for `interrupt` to name.
    get current(): TurnRef | undefined {
      return begun && !begun.finished ? begun : turn
    },
    turnOf: (uuid: string): TurnRef | undefined => claudeTurns.get(uuid),
    begin,
    ownTurnEnded,
    readStep,
    readTurn,
    dropTurn,
    addUser(content: SDKUserMessage["message"]["content"], uuid: NonNullable<SDKUserMessage["uuid"]>) {
      input.enqueue({
        type: "user",
        uuid,
        priority: "next",
        message: { role: "user", content },
        parent_tool_use_id: null,
      })
    },
    interrupt,
    stop,
    setModel: (model: string) => session.setModel(model),
    contextWindow: () => ClaudeProbe.contextWindow(session),
    setEffort: (effort: Options["effort"]) => session.applyFlagSettings({ effortLevel: effort ?? null }),
  }
}
