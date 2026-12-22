import { describe, expect, test } from "bun:test"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { ClaudeSession } from "@opencode/core/plugin/provider/claude-agent/claude/session"
import { FakeClaude } from "../lib/fake-claude"
import { FakeIO } from "../lib/fake-io"

describe("Claude session", () => {
  test.each([0, 1])("exit code %i before a result reports failure and allows cleanup", async (code) => {
    const turn = FakeClaude.expectTurn({ hold: new Promise(() => {}) })
    const claude = FakeClaude.make([FakeClaude.expectStartup(), turn])
    const session = await ClaudeSession.start({
      ...ClaudeQueryOptions.base({ executable: FakeIO.EXECUTABLE, io: FakeIO.make({ claude }) }),
      sessionId: crypto.randomUUID(),
    })
    try {
      await session.ready
      session.begin([{ type: "text", text: "Reply with a marker." }])
      await claude.started(turn)
      await claude.runs[0]!.exit(code)
      const message = code === 0 ? "Claude Code stopped before finishing its reply" : "code 1"
      await expect(session.readStep(() => {}, [])).rejects.toThrow(message)
      await session.interrupt()
      expect(claude.runs[0]!.received.some((message) => message.request?.subtype === "interrupt")).toBe(false)
    } finally {
      await session.stop()
    }
    await claude.runs[0]!.closed
    expect(() => claude.check()).toThrow("1 script steps did not finish")
  })

  test("interrupting a step's turn leaves a turn Claude opened after its result running", async () => {
    const claude = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn()], { stops: true })
    const opened = Promise.withResolvers<void>()
    const session = await ClaudeSession.start(
      {
        ...ClaudeQueryOptions.base({ executable: FakeIO.EXECUTABLE, io: FakeIO.make({ claude }) }),
        sessionId: crypto.randomUUID(),
      },
      { turn: () => opened.resolve() },
      true,
    )
    try {
      await session.ready
      session.begin([{ type: "text", text: "Reply with a marker." }])
      const mine = session.current
      const result = await session.readStep(() => {}, [])
      if (result === "tools") throw new Error("The turn ended at a tool call")
      // Claude starts a turn of its own before the step's finalizer runs.
      const run = claude.runs[0]!
      const sessionID = result.session_id
      await run.send({
        type: "stream_event",
        uuid: crypto.randomUUID(),
        session_id: sessionID,
        parent_tool_use_id: null,
        event: { type: "message_start", message: {} },
      })
      await opened.promise
      expect(session.running).toBe(true)
      await session.interrupt(mine)
      expect(run.received.some((message) => message.request?.subtype === "interrupt")).toBe(false)
      expect(session.running).toBe(true)
      await run.send({ ...result, uuid: crypto.randomUUID() })
    } finally {
      await session.stop()
    }
  })

  test("a task notification that arrives while a withdrawn prompt's late turn is discarded is still observed", async () => {
    const RECORDING = "native-compact"
    const notification = FakeClaude.expectTurn({ recording: RECORDING, index: 3 }).replies.find(
      (message) => message.subtype === "task_notification",
    )
    const claude = FakeClaude.make(
      [
        FakeClaude.expectStartup({ recording: RECORDING }),
        FakeClaude.expectTurn({ recording: RECORDING }),
        // The withdrawn prompt reaches Claude, which answers it only below.
        FakeClaude.expectTurn({ recording: RECORDING, hold: new Promise(() => {}) }),
      ],
      { stops: true },
    )
    const observed: any[] = []
    const session = await ClaudeSession.start(
      {
        ...ClaudeQueryOptions.base({ executable: FakeIO.EXECUTABLE, io: FakeIO.make({ claude }) }),
        sessionId: crypto.randomUUID(),
      },
      { message: (message) => observed.push(message) },
      true,
    )
    try {
      await session.ready
      session.begin([{ type: "text", text: "Reply with a marker." }])
      const result = await session.readStep(() => {}, [])
      if (result === "tools") throw new Error("The turn ended at a tool call")
      const run = claude.runs[0]!
      const frame = (stamp?: string): any => ({
        type: "stream_event",
        uuid: crypto.randomUUID(),
        session_id: result.session_id,
        parent_tool_use_id: null,
        event: { type: "message_start", message: {} },
        ...(stamp ? { user_message_uuid: stamp } : {}),
      })
      const prompt = crypto.randomUUID()
      expect(session.begin([{ type: "text", text: "Withdrawn" }], prompt)).toBe(true)
      const asked = session.current
      // Claude starts a turn of its own ahead of the prompt, and the prompt's step is stopped meanwhile.
      await run.send(frame())
      await session.interrupt(asked)
      await run.send({ ...result, uuid: crypto.randomUUID() })
      // Claude opens the withdrawn prompt's turn late, and a background task finishes while it is discarded.
      await run.send(frame(prompt))
      await run.send({ ...notification, uuid: crypto.randomUUID() })
      const reply = { type: "assistant", uuid: crypto.randomUUID(), parent_tool_use_id: null, user_message_uuid: prompt }
      await run.send({ ...reply, session_id: result.session_id, message: { role: "assistant", content: [] } })
      await Bun.sleep(50)
      expect(observed.filter((message) => message.subtype === "task_notification")).toHaveLength(1)
      // The late turn's model call is observed, as it reads the notifications queued before it; its output is not.
      const late = observed.filter((message) => message.user_message_uuid === prompt)
      expect(late.map((message) => message.event?.type)).toEqual(["message_start"])
      // The interrupted late turn ends.
      await run.send({ ...result, uuid: crypto.randomUUID() })
    } finally {
      await session.stop()
    }
  })

  test("a finished turn of Claude's own past the unread buffer is evicted and reported, and a dropped one is not", async () => {
    const claude = FakeClaude.make([FakeClaude.expectStartup(), FakeClaude.expectTurn()], { stops: true })
    const evicted: Array<[string, string]> = []
    const session = await ClaudeSession.start(
      {
        ...ClaudeQueryOptions.base({ executable: FakeIO.EXECUTABLE, io: FakeIO.make({ claude }) }),
        sessionId: crypto.randomUUID(),
      },
      { evicted: (uuid, claudeSessionID) => evicted.push([uuid, claudeSessionID]) },
      true,
    )
    try {
      await session.ready
      session.begin([{ type: "text", text: "Reply with a marker." }])
      const result = await session.readStep(() => {}, [])
      if (result === "tools") throw new Error("The turn ended at a tool call")
      const run = claude.runs[0]!
      // A finished turn of Claude's own: its first message, then its result
      const own = async () => {
        const uuid = crypto.randomUUID()
        await run.send({
          type: "stream_event",
          uuid,
          session_id: result.session_id,
          parent_tool_use_id: null,
          event: { type: "message_start", message: {} },
        })
        await run.send({ ...result, uuid: crypto.randomUUID() })
        return uuid
      }
      const dropped = await own()
      await Bun.sleep(20)
      session.dropTurn(dropped)
      const turns: string[] = []
      for (let index = 0; index < 9; index++) turns.push(await own())
      await Bun.sleep(50)
      const [oldest, ...newest] = turns
      expect(session.hasTurn(oldest!)).toBe(false)
      expect(evicted).toEqual([[oldest!, session.id]])
      expect(await session.readTurn(oldest!, () => {})).toBeUndefined()
      for (const uuid of newest) expect(session.hasTurn(uuid)).toBe(true)
    } finally {
      await session.stop()
    }
  })
})
