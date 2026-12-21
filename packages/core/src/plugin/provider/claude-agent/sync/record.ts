export * as SessionRecord from "./record.js"

import { Effect, Option, Schema } from "effect"

const Checkpoint = Schema.Struct({ hash: Schema.String, claudeMessageID: Schema.optional(Schema.String) })
export type Checkpoint = typeof Checkpoint.Type
const Record = Schema.Struct({
  claudeSessionID: Schema.String,
  history: Schema.optional(Schema.Array(Checkpoint)),
  // After cancellation, Claude owns the partial reply; history ends at the input it received.
  interrupted: Schema.optional(Schema.Boolean),
  // Index in `history` of the checkpoint group each Claude compaction starts. A prompt OpenCode builds after a
  // compaction starts there, so it lines up with that segment of the history, not with the history from index 0.
  compactions: Schema.optional(Schema.Array(Schema.Number)),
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

// Each Claude config folder has its own transcripts, so a chat keeps one record per folder.
function key(sessionID: string, configDir?: string) {
  return configDir ? `sessions/${sessionID}:${configDir}` : `sessions/${sessionID}`
}
