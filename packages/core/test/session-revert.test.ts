import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Schema } from "effect"
import { CodeMode, Tool } from "@opencode/codemode"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { ClaudeSessionHooks } from "@opencode/core/plugin/provider/claude-agent/session"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { Snapshot } from "@opencode/core/snapshot"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { initGit } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  CodeModeRepl.node,
  Job.node,
  SessionProjector.node,
  SessionInbox.node,
  Session.node,
  LocationServiceMap.node,
])
const replacements = [
  Bus.node.replace(Bus.configured({ persist: true })),
  Global.node.replace(tempGlobalLayer),
  SessionExecution.node.replace(SessionExecution.noopLayer),
  offlineModels,
]

const it = testEffect(AppNodeBuilder.build(nodes, replacements))

describe("Session.revert files", () => {
  it.live(
    "undoes and restores a file rename without losing either path",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const original = path.join(directory, "old name.txt")
        const renamed = path.join(directory, "new name.txt")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await Bun.write(original, "Preserve this content.\n")
          await Bun.write(path.join(directory, "unrelated.txt"), "Unrelated content.\n")
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })

        const session = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
        const prompt = yield* session.prompt({ sessionID: created.id, text: "Rename the file", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const snapshot = yield* Snapshot.Service
          const before = yield* snapshot.capture()
          if (!before) throw new Error("Initial snapshot missing")
          const assistantMessageID = SessionMessage.ID.create()
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: created.id,
            assistantMessageID,
            agent: Agent.defaultID,
            model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
            snapshot: before,
            started: 0,
          })
          yield* Effect.promise(() => fs.rename(original, renamed))
          const after = yield* snapshot.capture()
          if (!after) throw new Error("Renamed snapshot missing")
          yield* bus.publish(SessionEvent.Step.Ended, {
            sessionID: created.id,
            assistantMessageID,
            finish: "stop",
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            snapshot: after,
            files: yield* snapshot.files({ from: before, to: after }),
          })

          yield* Effect.promise(() => Bun.write(path.join(directory, "unrelated.txt"), "Keep this later edit.\n"))
          const reverted = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
          expect({
            original: yield* Effect.promise(() => Bun.file(original).exists()),
            renamed: yield* Effect.promise(() => Bun.file(renamed).exists()),
          }).toEqual({ original: true, renamed: false })
          expect(yield* Effect.promise(() => Bun.file(original).text())).toBe("Preserve this content.\n")
          expect(reverted.files?.map((file) => [file.file, file.status])).toEqual([
            ["new name.txt", "deleted"],
            ["old name.txt", "added"],
          ])
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrelated.txt")).text())).toBe(
            "Keep this later edit.\n",
          )

          yield* session.revert.clear(created.id)
          expect(yield* Effect.promise(() => Bun.file(original).exists())).toBe(false)
          expect(yield* Effect.promise(() => Bun.file(renamed).text())).toBe("Preserve this content.\n")
          expect(yield* Effect.promise(() => Bun.file(path.join(directory, "unrelated.txt")).text())).toBe(
            "Keep this later edit.\n",
          )
          expect((yield* session.get(created.id)).revert).toBeUndefined()
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }),
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 15_000 },
  )

  it.live("preserves edits made after staging files: false when later staging and clearing a file revert", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = path.join(tmp.path, "project")
      const tracked = path.join(directory, "tracked.txt")
      yield* Effect.promise(async () => {
        await initGit(directory)
        await Bun.write(tracked, "Original content.\n")
        await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
      })

      const session = yield* Session.Service
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) } })
      const prompt = yield* session.prompt({ sessionID: created.id, text: "Edit the file", resume: false })
      yield* SessionInbox.promote(database.db, bus, created.id, "steer")

      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const snapshot = yield* Snapshot.Service
        const before = yield* snapshot.capture()
        if (!before) throw new Error("Initial snapshot missing")
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: created.id,
          assistantMessageID,
          agent: Agent.defaultID,
          model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
          snapshot: before,
          started: 0,
        })
        yield* Effect.promise(() => Bun.write(tracked, "Assistant edit.\n"))
        const after = yield* snapshot.capture()
        if (!after) throw new Error("Edited snapshot missing")
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: created.id,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          snapshot: after,
          files: yield* snapshot.files({ from: before, to: after }),
        })

        const metadataOnly = yield* session.revert.stage({
          sessionID: created.id,
          messageID: prompt.id,
          files: false,
        })
        expect(metadataOnly.snapshot).toBeUndefined()
        expect(metadataOnly.files).toEqual([])
        expect(yield* Effect.promise(() => Bun.file(tracked).text())).toBe("Assistant edit.\n")

        yield* Effect.promise(() => Bun.write(tracked, "User edit after files:false.\n"))
        const withFiles = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
        expect(withFiles.snapshot).toBeDefined()
        expect(yield* Effect.promise(() => Bun.file(tracked).text())).toBe("Original content.\n")

        yield* session.revert.clear(created.id)
        expect(yield* Effect.promise(() => Bun.file(tracked).text())).toBe("User edit after files:false.\n")
        expect((yield* session.get(created.id)).revert).toBeUndefined()
      }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
    }),
  )

  it.live(
    "cancels user-backgrounded and directly backgrounded REPL jobs on revert without touching non-REPL jobs",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const session = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const repl = yield* CodeModeRepl.Service
        const created = yield* session.create({ location: { directory: AbsolutePath.make(tmp.path) } })
        const prompt = yield* session.prompt({ sessionID: created.id, text: "seed", resume: false })
        yield* SessionInbox.promote(database.db, bus, created.id, "steer")

        const userStarted = yield* Deferred.make<void>()
        const directStarted = yield* Deferred.make<void>()
        const runtime = CodeMode.make({
          tools: {
            waitUser: Tool.make({
              description: "wait",
              input: Schema.Struct({}),
              execute: () => Deferred.succeed(userStarted, undefined).pipe(Effect.andThen(Effect.never)),
            }),
            waitDirect: Tool.make({
              description: "wait",
              input: Schema.Struct({}),
              execute: () => Deferred.succeed(directStarted, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          },
        })

        const userRunID = "cm_user_bg"
        const directRunID = "cm_direct_bg"
        const plainRunID = "cm_plain_bg"
        try {
          yield* jobs.start({
            id: userRunID,
            type: "codemode",
            title: "user bg repl",
            recovery: { kind: "codemode", sessionID: created.id, jobID: userRunID },
            run: repl
              .program({
                db: database.db,
                sessionID: created.id,
                messageID: prompt.id,
                runID: userRunID,
                runtime,
                extensions: [],
                modeKey: "full:plain",
                code: "await tools.waitUser({})",
                bindings: undefined,
              })
              .run()
              .pipe(Effect.as("")),
          })
          const blocker = yield* jobs
            .block({ id: userRunID, sessionID: created.id })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(userStarted)
          // Ensure Session.background marks active REPL runs immediately before any waiter handles the wake.
          yield* session.background(created.id)
          expect(repl.backgroundRuns(created.id)).toContain(userRunID)
          expect(yield* Fiber.join(blocker)).toMatchObject({ type: "backgrounded" })

          yield* jobs.start({
            id: directRunID,
            type: "codemode",
            title: "direct bg repl",
            recovery: { kind: "codemode", sessionID: created.id, jobID: directRunID },
            run: repl
              .program({
                db: database.db,
                sessionID: created.id,
                messageID: prompt.id,
                runID: directRunID,
                runtime,
                extensions: [],
                modeKey: "full:plain",
                code: "await tools.waitDirect({})",
                bindings: undefined,
              })
              .run()
              .pipe(Effect.as("")),
          })
          yield* Deferred.await(directStarted)
          // Background directly without calling repl.markBackground.
          yield* jobs.background(directRunID)
          expect(repl.backgroundRuns(created.id)).not.toContain(directRunID)

          yield* jobs.start({
            id: plainRunID,
            type: "codemode",
            title: "non-repl bg",
            recovery: { kind: "codemode", sessionID: created.id, jobID: plainRunID },
            background: true,
            run: Effect.never,
          })

          yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id, files: false })

          expect((yield* jobs.get(userRunID))?.status).toBe("cancelled")
          expect((yield* jobs.get(directRunID))?.status).toBe("cancelled")
          expect((yield* jobs.get(plainRunID))?.status).toBe("running")
        } finally {
          yield* jobs.cancel(userRunID, { quiet: true })
          yield* jobs.cancel(directRunID, { quiet: true })
          yield* jobs.cancel(plainRunID, { quiet: true })
          repl.forget(created.id)
        }
      }).pipe(Effect.scoped),
  )
})

