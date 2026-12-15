import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  PendingNudges,
  RecallCorpusCache,
  RecallLedger,
  type GitMemoryRepo,
  type RecallCandidate,
} from "@oh-my-opencode/memory-core"

import { resolveV2MemoryIdentity } from "../identity"
import {
  createV2RecallCollector,
  resolveV2RecallOptions,
  type V2RecallCollector,
  type V2RecallOutcome,
} from "../recall"
import { prepareV2MemoryEngineSession } from "../store"
import { createKibitzerEventStream, type KibitzerEventStream } from "./events"
import { createV2KibitzerLifecycle, type V2KibitzerLifecycle, type V2KibitzerSessionApi } from "./sidecar"
import { createKibitzerSidecarTools } from "./tools"
import type { KibitzerBranchMessageLike } from "./tools/session-read"
import { createAcceptedNudgeCooldown } from "./wake-policy"

let scratch: string | undefined

afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

interface FakeSession {
  api: V2KibitzerSessionApi
  calls: Array<{ method: string; input?: unknown }>
  resolveWait(): void
  /**
   * Resolves once a wake is parked in `wait`, i.e. the wake is running and its child was prompted.
   * Rejects after 5s when none parked, so a wake that never started fails by name.
   */
  nextWait(): Promise<void>
  /** The child session id the most recent `create` returned. */
  lastChild(): string
}

/** What the fixtures thread into the fake session; the clock and RNG never depend on wall time. */
interface FakeSessionBehavior {
  assistantText?: string
  /** While set, `create` rejects, so every wake fails before a child exists. */
  createError?: Error
}

function fakeSession(behavior: FakeSessionBehavior): FakeSession {
  const calls: Array<{ method: string; input?: unknown }> = []
  let childCounter = 0
  let resolveWait: (() => void) | undefined
  const waitWaiters: Array<() => void> = []
  const api: V2KibitzerSessionApi = {
    create: async (input) => {
      if (behavior.createError !== undefined) throw behavior.createError
      childCounter += 1
      const id = `child-${childCounter}`
      calls.push({ method: "create", input })
      return { id }
    },
    prompt: async (input) => {
      calls.push({ method: "prompt", input })
      return {}
    },
    wait: async (input) => {
      calls.push({ method: "wait", input })
      for (const resolve of waitWaiters.splice(0)) resolve()
      await new Promise<void>((resolve) => {
        resolveWait = resolve
      })
    },
    context: async (input) => {
      calls.push({ method: "context", input })
      return [
        {
          type: "assistant",
          content: [{ type: "text", text: behavior.assistantText ?? "" }],
        },
      ]
    },
    remove: async (input) => {
      calls.push({ method: "remove", input })
      return {}
    },
    interrupt: async (input) => {
      calls.push({ method: "interrupt", input })
      return {}
    },
  }
  return {
    api,
    calls,
    resolveWait: () => resolveWait?.(),
    nextWait: () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no wake parked in wait within 5000ms")), 5000)
        waitWaiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      }),
    lastChild: () => `child-${childCounter}`,
  }
}

interface SidecarFixture {
  root: string
  fake: FakeSession
  ledger: RecallLedger
  pending: PendingNudges
  sidecarsDirectory: string
  offeredStore: Map<string, Set<string>>
  /** The accepted-nudge cooldown the lifecycle charges; readable through `charges()`. */
  cooldown: ReturnType<typeof createAcceptedNudgeCooldown>
  lifecycle: V2KibitzerLifecycle
  nudge: {
    execute(input: { path: string; hint: string }, context: { sessionID: string }): Promise<{ content: string }>
  }
  offer(stream: KibitzerEventStream, candidates?: readonly RecallCandidate[]): Promise<void>
}

interface SidecarFixtureBehavior extends FakeSessionBehavior {
  wakeDeadlineMs?: number
  sidecarMaxTotalMs?: number
  now?: () => number
  random?: () => number
}

/** The five member-scoped sidecar tools, routed to `lifecycle` by child session id. */
function sidecarTools(root: string, repo: GitMemoryRepo, lifecycle: V2KibitzerLifecycle) {
  return createKibitzerSidecarTools({
    workspaceRoot: root,
    memory: { repo, corpusCache: new RecallCorpusCache() },
    runtimeFor: (sessionID) => lifecycle.runtimeFor(sessionID),
  }).tools
}

