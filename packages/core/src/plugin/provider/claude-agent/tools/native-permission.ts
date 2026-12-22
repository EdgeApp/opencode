export * as NativePermission from "./native-permission.js"

import path from "node:path"
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk"
import type { PermissionEvaluation } from "@opencode/plugin/effect/permission"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { ClaudeNative } from "@opencode/util/claude-native"
import { Cause, Effect, Exit, Option } from "effect"
import type { Form } from "../../../../form.js"
import { Permission } from "../../../../permission.js"
import type { CallLink } from "./call-link.js"
import { NativeQuestion } from "./native-question.js"

export const REJECTED = "The user rejected this tool call"

// Top-level calls the user plainly rejected, until the stream settles them. Claude's tool use IDs are unique.
const rejected = new Set<string>()
// Answers are read back within their own turn's stream, so this many is far past any real backlog.
const MAX_REMEMBERED = 256

// Keeps the call, dropping the oldest past the bound so a server's long run cannot grow the set.
function remember(set: Set<string>, toolUseID: string) {
  set.add(toolUseID)
  if (set.size > MAX_REMEMBERED) set.delete(set.values().next().value!)
}

// Whether the user plainly rejected the call, which stopped Claude's turn. The first check forgets it.
export function wasRejected(toolUseID: string) {
  return rejected.delete(toolUseID)
}

// What a native Claude process needs to ask in OpenCode: the chat it belongs to and OpenCode's permission and form
// services. It lives as long as the process, so prompts keep working after OpenCode reconnects.
export interface Bridge {
  readonly sessionID: string
  readonly directory: string
  readonly assert: Context["permission"]["assert"]
  readonly forms: Pick<Form.Interface, "ask">
  // The OpenCode message and tool call holding Claude's call, so clients can find the message a request belongs to
  readonly link?: (callID: string) => Effect.Effect<CallLink.Link | undefined>
  // Runs an ask; the signal is Claude Code's, which fires when it no longer needs the answer.
  readonly run: <A>(effect: Effect.Effect<A>, signal: AbortSignal) => Promise<A>
}

export type Options = Parameters<CanUseTool>[2]
type AssertInput = Parameters<Context["permission"]["assert"]>[0]

// The permission request OpenCode's own tool of the same kind makes, so the dock draws Claude's prompt the same way.
export function describe(
  directory: string,
  toolName: string,
  input: Record<string, unknown>,
): Pick<AssertInput, "action" | "resources" | "save"> & { readonly mapped: boolean } {
  const text = (key: string) =>
    typeof input[key] === "string" && input[key] !== "" ? (input[key] as string) : undefined
  const resources = (value: string | undefined) => (value === undefined ? [toolName] : [value])
  // ExitPlanMode's plan is the input of the call already on the timeline; approving it accepts the plan.
  if (toolName === "ExitPlanMode") return { action: toolName, resources: ["plan"], save: undefined, mapped: false }
  const call = ClaudeNative.tool(toolName, input)
  switch (call.name) {
    case "edit":
    case "write": {
      const file = text("file_path")
      // OpenCode's edit, write and patch tools all ask with `edit`, so one always rule covers Edit and Write.
      return { action: "edit", resources: resources(file && resource(directory, file)), save: ["*"], mapped: true }
    }
    case "shell": {
      const command = text("command")
      return { action: "shell", resources: resources(command), save: command ? [command] : undefined, mapped: true }
    }
    case "webfetch": {
      const url = text("url")
      return { action: "webfetch", resources: resources(url), save: url ? Permission.site(url) : ["*"], mapped: true }
    }
    case "websearch":
      return { action: "websearch", resources: resources(text("query")), save: ["*"], mapped: true }
    case "skill": {
      const skill = text("skill")
      return { action: "skill", resources: resources(skill), save: skill ? [skill] : undefined, mapped: true }
    }
  }
  return { action: toolName, resources: [toolName], save: ["*"], mapped: false }
}

// A file inside the chat's directory is named relative to it, as OpenCode's own file tools name it.
function resource(directory: string, file: string) {
  const absolute = path.resolve(directory, file)
  const relative = path.relative(directory, absolute)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return absolute
  return relative
}

