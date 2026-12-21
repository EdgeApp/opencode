import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Context, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const REFUSAL = "Undo is off for this session. Fork it instead."

it.live(
  "answers 409 SessionRevertRefusedError with the refusal when a plugin refuses a revert",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-revert-refused-")
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: tmp.path, project: false },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* Context.get(server.context, SdkPlugins.Service).register(
        Plugin.define({
          id: "refuses-revert",
          effect: (ctx) =>
            ctx.session
              .hook("experimental.revert", (event) =>
                Effect.sync(() => {
                  event.refuse = REFUSAL
                }),
              )
              .pipe(Effect.asVoid),
        }),
      )
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => server.handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const session = yield* Effect.promise(async () => {
        const template = await client.session.create({ title: "Refused undo", location: { directory: tmp.path } })
        return client.experimental.session.import({
          info: { ...template, id: Session.ID.create() },
          messages: [{ id: "msg_a", type: "user", text: "Edit the file", time: { created: 100 } }],
        })
      })
      // Undo does not wait for plugins, as a session with history has had its steps run through them.
      yield* server.pluginsLoaded(session.location.directory)
      const result = yield* Effect.promise(async () => {
        const response = await server.handler(
          new Request(`http://opencode.local/api/session/${session.id}/revert/stage`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ messageID: "msg_a" }),
          }),
        )
        return { sessionID: session.id, status: response.status, body: await response.json() }
      })
      expect(result.status).toBe(409)
      expect(result.body).toMatchObject({
        _tag: "SessionRevertRefusedError",
        sessionID: result.sessionID,
        message: REFUSAL,
      })
    }),
  15_000,
)