function fixture(behavior: SidecarFixtureBehavior = {}): SidecarFixture {
  const root = mkdtempSync(join(tmpdir(), "omo-kibitzer-sidecar-"))
  scratch = root
  const ledger = new RecallLedger(join(root, "ledger"))
  mkdirSync(join(root, "pending"), { recursive: true })
  const pending = new PendingNudges(join(root, "pending"))
  const sidecarsDirectory = join(root, "sidecars")
  const fake = fakeSession(behavior)
  const offeredStore = new Map<string, Set<string>>()
  const cooldown = createAcceptedNudgeCooldown()
  const lifecycle = createV2KibitzerLifecycle({
    session: fake.api,
    sessionDirectory: root,
    deliveries: { ledger, pending, sidecarsDirectory },
    options: {
      agentId: "kibitzer-recall",
      ...(behavior.wakeDeadlineMs === undefined ? {} : { wakeDeadlineMs: behavior.wakeDeadlineMs }),
      ...(behavior.sidecarMaxTotalMs === undefined ? {} : { sidecarMaxTotalMs: behavior.sidecarMaxTotalMs }),
      ...(behavior.now === undefined ? {} : { now: behavior.now }),
      ...(behavior.random === undefined ? {} : { random: behavior.random }),
      logger: { warn: () => {} },
    },
    offered: {
      for: (sessionId) => offeredStore.get(sessionId) ?? new Set<string>(),
      delete: (sessionId, path) => offeredStore.get(sessionId)?.delete(path),
    },
    // Only "ses_parent" offers here, so this one cooldown stands in for the collector's per-session map.
    cooldown: { charge: () => cooldown.charge() },
  })
  const tools = sidecarTools(root, { lsTreeBlobs: async () => [] } as unknown as GitMemoryRepo, lifecycle)
  return {
    root,
    fake,
    ledger,
    pending,
    sidecarsDirectory,
    offeredStore,
    cooldown,
    lifecycle,
    nudge: tools[4] as unknown as SidecarFixture["nudge"],
    offer(stream, candidates = [{ path: "notes/tidepool.md", description: "the tidepool note", excerpt: "the tidepool note", score: 1 }]) {
      return lifecycle.offer({
        sessionId: "ses_parent",
        candidates,
        surfaced: new Set<string>(),
        maxItems: 2,
        branch: async () => [] as readonly KibitzerBranchMessageLike[],
        stream,
      })
    },
  }
}

function streamWithPrompt(text: string): KibitzerEventStream {
  const stream = createKibitzerEventStream()
  stream.onPrompt(text, [{ type: "user", text }])
  return stream
}

async function until(predicate: () => boolean, label: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms}ms: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function methodsOf(fake: FakeSession): string[] {
  return fake.calls.map((call) => call.method)
}

