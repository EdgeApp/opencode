export * as ClaudeProvider from "./provider.js"

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Cause, Effect, Fiber, Option, Schema, Semaphore, Stream, SubscriptionRef } from "effect"
import { Integration } from "../../../integration.js"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import type { ClaudeIO } from "./claude/io.js"
import { ClaudeProbe } from "./claude/probe.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeStatus } from "./claude/status.js"

export const ID = Provider.ID.claudeAgent
export const PACKAGE = "@opencode/claude-agent"

// The model list we keep between starts, so opencode can list models without running `claude`
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Schema.String),
  contextWindow: Schema.optionalKey(Schema.Number),
  resolvedModel: Schema.optionalKey(Schema.String),
  hidden: Schema.optionalKey(Schema.Boolean),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({
  priceSource: Schema.optionalKey(Provider.ID),
  models: Schema.Array(CatalogModel),
})
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"

// Mantle is Bedrock serving Anthropic's API, and opencode drops most of its `anthropic.…` IDs from Bedrock's list,
// so it uses Anthropic's prices.
const PRICE_SOURCES: Partial<Record<NonNullable<AccountInfo["apiProvider"]>, Provider.ID>> = {
  firstParty: Provider.ID.anthropic,
  anthropicAws: Provider.ID.anthropic,
  anthropicGoogleCloud: Provider.ID.anthropic,
  mantle: Provider.ID.anthropic,
  bedrock: Provider.ID.amazonBedrock,
  vertex: Provider.ID.googleVertex,
  foundry: Provider.ID.azure,
}

export const register = Effect.fn("ClaudeProvider.register")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  io: ClaudeIO.Interface,
) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  const current = { catalog: Option.getOrElse(saved, (): Catalog => ({ models: [] })) }

  yield* ctx.provider.transform((editor) => {
    const source = current.catalog.priceSource
    // Subscriptions still use Anthropic’s family metadata, but never its API prices.
    const catalog = editor.get(source ?? Provider.ID.anthropic)?.models
    editor.add({
      info: {
        id: ID,
        name: "Claude Agent",
        activation: "auto",
        package: Provider.aisdk(PACKAGE),
      },
      models: current.catalog.models.map((model) => toModel(model, catalog, !!source)),
    })
  })

  // Claude Code owns a native chat's context window and compacts it itself. With an unknown window (0), OpenCode never
  // starts its own compaction or trims output to fit one.
  yield* ctx.model.transform((models) => {
    if (models.provider.get(ID)?.provider.settings?.harness !== "native") return
    for (const model of models.list(ID)) model.limit = { ...model.limit, context: 0 }
  })

  const checked = new Set<string>()
  const scope = yield* Effect.scope
  const lock = yield* Semaphore.make(1)
  // Serialized: the startup connection applies its check's result too, before the provider becomes available.
  const update = (state: Stream.Success<typeof status.updates>) =>
    lock.withPermit(
      Effect.gen(function* () {
        // Another project folder may have saved IDs since this one loaded
        const stored = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
        const previous = Option.getOrElse(stored, () => current.catalog)
        // A live switch only measures one window. Its process's startup list may already be stale.
        const next = { priceSource: previous.priceSource, models: previous.models }
        if (state.type === "ready") {
          const baseURL = (yield* connection(ctx)).ANTHROPIC_BASE_URL ?? io.env().ANTHROPIC_BASE_URL
          next.priceSource = priceSource(state.probe.account, baseURL)
          next.models = fromClaude(state.probe.models, previous.models)
        }
        const context = state.context
        if (context) {
          // The chat and the picker can use different IDs for the same model.
          const resolved = next.models.find((model) => model.id === context.id)?.resolvedModel
          next.models = next.models.map((model) =>
            model.id === context.id || (resolved !== undefined && model.resolvedModel === resolved)
              ? { ...model, contextWindow: context.window }
              : model,
          )
        }
        const unknown = next.models.filter(
          (model) => !model.hidden && model.contextWindow === undefined && !checked.has(model.id),
        )
        if (state.type === "ready" && state.fromChat && unknown.length > 0) {
          for (const model of unknown) checked.add(model.id)
          yield* status.refresh().pipe(Effect.forkIn(scope))
        }
        if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
        current.catalog = next
        yield* ctx.storage.set(CATALOG_KEY, current.catalog)
        yield* ctx.provider.reload()
      }),
    )
  yield* status.updates.pipe(Stream.runForEach(update), Effect.forkScoped)

  // Without a saved list there is no model to pick, so the first message that would fill it can never be sent.
  if (current.catalog.models.length === 0 && (yield* ctx.integration.connection.active(ID))) {
    yield* status.refresh().pipe(Effect.forkScoped)
  }
  return { update }
})

