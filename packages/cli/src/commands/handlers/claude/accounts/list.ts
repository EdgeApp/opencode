import { Option } from "effect"
import { Commands } from "../../../commands"
import { Runtime } from "../../../../framework/runtime"
import { ClaudeAccounts } from "../../../claude/accounts"
import { run } from "./common"

export default Runtime.handler(Commands.commands.claude.commands.accounts.commands.list, (input) =>
  run(ClaudeAccounts.list, {
    root: Option.getOrUndefined(input.root),
    stateDir: Option.getOrUndefined(input.stateDir),
  }),
)