describe("V2 kibitzer sidecar lifecycle", () => {
  test("a wake with an accepted nudge delivers to the pending store and records completed", async () => {
    const f = fixture()
    f.offeredStore.set("ses_parent", new Set(["notes/tidepool.md"]))
    const offerPromise = f.offer(streamWithPrompt("what happens in the tidepool at dusk"))
    await until(() => methodsOf(f.fake).includes("prompt"), "prompt dispatched")
    const runtime = f.lifecycle.runtimeFor("child-1")
    expect(runtime).toBeDefined()
    const recorded = await f.nudge.execute(
      { path: "notes/tidepool.md", hint: "the note records the tidepool feeding schedule" },
      { sessionID: "child-1" },
    )
    expect(recorded.content).toContain("Nudge recorded")
    f.fake.resolveWait()
    await offerPromise
    const nudges = await f.pending.take("ses_parent")
    expect(nudges?.length).toBe(1)
    expect(nudges?.[0]?.path).toBe("notes/tidepool.md")
    const surfaced = await f.ledger.surfacedPaths("ses_parent")
    expect(surfaced.has("notes/tidepool.md")).toBe(true)
    expect(methodsOf(f.fake)).toContain("remove")
    expect(f.lifecycle.runtimeFor("child-1")).toBeUndefined()
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"completed"')
    expect(record).toContain("notes/tidepool.md")
    // A wake that delivered charges the accepted-nudge cooldown exactly once.
    expect(f.cooldown.charges()).toBe(1)
  })

  test("an unsettled wake hits the deadline, interrupts, records deadline, and un-offers its candidates", async () => {
    const f = fixture({ wakeDeadlineMs: 40 })
    f.offeredStore.set("ses_parent", new Set(["notes/tidepool.md"]))
    const offerPromise = f.offer(streamWithPrompt("deadline probe"))
    await offerPromise
    expect(methodsOf(f.fake)).toContain("interrupt")
    expect(methodsOf(f.fake)).toContain("remove")
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"deadline"')
    expect(f.lifecycle.runtimeFor("child-1")).toBeUndefined()
    // The removed child judged nothing, so its candidates go back to the pool;
    // nothing was delivered, so nothing is charged.
    expect(f.offeredStore.get("ses_parent")?.has("notes/tidepool.md")).toBe(false)
    expect(f.cooldown.charges()).toBe(0)
  })

  test("a silent judge keeps the child for follow-up and the second wake reuses it", async () => {
    const f = fixture({ assistantText: "I considered the candidates and chose silence." })
    const first = f.offer(streamWithPrompt("first probe"))
    await until(() => methodsOf(f.fake).filter((m) => m === "prompt").length === 1, "first prompt")
    f.fake.resolveWait()
    await first
    expect(methodsOf(f.fake)).not.toContain("remove")
    expect(f.lifecycle.runtimeFor("child-1")).toBeDefined()
    const record1 = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record1).toContain('"status":"silence"')
    const second = f.offer(streamWithPrompt("second probe"))
    await until(() => methodsOf(f.fake).filter((m) => m === "prompt").length === 2, "second prompt")
    const secondPrompt = f.fake.calls.find(
      (call, index) => call.method === "prompt" && f.fake.calls.slice(0, index).filter((c) => c.method === "prompt").length === 1,
    )
    expect((secondPrompt?.input as { text: string }).text).toContain("kibitzer-wake")
    expect(methodsOf(f.fake).filter((m) => m === "create").length).toBe(1)
    f.fake.resolveWait()
    await second
  })

  test("two empty replies fail the wake, un-offer the candidates, and back off", async () => {
    const f = fixture({ assistantText: "" })
    f.offeredStore.set("ses_parent", new Set(["notes/tidepool.md"]))
    const first = f.offer(streamWithPrompt("first empty"))
    await until(() => methodsOf(f.fake).includes("prompt"), "first prompt")
    f.fake.resolveWait()
    await first
    expect(f.offeredStore.get("ses_parent")?.has("notes/tidepool.md")).toBe(true)
    const second = f.offer(streamWithPrompt("second empty"))
    await until(() => methodsOf(f.fake).filter((m) => m === "prompt").length === 2, "second prompt")
    f.fake.resolveWait()
    await second
    expect(methodsOf(f.fake)).toContain("remove")
    expect(f.offeredStore.get("ses_parent")?.has("notes/tidepool.md")).toBe(false)
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"failed"')
    expect(record).toContain('"cause":"empty"')
    const createCount = methodsOf(f.fake).filter((m) => m === "create").length
    const third = f.offer(streamWithPrompt("third during backoff"))
    await third
    expect(methodsOf(f.fake).filter((m) => m === "create").length).toBe(createCount)
  })
})

