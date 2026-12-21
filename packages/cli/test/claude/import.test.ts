import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, Option } from "effect"
import { readdirSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Server } from "../../src/commands/commands"
import { ClaudeImport } from "../../src/commands/claude/import"
import importHandler from "../../src/commands/handlers/claude/import"

const PASSWORD = "import-test-password"
const CLAUDE = "11111111-1111-4111-8111-111111111111"
const HELD = "22222222-2222-4222-8222-222222222222"
const OUTSIDE = "33333333-3333-4333-8333-333333333333"
const OLD = "44444444-4444-4444-8444-444444444444"
const NESTED = "55555555-5555-4555-8555-555555555555"

let scratch: string
let account: string
let state: string
let project: string

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "opencode-claude-import-")))
  account = path.join(scratch, ".claude-test")
  state = path.join(scratch, "state")
  project = path.join(scratch, "project")
  await mkdir(account, { recursive: true })
  await mkdir(path.join(project, "sub"), { recursive: true })
})

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true })
})

const at = (iso: string) => ({ timestamp: iso })

// A terminal session: a prompt, a Read with its result, a Bash that failed, a call cut off, and the reply. The
// subagent's message and the thinking block stay out.
const transcript = (sessionID = CLAUDE): ClaudeImport.Transcript[] => [
  {
    type: "user",
    uuid: "u1",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: { role: "user", content: "Remember the code word MANGO" },
    ...at("2026-12-20T10:00:00.000Z"),
  },
  {
    type: "assistant",
    uuid: "a1",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/p/README.md", limit: 5 } },
      ],
    },
    ...at("2026-12-20T10:00:01.000Z"),
  },
  {
    type: "user",
    uuid: "r1",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "# Project" }] },
    ...at("2026-12-20T10:00:02.000Z"),
  },
  {
    type: "assistant",
    uuid: "sub1",
    session_id: sessionID,
    parent_tool_use_id: "toolu_agent",
    message: { role: "assistant", content: [{ type: "text", text: "subagent chatter" }] },
  },
  {
    type: "assistant",
    uuid: "a2",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "false" } },
        { type: "tool_use", id: "toolu_cut", name: "mcp__other__tool", input: "not an object" },
      ],
    },
    ...at("2026-12-20T10:00:03.000Z"),
  },
  {
    type: "user",
    uuid: "r2",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_bash",
          is_error: true,
          content: [{ type: "text", text: "exit 1" }, { type: "image" }],
        },
        { type: "tool_result", tool_use_id: "toolu_unknown", content: "ignored" },
      ],
    },
    ...at("2026-12-20T10:00:04.000Z"),
  },
  {
    type: "assistant",
    uuid: "a3",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "Remembered: MANGO." }] },
    ...at("2026-12-20T10:00:05.000Z"),
  },
  { type: "system", uuid: "s1", session_id: sessionID, parent_tool_use_id: null, message: {} },
  {
    type: "user",
    uuid: "u2",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "text", text: "Thanks" }] },
  },
  {
    type: "assistant",
    uuid: "a4",
    session_id: sessionID,
    parent_tool_use_id: null,
    message: { role: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: "You're welcome." }] },
  },
]

const ids = () => {
  let next = 0
  return () => `msg_test${String(++next).padStart(3, "0")}`
}

