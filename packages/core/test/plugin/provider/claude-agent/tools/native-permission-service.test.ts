import { describe, expect } from "bun:test"
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { NativePermission } from "@opencode/core/plugin/provider/claude-agent/tools/native-permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/schema/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Effect, Layer } from "effect"
import { location } from "../../../../fixture/location"
import { testEffect } from "../../../../lib/effect"

const current = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
)
const configTest = Config.testLayer()
const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        SessionStore.node,
        PermissionSaved.node,
        Agent.node,
        PluginHooks.node,
        Permission.node,
      ]),
      [Location.node.replace(current), Config.node.replace(configTest)],
    ),
    configTest,
  ),
)

const sessionID = Session.ID.make("ses_native")

// A chat whose agent asks before editing, running shell commands and asking questions is denied.
const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "test",
      directory: "/project",
      title: "test",
      version: "test",
      agent: Agent.ID.make("test"),
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("test"), (agent) => {
      agent.permissions = [
        { action: "*", resource: "*", effect: "ask" },
        { action: "question", resource: "*", effect: "deny" },
      ]
    }),
  )
})

// The plugin context's assert, as the plugin host maps the service's errors
const bridge = Effect.gen(function* () {
  const permission = yield* Permission.Service
  const context = yield* Effect.context<never>()
  return {
    sessionID,
    directory: "/project",
    assert: (input) =>
      permission.assert(input).pipe(
        Effect.catchTags({
          "Permission.BlockedError": (error) => Effect.fail(new Tool.Error({ message: error.message, error })),
          "Permission.CorrectedError": (error) => Effect.fail(new Tool.Error({ message: error.feedback, error })),
          "Session.NotFoundError": (error) => Effect.fail(new Tool.Error({ message: error.message, error })),
        }),
      ),
    forms: { ask: () => Effect.die("unused") },
    run: (effect, signal) => Effect.runPromiseWith(context)(effect, { signal }),
  } satisfies NativePermission.Bridge
})

const options = { signal: new AbortController().signal, toolUseID: "toolu_1", requestId: "r" }

// Runs Claude Code's callback and answers the prompt it raises in OpenCode.
const answered = (
  canUseTool: ReturnType<typeof NativePermission.canUseTool>,
  tool: string,
  input: Record<string, unknown>,
  reply?: { readonly reply: Permission.Reply; readonly message?: string },
) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const asked = yield* Deferred.make<Permission.Request>()
    const unsubscribe = yield* bus.listen((event) =>
      event.type === Permission.Event.Asked.type
        ? Deferred.succeed(asked, event.data as Permission.Request).pipe(Effect.asVoid)
        : Effect.void,
    )
    const result = canUseTool(tool, input, options)
    let request: Permission.Request | undefined
    if (reply) {
      request = yield* Deferred.await(asked)
      yield* permission.reply({ requestID: request.id, ...reply })
    }
    const settled: PermissionResult = yield* Effect.promise(() => result)
    yield* unsubscribe
    return { request, settled, pending: yield* permission.list() }
  })

// The plugin's evaluate hook: only an "always" saved through OpenCode's prompt settles what Claude Code asks.
const nativeHook = Effect.gen(function* () {
  const hooks = yield* PluginHooks.Service
  const saved = yield* PermissionSaved.Service
  yield* hooks.register(
    "permission",
    "evaluate",
    NativePermission.evaluate(() =>
      saved
        .list({ projectID: Project.ID.global })
        .pipe(
          Effect.map((items) =>
            items.map((item) => ({ action: item.action, resource: item.resource, effect: "allow" as const })),
          ),
        ),
    ),
  )
})

// An agent whose defaults allow everything, as the Build agent allows edits and commands.
const allowAll = Effect.gen(function* () {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("test"), (agent) => {
      agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
    }),
  )
})

describe("native permission prompts through OpenCode's permission service", () => {
  it.effect("an agent's default allow rules do not settle what Claude asks; a saved always does", () =>
    Effect.gen(function* () {
      yield* setup
      yield* allowAll
      yield* nativeHook
      const canUseTool = NativePermission.canUseTool(yield* bridge)
      const write = { file_path: "/project/a.txt", content: "a" }
      const first = yield* answered(canUseTool, "Write", write, { reply: "always" })
      expect(first.request).toMatchObject({ action: "edit", resources: ["a.txt"] })
      expect(first.settled).toEqual({ behavior: "allow", updatedInput: write })
      // The always saved through the prompt covers the next edit, so it needs no prompt.
      const edit = { file_path: "/project/b.txt", old_string: "a", new_string: "b" }
      const second = yield* answered(canUseTool, "Edit", edit)
      expect(second.settled).toEqual({ behavior: "allow", updatedInput: edit })
      // A command nothing was saved for still asks, though the agent allows every command.
      const command = { command: "echo hello > shell.txt" }
      const shell = yield* answered(canUseTool, "Bash", command, { reply: "once" })
      expect(shell.request).toMatchObject({ action: "shell", resources: ["echo hello > shell.txt"] })
      expect(shell.settled).toEqual({ behavior: "allow", updatedInput: command })
      // OpenCode's own requests, which carry no Claude call, keep the agent's allow.
      const permission = yield* Permission.Service
      expect(yield* permission.allows({ sessionID, action: "shell", resources: ["ls"] })).toBe(true)
    }),
  )

  it.effect("always on a Write allows a later Edit without a prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const canUseTool = NativePermission.canUseTool(yield* bridge)
      const write = { file_path: "/project/a.txt", content: "a" }
      const first = yield* answered(canUseTool, "Write", write, { reply: "always" })
      expect(first.request).toMatchObject({ action: "edit", resources: ["a.txt"], save: ["*"] })
      expect(first.settled).toEqual({ behavior: "allow", updatedInput: write })
      const edit = { file_path: "/project/b.txt", old_string: "a", new_string: "b" }
      const second = yield* answered(canUseTool, "Edit", edit)
      expect(second.settled).toEqual({ behavior: "allow", updatedInput: edit })
      expect(second.pending).toEqual([])
    }),
  )

  it.effect(
    "once allows, feedback denies with it, a plain reject stops the turn, and a deny rule needs no prompt",
    () =>
      Effect.gen(function* () {
        yield* setup
        const canUseTool = NativePermission.canUseTool(yield* bridge)
        const command = { command: "ls -la" }
        const once = yield* answered(canUseTool, "Bash", command, { reply: "once" })
        expect(once.request).toMatchObject({ action: "shell", resources: ["ls -la"] })
        expect(once.settled).toEqual({ behavior: "allow", updatedInput: command })
        // Once saves nothing, so the same command asks again.
        const corrected = yield* answered(canUseTool, "Bash", command, { reply: "reject", message: "Use ls -1" })
        expect(corrected.settled).toEqual({ behavior: "deny", message: "Use ls -1" })
        const rejected = yield* answered(canUseTool, "Bash", command, { reply: "reject" })
        expect(rejected.settled).toEqual({ behavior: "deny", message: NativePermission.REJECTED, interrupt: true })
        const question = yield* answered(canUseTool, "AskUserQuestion", {
          questions: [{ question: "Go?", options: [] }],
        })
        expect(question.settled.behavior).toBe("deny")
        expect(question.settled.behavior === "deny" && question.settled.interrupt).toBeFalsy()
      }),
  )
})