describe("a sidecar offer that runs no wake", () => {
  const tidepool = {
    path: "notes/tidepool.md",
    description: "the tidepool note",
    excerpt: "the tidepool note",
    score: 1,
  }
  const harbor = { path: "notes/harbor.md", description: "the harbor note", excerpt: "the harbor note", score: 1 }
  const offered = (f: SidecarFixture): string[] => [...(f.offeredStore.get("ses_parent") ?? [])]

  test("hands back the candidates offered while a wake was running", async () => {
    const f = fixture()
    // given: the collector marked a candidate offered and the wake judging it is running
    f.offeredStore.set("ses_parent", new Set([tidepool.path]))
    const running = f.offer(streamWithPrompt("first probe"))
    await f.fake.nextWait()
    // when: a second trigger during that wake offers a candidate the running child never saw
    f.offeredStore.get("ses_parent")?.add(harbor.path)
    await f.offer(streamWithPrompt("second probe"), [harbor])
    // then: only the running wake's own candidate stays offered, before and after it settles
    expect(offered(f)).toEqual([tidepool.path])
    f.fake.resolveWait()
    await running
    expect(offered(f)).toEqual([tidepool.path])
  })

  test("hands back the candidates offered during backoff", async () => {
    let now = 1_000_000
    const f = fixture({ now: () => now, random: () => 0, createError: new Error("host refused the child") })
    // given: a failed wake returned its own candidate and started a 1s backoff
    f.offeredStore.set("ses_parent", new Set([tidepool.path]))
    await f.offer(streamWithPrompt("first probe"), [tidepool])
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"failed"')
    expect(offered(f)).toEqual([])
    // when: the next trigger's candidate arrives inside the backoff window
    now += 500
    f.offeredStore.set("ses_parent", new Set([harbor.path]))
    await f.offer(streamWithPrompt("during backoff"), [harbor])
    // then: no child was spawned for it and it is fresh again
    expect(methodsOf(f.fake)).not.toContain("prompt")
    expect(offered(f)).toEqual([])
  })

  test("hands back the candidates offered after the sidecar's lifetime budget was spent", async () => {
    let now = 1_000_000
    const f = fixture({ now: () => now, sidecarMaxTotalMs: 1_000 })
    // given: the sidecar (created on its first offer) has run one wake, and its whole-lifetime budget has elapsed
    f.offeredStore.set("ses_parent", new Set([tidepool.path]))
    const first = f.offer(streamWithPrompt("first probe"), [tidepool])
    await f.fake.nextWait()
    f.fake.resolveWait()
    await first
    const created = methodsOf(f.fake).filter((m) => m === "create").length
    // when: a later trigger offers a candidate the sidecar has no budget left to judge
    now += 1_001
    f.offeredStore.get("ses_parent")?.add(harbor.path)
    await f.offer(streamWithPrompt("too late"), [harbor])
    // then: no wake ran for it, and only the judged candidate stays offered
    expect(methodsOf(f.fake).filter((m) => m === "create").length).toBe(created)
    expect(offered(f)).toEqual([tidepool.path])
  })

  test("hands back the candidates offered after the sidecar was shut down", async () => {
    const f = fixture()
    // given: the sidecar delivered one wake, so it sits idle without a child and keeps the delivered candidate offered
    f.offeredStore.set("ses_parent", new Set([tidepool.path]))
    const first = f.offer(streamWithPrompt("first probe"), [tidepool])
    await f.fake.nextWait()
    const recorded = await f.nudge.execute(
      { path: tidepool.path, hint: "the note records the tidepool feeding schedule" },
      { sessionID: "child-1" },
    )
    expect(recorded.content).toContain("Nudge recorded")
    f.fake.resolveWait()
    await first
    expect(f.lifecycle.runtimeFor("child-1")).toBeUndefined()
    // when: the plugin shuts the lifecycle down, and a trigger already in flight offers to the disposed sidecar
    const shutdown = f.lifecycle.shutdown()
    f.offeredStore.get("ses_parent")?.add(harbor.path)
    await f.offer(streamWithPrompt("too late"), [harbor])
    await shutdown
    // then: no wake ran for it, and only the delivered candidate stays offered
    expect(methodsOf(f.fake).filter((m) => m === "create").length).toBe(1)
    expect(offered(f)).toEqual([tidepool.path])
  })
})

/**
 * The recall collector and the lifecycle wired the way memory/index.ts composes them: the per-session
 * offered pool (offeredFor / unoffer) and the per-session accepted-nudge cooldown (cooldownFor).
 */
interface WiredFixture {
  collector: V2RecallCollector
  fake: FakeSession
  behavior: FakeSessionBehavior
  /** The lifecycle's clock; advance it to leave a backoff window without sleeping. */
  clock: { now: number }
  /** Collects for `sessionId`, "ses_parent" by default. */
  collect(userText: string, sessionId?: string): Promise<V2RecallOutcome>
  /**
   * memory/index.ts: hand a waking decision's candidates to the sidecar of the session they were
   * collected for. Fails the test when it did not wake.
   */
  offer(outcome: V2RecallOutcome, stream: KibitzerEventStream): Promise<void>
  writeNote(path: string, body: string): Promise<void>
  nudge(path: string, hint: string): Promise<{ content: string }>
  /** Pending nudge paths of `sessionId`, "ses_parent" by default; reading them drains the file. */
  pendingPaths(sessionId?: string): Promise<string[]>
}

