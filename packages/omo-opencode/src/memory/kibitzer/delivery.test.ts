import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PendingNudges, type RecallNudge } from "@oh-my-opencode/memory-core"

import { createV2KibitzerDelivery, type V2KibitzerDeliverySessionApi } from "./delivery"

let scratchRoot: string

const NUDGES: RecallNudge[] = [
  { path: "notes/harbor-ferry.md", hint: "The night ferry departs after the second lantern blink." },
]

interface SyntheticCall {
  sessionID: string
  text: string
  description?: string
  delivery?: string
}

function fakeSession(calls: SyntheticCall[], failure?: Error): V2KibitzerDeliverySessionApi {
  return {
    async synthetic(input) {
      if (failure !== undefined) throw failure
      calls.push({ ...input, description: input.description, delivery: input.delivery })
      return { id: "synthetic" }
    },
  }
}

beforeAll(() => {
  scratchRoot = mkdtempSync(join(tmpdir(), "omo-delivery-test-"))
})

afterAll(() => {
  rmSync(scratchRoot, { recursive: true, force: true })
})

describe("kibitzer nudge delivery", () => {
  test("no pending nudges drain nothing", async () => {
    const calls: SyntheticCall[] = []
    const pending = new PendingNudges(join(scratchRoot, "empty", "pending"))
    const delivery = createV2KibitzerDelivery({ pending, session: fakeSession(calls) })
    const delivered = await delivery.drainForPrompt("ses_none")
    expect(delivered).toBe(false)
    expect(calls.length).toBe(0)
  })

  test("drainForPrompt submits a steering synthetic and consumes the pending file", async () => {
    const calls: SyntheticCall[] = []
    const pending = new PendingNudges(join(scratchRoot, "drain", "pending"))
    await pending.write("ses_drain", NUDGES)
    const delivery = createV2KibitzerDelivery({ pending, session: fakeSession(calls) })
    const delivered = await delivery.drainForPrompt("ses_drain")
    expect(delivered).toBe(true)
    expect(calls.length).toBe(1)
    const [call] = calls
    if (call === undefined) throw new Error("Expected drainForPrompt to submit one synthetic message")
    expect(call.sessionID).toBe("ses_drain")
    expect(call.delivery).toBe("steer")
    expect(call.text).toContain('<recalled-memory source="[[notes/harbor-ferry.md]]">')
    expect(call.text).toContain("The night ferry departs after the second lantern blink.")
    expect(await pending.take("ses_drain")).toEqual([])
  })

  test("a failed submission restores the pending nudges", async () => {
    const calls: SyntheticCall[] = []
    const pending = new PendingNudges(join(scratchRoot, "restore", "pending"))
    await pending.write("ses_restore", NUDGES)
    const warnings: string[] = []
    const delivery = createV2KibitzerDelivery({
      pending,
      session: fakeSession(calls, new Error("session busy")),
      logger: { warn: (message) => warnings.push(message) },
    })
    const delivered = await delivery.steerAfterToolResult("ses_restore")
    expect(delivered).toBe(false)
    expect(warnings.length).toBe(1)
    const restored = await pending.take("ses_restore")
    expect(restored).toEqual(NUDGES)
  })

  test("onCompaction retracts the pending file", async () => {
    const calls: SyntheticCall[] = []
    const pending = new PendingNudges(join(scratchRoot, "retract", "pending"))
    await pending.write("ses_retract", NUDGES)
    const delivery = createV2KibitzerDelivery({ pending, session: fakeSession(calls) })
    await delivery.onCompaction("ses_retract")
    expect(await pending.take("ses_retract")).toEqual([])
    expect(calls.length).toBe(0)
  })

  test("concurrent tool-result steers submit a pending nudge only once", async () => {
    const calls: SyntheticCall[] = []
    const pending = new PendingNudges(join(scratchRoot, "concurrent", "pending"))
    await pending.write("ses_parallel", NUDGES)
    const delivery = createV2KibitzerDelivery({ pending, session: fakeSession(calls) })
    const results = await Promise.all([
      delivery.steerAfterToolResult("ses_parallel"),
      delivery.steerAfterToolResult("ses_parallel"),
      delivery.steerAfterToolResult("ses_parallel"),
      delivery.steerAfterToolResult("ses_parallel"),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(calls).toHaveLength(1)
    expect(await pending.take("ses_parallel")).toEqual([])
  })
})
