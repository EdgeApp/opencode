import { describe, expect } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Effect, Fiber, Logger } from "effect"
import { TestClock } from "effect/testing"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { ClaudeSessions } from "@opencode/core/plugin/provider/claude-agent/claude/sessions"
import { ClaudeAgentLanguageModel } from "@opencode/core/plugin/provider/claude-agent/language-model/claude-agent-language-model"
import { RequestKind } from "@opencode/core/plugin/provider/claude-agent/language-model/request-kind"
import { ClaudeSystemPrompt } from "@opencode/core/plugin/provider/claude-agent/language-model/system-prompt"
import { it } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { Recorder } from "../lib/recorder"
import { TestSessions } from "../lib/sessions"
import { TestTools } from "../lib/tools"

const first = TestSessions.prompt("Remember the marker COPPER-OTTER. Reply only with that marker.")
const NATIVE = { harness: "native" }
const DAY = ClaudeQueryOptions.DAY_MS

// Real time for the SDK to read what the fake wrote and for forked registry work to run.
const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)))

const isClosed = (run: FakeClaude.Run) => {
  const state = { closed: false }
  void run.closed.then(() => {
    state.closed = true
  })
  return state
}

const backgroundTasks = (tasks: ReadonlyArray<{ readonly id: string; readonly ambient?: boolean }>) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: tasks.map((task) => ({
    task_id: task.id,
    task_type: "local_bash",
    description: "sleep 900",
    ambient: task.ambient,
  })),
  uuid: crypto.randomUUID(),
  session_id: "background",
})

const logs = () => {
  const lines: Array<{ readonly level: string; readonly message: unknown }> = []
  return {
    lines,
    layer: Logger.layer([Logger.make(({ logLevel, message }) => lines.push({ level: logLevel, message }))]),
  }
}