async function wiredFixture(behavior: FakeSessionBehavior = {}): Promise<WiredFixture> {
  const root = mkdtempSync(join(tmpdir(), "omo-kibitzer-wired-"))
  scratch = root
  const identity = resolveV2MemoryIdentity({ cwd: root, memoryDir: root })
  const engine = await prepareV2MemoryEngineSession(identity.id, identity.paths)
  const collector = createV2RecallCollector({
    repo: engine.repo,
    recallLedgerPath: identity.paths.recallLedger,
    options: resolveV2RecallOptions(undefined),
  })
  mkdirSync(identity.paths.recallPending, { recursive: true })
  const pending = new PendingNudges(identity.paths.recallPending)
  const fake = fakeSession(behavior)
  const clock = { now: 1_000_000 }
  const lifecycle = createV2KibitzerLifecycle({
    session: fake.api,
    sessionDirectory: root,
    deliveries: {
      ledger: new RecallLedger(identity.paths.recallLedger),
      pending,
      sidecarsDirectory: join(identity.paths.recall, "sidecars"),
    },
    options: { agentId: "kibitzer-recall", logger: { warn: () => {} }, now: () => clock.now, random: () => 0 },
    offered: {
      for: (sessionId) => collector.offeredFor(sessionId),
      delete: (sessionId, path) => collector.unoffer(sessionId, path),
    },
    cooldown: {
      charge: (sessionId) => collector.cooldownFor(sessionId).charge(),
    },
  })
  const tools = sidecarTools(root, engine.repo, lifecycle)
  const nudge = tools[4] as unknown as SidecarFixture["nudge"]
  return {
    collector,
    fake,
    behavior,
    clock,
    async collect(userText, sessionId = "ses_parent") {
      const outcome = await collector.collect("prompt", {
        sessionId,
        userTexts: [userText],
        toolTexts: [],
        entries: [],
      })
      if (outcome === undefined) throw new Error(`recall collection was skipped for: ${userText}`)
      return outcome
    },
    async offer(outcome, stream) {
      const { decision, collected } = outcome
      if (!decision.wake || collected === undefined) {
        throw new Error(`expected a wake decision, got ${JSON.stringify(decision)}`)
      }
      await lifecycle.offer({
        sessionId: collected.sessionId,
        candidates: decision.candidates,
        surfaced: collected.surfaced,
        maxItems: collected.maxItems,
        branch: async () => [] as readonly KibitzerBranchMessageLike[],
        stream,
      })
    },
    async writeNote(path, body) {
      const absolute = join(identity.paths.repo, path)
      mkdirSync(join(absolute, ".."), { recursive: true })
      writeFileSync(absolute, `---\ndescription: ${path}\n---\n\n${body}\n`)
      await engine.repo.commitWrite([path], `test: add ${path}`, engine.author)
    },
    nudge: (path, hint) => nudge.execute({ path, hint }, { sessionID: fake.lastChild() }),
    pendingPaths: async (sessionId = "ses_parent") => (await pending.take(sessionId)).map((entry) => entry.path),
  }
}