describe("convert (U19)", () => {
  test("user text, assistant text and Claude's tool calls with their results, mapped, with Claude's IDs", () => {
    const messages = ClaudeImport.convert(transcript(), { model: "opus", time: 1, id: ids() })
    const native = (messageID: string) => ({ sessionID: CLAUDE, messageID })
    const time = (iso: string) => Date.parse(iso)
    expect(messages).toEqual([
      { id: "msg_test001", type: "user", text: "Remember the code word MANGO", time: { created: time("2026-12-20T10:00:00.000Z") } },
      {
        id: "msg_test002",
        type: "assistant",
        agent: "build",
        model: { providerID: "claude-agent", id: "opus" },
        finish: "stop",
        content: [
          {
            type: "tool",
            id: "toolu_read",
            name: "read",
            executed: true,
            native: native("a1"),
            state: { status: "completed", input: { path: "/p/README.md", limit: 5 }, content: [{ type: "text", text: "# Project" }] },
            time: { created: time("2026-12-20T10:00:01.000Z"), ran: time("2026-12-20T10:00:02.000Z"), completed: time("2026-12-20T10:00:02.000Z") },
          },
          {
            type: "tool",
            id: "toolu_bash",
            name: "shell",
            executed: true,
            native: native("a2"),
            state: {
              status: "error",
              input: { command: "false" },
              error: { type: "tool.execution", message: 'exit 1\n{"type":"image"}' },
              content: [{ type: "text", text: 'exit 1\n{"type":"image"}' }],
            },
            time: { created: time("2026-12-20T10:00:03.000Z"), ran: time("2026-12-20T10:00:04.000Z"), completed: time("2026-12-20T10:00:04.000Z") },
          },
          {
            type: "tool",
            id: "toolu_cut",
            name: "mcp__other__tool",
            executed: true,
            native: native("a2"),
            state: { status: "error", input: {}, error: { type: "tool.execution", message: "Interrupted" } },
            time: { created: time("2026-12-20T10:00:03.000Z") },
          },
          { type: "text", text: "Remembered: MANGO.", native: native("a3") },
        ],
        time: { created: time("2026-12-20T10:00:01.000Z"), completed: time("2026-12-20T10:00:05.000Z") },
      },
      { id: "msg_test003", type: "user", text: "Thanks", time: { created: 1 } },
      {
        id: "msg_test004",
        type: "assistant",
        agent: "build",
        model: { providerID: "claude-agent", id: "opus" },
        finish: "stop",
        content: [{ type: "text", text: "You're welcome.", native: native("a4") }],
        time: { created: 1, completed: 1 },
      },
    ])
    // Every assistant message names the chosen model and no credential.
    for (const message of messages) if (message.type === "assistant") expect("credentialID" in message).toBe(false)
  })

  test("message IDs default to OpenCode's own, and a bad timestamp falls back to the session's time", () => {
    const messages = ClaudeImport.convert(
      [{ ...transcript()[0]!, timestamp: "not a date" }],
      { model: "opus", time: 42 },
    )
    expect(messages[0]!.id.startsWith("msg_")).toBe(true)
    expect(messages[0]!.time.created).toBe(42)
  })

  test("Claude Code's injected entries are no prompts, and an image sent alone starts its own turn", () => {
    const user = (uuid: string, content: unknown, extra: Partial<ClaudeImport.Transcript> = {}) =>
      ({ type: "user", uuid, session_id: CLAUDE, parent_tool_use_id: null, message: { role: "user", content }, ...extra }) as ClaudeImport.Transcript
    const reply = (uuid: string, text: string) =>
      ({
        type: "assistant",
        uuid,
        session_id: CLAUDE,
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "text", text }] },
      }) as ClaudeImport.Transcript
    const messages = ClaudeImport.convert(
      [
        user("u1", "Use the skill"),
        user("m1", [{ type: "text", text: "Base directory for this skill: /skills/x\n\nDo X." }], { is_meta: true }),
        user("m2", [{ type: "text", text: "Base directory for this skill: /skills/y" }]),
        reply("a1", "Done X."),
        user("i1", [{ type: "text", text: "[Request interrupted by user]" }]),
        user("c1", "<command-name>/model</command-name>\n<command-message>model</command-message>"),
        user("c2", "<local-command-stdout>Set model to opus</local-command-stdout>"),
        user("p1", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }]),
        reply("a2", "A red square."),
      ],
      { model: "opus", time: 1, id: ids() },
    )
    expect(messages.map((message) => (message.type === "user" ? `user: ${message.text}` : message.type))).toEqual([
      "user: Use the skill",
      "assistant",
      "user: [Image]",
      "assistant",
    ])
    const last = messages[3]
    expect(last?.type === "assistant" && last.content).toEqual([
      { type: "text", text: "A red square.", native: { sessionID: CLAUDE, messageID: "a2" } },
    ])
  })

  test("a compacted session's chain opens with Claude's summary, imported as a compaction ahead of the later turns", () => {
    const messages = ClaudeImport.convert(
      [
        {
          type: "user",
          uuid: "s1",
          session_id: CLAUDE,
          parent_tool_use_id: null,
          message: { role: "user", content: "This session is being continued.\n\nSummary:\n1. The code word is MANGO." },
          isCompactSummary: true,
          ...at("2026-12-20T11:00:00.000Z"),
        },
        { ...transcript()[0]!, uuid: "u2", message: { role: "user", content: "What was the code word?" } },
        {
          type: "assistant",
          uuid: "a9",
          session_id: CLAUDE,
          parent_tool_use_id: null,
          message: { role: "assistant", content: [{ type: "text", text: "MANGO" }] },
        },
      ],
      { model: "opus", time: 1, id: ids() },
    )
    expect(messages.map((message) => message.type)).toEqual(["compaction", "user", "assistant"])
    expect(messages[0]).toEqual({
      id: expect.any(String),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "This session is being continued.\n\nSummary:\n1. The code word is MANGO.",
      time: { created: Date.parse("2026-12-20T11:00:00.000Z") },
    })
  })

  test("a title is the summary, else the first prompt, one line and at most 100 characters", () => {
    expect(ClaudeImport.title({ sessionId: CLAUDE, summary: "Code  word\nMANGO", lastModified: 0 })).toBe(
      "Code word MANGO",
    )
    expect(ClaudeImport.title({ sessionId: CLAUDE, summary: "", firstPrompt: "Hello", lastModified: 0 })).toBe("Hello")
    expect(ClaudeImport.title({ sessionId: CLAUDE, summary: "", lastModified: 0 })).toBe("Claude Code session")
    expect(ClaudeImport.title({ sessionId: CLAUDE, summary: "x".repeat(150), lastModified: 0 })).toHaveLength(100)
  })
})