describe("Session.revert refused by a plugin", () => {
  // These boot a Location but watch no files, so the watcher is off, as in the other suites that boot one. Under Bun
  // 1.4.4 a native FSEvents subscribe, such as the config directory's, can stay unresolved on an idle event loop until a
  // timer wakes it, up to the watcher's 10 s subscribe timeout, and the Location's boot waits on it.
  const it = testEffect(
    AppNodeBuilder.build(nodes, [...replacements, Watcher.node.replace(Watcher.configured({ enabled: false }))]),
  )
  const claudeModel = Model.Ref.make({ providerID: Provider.ID.make("claude-agent"), id: Model.ID.make("haiku") })

  // A session whose one step edited a tracked file, ready to undo
  const edited = Effect.fn(function* (directory: string, model?: Model.Ref) {
    const file = path.join(directory, "tracked.txt")
    yield* Effect.promise(async () => {
      await fs.mkdir(directory)
      await Bun.write(file, "Original.\n")
      await $`git init -q`.cwd(directory).quiet()
      await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
    })
    const session = yield* Session.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const created = yield* session.create({ location: { directory: AbsolutePath.make(directory) }, model })
    const prompt = yield* session.prompt({ sessionID: created.id, text: "Edit the file", resume: false })
    yield* SessionInbox.promote(database.db, bus, created.id, "steer")
    const step = Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const snapshot = yield* Snapshot.Service
      const before = (yield* snapshot.capture())!
      const assistantMessageID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: created.id,
        assistantMessageID,
        agent: Agent.defaultID,
        model: model ?? { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
        snapshot: before,
        started: 0,
      })
      yield* Effect.promise(() => Bun.write(file, "Assistant edit.\n"))
      const after = (yield* snapshot.capture())!
      yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID: created.id,
        assistantMessageID,
        finish: "stop",
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        snapshot: after,
        files: yield* snapshot.files({ from: before, to: after }),
      })
    })
    return { created, prompt, file, step }
  })

  it.live(
    "triggers experimental.revert in the location scope, and a refusal fails before any file is restored",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const { created, prompt, file, step } = yield* edited(path.join(tmp.path, "project"))
        const session = yield* Session.Service
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          yield* step
          const seen: unknown[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "experimental.revert", (event) =>
            Effect.sync(() => {
              seen.push({ sessionID: event.sessionID, messageID: event.messageID })
              event.refuse = "Not here."
            }),
          )
          const refused = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id }).pipe(Effect.flip)
          expect(refused).toBeInstanceOf(Session.RevertRefusedError)
          expect(refused).toMatchObject({ sessionID: created.id, message: "Not here." })
          expect(seen).toEqual([{ sessionID: created.id, messageID: prompt.id }])
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("Assistant edit.\n")
          expect((yield* session.get(created.id)).revert).toBeUndefined()
        }).pipe(Effect.provide(locations.get(created.location)))
      }),
    { timeout: 15_000 },
  )

  it.live(
    "an undo staged in a session with a model while its plugins activate waits for them, so their refusal applies",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const { created, prompt, file, step } = yield* edited(path.join(tmp.path, "project"), claudeModel)
        const session = yield* Session.Service
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          yield* step
          // A restarted server: the refusing plugin registers its hook only once activation is under way.
          const plugins = yield* Plugin.Service
          const release = yield* plugins.hold()
          const staged = yield* session.revert
            .stage({ sessionID: created.id, messageID: prompt.id })
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
          yield* Effect.sleep("50 millis")
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "experimental.revert", (event) =>
            Effect.sync(() => {
              event.refuse = "Not here."
            }),
          )
          yield* release
          const refused = yield* Fiber.join(staged)
          expect(refused).toMatchObject({ _tag: "Session.RevertRefusedError", message: "Not here." })
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("Assistant edit.\n")
          expect((yield* session.get(created.id)).revert).toBeUndefined()
        }).pipe(Effect.provide(locations.get(created.location)))
      }),
    { timeout: 15_000 },
  )

  it.live(
    "refuses undo in a native claude-agent session with the fork hint, and stages it in default mode",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const { created, prompt, file, step } = yield* edited(path.join(tmp.path, "project"), claudeModel)
        const session = yield* Session.Service
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          yield* step
          // The claude-agent plugin's session hooks, over a provider whose harness each step sets. Its context holds
          // only what registering them reads.
          const hooks = yield* PluginHooks.Service
          const providers = yield* Provider.Service
          const context = {
            session: {
              hook: (name: "experimental.revert", callback: never, options: never) =>
                hooks.register("session", name, callback, options),
            },
            provider: {
              get: (input: { providerID: string }) =>
                providers
                  .get(Provider.ID.make(input.providerID))
                  .pipe(
                    Effect.flatMap((data) =>
                      data ? Effect.succeed({ data }) : Effect.fail(new Error(`No provider ${input.providerID}`)),
                    ),
                  ),
            },
          } as unknown as PluginContext
          yield* ClaudeSessionHooks.register(context, { compact: () => Effect.die("No compaction expected") })
          const harness = (value?: string) =>
            providers.transform((editor) => {
              editor.add({ info: Provider.Info.empty(claudeModel.providerID), models: [] })
              editor.update(claudeModel.providerID, (provider) => {
                provider.settings = value ? { harness: value } : {}
              })
            })

          yield* harness("native")
          const refused = yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id }).pipe(Effect.flip)
          expect(refused).toMatchObject({ _tag: "Session.RevertRefusedError", message: ClaudeSessionHooks.REVERT_REFUSAL })
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("Assistant edit.\n")

          yield* harness(undefined)
          yield* session.revert.stage({ sessionID: created.id, messageID: prompt.id })
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("Original.\n")
          expect((yield* session.get(created.id)).revert).toBeDefined()
        }).pipe(Effect.provide(locations.get(created.location)))
      }),
    { timeout: 15_000 },
  )
})
