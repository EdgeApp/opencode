import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk"
import { ClaudeFork } from "@opencode/core/plugin/provider/claude-agent/claude/fork"
import { ClaudeIO } from "@opencode/core/plugin/provider/claude-agent/claude/io"

// A transcript recorded once from a real /compact: two messages before the compact_boundary, then Claude's summary,
// the /compact input and its output, and one more turn.
const FIXTURE = path.join(import.meta.dir, "../fixtures/transcripts/compacted.jsonl")
const SESSION = "b56866fe-485d-47f1-ab7c-251a7bad45c9"
const FIRST = "cde5cfa8-8127-41fe-909b-6432e43bb9b5"
const BEFORE = "3c66a59f-ce40-400e-80fb-bbe9ea9d02c8"
const SUMMARY = "b1237ca6-bf1f-4a5f-93f7-a0361a5d0f7e"
const AFTER = "233163ad-bbca-42d8-980e-863890c88ba9"

describe("ClaudeFork over a compacted transcript", () => {
  let configDir: string
  const previous = process.env.CLAUDE_CONFIG_DIR

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-fork-"))
    const project = path.join(configDir, "projects", "-tmp-opencode")
    await mkdir(project, { recursive: true })
    await copyFile(FIXTURE, path.join(project, `${SESSION}.jsonl`))
    process.env.CLAUDE_CONFIG_DIR = configDir
  })

  afterEach(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(configDir, { recursive: true, force: true })
  })

  test("forks at a message before the compact boundary", async () => {
    const fork = (await ClaudeFork.create(SESSION, BEFORE))!
    expect(fork.sessionID).not.toBe(SESSION)
    expect([...fork.messages.keys()]).toEqual([FIRST, BEFORE])
    const chain = await getSessionMessages(fork.sessionID)
    expect(chain.at(-1)!.uuid).toBe(fork.messages.get(BEFORE)!)
  })

  test("forks at a message after it, mapping messages on both sides of the compaction", async () => {
    const fork = (await ClaudeFork.create(SESSION, AFTER))!
    for (const uuid of [FIRST, BEFORE, SUMMARY, AFTER]) expect(fork.messages.has(uuid)).toBe(true)
    const chain = await getSessionMessages(fork.sessionID)
    expect(chain.at(-1)!.uuid).toBe(fork.messages.get(AFTER)!)
  })

  test("returns undefined for a message the transcript does not hold", async () => {
    expect(await ClaudeFork.create(SESSION, "00000000-0000-4000-8000-000000000000")).toBeUndefined()
    expect(await ClaudeFork.create("00000000-0000-4000-8000-000000000001", BEFORE)).toBeUndefined()
  })

  test("refuses a fork whose copy differs from the transcript, and deletes it", async () => {
    const file = path.join(configDir, "projects", "-tmp-opencode", `${SESSION}.jsonl`)
    const lines = (await readFile(file, "utf8")).trim().split("\n")
    const entry = JSON.parse(lines[1]!)
    // A later line for the same message with other content, as a transcript edited behind Claude's back has
    const edited = { ...entry, message: { ...entry.message, content: [{ type: "text", text: "Edited" }] } }
    await writeFile(file, [...lines, JSON.stringify(edited)].join("\n") + "\n")
    const sessions = async () => (await readdir(path.dirname(file))).filter((name) => name.endsWith(".jsonl"))
    await expect(ClaudeFork.create(SESSION, BEFORE)).rejects.toThrow("Claude fork changed the copied conversation")
    expect(await sessions()).toEqual([`${SESSION}.jsonl`])
  })

  test("skips a line a crash cut off", async () => {
    const file = path.join(configDir, "projects", "-tmp-opencode", `${SESSION}.jsonl`)
    const lines = (await readFile(file, "utf8")).trim().split("\n")
    await writeFile(file, [lines[0], '{"type":"user","uuid":', ...lines.slice(1)].join("\n") + "\n")
    expect((await ClaudeFork.create(SESSION, BEFORE))!.messages.size).toBe(2)
  })
})

describe("ClaudeIO's session helpers in a config folder", () => {
  let configDir: string
  const previous = process.env.CLAUDE_CONFIG_DIR

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(os.tmpdir(), "claude-io-"))
    const project = path.join(configDir, "projects", "-tmp-opencode")
    await mkdir(project, { recursive: true })
    await copyFile(FIXTURE, path.join(project, `${SESSION}.jsonl`))
  })

  afterEach(async () => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(configDir, { recursive: true, force: true })
  })

  test("find, fork, read and remove a session in another folder without changing this process's", async () => {
    expect(await ClaudeIO.real.sessionExists(SESSION, configDir)).toBe(true)
    expect(await ClaudeIO.real.sessionExists("00000000-0000-4000-8000-000000000001", configDir)).toBe(false)
    // The last message of the compacted session is the latest one after the summary.
    expect(await ClaudeIO.real.lastMessage(SESSION, configDir)).toBe(AFTER)
    const fork = (await ClaudeIO.real.fork(SESSION, AFTER, configDir))!
    expect(fork.messages.get(SUMMARY)).toBeDefined()
    expect(await ClaudeIO.real.sessionExists(fork.sessionID, configDir)).toBe(true)
    await ClaudeIO.real.remove(fork.sessionID, configDir)
    expect(await ClaudeIO.real.sessionExists(fork.sessionID, configDir)).toBe(false)
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(previous)
  })

  test("pass on a helper's failure in another folder", async () => {
    const file = path.join(configDir, "projects", "-tmp-opencode", `${SESSION}.jsonl`)
    const lines = (await readFile(file, "utf8")).trim().split("\n")
    const entry = JSON.parse(lines[1]!)
    const edited = { ...entry, message: { ...entry.message, content: [{ type: "text", text: "Edited" }] } }
    await writeFile(file, [...lines, JSON.stringify(edited)].join("\n") + "\n")
    await expect(ClaudeIO.real.fork(SESSION, BEFORE, configDir)).rejects.toThrow(
      "Claude fork changed the copied conversation",
    )
  })

  test("use this process's folder when none is named", async () => {
    process.env.CLAUDE_CONFIG_DIR = configDir
    expect(await ClaudeIO.real.sessionExists(SESSION)).toBe(true)
    expect(await ClaudeIO.real.lastMessage(SESSION)).toBe(AFTER)
    const fork = (await ClaudeIO.real.fork(SESSION, BEFORE))!
    expect(fork.messages.size).toBe(2)
    await ClaudeIO.real.remove(fork.sessionID)
    expect(await ClaudeIO.real.sessionExists(fork.sessionID)).toBe(false)
  })
})