export const request = (bridge: Bridge, toolName: string, input: Record<string, unknown>, options: Options) => {
  const described = describe(bridge.directory, toolName, input)
  const claude = { tool: toolName, input, suggestions: options.suggestions }
  return answer(
    bridge.assert(
      {
        sessionID: Session.ID.make(bridge.sessionID),
        action: described.action,
        resources: described.resources,
        save: described.save,
        // The dock shows an unmapped tool's top-level input as argument lines, as for MCP calls.
        metadata: described.mapped
          ? { [Provider.ID.claudeAgent]: claude }
          : { [Provider.ID.claudeAgent]: claude, input },
      },
      locate(bridge, options),
    ),
    toolName,
    input,
    options,
  )
}

// Only a request the user sees looks up its call's message. A subagent's calls never reach OpenCode's stream.
function locate(bridge: Bridge, options: Options): Permission.AssertOptions | undefined {
  const link = bridge.link
  if (!link || options.agentID !== undefined) return undefined
  return {
    locate: link(options.toolUseID).pipe(
      Effect.map((found) => found && { type: "tool" as const, messageID: found.messageID, id: found.id }),
    ),
  }
}

// Allowed: Claude runs the call as it asked. Feedback or a deny rule: Claude goes on with the reason. A plain rejection
// (a defect from OpenCode, so it ends the step) stops Claude's turn.
const answer = (
  assert: Effect.Effect<void, { readonly message: string }>,
  toolName: string,
  input: Record<string, unknown>,
  options: Options,
) =>
  assert.pipe(
    Effect.exit,
    Effect.map((exit): PermissionResult => {
      if (Exit.isSuccess(exit)) {
        // Accepting a plan leaves plan mode, as Claude Code's own prompt does, with the mode change it suggested.
        const modes = toolName === "ExitPlanMode" ? options.suggestions?.filter((item) => item.type === "setMode") : []
        return { behavior: "allow", updatedInput: input, ...(modes?.length ? { updatedPermissions: modes } : {}) }
      }
      const failure = Cause.findErrorOption(exit.cause)
      if (Option.isSome(failure)) return { behavior: "deny", message: failure.value.message }
      // A subagent's calls never reach OpenCode's stream, so only the chat's own are remembered.
      if (options.agentID === undefined) remember(rejected, options.toolUseID)
      return { behavior: "deny", message: REJECTED, interrupt: true }
    }),
  )

// Whether the request is one Claude Code raised through `canUseTool` (every such request carries Claude's call).
export function raised(metadata: Record<string, unknown> | undefined) {
  return metadata?.[Provider.ID.claudeAgent] !== undefined
}

// Claude Code's own permission mode and settings decide whether to ask. Once Claude asks, only an "always" saved
// earlier through OpenCode's prompt answers for the user: an agent's default allow rules (the Build agent allows
// edits) must not approve it silently. Deny rules still win, as OpenCode evaluates them before this hook.
export const evaluate =
  (saved: () => Effect.Effect<Permission.Ruleset>, options?: Permission.Policy.EvaluateOptions) =>
  (event: PermissionEvaluation) =>
    Effect.gen(function* () {
      if (event.effect !== "allow" || !raised(event.metadata)) return
      const policy = Permission.Policy.fromRules(yield* saved())
      if (Permission.Policy.evaluateAll(policy, event.action, event.resources, options) === "allow") return
      event.effect = "ask"
    })

// Every native permission mode installs this. Bypass mode still calls it for the tools that need the user's answer.
export function canUseTool(bridge: Bridge): (...args: Parameters<CanUseTool>) => Promise<PermissionResult> {
  return (toolName, input, options) => {
    const asked =
      toolName === NativeQuestion.TOOL
        ? NativeQuestion.ask(bridge, input, options)
        : request(bridge, toolName, input, options)
    // Claude stopped waiting, or the ask could not be served: the call stops Claude's turn as a plain rejection or
    // dismissal does, and is remembered the same way so the turn ends quietly.
    return bridge.run(asked, options.signal).catch((): PermissionResult => {
      const question = toolName === NativeQuestion.TOOL
      if (options.agentID === undefined) {
        if (question) NativeQuestion.dismiss(options.toolUseID)
        else remember(rejected, options.toolUseID)
      }
      return { behavior: "deny", message: question ? NativeQuestion.DISMISSED : REJECTED, interrupt: true }
    })
  }
}
