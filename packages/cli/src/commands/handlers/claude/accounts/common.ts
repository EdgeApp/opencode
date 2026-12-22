import { Effect } from "effect"
import { EOL } from "node:os"
import { errorMessage } from "../../../../util/error"
import { ClaudeAccounts } from "../../../claude/accounts"

/** Runs one `claude accounts` command on this machine, reporting a failure on stderr with exit code 1. */
export function run(
  command: (options: ClaudeAccounts.Options, host: ClaudeAccounts.Host) => Promise<void>,
  options: ClaudeAccounts.Options,
) {
  return Effect.tryPromise({ try: () => command(options, ClaudeAccounts.host()), catch: (cause) => cause }).pipe(
    Effect.catch((cause) =>
      Effect.sync(() => {
        process.stderr.write(`Error: ${errorMessage(cause)}${EOL}`)
        process.exitCode = 1
      }),
    ),
  )
}
