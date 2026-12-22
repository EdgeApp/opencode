import { define } from "@opencode/plugin/effect/plugin"
import { Session } from "@opencode/schema/session"
import { Effect, Option, Stream } from "effect"
import { ClaudeAccounts } from "./claude/accounts.js"
import { ClaudeIO } from "./claude/io.js"
import { ClaudeSessions } from "./claude/sessions.js"
import { ClaudeStatus } from "./claude/status.js"
import { ClaudeAISDK } from "./aisdk.js"
import { ClaudeInstructions } from "./instructions.js"
import { ClaudeIntegration } from "./integration.js"
import { ClaudeProvider } from "./provider.js"
import { ClaudeSessionHooks } from "./session.js"
import { CallLink } from "./tools/call-link.js"
import { NativePermission } from "./tools/native-permission.js"
import { ClaudeWebSearchProvider } from "./websearch.js"
import { Database } from "../../../database/database.js"
import { Environment } from "../../../environment/index.js"
import { Form } from "../../../form.js"
import { LocationLifecycle } from "../../../location-lifecycle.js"
import { Permission } from "../../../permission.js"
import { PermissionSaved } from "../../../permission/saved.js"
import type { PluginInternal } from "../../internal.js"

export const ID = "opencode.provider.claude-agent"

// Tests pass a fake ClaudeIO here. The registry lives outside setup's scope, so a reload can adopt its processes.
// Restart tests pass their own and close it, as an exiting opencode would.
export const make = (io: ClaudeIO.Interface, registry = ClaudeSessions.registry()) =>
  define({
    id: ID,
    effect: Effect.fn("ClaudeAgent.Plugin")(function* (ctx) {
      // Claude Agent runs the local `claude` binary, so skip it where opencode cannot start local processes.
      const environment = yield* Effect.serviceOption(Environment.Service)
      const remote = Option.isSome(environment) && !environment.value.local
      if (remote) return

      const status = yield* ClaudeStatus.make(
        io,
        () => ClaudeProvider.connection(ctx),
        () => ClaudeProvider.configDirs(ctx),
      )
      const lifecycle = yield* Effect.serviceOption(LocationLifecycle.Service)
      // The plugin is internal, so native chats show Claude's questions with core's form service, as the question tool does.
      const forms = yield* Form.Service
      // A prompt Claude Code raised is settled only by an "always" saved through OpenCode's prompt, not agent defaults.
      const saved = yield* PermissionSaved.Service
      // Links Claude's questions and approvals to the message holding their call, as OpenCode's own tools link theirs.
      const database = yield* Database.Service
      yield* ctx.permission.hook(
        "evaluate",
        NativePermission.evaluate(
          () =>
            saved
              .list({ projectID: ctx.location.project.id })
              .pipe(
                Effect.map((items) =>
                  items.map((item) => ({ action: item.action, resource: item.resource, effect: "allow" as const })),
                ),
              ),
          yield* Permission.evaluateOptions,
        ),
      )
      const sessions = yield* registry.attach({
        io,
        status,
        storage: ctx.storage,
        directory: ctx.location.directory,
        retain: Option.getOrUndefined(Option.map(lifecycle, (service) => service.retain)),
        ask: {
          assert: ctx.permission.assert,
          forms,
          link: (sessionID, callID) => CallLink.locate(database.db, sessionID, callID),
        },
        session: {
          compact: (sessionID) => ctx.session.compact({ sessionID: Session.ID.make(sessionID) }),
          synthetic: (notice) => ctx.session.synthetic({ ...notice, sessionID: Session.ID.make(notice.sessionID) }),
          metadata: (sessionID) =>
            ctx.session.get({ sessionID: Session.ID.make(sessionID) }).pipe(Effect.map((session) => session.metadata)),
          setMetadata: (sessionID, metadata) =>
            ctx.session.update({ sessionID: Session.ID.make(sessionID), metadata: metadata as Session.Metadata }),
        },
      })
      yield* ctx.event
        .subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
          ],
        })
        .pipe(
          Stream.runForEach((event) => {
            if (event.type !== "session.deleted") return sessions.idle(event.data.sessionID)
            return Effect.andThen(
              sessions.remove(event.data.sessionID),
              ctx.storage.remove(ClaudeAccounts.key(event.data.sessionID)),
            )
          }),
          Effect.forkScoped({ startImmediately: true }),
        )
      // A finished subagent is rarely messaged again, so its process stops without waiting for IDLE_MS.
      // Background work, its own or a descendant's, wakes it again, so its process stays until none is left.
      yield* ctx.session.hook("experimental.idle", (event) =>
        Effect.gen(function* () {
          if (event.background.length > 0) return
          const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
          if (Option.isSome(session) && session.value.parentID) yield* sessions.retire(event.sessionID)
        }),
      )
      const catalog = yield* ClaudeProvider.register(ctx, status, io)
      yield* ClaudeIntegration.register(ctx, status)
      yield* ClaudeProvider.connectOnStart(ctx, status, ClaudeIntegration.METHOD_ID, catalog)
      yield* ClaudeAISDK.register(ctx, sessions)
      yield* ClaudeSessionHooks.register(ctx, sessions)
      yield* ClaudeInstructions.register(ctx)
      yield* ClaudeWebSearchProvider.register(ctx, io)
    }),
  } satisfies PluginInternal.InternalPlugin)

export const ClaudeAgentPlugin = make(ClaudeIO.real)
