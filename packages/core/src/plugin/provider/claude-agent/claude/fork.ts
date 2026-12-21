export * as ClaudeFork from "./fork.js"

import { readdir, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ClaudeSDK } from "./sdk.js"

export interface Result {
  readonly sessionID: string
  readonly messages: ReadonlyMap<string, string>
}

interface Entry {
  readonly type?: string
  readonly uuid?: string
  readonly message?: unknown
  readonly forkedFrom?: { readonly messageUuid?: string }
}

// The SDK gives forked messages fresh UUIDs. Verify the copied prefix before mapping checkpoints onto them.
// The fork point is looked up in the transcript file, not in the chain the SDK builds from the latest message: after a
// compaction that chain starts at Claude's summary, and a fork before the compaction still has to find its message.
export async function create(sessionID: string, messageID: string): Promise<Result | undefined> {
  const { deleteSession, forkSession, getSessionMessages } = await ClaudeSDK.load()
  const source = new Map<string, Entry>()
  for (const entry of await transcript(sessionID)) {
    if ((entry.type === "user" || entry.type === "assistant") && entry.uuid) source.set(entry.uuid, entry)
  }
  if (!source.has(messageID)) return
  const fork = await forkSession(sessionID, { upToMessageId: messageID })
  try {
    const chain = await getSessionMessages(fork.sessionId)
    // forkSession stamps every copied entry with the message it was copied from.
    const copiedFrom = new Map<string, string>()
    for (const entry of await transcript(fork.sessionId)) {
      if (entry.uuid && entry.forkedFrom?.messageUuid) copiedFrom.set(entry.uuid, entry.forkedFrom.messageUuid)
    }
    const last = chain.at(-1)
    if (!last || copiedFrom.get(last.uuid) !== messageID)
      throw new Error("Claude fork did not preserve the requested history boundary")
    for (const message of chain) {
      const before = source.get(copiedFrom.get(message.uuid) ?? "")
      if (!before || before.type !== message.type || JSON.stringify(before.message) !== JSON.stringify(message.message))
        throw new Error("Claude fork changed the copied conversation")
    }
    const messages = new Map<string, string>()
    for (const [copy, original] of copiedFrom) messages.set(original, copy)
    return { sessionID: fork.sessionId, messages }
  } catch (error) {
    await deleteSession(fork.sessionId)
    throw error
  }
}

// The session's transcript, found the way the SDK finds it: under CLAUDE_CONFIG_DIR, or ~/.claude.
async function transcript(sessionID: string) {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects")
  for (const folder of await readdir(projects).catch(() => [])) {
    const text = await readFile(path.join(projects, folder, `${sessionID}.jsonl`), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const entries: Entry[] = []
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        entries.push(JSON.parse(line))
      } catch {
        // A line cut off by a crash is not a message.
      }
    }
    return entries
  }
  return []
}