describe("the recall collector with the kibitzer lifecycle", () => {
  const lighthouse = "what does the lighthouse keeper do at night"
  const tidepool = "tell me about the tidepool octopus"
  const ferry = "when does the night ferry to the mainland depart"
  const glacier = "how thick is the glacier ice"

  function pathsOf(outcome: V2RecallOutcome): string[] {
    return outcome.decision.wake ? outcome.decision.candidates.map((candidate) => candidate.path) : []
  }

  /** One wake that delivers: prompts the child, records a nudge for `path`, settles. */
  async function deliverWake(f: WiredFixture, outcome: V2RecallOutcome, path: string, hint: string): Promise<void> {
    const wake = f.offer(outcome, streamWithPrompt(path))
    await f.fake.nextWait()
    expect((await f.nudge(path, hint)).content).toContain("Nudge recorded")
    f.fake.resolveWait()
    await wake
  }

  test("a candidate offered while a wake was running wakes the sidecar on the next trigger", async () => {
    const f = await wiredFixture()
    await f.writeNote("notes/lighthouse.md", "The lighthouse keeper trims the beacon wick after dusk.")
    await f.writeNote("notes/tidepool.md", "The tidepool octopus rearranges the shells quietly.")
    // given: the lighthouse wake is running when the tidepool note becomes a candidate
    const first = await f.collect(lighthouse)
    expect(pathsOf(first)).toEqual(["notes/lighthouse.md"])
    const running = f.offer(first, streamWithPrompt(lighthouse))
    await f.fake.nextWait()
    const during = await f.collect(tidepool)
    expect(pathsOf(during)).toEqual(["notes/tidepool.md"])
    await f.offer(during, streamWithPrompt(tidepool))
    f.fake.resolveWait()
    await running
    // then: the tidepool note is still fresh, and the next trigger's wake judges and delivers it
    const later = await f.collect(tidepool)
    expect(pathsOf(later)).toEqual(["notes/tidepool.md"])
    await deliverWake(f, later, "notes/tidepool.md", "the note records the tidepool feeding schedule")
    expect(await f.pendingPaths()).toEqual(["notes/tidepool.md"])
  })

  test("a candidate offered during backoff wakes the sidecar once the window has closed", async () => {
    const f = await wiredFixture({ createError: new Error("host refused the child") })
    await f.writeNote("notes/lighthouse.md", "The lighthouse keeper trims the beacon wick after dusk.")
    // given: the first wake failed before any child existed, which returns its candidate and starts a backoff
    await f.offer(await f.collect(lighthouse), streamWithPrompt(lighthouse))
    const retried = await f.collect(lighthouse)
    expect(pathsOf(retried)).toEqual(["notes/lighthouse.md"])
    // when: the retry trigger lands inside the backoff window
    f.clock.now += 500
    await f.offer(retried, streamWithPrompt(lighthouse))
    // then: the candidate is still fresh, and it wakes the sidecar once the window has closed
    const later = await f.collect(lighthouse)
    expect(pathsOf(later)).toEqual(["notes/lighthouse.md"])
    f.clock.now += 60_000
    delete f.behavior.createError
    await deliverWake(f, later, "notes/lighthouse.md", "the note records the lighthouse keeper's dusk routine")
    expect(await f.pendingPaths()).toEqual(["notes/lighthouse.md"])
  })

  test("after two wakes delivered a nudge, a fresh candidate is held back by the cooldown", async () => {
    const f = await wiredFixture({ assistantText: "I considered the candidates and chose silence." })
    // given: one silent wake, which is never charged, then two wakes that each delivered one nudge
    await f.writeNote("notes/lighthouse.md", "The lighthouse keeper trims the beacon wick after dusk.")
    const silent = f.offer(await f.collect(lighthouse), streamWithPrompt(lighthouse))
    await f.fake.nextWait()
    f.fake.resolveWait()
    await silent
    expect(f.collector.cooldownFor("ses_parent").charges()).toBe(0)
    await f.writeNote("notes/tidepool.md", "The tidepool octopus rearranges the shells quietly.")
    await deliverWake(
      f,
      await f.collect(tidepool),
      "notes/tidepool.md",
      "the note records the tidepool feeding schedule",
    )
    expect(f.collector.cooldownFor("ses_parent").charges()).toBe(1)
    await f.writeNote("notes/ferry.md", "The night ferry to the mainland departs at dawn.")
    await deliverWake(f, await f.collect(ferry), "notes/ferry.md", "the note records the night ferry departure time")
    expect(f.collector.cooldownFor("ses_parent").charges()).toBe(2)
    // then: the next fresh candidate is throttled until the ten-minute window slides
    await f.writeNote("notes/glacier.md", "The glacier ice folds blue light into its deepest layers.")
    expect((await f.collect(glacier)).decision).toEqual({ wake: false, reason: "cooldown" })
  })

  test("the cooldown is charged per session: two delivering wakes in one session leave another unthrottled", async () => {
    const f = await wiredFixture()
    await f.writeNote("notes/lighthouse.md", "The lighthouse keeper trims the beacon wick after dusk.")
    await f.writeNote("notes/tidepool.md", "The tidepool octopus rearranges the shells quietly.")
    // given: the first session spent both of its delivering wakes
    await deliverWake(
      f,
      await f.collect(lighthouse, "ses_one"),
      "notes/lighthouse.md",
      "the note records the lighthouse keeper's dusk routine",
    )
    await deliverWake(
      f,
      await f.collect(tidepool, "ses_one"),
      "notes/tidepool.md",
      "the note records the tidepool feeding schedule",
    )
    // when: a second session, which has delivered nothing, collects a fresh candidate
    const theirs = await f.collect(lighthouse, "ses_two")
    // then: the first session's charges do not throttle it, and its wake delivers
    expect(theirs.decision.wake).toBe(true)
    expect(pathsOf(theirs)).toEqual(["notes/lighthouse.md"])
    await deliverWake(f, theirs, "notes/lighthouse.md", "the note records the lighthouse keeper's dusk routine")
    expect(await f.pendingPaths("ses_two")).toEqual(["notes/lighthouse.md"])
    // and that charge landed on the second session's cooldown alone
    expect(f.collector.cooldownFor("ses_one").charges()).toBe(2)
    expect(f.collector.cooldownFor("ses_two").charges()).toBe(1)
  })
})
