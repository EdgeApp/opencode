export * as SessionRecord from "./record.js"

import { Effect, Option, Schema } from "effect"

const Checkpoint = Schema.Struct({ hash: Schema.String, claudeMessageID: Schema.optional(Schema.String) })
export type Checkpoint = typeof Checkpoint.Type
const Record = Schema.Struct({
  claudeSessionID: Schema.String,
  history: Schema.optional(Schema.Array(Checkpoint)),
  // After cancellation, Claude owns the partial reply; history ends at the input it received.
  interrupted: Schema.optional(Schema.Boolean),
  // The interrupted step streamed turns of Claude's own and was stopped before it sent the input steered in with them.
  // The history holds the whole prompt the step was given, and these are the `Fingerprint.message` hashes of the
  // messages of it Claude never received, in prompt order: they are still Claude's to receive, and the reply OpenCode
  // kept after them is the turns Claude wrote, already in its transcript.
  unsentMessages: Schema.optional(Schema.Array(Schema.String)),
  // The former mark of such a step, saved before `unsentMessages`. Its history ends at the notices and says nothing of
  // where the unsent input was, so a prompt after it is a changed history.
  unsent: Schema.optional(Schema.Boolean),
  // Index in `history` of the checkpoint group each Claude compaction starts. A prompt OpenCode builds after a
  // compaction starts there, so it lines up with that segment of the history, not with the history from index 0.
  compactions: Schema.optional(Schema.Array(Schema.Number)),
  // The summary of a Claude compaction OpenCode has recorded and no prompt has started at yet
  compacted: Schema.optional(Schema.String),
})
export type Record = typeof Record.Type

export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Record) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: { readonly prefix: string }) => Effect.Effect<{
    readonly entries: readonly { readonly key: string }[]
  }>
}

export function make(storage: Storage) {
  return {
    get: Effect.fn("SessionRecord.get")(function* (sessionID: string, configDir?: string) {
      const saved = Schema.decodeUnknownOption(Record)(yield* storage.get(key(sessionID, configDir)))
      return Option.getOrUndefined(saved)
    }),
    set: (sessionID: string, record: Record, configDir?: string) => storage.set(key(sessionID, configDir), record),
    remove: Effect.fn("SessionRecord.remove")(function* (sessionID: string) {
      yield* storage.remove(key(sessionID))
      const folders = yield* storage.scan({ prefix: `${key(sessionID)}:` })
      for (const entry of folders.entries) yield* storage.remove(entry.key)
    }),
  }
}

// Where each segment of the history starts: index 0, then each compaction's checkpoint group.
export function segments(record?: Record) {
  return [0, ...(record?.compactions ?? [])]
}

// The segment a prompt built now lines up with: the one after the latest compaction.
export function current(record?: Record) {
  const start = record?.compactions?.at(-1)
  // A segment that starts at a checkpoint group is the user-group prefix, so the input after it does not fold into it.
  return { start: start ?? 0, history: record?.history?.slice(start ?? 0) ?? [], checkpoint: start !== undefined }
}

// Claude compactions a record keeps the history of, so each write of it stays bounded however long the chat lives
export const MAX_SEGMENTS = 8

// The record once a prompt starts at a compaction: its checkpoint group appended, starting a new segment. Past
// MAX_SEGMENTS the oldest segments go. The first one kept starts at a checkpoint group, so it stays listed as a
// compaction at 0, behind an empty segment 0. A fork before it starts a fresh Claude session from OpenCode's copy.
export function afterCompaction(record: Record, checkpoint: Checkpoint): Record {
  const history = [...(record.history ?? []), checkpoint]
  const compactions = [...(record.compactions ?? []), history.length - 1]
  const later = compactions.filter((start) => start > 0)
  const cut = later.length >= MAX_SEGMENTS ? later[later.length - MAX_SEGMENTS]! : 0
  return {
    claudeSessionID: record.claudeSessionID,
    history: history.slice(cut),
    compactions: cut > 0 ? later.filter((start) => start >= cut).map((start) => start - cut) : compactions,
  }
}

// Each Claude config folder has its own transcripts, so a chat keeps one record per folder.
function key(sessionID: string, configDir?: string) {
  return configDir ? `sessions/${sessionID}:${configDir}` : `sessions/${sessionID}`
}
