import { Effect, Option, Redacted } from "effect"
import { EOL } from "node:os"
import { Commands, Server } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { Env } from "../../../env"
import { errorMessage } from "../../../util/error"
import { ClaudeImport } from "../../claude/import"

export default Runtime.handler(
  Commands.commands.claude.commands.import,
  Effect.fn("cli.claude.import")(function* (input) {
    const server = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
    const password = yield* Env.password
    const options = {
      configDir: Option.getOrUndefined(input.configDir),
      project: Option.getOrUndefined(input.project),
      since: Option.getOrUndefined(input.since),
      model: Option.getOrUndefined(input.model),
      stateDir: Option.getOrUndefined(input.stateDir),
      server: Option.getOrUndefined(server),
      password: password ? Redacted.value(password) : undefined,
    }
    yield* Effect.tryPromise({ try: () => ClaudeImport.run(options, ClaudeImport.host()), catch: (cause) => cause }).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          process.stderr.write(`Error: ${errorMessage(cause)}${EOL}`)
          process.exitCode = 1
        }),
      ),
    )
  }),
)
