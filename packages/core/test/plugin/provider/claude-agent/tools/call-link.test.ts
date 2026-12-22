import { describe, expect } from "bun:test"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath } from "@opencode/core/schema"
import { Database } from "@opencode/core/database/database"
import { CallLink } from "@opencode/core/plugin/provider/claude-agent/tools/call-link"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { DateTime, Effect, Fiber, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { tempGlobalLayer } from "../../../../fixture/global"
import { recordedSql } from "../../../../fixture/recorded-sql"
import { testEffect } from "../../../../lib/effect"

// Every statement the database runs, so the test can ask SQLite how it plans `find`'s.
const recorded = recordedSql()
const it = testEffect(Database.layerFromClient.pipe(Layer.provideMerge(recorded.layer), Layer.provide(tempGlobalLayer)))

const projectID = Project.ID.make("call-link-project")
const sessionID = Session.ID.make("ses_call_link")
const otherID = Session.ID.make("ses_call_link_other")
const encodeMessage = Schema.encodeSync(SessionMessage.Info)
const encodePart = Schema.encodeSync(SessionMessage.AssistantContent)
const created = Date.UTC(2026, 0, 2, 10)

const tool = (id: string) =>
  SessionMessage.AssistantTool.make({
    type: "tool",
    id,
    name: "question",
    state: SessionMessage.ToolStateRunning.make({ status: "running", input: {}, metadata: {} }),
    time: { created: DateTime.makeUnsafe(created) },
  })

const text = (value: string) => SessionMessage.AssistantText.make({ type: "text", text: value })

// An assistant message row; with `content`, its parts live inline, as with `experimental.part_rows: false`.
function message(session: Session.ID, seq: number, id: string, content: SessionMessage.AssistantContent[] = []) {
  const encoded = encodeMessage(
    SessionMessage.Assistant.make({
      id: SessionMessage.ID.make(id),
      type: "assistant",
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("sonnet"), providerID: Provider.ID.make("claude-agent") },
      content,
      cost: Money.USD.make(0),
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: DateTime.makeUnsafe(created + seq) },
    }),
  )
  const { id: _, type, ...data } = encoded
  return {
    id: SessionMessage.ID.make(id),
    session_id: session,
    type,
    seq,
    time_created: created + seq,
    data,
  } satisfies typeof SessionMessageTable.$inferInsert
}

function userMessage(session: Session.ID, seq: number, id: string) {
  const encoded = encodeMessage(
    SessionMessage.User.make({
      id: SessionMessage.ID.make(id),
      type: "user",
      text: "hello",
      time: { created: DateTime.makeUnsafe(created + seq) },
    }),
  )
  const { id: _, type, ...data } = encoded
  return { id: SessionMessage.ID.make(id), session_id: session, type, seq, time_created: created + seq, data }
}

function part(session: Session.ID, messageID: string, ordinal: number, content: SessionMessage.AssistantContent) {
  return {
    message_id: SessionMessage.ID.make(messageID),
    session_id: session,
    ordinal,
    type: content.type,
    call_id: content.type === "tool" ? content.id : null,
    data: encodePart(content),
  } satisfies typeof SessionPartTable.$inferInsert
}

const seed = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: projectID, worktree: AbsolutePath.make("/call-link"), name: "call-link", sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values([
      { id: sessionID, project_id: projectID, slug: "a", directory: "/call-link", version: "test" },
      { id: otherID, project_id: projectID, slug: "b", directory: "/call-link", version: "test" },
    ])
    .run()
    .pipe(Effect.orDie)
  return db
})

const insertMessages = (db: Database.Interface["db"], rows: ReadonlyArray<typeof SessionMessageTable.$inferInsert>) =>
  db
    .insert(SessionMessageTable)
    .values([...rows])
    .run()
    .pipe(Effect.orDie)

const insertParts = (db: Database.Interface["db"], rows: ReadonlyArray<typeof SessionPartTable.$inferInsert>) =>
  db
    .insert(SessionPartTable)
    .values([...rows])
    .run()
    .pipe(Effect.orDie)

