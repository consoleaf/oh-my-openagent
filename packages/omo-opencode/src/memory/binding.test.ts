import { describe, expect, test } from "bun:test"
import { MemoryBindingRegistry } from "./binding"
import { resolveV2MemoryIdentity } from "./identity"

describe("MemoryBindingRegistry", () => {
  test("binds a session once and keeps the identity record stable", () => {
    const identity = resolveV2MemoryIdentity({ cwd: "/workspace/registry-test", memoryDir: "/tmp/omo-v2-binding-test" })
    const registry = new MemoryBindingRegistry(identity)
    const first = registry.bind("session-1")
    const second = registry.bind("session-1")
    expect(first).toBe(second)
    expect(first.identity).toBe(identity.id)
    expect(first.identityRoot).toBe(identity.paths.root)
    expect(registry.sessionCount).toBe(1)
  })

  test("release drops the session but not other sessions", () => {
    const identity = resolveV2MemoryIdentity({ cwd: "/workspace/registry-test", memoryDir: "/tmp/omo-v2-binding-test" })
    const registry = new MemoryBindingRegistry(identity)
    registry.bind("session-1")
    registry.bind("session-2")
    registry.release("session-1")
    expect(registry.get("session-1")).toBeUndefined()
    expect(registry.get("session-2")).toBeDefined()
    expect(registry.sessionCount).toBe(1)
  })
})
