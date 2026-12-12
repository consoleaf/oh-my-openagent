import { describe, expect, it } from "bun:test"
import pluginModule, { omoPlugin } from "./index"

/**
 * Minimal host context for the export-shape contract: every domain the V2
 * setup touches becomes a no-op registration. The point of this test is the
 * export shape (id + server + setup returning a working cleanup), not host
 * behaviour. Memory stays disabled so setup never touches the filesystem.
 */
const registration = { dispose: async () => {} }
const makeMockContext = () => ({
  options: { memory: { enabled: false } },
  location: { directory: "/tmp" },
  rpc: { register: async () => registration },
  agent: { list: async () => [], transform: async () => registration },
  mcp: { list: async () => [], transform: async () => registration },
  skill: { list: async () => [], transform: async () => registration },
  session: { hook: async () => registration },
  shell: { hook: async () => registration },
  tool: { list: async () => [], hook: async () => registration, transform: async () => registration },
})

describe("oh-my-openagent plugin export shape", () => {
  it("keeps default module and named server exports aligned", () => {
    // given
    const defaultServer = pluginModule.server

    // when
    const namedServer = omoPlugin

    // then
    expect(typeof defaultServer).toBe("function")
    expect(namedServer).toBe(defaultServer)
  })

  it("exposes the OpenCode 2 id + setup entry beside the V1 server entry", async () => {
    // given
    const definition: Record<string, unknown> = pluginModule

    // when
    const setup = definition["setup"]

    // then
    expect(definition["id"]).toBe("oh-my-openagent")
    expect(typeof definition["server"]).toBe("function")
    expect(typeof setup).toBe("function")
    if (typeof setup !== "function") return
    const cleanup = await setup(makeMockContext())
    expect(typeof cleanup).toBe("function")
    await (cleanup as unknown as () => Promise<void>)()
  })
})
