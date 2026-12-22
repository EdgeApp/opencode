export * as SyncDecision from "./decide.js"

import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Fingerprint } from "./fingerprint.js"
import { SessionRecord } from "./record.js"

// A prompt OpenCode builds after a compaction starts at it, so it is compared with the record's current segment. A
// segment that starts at a checkpoint group is the user-group prefix, so the input after the checkpoint message does
// not fold into it.
export function decide(prompt: LanguageModelV3Prompt, record?: SessionRecord.Record) {
  const segment = SessionRecord.current(record)
  const saved = segment.history
  const groups = Fingerprint.groups(prompt, record?.interrupted || segment.checkpoint ? saved : undefined)
  if (saved.length === 0) return { kind: "fresh", start: 0 } as const

  let matched = 0
  while (matched < saved.length && matched < groups.length) {
    if (saved[matched]!.hash !== groups[matched]!.hash) break
    matched++
  }
  if (matched === 0) return { kind: "fresh", start: 0 } as const
  // Changed histories need an isolated branch, or a rebuild when no safe checkpoint survives.
  if (matched < saved.length) return { kind: "changed", start: 0 } as const

  // A step stopped before it sent its input, recorded in the former way: what Claude received cannot be told apart from
  // Claude's own turns, so none of it is sent back to Claude as history.
  if (record?.unsent && !record.unsentMessages) return { kind: "changed", start: 0 } as const
  if (record?.unsentMessages?.length) return unsent(prompt, groups, matched, record.unsentMessages)
  // Claude's drained transcript owns the interrupted reply, not OpenCode's partial copy. Claude Code's own calls are
  // part of that reply; a call to an OpenCode tool still needs its result sent.
  while (record?.interrupted && ownReply(prompt, groups[matched])) matched++
  const start = groups[matched]?.start ?? prompt.length
  if (record?.interrupted && start === prompt.length) return { kind: "changed", start: 0 } as const
  const kind = groups.slice(matched).some((group) => group.role !== "user") ? "catch-up" : "continue"
  return { kind, start } as const
}

// Input a stopped step never sent is still Claude's to receive, wherever OpenCode put it among the notices of the turns
// that step streamed. Everything else from it to the end of the matched history is those notices and Claude's replies
// to them, and the reply OpenCode kept after the history is the turns the step streamed: Claude wrote all of it.
function unsent(
  prompt: LanguageModelV3Prompt,
  groups: Fingerprint.Group[],
  matched: number,
  hashes: readonly string[],
) {
  const first = groups[0]!.start
  const found: number[] = []
  let limit = groups[matched - 1]!.end
  for (const hash of hashes.toReversed()) {
    let index = limit - 1
    while (index >= first) {
      const message = prompt[index]!
      if (message.role !== "system" && Fingerprint.message(message) === hash) break
      index--
    }
    if (index < first) return { kind: "changed", start: 0 } as const
    found.push(index)
    limit = index
  }
  const start = limit
  const kept = new Set(found)
  const skip: number[] = []
  for (let index = start; index < groups[matched - 1]!.end; index++) if (!kept.has(index)) skip.push(index)
  let next = matched
  while (ownReply(prompt, groups[next])) {
    for (let index = groups[next]!.start; index < groups[next]!.end; index++) skip.push(index)
    next++
  }
  // The unsent input can hold another model's replies and tool results, steered in after a model switch, so the kind
  // comes from everything Claude is sent: the prompt from the start, without what it skips.
  const skipped = new Set(skip)
  const catchUp = prompt.some(
    (message, index) => index >= start && !skipped.has(index) && message.role !== "user" && message.role !== "system",
  )
  const kind = catchUp ? "catch-up" : "continue"
  return { kind, start, ...(skip.length > 0 ? { skip } : {}) } as const
}

// The prompt without the messages a decision skips. Every skipped index is after the decision's start, so the start
// keeps its place.
export function withoutSkipped(prompt: LanguageModelV3Prompt, skip?: readonly number[]) {
  if (!skip?.length) return prompt
  const skipped = new Set(skip)
  return prompt.filter((_, index) => !skipped.has(index))
}

function ownReply(prompt: LanguageModelV3Prompt, group?: Fingerprint.Group) {
  if (group?.role !== "assistant") return false
  const reply = prompt[group.start]!
  return (
    reply.role === "assistant" &&
    !reply.content.some((part) => part.type === "tool-call" && part.providerExecuted !== true)
  )
}

// A branch must not end between a native tool call and its results. The prompt lines up with one segment of the
// record: the latest whose first checkpoint is the prompt's first group. The found history keeps every earlier segment.
export function boundary(prompt: LanguageModelV3Prompt, record?: SessionRecord.Record) {
  const history = record?.history ?? []
  const starts = SessionRecord.segments(record)
  for (let k = starts.length - 1; k >= 0; k--) {
    const start = starts[k]!
    const segment = history.slice(start, starts[k + 1] ?? history.length)
    const groups = Fingerprint.groups(prompt, k > 0 ? segment : undefined)
    if (!segment[0] || segment[0].hash !== groups[0]?.hash) continue
    const found = walk(prompt, groups, segment)
    if (!found) return
    const end = start + found.index + 1
    const compactions = record?.compactions?.filter((index) => index < end)
    return {
      messageID: found.messageID,
      start: found.start,
      history: history.slice(0, end),
      ...(compactions?.length ? { compactions } : {}),
    }
  }
}

function walk(prompt: LanguageModelV3Prompt, groups: Fingerprint.Group[], history: readonly SessionRecord.Checkpoint[]) {
  const pending = new Set<string>()
  let found: { messageID: string; start: number; index: number } | undefined
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!
    // Undo can resubmit identical input; keep the current user group for the new turn.
    if (i === groups.length - 1 && group.role === "user") break
    const checkpoint = history[i]
    if (!checkpoint || checkpoint.hash !== group.hash) break
    for (const message of prompt.slice(group.start, group.end)) {
      if (message.role === "system") continue
      for (const part of message.content) {
        // Claude Code settles its own calls; one cut off mid-tool has no stored result and must not hold a fork point.
        if (part.type === "tool-call" && part.providerExecuted !== true) pending.add(part.toolCallId)
        if (part.type === "tool-result") pending.delete(part.toolCallId)
      }
    }
    if (checkpoint.claudeMessageID && pending.size === 0) {
      found = { messageID: checkpoint.claudeMessageID, start: group.end, index: i }
    }
  }
  return found
}
