import { describe, expect, test } from "bun:test"

import type { RecallCandidate } from "@oh-my-opencode/memory-core"

import {
  ACCEPTED_NUDGE_COOLDOWN_LIMIT,
  backoffDelayMs,
  createAcceptedNudgeCooldown,
  decideWake,
  isSystemMemoryPath,
} from "./wake-policy"

function candidate(path: string): RecallCandidate {
  return { path, description: path, excerpt: "excerpt" } as unknown as RecallCandidate
}

describe("kibitzer wake policy", () => {
  test("wakes on a fresh candidate; the caller then records it as offered", () => {
    const collector = { offered: new Set<string>(), surfaced: new Set<string>() }
    const cooldown = createAcceptedNudgeCooldown()
    const first = decideWake({ candidates: [candidate("notes/a.md")], maxItems: 2, cooldown, ...collector })
    expect(first).toEqual({ wake: true, candidates: [candidate("notes/a.md")] })
    // The caller records every woken candidate as offered before the next collection.
    if (first.wake) for (const entry of first.candidates) collector.offered.add(entry.path)
    const again = decideWake({ candidates: [candidate("notes/a.md")], maxItems: 2, cooldown, ...collector })
    expect(again).toEqual({ wake: false, reason: "no_new_candidate" })
  })

  test("deduplicates, drops surfaced and system paths, and keeps batch order", () => {
    const collector = {
      offered: new Set<string>(["notes/offered.md"]),
      surfaced: new Set<string>(["notes/surfaced.md"]),
    }
    const cooldown = createAcceptedNudgeCooldown()
    const decision = decideWake({
      candidates: [
        candidate("notes/b.md"),
        candidate("notes/a.md"),
        candidate("notes/b.md"),
        candidate("notes/surfaced.md"),
        candidate("notes/offered.md"),
        candidate("system/persona.md"),
      ],
      maxItems: 2,
      cooldown,
      ...collector,
    })
    expect(decision.wake).toBe(true)
    if (decision.wake) expect(decision.candidates.map((entry) => entry.path)).toEqual(["notes/b.md", "notes/a.md"])
  })

  test("silence reasons: max_items, no candidates, cooldown after freshness", () => {
    const cooldown = createAcceptedNudgeCooldown()
    expect(
      decideWake({
        candidates: [candidate("notes/a.md")],
        maxItems: 0,
        cooldown,
        offered: new Set(),
        surfaced: new Set(),
      }),
    ).toEqual({
      wake: false,
      reason: "max_items_zero",
    })
    expect(decideWake({ candidates: [], maxItems: 2, cooldown, offered: new Set(), surfaced: new Set() })).toEqual({
      wake: false,
      reason: "no_candidates",
    })
    for (let index = 0; index < ACCEPTED_NUDGE_COOLDOWN_LIMIT; index += 1) cooldown.charge()
    // Freshness is decided before the cooldown, so the reason is cooldown - not no_new_candidate.
    expect(
      decideWake({
        candidates: [candidate("notes/a.md")],
        maxItems: 2,
        cooldown,
        offered: new Set(),
        surfaced: new Set(),
      }),
    ).toEqual({
      wake: false,
      reason: "cooldown",
    })
  })

  test("the accepted-nudge cooldown window slides", () => {
    let now = 1_000_000
    const cooldown = createAcceptedNudgeCooldown({ now: () => now, limit: 2, windowMs: 600_000 })
    cooldown.charge()
    cooldown.charge()
    expect(cooldown.exhausted()).toBe(true)
    now += 601_000
    expect(cooldown.exhausted()).toBe(false)
    expect(cooldown.charges()).toBe(0)
  })

  test("the backoff band doubles per attempt with a floor and cap", () => {
    expect(backoffDelayMs(0, () => 1)).toBe(1_000)
    expect(backoffDelayMs(0, () => 0)).toBe(1_000)
    expect(backoffDelayMs(2, () => 1)).toBe(4_000)
    expect(backoffDelayMs(50, () => 1)).toBe(300_000)
    expect(backoffDelayMs(50, () => 0)).toBe(150_000)
  })

  test("system memory paths are never nudge-eligible", () => {
    expect(isSystemMemoryPath("system/")).toBe(true)
    expect(isSystemMemoryPath("system/persona.md")).toBe(true)
    expect(isSystemMemoryPath("notes/system.md")).toBe(false)
  })
})