// An account server: two pages of sessions, a model list, and the import endpoint. Bound to 0.0.0.0, as the account
// services are.
function server(
  input: {
    password?: string
    defaultModel?: { providerID: string; id: string } | null
    // How many model list reads answer with no models, as a project the server has just opened does while it loads.
    loading?: number
  } = {},
) {
  let loading = input.loading ?? 0
  const requests: Array<{ method: string; path: string; query: string; auth: string | null }> = []
  const imports: any[] = []
  const handle = Bun.serve({
    hostname: "0.0.0.0",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push({
        method: request.method,
        path: url.pathname,
        query: url.search,
        auth: request.headers.get("authorization"),
      })
      const password = input.password ?? PASSWORD
      if (request.headers.get("authorization") !== `Basic ${btoa(`opencode:${password}`)}`)
        return Response.json({ _tag: "UnauthorizedError" }, { status: 401 })
      if (url.pathname === "/api/session") {
        if (url.searchParams.get("cursor") === "page-2")
          return Response.json({
            data: [{ id: "ses_b", metadata: { "claude-agent": { note: "no ID" } } }, { id: "ses_c" }],
            cursor: { next: "page-3" },
          })
        if (url.searchParams.get("cursor") === "page-3") return Response.json({ data: [], cursor: { next: "page-4" } })
        return Response.json({
          data: [{ id: "ses_a", metadata: { "claude-agent": { sessionID: HELD } } }, { id: "ses_x", metadata: "x" }],
          cursor: { next: "page-2" },
        })
      }
      if (url.pathname === "/api/model/default")
        return Response.json({
          location: { directory: "/" },
          data: input.defaultModel === undefined ? { providerID: "opencode", id: "big-pickle" } : input.defaultModel,
        })
      if (url.pathname === "/api/model" && loading > 0) {
        loading--
        return Response.json({ location: { directory: "/" }, data: [] })
      }
      if (url.pathname === "/api/model")
        return Response.json({
          location: { directory: "/" },
          data: [
            { providerID: "opencode", id: "big-pickle", enabled: true },
            { providerID: "claude-agent", id: "haiku", enabled: false },
            { providerID: "claude-agent", id: "sonnet", enabled: true },
          ],
        })
      if (url.pathname === "/api/experimental/session/import") {
        const body = await request.json()
        imports.push(body)
        if (body.info.title === "conflict") return Response.json({ _tag: "ConflictError" }, { status: 409 })
        return Response.json({ data: body.info })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return { handle, requests, imports, port: handle.port! }
}

const listed = (): ClaudeImport.Listed[] => [
  { sessionId: CLAUDE, summary: "Code word", lastModified: Date.parse("2026-12-20"), cwd: "", createdAt: 5 },
  { sessionId: HELD, summary: "Held", lastModified: Date.parse("2026-12-20"), cwd: "" },
  { sessionId: OUTSIDE, summary: "Outside", lastModified: Date.parse("2026-12-20"), cwd: "/elsewhere" },
  { sessionId: OLD, summary: "Old", lastModified: Date.parse("2026-01-01"), cwd: "" },
  { sessionId: NESTED, summary: "", firstPrompt: "Nested", lastModified: Date.parse("2026-12-21"), cwd: "sub" },
]

function host(input: { listed?: ClaudeImport.Listed[]; transcripts?: Record<string, ClaudeImport.Transcript[]> } = {}) {
  const reads: Array<{ sessionID: string; configDir: string; cwd?: string }> = []
  const listings: string[] = []
  const out: string[] = []
  const err: string[] = []
  const sleeps: number[] = []
  const sessions = (input.listed ?? listed()).map((session) => ({
    ...session,
    cwd: session.cwd === "/elsewhere" ? session.cwd : path.join(project, session.cwd ?? ""),
  }))
  const value: ClaudeImport.Host = {
    ...ClaudeImport.host(),
    home: path.join(scratch, "home"),
    configDir: undefined,
    listSessions: async (configDir) => {
      listings.push(configDir)
      return sessions
    },
    getSessionMessages: async (sessionID, configDir, cwd) => {
      reads.push({ sessionID, configDir, cwd })
      return input.transcripts?.[sessionID] ?? transcript(sessionID)
    },
    print: (line) => out.push(line),
    warn: (line) => err.push(line),
    sleep: async (ms) => void sleeps.push(ms),
  }
  return { value, reads, listings, out, err, sleeps }
}

const ports = async (port: number) => {
  await mkdir(state, { recursive: true })
  await writeFile(path.join(state, "ports.json"), JSON.stringify({ [account]: port }))
  await writeFile(path.join(state, "password"), `${PASSWORD}\n`)
}

describe("run (U20, U21)", () => {
  test("dials the port recorded for the canonical folder on 127.0.0.1, and posts one request per new session", async () => {
    const api = server()
    try {
      await ports(api.port)
      const fake = host()
      // The folder is named through a symlink; ports.json is keyed by its real path.
      const link = path.join(scratch, "link")
      await Bun.$`ln -s ${account} ${link}`.quiet()
      const result = await ClaudeImport.run(
        { configDir: link, project, since: "2026-12-01", stateDir: state },
        fake.value,
      )
      expect(fake.listings).toEqual([account])
      // The held, outside and old sessions are never read.
      expect(fake.reads.map((read) => read.sessionID)).toEqual([CLAUDE, NESTED])
      expect(fake.reads[1]).toEqual({ sessionID: NESTED, configDir: account, cwd: path.join(project, "sub") })
      expect(result).toMatchObject({ held: 1, skipped: 2, read: 2, failed: 0 })
      // One paged pass over the sessions, every request with the account's password.
      expect(api.requests.filter((request) => request.path === "/api/session").map((request) => request.query)).toEqual(
        ["?limit=200", "?cursor=page-2", "?cursor=page-3"],
      )
      expect(new Set(api.requests.map((request) => request.auth))).toEqual(new Set([`Basic ${btoa(`opencode:${PASSWORD}`)}`]))
      expect(api.imports).toHaveLength(2)
      const [first, nested] = api.imports
      expect(first.location).toEqual({ directory: project })
      expect(first.info).toMatchObject({
        title: "Code word",
        model: { providerID: "claude-agent", id: "sonnet" },
        metadata: { "claude-agent": { sessionID: CLAUDE } },
        location: { directory: project },
        time: { created: 5, updated: Date.parse("2026-12-20") },
      })
      expect(first.info.id.startsWith("ses_")).toBe(true)
      expect(first.messages[1].model).toEqual({ providerID: "claude-agent", id: "sonnet" })
      expect(nested.info.title).toBe("Nested")
      expect(nested.location).toEqual({ directory: path.join(project, "sub") })
      expect(result.imported.map((item) => item.claudeSessionID)).toEqual([CLAUDE, NESTED])
      expect(fake.out.at(-1)).toContain("Imported 2 of 5 Claude sessions")
    } finally {
      api.handle.stop(true)
    }
  })

  test("uses --server with OPENCODE_PASSWORD and --model, and a re-run with nothing new reads no transcript", async () => {
    const api = server({ password: "explicit" })
    try {
      const fake = host({ listed: listed().slice(1, 2) })
      const result = await ClaudeImport.run(
        { configDir: account, server: `http://127.0.0.1:${api.port}`, password: "explicit", model: "opus" },
        fake.value,
      )
      expect(fake.reads).toEqual([])
      expect(result).toMatchObject({ imported: [], held: 1, read: 0 })
      expect(api.requests.some((request) => request.path.startsWith("/api/model"))).toBe(false)

      const again = host({ listed: [listed()[0]!] })
      await ClaudeImport.run(
        { configDir: account, server: `http://127.0.0.1:${api.port}`, password: "explicit", model: "opus" },
        again.value,
      )
      expect(api.imports[0].info.model).toEqual({ providerID: "claude-agent", id: "opus" })
    } finally {
      api.handle.stop(true)
    }
  })

  test("takes the server's default model when it is a claude-agent one", async () => {
    const api = server({ defaultModel: { providerID: "claude-agent", id: "opus" } })
    try {
      await ports(api.port)
      await ClaudeImport.run({ configDir: account, stateDir: state }, host({ listed: [listed()[0]!] }).value)
      expect(api.imports[0].info.model.id).toBe("opus")
    } finally {
      api.handle.stop(true)
    }
  })

  test("reads the model list again while a project the server has just opened loads its plugins", async () => {
    const api = server({ defaultModel: null, loading: 2 })
    try {
      await ports(api.port)
      const run = host({ listed: [listed()[0]!] })
      await ClaudeImport.run({ configDir: account, stateDir: state }, run.value)
      expect(api.imports[0].info.model.id).toBe("sonnet")
      expect(run.sleeps).toEqual([ClaudeImport.MODEL_WAIT.delay, ClaudeImport.MODEL_WAIT.delay])
    } finally {
      api.handle.stop(true)
    }
  })

  test("reports a session the server refuses and one with no messages, and carries on", async () => {
    const api = server()
    try {
      await ports(api.port)
      const fake = host({
        listed: [
          { ...listed()[0]!, summary: "conflict" },
          { ...listed()[4]!, summary: "empty" },
        ],
        transcripts: { [NESTED]: [] },
      })
      const result = await ClaudeImport.run({ configDir: account, stateDir: state }, fake.value)
      expect(result).toMatchObject({ imported: [], failed: 1, read: 2 })
      expect(fake.err).toEqual([expect.stringContaining(`failed ${CLAUDE}`), `skipped ${NESTED}: no messages`])
    } finally {
      api.handle.stop(true)
    }
  })

  test("a re-run skips transcripts OpenCode ran itself, such as the session a chat left when it branched", async () => {
    const api = server()
    try {
      await ports(api.port)
      // The branched-from session no chat names any more, written by OpenCode's own Claude Code process.
      const dir = path.join(account, "projects", "-anywhere")
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, `${NESTED}.jsonl`),
        [
          JSON.stringify({ type: "file-history-snapshot", messageId: "x" }),
          JSON.stringify({ type: "user", uuid: "u", sessionId: NESTED, entrypoint: "opencode", message: {} }),
        ].join("\n") + "\n",
      )
      await writeFile(
        path.join(dir, `${CLAUDE}.jsonl`),
        JSON.stringify({ type: "user", uuid: "u", sessionId: CLAUDE, entrypoint: "cli", message: {} }) + "\n",
      )
      const fake = host({ listed: [listed()[0]!, listed()[4]!] })
      const result = await ClaudeImport.run({ configDir: account, stateDir: state }, fake.value)
      expect(fake.reads.map((read) => read.sessionID)).toEqual([CLAUDE])
      expect(result).toMatchObject({ held: 0, opencode: 1, read: 1, skipped: 0 })
      expect(result.imported.map((item) => item.claudeSessionID)).toEqual([CLAUDE])
    } finally {
      api.handle.stop(true)
    }
  })

  test("a re-run skips the terminal session an imported chat started from after the chat branched", async () => {
    // The chat branched to another Claude session, as an edit of an early message makes it; it lists both.
    const branched = { "claude-agent": { sessionID: "branched", sessionIDs: [CLAUDE, 7, "branched"] } }
    const client = {
      session: { list: async () => ({ data: [{ id: "ses_i", metadata: branched }], cursor: {} }) },
    } as unknown as Parameters<typeof ClaudeImport.held>[0]
    expect([...(await ClaudeImport.held(client))].sort()).toEqual(["branched", CLAUDE].sort())
  })

  test("reading each transcript's entrypoint leaves no file open", async () => {
    const dir = path.join(account, "projects", "-anywhere")
    await mkdir(dir, { recursive: true })
    const ids = Array.from({ length: 200 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
    await Promise.all(
      ids.map((id) =>
        writeFile(
          path.join(dir, `${id}.jsonl`),
          [
            JSON.stringify({ type: "user", uuid: "u", sessionId: id, entrypoint: "cli", message: {} }),
            // Enough lines after it that the read stops before the end of the file
            ...Array.from({ length: 2000 }, () => JSON.stringify({ type: "assistant", message: { text: "x".repeat(200) } })),
          ].join("\n") + "\n",
        ),
      ),
    )
    const open = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length
    const before = open()
    const real = ClaudeImport.host()
    for (const id of ids) expect(await real.entrypoint(id, account)).toBe("cli")
    Bun.gc(true)
    expect(open() - before).toBeLessThan(10)
  })

  test("fails with the folder named when no server is recorded and none is given", async () => {
    await expect(ClaudeImport.run({ configDir: account, stateDir: state }, host().value)).rejects.toThrow(
      `No OpenCode server is recorded for ${account}`,
    )
    await expect(
      ClaudeImport.run({ configDir: path.join(scratch, "missing"), stateDir: state }, host().value),
    ).rejects.toThrow(`Claude account folder not found: ${path.join(scratch, "missing")}`)
  })

  test("rejects a --since that is not a date, and a server with no claude-agent model", async () => {
    await ports(1)
    await expect(ClaudeImport.run({ configDir: account, since: "soon", stateDir: state }, host().value)).rejects.toThrow(
      "Not a date: soon",
    )
    const empty = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      fetch: (request) => {
        const url = new URL(request.url)
        if (url.pathname === "/api/session") return Response.json({ data: [], cursor: {} })
        if (url.pathname === "/api/model/default") return Response.json({ location: { directory: "/" }, data: null })
        return Response.json({ location: { directory: "/" }, data: [] })
      },
    })
    try {
      await expect(
        ClaudeImport.run({ configDir: account, server: `http://127.0.0.1:${empty.port}` }, host().value),
      ).rejects.toThrow(`The server offered no claude-agent model for ${project} within 15 s; check that the account`)
    } finally {
      empty.stop(true)
    }
  })

  test("the folder defaults to CLAUDE_CONFIG_DIR, then ~/.claude, and the password file may be missing", async () => {
    expect(await ClaudeImport.folder({}, { home: scratch, configDir: account })).toBe(account)
    await mkdir(path.join(scratch, ".claude"))
    expect(await ClaudeImport.folder({}, { home: scratch })).toBe(path.join(scratch, ".claude"))
    await mkdir(state, { recursive: true })
    await writeFile(path.join(state, "ports.json"), JSON.stringify({ [account]: 7499 }))
    expect(await ClaudeImport.endpoint({ stateDir: state }, account, scratch)).toEqual({
      url: "http://127.0.0.1:7499",
      password: undefined,
    })
  })
})

describe("handler", () => {
  const capture = async (run: () => Promise<void>) => {
    const out: string[] = []
    const err: string[] = []
    const stdout = process.stdout.write
    const stderr = process.stderr.write
    process.stdout.write = ((chunk: string) => out.push(chunk) > 0) as typeof process.stdout.write
    process.stderr.write = ((chunk: string) => err.push(chunk) > 0) as typeof process.stderr.write
    const code = process.exitCode
    await run().finally(() => {
      process.stdout.write = stdout
      process.stderr.write = stderr
    })
    const failed = process.exitCode
    process.exitCode = code ?? 0
    return { out: out.join(""), err: err.join(""), failed }
  }
  const input = (configDir: string) => ({
    configDir: Option.some(configDir),
    project: Option.some(project),
    since: Option.none(),
    model: Option.some("opus"),
    stateDir: Option.none(),
  })

  test("reports a failure on stderr with exit code 1", async () => {
    const result = await capture(() => Effect.runPromise(importHandler(input(path.join(scratch, "missing")))))
    expect(result.err).toContain("Error: Claude account folder not found")
    expect(result.failed).toBe(1)
  })

  test("--state-dir finds the server an install with a custom state directory recorded", async () => {
    const api = server()
    const saved = process.env.CLAUDE_CONFIG_DIR
    try {
      await ports(api.port)
      const result = await capture(() =>
        Effect.runPromise(
          importHandler({ ...input(account), stateDir: Option.some(state) }).pipe(
            Effect.provideService(Server, Option.none()),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          ),
        ),
      )
      expect(result.err).toBe("")
      expect(result.out).toContain(`Claude sessions in ${account}`)
      expect(api.requests.some((request) => request.path === "/api/session")).toBe(true)
    } finally {
      api.handle.stop(true)
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = saved
    }
  })

  test("reads the folder with the Agent SDK and imports into the --server it is given", async () => {
    const api = server()
    const saved = process.env.CLAUDE_CONFIG_DIR
    try {
      // A real transcript file where the Agent SDK looks for it: projects/<cwd with / as ->/<id>.jsonl.
      const dir = path.join(account, "projects", project.replaceAll(/[^A-Za-z0-9]/g, "-"))
      await mkdir(dir, { recursive: true })
      const lines = [
        {
          type: "user",
          uuid: "6d0f8f1e-0000-4000-8000-000000000001",
          parentUuid: null,
          sessionId: CLAUDE,
          cwd: project,
          timestamp: "2026-12-20T10:00:00.000Z",
          message: { role: "user", content: "Remember the code word MANGO" },
        },
        {
          type: "assistant",
          uuid: "6d0f8f1e-0000-4000-8000-000000000002",
          parentUuid: "6d0f8f1e-0000-4000-8000-000000000001",
          sessionId: CLAUDE,
          cwd: project,
          timestamp: "2026-12-20T10:00:01.000Z",
          message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Remembered: MANGO." }] },
        },
      ]
      await writeFile(path.join(dir, `${CLAUDE}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n")
      const result = await capture(() =>
        Effect.runPromise(
          importHandler(input(account)).pipe(
            Effect.provideService(Server, Option.some(`http://127.0.0.1:${api.port}`)),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { OPENCODE_PASSWORD: PASSWORD } }))),
          ),
        ),
      )
      expect(result.err).toBe("")
      expect(result.out).toContain(`imported ${CLAUDE} as ses_`)
      expect(api.imports).toHaveLength(1)
      expect(api.imports[0].messages.map((message: { type: string }) => message.type)).toEqual(["user", "assistant"])
      expect(api.imports[0].messages[1].content[0].native).toEqual({
        sessionID: CLAUDE,
        messageID: "6d0f8f1e-0000-4000-8000-000000000002",
      })
    } finally {
      api.handle.stop(true)
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = saved
    }
  })

  test("a compacted terminal session imports with Claude's summary of the turns before its compaction", async () => {
    const api = server()
    const saved = process.env.CLAUDE_CONFIG_DIR
    try {
      // A real transcript Claude Code wrote around a /compact, moved to this account and project.
      const dir = path.join(account, "projects", project.replaceAll(/[^A-Za-z0-9]/g, "-"))
      await mkdir(dir, { recursive: true })
      const fixture = path.join(
        import.meta.dir,
        "../../../core/test/plugin/provider/claude-agent/fixtures/transcripts/compacted.jsonl",
      )
      const lines = (await Bun.file(fixture).text())
        .trim()
        .split("\n")
        .map((line) => ({ ...JSON.parse(line), sessionId: CLAUDE, cwd: project, entrypoint: "cli" }))
      await writeFile(path.join(dir, `${CLAUDE}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n")
      const result = await capture(() =>
        Effect.runPromise(
          importHandler(input(account)).pipe(
            Effect.provideService(Server, Option.some(`http://127.0.0.1:${api.port}`)),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { OPENCODE_PASSWORD: PASSWORD } }))),
          ),
        ),
      )
      expect(result.err).toBe("")
      const messages = api.imports[0].messages
      // The chain starts at the summary; the turns before the compaction are in it, not lost.
      expect(messages.map((message: { type: string }) => message.type)).toEqual(["compaction", "user", "assistant"])
      expect(messages[0].summary).toStartWith("This session is being continued from a previous conversation")
      expect(messages[0].summary).toContain("LANTERN")
      expect(messages[1].text).toBe("What was the code word? Reply only with it.")
    } finally {
      api.handle.stop(true)
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = saved
    }
  })
})