// Each location loads the plugin, while the connections are the server's, so locations loading together connect once.
const startLock = Semaphore.makeUnsafe(1)
// A check that cannot run Claude Code (it times out under load, or `claude` is missing mid-update), or cannot save what
// it found, is tried again on the next event or step, up to this many times.
const START_CHECKS = 3

// A server configured for the native harness, as `claude accounts install` sets one up, has no one to connect it by
// hand. With no connection it checks Claude Code once its settings say native and connects through `methodID`, as
// connecting by hand does, when Claude Code reports a login. A logged-out account stays unconnected.
export const connectOnStart = Effect.fn("ClaudeProvider.connectOnStart")(function* (
  ctx: Context,
  status: ClaudeStatus.Interface,
  methodID: string,
  catalog: { readonly update: (state: Stream.Success<typeof status.updates>) => Effect.Effect<void> },
) {
  const scope = yield* Effect.scope
  const checked = { done: false, settled: false, failures: 0 }
  const failed = () => {
    checked.failures++
    checked.done = checked.failures >= START_CHECKS
  }
  const native = Effect.map(
    ctx.provider.get({ providerID: ID }).pipe(Effect.option),
    (provider) => Option.isSome(provider) && provider.value.data.settings?.harness === "native",
  )
  const check = startLock.withPermit(
    Effect.gen(function* () {
      if (checked.done) return
      if (!(yield* native)) return
      // Another location may have connected while this one waited for the permit.
      if (yield* ctx.integration.connection.active(ID)) {
        checked.done = true
        return
      }
      yield* status.refresh()
      const state = yield* SubscriptionRef.get(status.state)
      if (state.type !== "ready") return failed()
      if (!ClaudeProbe.isLoggedIn(state.probe.account) || (yield* ctx.integration.connection.active(ID))) {
        checked.done = true
        return
      }
      // The models are listed before the connection makes the provider available, so a step waiting below finds them.
      yield* catalog.update(state)
      yield* ctx.integration.connect.external({
        integrationID: Integration.ID.make(ID),
        methodID: Integration.MethodID.make(methodID),
      })
      checked.done = true
    }).pipe(
      // A check that could not save the models or connect is tried again like one that could not run Claude Code, and
      // the subscription below keeps running.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("connecting Claude on start failed", { cause }).pipe(Effect.andThen(Effect.sync(failed))),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          checked.settled = checked.done
        }),
      ),
    ),
  )
  // The config's settings arrive after this plugin registers, with a provider update.
  yield* ctx.event.subscribe({ types: ["config.updated", "provider.updated"] }).pipe(
    Stream.runForEach(() => check),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* check.pipe(Effect.forkScoped)
  // The first prompt to a location can arrive while its check runs, or before the settings that start it. A step on a
  // Claude model, or on none yet, waits for the check, bounded by its probe's timeouts, rather than find no model. The
  // check runs in the plugin's scope, so a step stopped meanwhile leaves it to finish. A check that could not run
  // Claude Code leaves the model unavailable, and the next step checks again until the checks run out.
  yield* ctx.session.hook("experimental.step", (event) =>
    Effect.gen(function* () {
      if (checked.settled || !(yield* native)) return
      // A session with no model, as a fresh service's first one is, may pick a Claude model once the check connects.
      const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
      const model = Option.getOrUndefined(session)?.model
      if (model !== undefined && model.providerID !== ID) return
      yield* check.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.await))
    }),
  )
})

export const connection = Effect.fn("ClaudeProvider.connection")(function* (ctx: Context) {
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  if (Option.isNone(provider)) return {}
  const info = provider.value.data
  return ClaudeQueryOptions.connectionEnv({ settings: info.settings, headers: info.headers, body: info.body })
})

export const configDirs = Effect.fn("ClaudeProvider.configDirs")(function* (ctx: Context) {
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  if (Option.isNone(provider)) return []
  return ClaudeQueryOptions.configDirs(provider.value.data.settings?.configDir)
})

