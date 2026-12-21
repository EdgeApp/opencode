export * as ClaudeAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Result } from "effect"
import { ClaudeAccounts } from "./claude/accounts.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeSessions } from "./claude/sessions.js"
import { ClaudeAgentLanguageModel } from "./language-model/claude-agent-language-model.js"
import { ClaudeProvider } from "./provider.js"

export const register = Effect.fn("ClaudeAISDK.register")(function* (ctx: Context, sessions: ClaudeSessions.Interface) {
  const context = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(context)
  const accounts = ClaudeAccounts.make({ sessions, storage: ctx.storage })
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== ClaudeProvider.PACKAGE) return
        // opencode spreads the model's settings into options, next to the configured headers and body
        const connection = ClaudeQueryOptions.connectionEnv({
          settings: evt.options,
          headers: evt.options.headers,
          body: evt.options.body,
        })
        const configDirs = ClaudeQueryOptions.configDirs(evt.options.configDir)
        const native = ClaudeQueryOptions.native(evt.options)
        // A setting with an unknown value fails each request with the reason, as an unknown effort does.
        const dependencies: ClaudeAgentLanguageModel.Dependencies = {
          run: (request, signal) =>
            Result.isFailure(native)
              ? Promise.reject(native.failure)
              : run(accounts.run(request, configDirs), { signal }),
        }
        const settings = Result.getOrUndefined(native)
        evt.sdk = {
          languageModel: (modelID: string) =>
            new ClaudeAgentLanguageModel.Model(modelID, dependencies, connection, settings),
        }
      }),
    { providerID: ClaudeProvider.ID },
  )
})