describe("CallLink", () => {
  it.effect("finds a tool part only in the session's two newest assistant messages", () =>
    Effect.gen(function* () {
      const db = yield* seed
      expect(yield* CallLink.find(db, sessionID, "toolu_none")).toBeUndefined()
      yield* insertMessages(db, [
        message(sessionID, 1, "msg_a1"),
        userMessage(sessionID, 2, "msg_u1"),
        message(sessionID, 3, "msg_a2"),
        message(sessionID, 4, "msg_a3"),
        message(otherID, 1, "msg_other"),
      ])
      yield* insertParts(db, [
        part(sessionID, "msg_a1", 0, tool("toolu_old")),
        part(sessionID, "msg_a2", 0, text("Which colour?")),
        part(sessionID, "msg_a2", 1, tool("toolu_step")),
        part(sessionID, "msg_a3", 0, tool("toolu_new")),
        // Another session's part with a call ID this session also asks about
        part(otherID, "msg_other", 0, tool("toolu_shared")),
      ])
      expect(yield* CallLink.find(db, sessionID, "toolu_new")).toEqual({ messageID: "msg_a3", id: "toolu_new" })
      // The message before the newest covers a step boundary.
      expect(yield* CallLink.find(db, sessionID, "toolu_step")).toEqual({ messageID: "msg_a2", id: "toolu_step" })
      // An older assistant message is out of reach.
      expect(yield* CallLink.find(db, sessionID, "toolu_old")).toBeUndefined()
      expect(yield* CallLink.find(db, sessionID, "toolu_shared")).toBeUndefined()
      expect(yield* CallLink.find(db, otherID, "toolu_shared")).toEqual({ messageID: "msg_other", id: "toolu_shared" })
    }),
  )

  it.effect("matches only tool parts, never text with the same call ID", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* insertMessages(db, [message(sessionID, 1, "msg_a1")])
      // A part row whose call_id names the call but which is not a tool part
      yield* insertParts(db, [{ ...part(sessionID, "msg_a1", 0, text("hi")), call_id: "toolu_text" }])
      expect(yield* CallLink.find(db, sessionID, "toolu_text")).toBeUndefined()
    }),
  )

  it.effect("finds a call held inline in the message, as with experimental.part_rows off", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* insertMessages(db, [
        message(sessionID, 1, "msg_inline_old", [tool("toolu_older")]),
        message(sessionID, 2, "msg_inline", [text("Why I ask"), tool("toolu_inline")]),
      ])
      expect(yield* CallLink.find(db, sessionID, "toolu_inline")).toEqual({
        messageID: "msg_inline",
        id: "toolu_inline",
      })
      expect(yield* CallLink.find(db, sessionID, "toolu_older")).toEqual({
        messageID: "msg_inline_old",
        id: "toolu_older",
      })
      expect(yield* CallLink.find(db, sessionID, "toolu_missing")).toBeUndefined()
    }),
  )

  it.effect("plans both reads on their indexes, and still matches in a session of 10,000 parts", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const client = yield* SqlClient.SqlClient
      const messages = Array.from({ length: 100 }, (_, index) => message(sessionID, index + 1, `msg_${index}`))
      yield* insertMessages(db, messages)
      const parts = messages.flatMap((row, index) =>
        Array.from({ length: 100 }, (_, ordinal) =>
          part(sessionID, row.id, ordinal, tool(`toolu_${index}_${ordinal}`)),
        ),
      )
      for (let start = 0; start < parts.length; start += 500) yield* insertParts(db, parts.slice(start, start + 500))
      recorded.statements.length = 0
      expect(yield* CallLink.find(db, sessionID, "toolu_99_42")).toEqual({ messageID: "msg_99", id: "toolu_99_42" })
      const plans = yield* Effect.forEach(
        recorded.statements.filter((statement) => /^\s*select\b/iu.test(statement.query)),
        (statement) =>
          client
            .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement.query}`, statement.params)
            .pipe(Effect.map((rows) => rows.map((row) => row.detail))),
      )
      expect(plans).toHaveLength(2)
      expect(plans[0]!.join("\n")).toContain(
        "session_message USING INDEX session_message_session_type_seq_idx (session_id=? AND type=?)",
      )
      expect(plans[1]!.join("\n")).toContain(
        "session_part USING INDEX session_part_session_message_idx (session_id=? AND message_id=?)",
      )
    }),
  )

  it.effect("locate waits for a part written after the ask, and gives up after its bound", () =>
    Effect.gen(function* () {
      const db = yield* seed
      yield* insertMessages(db, [message(sessionID, 1, "msg_late")])
      const late = yield* CallLink.locate(db, sessionID, "toolu_late").pipe(Effect.forkChild)
      yield* TestClock.adjust("100 millis")
      yield* insertParts(db, [part(sessionID, "msg_late", 0, tool("toolu_late"))])
      yield* TestClock.adjust("25 millis")
      expect(yield* Fiber.join(late)).toEqual({ messageID: "msg_late", id: "toolu_late" })

      const never = yield* CallLink.locate(db, sessionID, "toolu_never").pipe(Effect.forkChild)
      yield* TestClock.adjust("999 millis")
      expect(never.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect(yield* Fiber.join(never)).toBeUndefined()
    }),
  )

  it.effect("locate reads a database failure as not found", () =>
    Effect.gen(function* () {
      const db = yield* seed
      const client = yield* SqlClient.SqlClient
      yield* client.unsafe("drop table session_part")
      yield* insertMessages(db, [message(sessionID, 1, "msg_broken")])
      expect(yield* CallLink.locate(db, sessionID, "toolu_broken")).toBeUndefined()
    }),
  )
})
