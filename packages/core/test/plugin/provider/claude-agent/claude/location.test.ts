import { expect } from "bun:test"
import { Clock, Context, Duration, Effect, Layer, Schedule } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationActivity } from "@opencode/core/location-activity"
import { LocationLifecycle } from "@opencode/core/location-lifecycle"
import { LocationServiceMap } from "@opencode/core/location-services"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { tempGlobalLayer } from "../../../../fixture/global"
import { offlineModels } from "../../../../fixture/models"
import { tmpdirScoped } from "../../../../fixture/tmpdir"
import { testEffect } from "../../../../lib/effect"
import { FakeClaude } from "../lib/fake-claude"
import { TestSessions } from "../lib/sessions"

// The location idle timeout, and a clock that only the test moves past it (see location-retain.test.ts).
const timeToLive = Duration.minutes(1)
const idle = { millis: 0 }
const live = Clock.Clock.defaultValue()
const activityClock: Clock.Clock = {
  currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + idle.millis,
  currentTimeMillis: Effect.sync(() => live.currentTimeMillisUnsafe() + idle.millis),
  currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe() + BigInt(idle.millis) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => live.currentTimeNanosUnsafe() + BigInt(idle.millis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: live.monotonicTimeNanos,
  sleep: (duration) => live.sleep(duration),
}

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Session.node, LocationServiceMap.node, LocationActivity.node]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      LocationActivity.node.replace(
        makeGlobalNode({
          service: LocationActivity.Service,
          layer: LocationActivity.layer({ timeToLive, sweepInterval: "100 millis" }).pipe(
            Layer.provide(Layer.succeed(Clock.Clock, activityClock)),
          ),
          deps: [Bus.node, Job.node, LocationServiceMap.node, SessionExecution.node, SessionStore.node],
        }),
      ),
    ],
  ),
)

const until = (check: Effect.Effect<boolean>) =>
  check.pipe(
    Effect.flatMap((done) => (done ? Effect.void : Effect.fail("pending"))),
    Effect.retry(Schedule.spaced("50 millis")),
    Effect.timeout("10 seconds"),
    Effect.orDie,
  )

it.live(
  "a location with a live native Claude process outlives its idle timeout until the process idles out",
  () =>
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      const dir = yield* tmpdirScoped()
      const location = LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(dir.path) }))
      const lifecycle = Context.get(
        yield* locations.contextEffect(location).pipe(Effect.scoped),
        LocationLifecycle.Service,
      )
      const claude = FakeClaude.make([
        FakeClaude.expectStartup(),
        FakeClaude.expectTurn(),
        FakeClaude.expectInterrupt(),
      ])
      // The process idles out after one second.
      const settings = { harness: "native", idleDays: 1000 / ClaudeQueryOptions.DAY_MS }
      const test = yield* TestSessions.start(claude, TestSessions.storage(), settings, lifecycle.retain)
      expect(lifecycle.isRetained()).toBe(false)
      yield* TestSessions.reply(test.model, TestSessions.prompt("Remember the marker COPPER-OTTER."))
      expect(lifecycle.isRetained()).toBe(true)

      // Several sweeps each find the location a whole timeout idle, and keep it with its process.
      for (const _ of [0, 1, 2]) {
        idle.millis += Duration.toMillis(timeToLive)
        yield* Effect.sleep("150 millis")
      }
      expect(yield* locations.has(location)).toBe(true)
      expect(lifecycle.isClosed()).toBe(false)

      yield* Effect.promise(() => claude.runs[0]!.closed)
      yield* until(Effect.sync(() => !lifecycle.isRetained()))
      yield* until(
        Effect.sync(() => {
          idle.millis += Duration.toMillis(timeToLive)
        }).pipe(
          Effect.andThen(locations.has(location)),
          Effect.map((has) => !has),
        ),
      )
      expect(lifecycle.isClosed()).toBe(true)
      yield* test.registry.close()
      claude.check()
    }),
  30_000,
)