// A turn that calls an OpenCode tool and stops, so the process is left waiting for the result.
const toolTurn = () => {
  const id = crypto.randomUUID()
  return {
    ...FakeClaude.expectTurn(),
    replies: [
      {
        type: "assistant",
        uuid: crypto.randomUUID(),
        session_id: "tool-turn",
        parent_tool_use_id: null,
        message: {
          id: "msg_tool",
          type: "message",
          role: "assistant",
          model: "haiku",
          content: [{ type: "tool_use", id: `toolu_${id}`, name: "mcp__opencode__lookup", input: { key: "a" } }],
          stop_reason: "tool_use",
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      {
        type: "stream_event",
        uuid: crypto.randomUUID(),
        session_id: "tool-turn",
        parent_tool_use_id: null,
        event: { type: "message_stop" },
      },
    ],
  }
}

const finishTurn = (run: FakeClaude.Run) =>
  Effect.promise(() => run.send({ ...Recorder.result("text"), uuid: crypto.randomUUID() }))

describe("Claude native harness", () => {
  it.effect("chat turns run Claude Code with its own prompt, tools and settings, and log the session", () => {
    const log = logs()
    return Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      const settings = {
        "claude-agent": {
          [ClaudeSystemPrompt.AGENT_OPTION]: "AGENT-ROLE",
          [ClaudeSystemPrompt.INSTRUCTIONS_OPTION]: "OPENCODE-INSTRUCTIONS",
        },
      }
      const result = yield* Effect.promise(() =>
        test.model.doStream({
          prompt: first,
          providerOptions: settings,
          headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
        }),
      )
      expect(TestSessions.text(yield* Effect.promise(() => TestSessions.collect(result.stream)))).toBe("COPPER-OTTER")
      const run = claude.runs[0]!
      expect(run.args).toContain("--tools=default")
      expect(run.args).toContain("--setting-sources=user,project,local")
      expect(run.args).toContain("--permission-mode=bypassPermissions")
      expect(run.args).toContain("--allow-dangerously-skip-permissions")
      expect(run.args).not.toContain("--strict-mcp-config")
      expect(run.args).not.toContain("--no-session-persistence")
      expect(run.args.some((arg) => arg.startsWith("--allowedTools") || arg.startsWith("--mcp-config"))).toBe(false)
      const init = run.received.find((message) => message.request?.subtype === "initialize").request
      // Claude Code's own system prompt, with nothing of OpenCode's appended.
      expect(init.systemPrompt).toBeUndefined()
      expect(init.appendSystemPrompt).toBeUndefined()
      expect(init.sdkMcpServers).toBeUndefined()
      // Only the PostCompact callback, which records Claude's compactions in OpenCode
      expect(Object.keys(init.hooks)).toEqual(["PostCompact"])
      expect(JSON.stringify(run.received)).not.toContain("OPENCODE-INSTRUCTIONS")
      expect(run.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBeUndefined()
      expect(run.env.CLAUDE_CODE_ENTRYPOINT).toBe("opencode")
      const id = run.args.find((arg) => arg.startsWith("--session-id="))!.split("=")[1]
      expect(log.lines).toContainEqual({
        level: "Info",
        message: [
          "claude-agent native session",
          { sessionID: "session-a", claudeSessionID: id, settingSources: "user,project,local" },
        ],
      })
      yield* test.registry.close()
      claude.check()
    }).pipe(Effect.provide(log.layer))
  })

  it.effect("OpenCode's prompt, agent and tools keep the process; the harness and permission mode replace it", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectTurn({ index: 1 }),
        FakeClaude.expectInterrupt(),
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn({ recording: "text-resume" }),
        FakeClaude.expectInterrupt(),
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn({ recording: "text-resume" }),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      const send = (
        model: ClaudeAgentLanguageModel.Model,
        prompt: LanguageModelV3Prompt,
        options: Partial<LanguageModelV3CallOptions> = {},
      ) =>
        Effect.promise(async () => {
          const result = await model.doStream({
            prompt,
            headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: "primary" },
            ...options,
          })
          return TestSessions.text(await TestSessions.collect(result.stream))
        })
      expect(yield* send(test.model, first)).toBe("COPPER-OTTER")
      const id = claude.runs[0]!.args.find((arg) => arg.startsWith("--session-id="))!.split("=")[1]

      // A new OpenCode system prompt, agent role and tool list reach neither Claude nor the process key.
      const prompt = TestSessions.followup()
      prompt[0] = { role: "system", content: "A changed OpenCode built-in agent prompt" }
      expect(
        yield* send(test.model, prompt, {
          tools: TestTools.tools,
          providerOptions: { "claude-agent": { [ClaudeSystemPrompt.AGENT_OPTION]: "You review code." } },
        }),
      ).toBe("COPPER-OTTER")
      expect(claude.runs).toHaveLength(1)

      const next = (text: string) => {
        prompt.push(
          { role: "assistant", content: [{ type: "text", text: "COPPER-OTTER" }] },
          { role: "user", content: [{ type: "text", text }] },
        )
        return prompt
      }
      const plan = yield* TestSessions.model(test.sessions, { ...NATIVE, permissionMode: "plan" })
      expect(yield* send(plan, next("Once more?"))).toBe("COPPER-OTTER")
      expect(claude.runs).toHaveLength(2)
      expect(claude.runs[1]!.args).toContain("--permission-mode=plan")
      expect(claude.runs[1]!.args).not.toContain("--allow-dangerously-skip-permissions")
      expect(claude.runs[1]!.args).toContain(`--resume=${id}`)

      // Back on OpenCode's own harness, the chat gets a process with OpenCode's isolation settings.
      const opencode = yield* TestSessions.model(test.sessions)
      expect(yield* send(opencode, next("And again?"))).toBe("COPPER-OTTER")
      expect(claude.runs).toHaveLength(3)
      expect(claude.runs[2]!.args).toContain("--strict-mcp-config")
      expect(claude.runs[2]!.args).toContain("--permission-mode=dontAsk")
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("only chat turns are native: titles and branches keep OpenCode's harness", () =>
    Effect.gen(function* () {
      const requests: ClaudeSessions.Request[] = []
      const model = new ClaudeAgentLanguageModel.Model(
        "haiku",
        {
          run: async (request) => {
            requests.push(request)
          },
        },
        {},
        { permissionMode: "bypassPermissions", idleDays: 7, maxProcesses: 8 },
      )
      for (const kind of ["primary", "title", "generate"] as const) {
        const result = yield* Effect.promise(() =>
          model.doStream({
            prompt: first,
            headers: { [RequestKind.SESSION_HEADER]: "session-a", [RequestKind.HEADER]: kind },
          }),
        )
        yield* Effect.promise(() => TestSessions.collect(result.stream))
      }
      expect(requests.map((request) => request.native)).toEqual([
        { permissionMode: "bypassPermissions", idleDays: 7, maxProcesses: 8 },
        undefined,
        undefined,
      ])
      // The title keeps its own task prompt; the branch keeps the chat's Claude Code preset with OpenCode's additions.
      expect(requests[1]!.system).toBe("You are a concise test assistant.")
      expect(requests[1]!.sessionID).toBeUndefined()
      expect(requests[2]!.system).toEqual(ClaudeSystemPrompt.make())
      expect(requests[2]!.sourceID).toBe("session-a")
    }),
  )

  it.effect("a native title runs in a throwaway isolated process that saves no transcript", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn({ recording: "utility" }),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      yield* TestSessions.reply(test.model, TestSessions.followup(), "session-a", "title")
      const title = claude.runs[0]!
      expect(title.args).toContain("--no-session-persistence")
      expect(title.args).toContain("--strict-mcp-config")
      expect(title.args).toContain("--setting-sources=")
      expect(title.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1")
      yield* Effect.promise(() => title.closed)
      expect(test.storage.data.size).toBe(0)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("an unknown setting fails each request with the reason", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([])
      const test = yield* TestSessions.start(claude)
      const model = new ClaudeAgentLanguageModel.Model("haiku", test.model.dependencies)
      expect(model.native).toBeUndefined()
      for (const [settings, reason] of [
        [{ harness: "claude" }, 'harness must be "opencode" or "native"'],
        [{ harness: "native", permissionMode: "dontAsk" }, "permissionMode must be bypassPermissions"],
        [{ harness: "native", idleDays: 0 }, "idleDays must be a number of days above 0"],
        [{ harness: "native", idleDays: "7" }, "idleDays must be a number of days above 0"],
        [{ harness: "native", maxProcesses: 1.5 }, "maxProcesses must be a whole number"],
        [{ harness: "native", maxProcesses: 0 }, "maxProcesses must be a whole number"],
      ] as const) {
        const parsed = ClaudeQueryOptions.native(settings)
        expect(parsed._tag).toBe("Failure")
        if (parsed._tag === "Failure") expect(parsed.failure.message).toContain(reason)
      }
      expect(ClaudeQueryOptions.native({})).toMatchObject({ _tag: "Success", success: undefined })
      expect(ClaudeQueryOptions.native({ harness: "opencode", permissionMode: "nonsense" })).toMatchObject({
        _tag: "Success",
        success: undefined,
      })
      expect(ClaudeQueryOptions.native({ harness: "native" })).toMatchObject({
        _tag: "Success",
        success: { permissionMode: "bypassPermissions", idleDays: 7, maxProcesses: 8 },
      })
      claude.check()
    }),
  )
})

describe("Claude native processes", () => {
  it.effect("a native process stays for idleDays after its turn, and a finished subagent's still stops at once", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      yield* TestSessions.reply(test.model, first)
      const week = isClosed(claude.runs[0]!)
      yield* TestClock.adjust(ClaudeSessions.IDLE_MS)
      yield* settle
      expect(week.closed).toBe(false)
      yield* TestClock.adjust(7 * DAY - ClaudeSessions.IDLE_MS)
      yield* Effect.promise(() => claude.runs[0]!.closed)

      const daily = yield* TestSessions.model(test.sessions, { ...NATIVE, idleDays: 1 })
      yield* TestSessions.reply(daily, first, "session-b")
      const day = isClosed(claude.runs[1]!)
      yield* TestClock.adjust(DAY - 1)
      yield* settle
      expect(day.closed).toBe(false)
      yield* TestClock.adjust(1)
      yield* Effect.promise(() => claude.runs[1]!.closed)

      yield* TestSessions.reply(test.model, first, "session-c")
      yield* test.sessions.retire("session-c")
      yield* Effect.promise(() => claude.runs[2]!.closed)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("background work keeps a native process past an early retirement, and the idle time restarts when it ends", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      yield* TestSessions.reply(test.model, first)
      const run = claude.runs[0]!
      const state = isClosed(run)
      yield* Effect.promise(() => run.send(backgroundTasks([{ id: "watch", ambient: true }, { id: "sleep" }])))
      yield* settle
      // Retired early, as a finished subagent is, the process keeps running its background work.
      yield* test.sessions.retire("session-a")
      yield* settle
      expect(state.closed).toBe(false)

      // Only an ambient watcher is left, which is not activity: the whole idle time starts again.
      yield* Effect.promise(() => run.send(backgroundTasks([{ id: "watch", ambient: true }])))
      yield* settle
      yield* TestClock.adjust(7 * DAY - 1)
      yield* settle
      expect(state.closed).toBe(false)
      yield* TestClock.adjust(1)
      yield* Effect.promise(() => run.closed)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a full idle period stops a native process whatever background work it still runs", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      yield* TestSessions.reply(test.model, first)
      const run = claude.runs[0]!
      const state = isClosed(run)
      // A shell that never exits, such as a dev server
      yield* Effect.promise(() => run.send(backgroundTasks([{ id: "server" }])))
      yield* settle
      yield* TestClock.adjust(7 * DAY - 1)
      yield* settle
      expect(state.closed).toBe(false)
      yield* TestClock.adjust(1)
      yield* Effect.promise(() => run.closed)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a retired process whose background shell never exits still stops after a full idle period", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
      ])
      const test = yield* TestSessions.start(claude, TestSessions.storage(), NATIVE)
      yield* TestSessions.reply(test.model, first)
      const run = claude.runs[0]!
      const state = isClosed(run)
      // A dev server: its shell never ends, so no background change ever arms the timer again.
      yield* Effect.promise(() => run.send(backgroundTasks([{ id: "server" }])))
      yield* settle
      // A finished subagent chat is retired early, which replaces the full timer.
      yield* test.sessions.retire("session-a")
      yield* settle
      expect(state.closed).toBe(false)
      yield* TestClock.adjust(7 * DAY - 1)
      yield* settle
      expect(state.closed).toBe(false)
      yield* TestClock.adjust(1)
      yield* Effect.promise(() => run.closed)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("over maxProcesses, the least recently used idle process stops and its chat resumes later", () =>
    Effect.gen(function* () {
      const claude = FakeClaude.make(
        [
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn({ recording: "text-resume" }),
        ],
        { stops: true },
      )
      const test = yield* TestSessions.start(claude, TestSessions.storage(), { ...NATIVE, maxProcesses: 2 })
      for (const id of ["session-a", "session-b"]) yield* TestSessions.reply(test.model, first, id)
      const [a, b] = claude.runs.map(isClosed)
      const id = claude.runs[0]!.args.find((arg) => arg.startsWith("--session-id="))!.split("=")[1]
      yield* TestSessions.reply(test.model, first, "session-c")
      yield* Effect.promise(() => claude.runs[0]!.closed)
      expect(b!.closed).toBe(false)
      expect(a!.closed).toBe(true)

      // The retired chat resumes its Claude session, and now session-b is the least recently used.
      expect(TestSessions.text(yield* TestSessions.reply(test.model, TestSessions.followup(), "session-a"))).toBe(
        "COPPER-OTTER",
      )
      expect(claude.runs[3]!.args).toContain(`--resume=${id}`)
      yield* Effect.promise(() => claude.runs[1]!.closed)
      expect(claude.runs[2]!.args.some((arg) => arg.startsWith("--resume="))).toBe(false)
      yield* test.registry.close()
      claude.check()
    }),
  )

  it.effect("a running turn, a waiting turn and background work are never stopped for the cap", () => {
    const log = logs()
    return Effect.gen(function* () {
      const release = Promise.withResolvers<void>()
      const held = FakeClaude.expectTurn({ hold: release.promise })
      const claude = FakeClaude.make(
        [
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
          FakeClaude.expectStartup(),
          toolTurn(),
          FakeClaude.expectStartup(),
          held,
          FakeClaude.expectStartup(),
          FakeClaude.expectTurn(),
        ],
        { stops: true },
      )
      const test = yield* TestSessions.start(claude, TestSessions.storage(), { ...NATIVE, maxProcesses: 3 })
      yield* TestSessions.reply(test.model, first, "session-a")
      yield* Effect.promise(() => claude.runs[0]!.send(backgroundTasks([{ id: "sleep" }])))
      yield* settle
      const waiting = yield* Effect.promise(() =>
        test.model.doStream({
          prompt: TestTools.prompt(),
          tools: TestTools.tools,
          headers: { [RequestKind.SESSION_HEADER]: "session-b", [RequestKind.HEADER]: "primary" },
        }),
      )
      yield* Effect.promise(() => TestSessions.collect(waiting.stream))
      const active = yield* TestSessions.reply(test.model, first, "session-c").pipe(
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* Effect.promise(() => claude.started(held))
      yield* TestSessions.reply(test.model, first, "session-d")

      yield* settle
      const states = claude.runs.map(isClosed)
      yield* settle
      expect(claude.runs).toHaveLength(4)
      expect(states.map((state) => state.closed)).toEqual([false, false, false, false])
      expect(log.lines).toContainEqual({
        level: "Warn",
        message: ["claude-agent native process cap reached, every live process is busy", { maxProcesses: 3, live: 3 }],
      })
      release.resolve()
      yield* Fiber.join(active)
      yield* finishTurn(claude.runs[1]!)
      yield* settle
      yield* test.registry.close()
      claude.check()
    }).pipe(Effect.provide(log.layer))
  })
})
