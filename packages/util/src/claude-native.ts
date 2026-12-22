export * as ClaudeNative from "./claude-native.js"

// Claude Code's own tools that OpenCode draws with its own rows: OpenCode's tool name, then each Claude Code input
// field it keeps, under the OpenCode field name its row reads. Fields not listed are left out.
const TOOLS: Readonly<Record<string, { readonly name: string; readonly fields: Readonly<Record<string, string>> }>> = {
  Read: { name: "read", fields: { file_path: "path", offset: "offset", limit: "limit" } },
  Edit: {
    name: "edit",
    fields: { file_path: "path", old_string: "oldString", new_string: "newString", replace_all: "replaceAll" },
  },
  Write: { name: "write", fields: { file_path: "path", content: "content" } },
  Bash: {
    name: "shell",
    fields: { command: "command", description: "description", timeout: "timeout", run_in_background: "background" },
  },
  Glob: { name: "glob", fields: { pattern: "pattern", path: "path" } },
  Grep: { name: "grep", fields: { pattern: "pattern", path: "path", glob: "include" } },
  TodoWrite: { name: "todowrite", fields: { todos: "todos" } },
  AskUserQuestion: { name: "question", fields: { questions: "questions" } },
  WebFetch: { name: "webfetch", fields: { url: "url", prompt: "prompt", offset: "offset" } },
  WebSearch: {
    name: "websearch",
    fields: { query: "query", allowed_domains: "allowed_domains", blocked_domains: "blocked_domains" },
  },
  Skill: { name: "skill", fields: { skill: "id", args: "args" } },
}

export interface Call {
  readonly name: string
  readonly input: unknown
}

// The OpenCode tool a Claude Code call draws as. Any other tool keeps Claude Code's name and input.
export function tool(name: string, input: unknown): Call {
  const mapped = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined
  if (!mapped || !isRecord(input)) return { name, input }
  const fields = Object.entries(mapped.fields).flatMap(([from, to]) => {
    const value = input[from]
    if (value === undefined) return []
    return [[to, mapped.name === "question" ? questions(value) : value]]
  })
  return { name: mapped.name, input: Object.fromEntries(fields) }
}

// OpenCode's question form reads `multiple` where Claude Code writes `multiSelect`.
function questions(value: unknown) {
  if (!Array.isArray(value)) return value
  return value.map((question) =>
    isRecord(question)
      ? Object.fromEntries(
          Object.entries(question).map(([key, item]) => [key === "multiSelect" ? "multiple" : key, item]),
        )
      : question,
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
