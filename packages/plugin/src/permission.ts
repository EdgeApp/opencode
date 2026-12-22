import { Agent } from "@opencode/schema/agent"
import { Permission } from "@opencode/schema/permission"
import type { Effect } from "effect"
import { Schema } from "effect"

export const AssertInput = Schema.Struct({
  sessionID: Permission.Request.fields.sessionID,
  agent: Agent.ID.pipe(Schema.optional),
  action: Permission.Request.fields.action,
  resources: Permission.Request.fields.resources,
  save: Permission.Request.fields.save,
  metadata: Permission.Request.fields.metadata,
  source: Permission.Request.fields.source,
})
export interface AssertInput extends Schema.Schema.Type<typeof AssertInput> {}

/** Options for `assert`. `locate` finds the request's source, run only when the user will be asked. */
export interface AssertOptions {
  readonly locate?: Effect.Effect<Permission.Source | undefined>
}
