export * as CallLink from "./call-link.js"

import { and, desc, eq, inArray } from "drizzle-orm"
import { Effect, Option, Schedule } from "effect"
import type { Database } from "../../../../database/database.js"
import type { SessionSchema } from "../../../../session/schema.js"
import { SessionMessageTable, SessionPartTable } from "../../../../session/sql.js"

type DatabaseService = Database.Interface["db"]

// The OpenCode assistant message and tool call that hold one of Claude's calls, as OpenCode's own tools link theirs.
export interface Link {
  readonly messageID: string
  readonly id: string
}

// Claude's newest tool call sits in the newest assistant message; the one before covers a step boundary.
const MESSAGES = 2
// The tool part is written when OpenCode's stream reaches the same call, a few milliseconds after Claude asks.
const RETRY = "25 millis"
const BOUND = "1 second"

/**
 * The message holding Claude's call `callID` in the session, read from its two newest assistant messages only, so the
 * cost does not grow with the session. Their part rows are read by `(session_id, message_id)`, and a message written
 * whole (with `experimental.part_rows` off) is read from its inline content.
 */
export const find = Effect.fn("CallLink.find")(function* (db: DatabaseService, sessionID: string, callID: string) {
  const session = sessionID as SessionSchema.ID
  const link = (messageID: string): Link => ({ messageID, id: callID })
  const messages = yield* db
    .select({ id: SessionMessageTable.id, data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, session), eq(SessionMessageTable.type, "assistant")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(MESSAGES)
    .all()
  if (messages.length === 0) return undefined
  const part = yield* db
    .select({ messageID: SessionPartTable.message_id })
    .from(SessionPartTable)
    .where(
      and(
        eq(SessionPartTable.session_id, session),
        inArray(
          SessionPartTable.message_id,
          messages.map((message) => message.id),
        ),
        eq(SessionPartTable.call_id, callID),
        eq(SessionPartTable.type, "tool"),
      ),
    )
    .limit(1)
    .get()
  if (part) return link(part.messageID)
  const inline = messages.find((message) => {
    const content = "content" in message.data ? message.data.content : undefined
    return Array.isArray(content) && content.some((item) => item.type === "tool" && item.id === callID)
  })
  return inline ? link(inline.id) : undefined
})

/**
 * `find`, retried until OpenCode has written the call's part, for at most `BOUND`. It never fails: a database error is
 * logged and reads as not found, so the question or approval still asks, without its link.
 */
export const locate = (db: DatabaseService, sessionID: string, callID: string): Effect.Effect<Link | undefined> =>
  find(db, sessionID, callID).pipe(
    Effect.repeat({ schedule: Schedule.spaced(RETRY), until: (link) => link !== undefined }),
    Effect.timeoutOption(BOUND),
    Effect.map(Option.getOrUndefined),
    Effect.catchCause((cause) =>
      Effect.logWarning("could not link a native Claude call to its message", { sessionID, callID, cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  )