// Claude Code lists Fable under whatever name the chat was started with, and each account caches its own list, while a
// chat or the config may hold any ID that was ever listed. So no ID is dropped, and a model already offered under one
// ID keeps it when Claude Code lists it under another.
// Chat initialization lists models without windows, so keep the saved measurements.
function fromClaude(models: readonly ClaudeProbe.Model[], saved: readonly CatalogModel[]): CatalogModel[] {
  // "default" follows Claude Code's own default, which can change under a running opencode session
  const listed = models.filter((model) => model.value !== "default")
  const result = new Map<string, CatalogModel>()
  for (const model of listed) {
    const own = saved.find((item) => item.id === model.value)
    const offered =
      own && !own.hidden
        ? undefined
        : saved.find(
            (item) =>
              !item.hidden &&
              item.resolvedModel !== undefined &&
              item.resolvedModel === model.resolvedModel &&
              // An alias that is still listed has moved to another version, and this row is the old one
              !listed.some((other) => other.value === item.id),
          )
    const entry = {
      id: model.value,
      name: model.displayName,
      efforts: model.supportedEffortLevels ?? [],
      contextWindow: model.contextWindow ?? (offered ?? own)?.contextWindow,
      resolvedModel: model.resolvedModel,
    }
    if (offered) result.set(offered.id, { ...entry, id: offered.id })
    result.set(entry.id, offered ? { ...entry, hidden: true } : entry)
  }
  for (const model of saved) {
    if (!result.has(model.id)) result.set(model.id, { ...model, hidden: true })
  }
  return [...result.values()]
}

// A subscription covers usage, and a custom base URL or an enterprise gateway can bill anything, so they show no cost.
function priceSource(account: AccountInfo, baseURL: string | undefined) {
  if (baseURL) return
  if (account.apiProvider === undefined) return
  if (account.apiProvider === "firstParty" && account.apiKeySource === undefined) return
  return PRICE_SOURCES[account.apiProvider]
}

// Claude Code's model list names a model by its `/model` picker label: "Opus 5.5", "Fable", "Sonnet 4.6 (1M context)".
// Every other provider says "Claude Opus 5.5", so a label that starts with a family gets the brand. A label that
// doesn't is a raw ID (`us.anthropic.claude-opus-4-6-v1` on Bedrock, Vertex or Foundry), a name the user set in
// `ANTHROPIC_DEFAULT_*_MODEL_NAME`, or one Anthropic's server sent, and stays as Claude Code gave it.
const FAMILY_LABEL = /^(Opus|Sonnet|Haiku|Fable|Mythos)\b/
const FAMILY_ALIAS = new RegExp(FAMILY_LABEL.source, "i")

function modelName(label: string) {
  return FAMILY_LABEL.test(label) ? `Claude ${label}` : label
}

function toModel(
  model: CatalogModel,
  catalog: ReadonlyMap<string, Model.Info> | undefined,
  billable: boolean,
): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(model.id))
  // The 1M context version's price tiers are on the base model
  const id = (model.resolvedModel ?? model.id).replace(/\[1m\]$/, "")
  // Mantle names models `anthropic.claude-…`, and Vertex lists current models as `claude-…@default`
  const listed = catalog?.get(id) ?? catalog?.get(id.replace(/^anthropic\./, "")) ?? catalog?.get(`${id}@default`)
  const preferred = listed?.experimental?.defaultVariant
  // A saved alias or provider-qualified ID may not have an exact catalog entry.
  const family = FAMILY_ALIAS.exec(id.replace(/^.*\bclaude-(?:\d+-)*/, ""))?.[1] ?? FAMILY_ALIAS.exec(model.id)?.[1]
  return {
    ...defaults,
    name: modelName(model.name),
    // The SDK reports context windows before a prompt, but not output limits. 0 means unknown in OpenCode.
    limit: { context: model.contextWindow ?? 1_000_000, output: 0 },
    family: listed?.family ?? (family ? Model.Family.make(`claude-${family.toLowerCase()}`) : undefined),
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    ...(preferred && model.efforts.includes(preferred) && { experimental: { defaultVariant: preferred } }),
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    cost: billable ? (listed?.cost ?? []) : [],
    // opencode keeps a deprecated model out of its pickers and still runs chats on it
    status: model.hidden ? "deprecated" : defaults.status,
  }
}
