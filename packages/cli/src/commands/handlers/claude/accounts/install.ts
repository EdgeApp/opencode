import { Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { ClaudeAccounts } from "../../../claude/accounts"
import { run } from "./common"

export default Runtime.handler(Commands.commands.claude.commands.accounts.commands.install, (input) =>
  run(ClaudeAccounts.install, {
    root: Option.getOrUndefined(input.root),
    stateDir: Option.getOrUndefined(input.stateDir),
    only: input.only,
    basePort: input.basePort,
    binary: Option.getOrUndefined(input.binary),
    permissionMode: input.permissionMode,
  }),
)
