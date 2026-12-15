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
    expect(calls[0]!.sessionID).toBe("ses_drain")
    expect(calls[0]!.delivery).toBe("steer")
    expect(calls[0]!.text).toContain('<recalled-memory source="[[notes/harbor-ferry.md]]">')
    expect(calls[0]!.text).toContain("The night ferry departs after the second lantern blink.")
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

  test("a failed submission keeps a nudge a later wake wrote while the synthetic was in flight", async () => {
    const pending = new PendingNudges(join(scratchRoot, "restore-merge", "pending"))
    await pending.write("ses_restore_merge", NUDGES)
    const laterNudge: RecallNudge = {
      path: "notes/lighthouse-keep.md",
      hint: "The keeper logs every ship that rounds the point.",
    }
    const delivery = createV2KibitzerDelivery({
      pending,
      // take() has already consumed the file by the time the synthetic runs, so a second wake lands here.
      session: {
        async synthetic(input) {
          await pending.write(input.sessionID, [laterNudge])
          throw new Error("session busy")
        },
      },
    })
    const delivered = await delivery.steerAfterToolResult("ses_restore_merge")
    expect(delivered).toBe(false)
    const restored = await pending.take("ses_restore_merge")
    expect(restored).toHaveLength(2)
    expect(restored).toEqual(expect.arrayContaining([...NUDGES, laterNudge]))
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
})
