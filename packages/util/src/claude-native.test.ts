import { describe, expect, test } from "bun:test"
import path from "node:path"
import { ClaudeNative } from "./claude-native.js"

// A Skill call as the real `claude` binary wrote it, so the renamed field follows Claude Code rather than its docs.
async function recordedSkillInput() {
  const file = path.join(
    import.meta.dir,
    "../../core/test/plugin/provider/claude-agent/fixtures/recordings/native-agent.jsonl",
  )
  const lines = (await Bun.file(file).text()).trim().split("\n").slice(1)
  for (const line of lines) {
    const message = JSON.parse(line).message
    if (message?.type !== "assistant") continue
    for (const block of message.message.content) {
      if (block.type === "tool_use" && block.name === "Skill") return block.input
    }
  }
  throw new Error("The recording has no Skill call")
}

describe("Claude Code tool mapping", () => {
  test.each([
    {
      claude: "Read",
      input: { file_path: "/p/a.ts", offset: 3, limit: 9, pages: "1", allow_large: true },
      name: "read",
      expected: { path: "/p/a.ts", offset: 3, limit: 9 },
    },
    {
      claude: "Edit",
      input: { file_path: "/p/a.ts", old_string: "a", new_string: "b", replace_all: true },
      name: "edit",
      expected: { path: "/p/a.ts", oldString: "a", newString: "b", replaceAll: true },
    },
    {
      claude: "Write",
      input: { file_path: "/p/a.ts", content: "x" },
      name: "write",
      expected: { path: "/p/a.ts", content: "x" },
    },
    {
      claude: "Bash",
      input: { command: "ls", description: "List", timeout: 5, dangerouslyDisableSandbox: true },
      name: "shell",
      expected: { command: "ls", description: "List", timeout: 5 },
    },
    {
      claude: "Bash",
      input: { command: "sleep 9", description: "Wait", run_in_background: true },
      name: "shell",
      expected: { command: "sleep 9", description: "Wait", background: true },
    },
    {
      claude: "Glob",
      input: { pattern: "*.md", path: "/p" },
      name: "glob",
      expected: { pattern: "*.md", path: "/p" },
    },
    {
      claude: "Grep",
      input: { pattern: "foo", path: "/p", glob: "*.ts", output_mode: "content", "-i": true },
      name: "grep",
      expected: { pattern: "foo", path: "/p", include: "*.ts" },
    },
    {
      claude: "TodoWrite",
      input: { todos: [{ content: "One", status: "pending", activeForm: "Doing one" }] },
      name: "todowrite",
      expected: { todos: [{ content: "One", status: "pending", activeForm: "Doing one" }] },
    },
    {
      claude: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Which?",
            header: "Pick",
            options: [{ label: "A", description: "First" }],
            multiSelect: true,
          },
        ],
      },
      name: "question",
      expected: {
        questions: [
          { question: "Which?", header: "Pick", options: [{ label: "A", description: "First" }], multiple: true },
        ],
      },
    },
    {
      claude: "WebFetch",
      input: { url: "https://example.com", prompt: "Summarize", offset: 2 },
      name: "webfetch",
      expected: { url: "https://example.com", prompt: "Summarize", offset: 2 },
    },
    {
      claude: "WebSearch",
      input: { query: "OpenCode", allowed_domains: ["a.com"], blocked_domains: ["b.com"] },
      name: "websearch",
      expected: { query: "OpenCode", allowed_domains: ["a.com"], blocked_domains: ["b.com"] },
    },
    {
      claude: "Skill",
      input: { skill: "hello-check", args: "now" },
      name: "skill",
      expected: { id: "hello-check", args: "now" },
    },
  ])("$claude draws as OpenCode's $name with exactly the listed fields", (row) => {
    expect(ClaudeNative.tool(row.claude, row.input)).toEqual({ name: row.name, input: row.expected })
  })

  test("optional fields that Claude Code left out stay out", () => {
    expect(ClaudeNative.tool("Read", { file_path: "/p/a.ts" })).toEqual({ name: "read", input: { path: "/p/a.ts" } })
  })

  test("the Skill field the real binary writes becomes the skill row's id", async () => {
    const input = await recordedSkillInput()
    expect(ClaudeNative.tool("Skill", input)).toEqual({ name: "skill", input: { id: "hello-check" } })
  })

  test.each([
    { name: "Agent", input: { description: "Run", prompt: "Do it", subagent_type: "general-purpose" } },
    { name: "NotebookEdit", input: { notebook_path: "/p/a.ipynb", new_source: "x" } },
    { name: "mcp__github__get_issue", input: { number: 1 } },
    // A mapped name whose input is not an object is left as Claude Code wrote it.
    { name: "Read", input: "not an object" },
  ])("$name keeps Claude Code's name and input", (call) => {
    expect(ClaudeNative.tool(call.name, call.input)).toEqual(call)
  })

  test("questions that are not objects pass through", () => {
    expect(ClaudeNative.tool("AskUserQuestion", { questions: ["raw"] })).toEqual({
      name: "question",
      input: { questions: ["raw"] },
    })
    expect(ClaudeNative.tool("AskUserQuestion", { questions: "raw" })).toEqual({
      name: "question",
      input: { questions: "raw" },
    })
  })

  test("names inherited from Object.prototype are not tools", () => {
    expect(ClaudeNative.tool("toString", {})).toEqual({ name: "toString", input: {} })
  })
})
