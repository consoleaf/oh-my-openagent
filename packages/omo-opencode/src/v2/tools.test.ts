import { afterEach, describe, expect, it, jest } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, open, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { registerToolsAndHooks } from "./tools"

/**
 * [OMC] v2 glob/grep tool tests.
 *
 * Exercises the real `registerToolsAndHooks` boundary (captured `tool.transform`
 * definitions and the `omo.tools` RPC) over real temp directories, fake timers,
 * and AbortSignals so no test-only exports or module mocks are needed.
 */

const execFileAsync = promisify(execFile)

interface ToolUnderTest {
  readonly name: string
  readonly description: string
  readonly execute: (
    input: Record<string, unknown>,
    context?: { readonly signal?: AbortSignal },
  ) => Promise<{ readonly content?: unknown }>
}

interface RpcInvokeResult {
  readonly ok: boolean
  readonly content?: string
  readonly error?: string
}

interface ToolHarness {
  readonly directory: string
  readonly descriptions: ReadonlyMap<string, string>
  call(tool: "glob" | "grep", input: Record<string, unknown>, signal?: AbortSignal): Promise<string>
  listRpc(): Promise<{ tools: string[] }>
  invokeRpc(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<RpcInvokeResult>
}

const tempRoots: string[] = []

// The preload points `tmpdir()` at /tmp/omo-test-run-<id>, outside any work tree,
// which is what keeps the "non-git" cases below on the fallback walk.
async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-v2-tools-"))
  tempRoots.push(root)
  return root
}

async function createHarness(directory: string): Promise<ToolHarness> {
  const tools = new Map<string, ToolUnderTest>()
  let listRpc: ToolHarness["listRpc"] = async () => ({ tools: [] })
  let invokeRpc: ToolHarness["invokeRpc"] = async () => ({ ok: false, error: "rpc not registered" })

  const ctx = {
    location: { directory },
    tool: {
      transform: async (callback: (editor: { add(tool: unknown): void }) => void) => {
        callback({
          add: (tool) => {
            const definition = tool as ToolUnderTest
            tools.set(definition.name, definition)
          },
        })
      },
      hook: async () => ({}),
      list: async () => [...tools.values()].map((tool) => ({ ...tool, id: tool.name })),
    },
    session: { hook: async () => ({}) },
    shell: { hook: async () => ({}) },
    rpc: {
      register: async (
        _definition: unknown,
        handlers: {
          list: () => Promise<{ tools: string[] }>
          invoke: (
            input: { tool: string; input: Record<string, unknown> },
            context?: { signal?: AbortSignal },
          ) => Promise<RpcInvokeResult>
        },
      ) => {
        listRpc = () => handlers.list()
        invokeRpc = (tool, input, signal) => handlers.invoke({ tool, input }, { signal })
        return { dispose: async () => {} }
      },
    },
  }

  await registerToolsAndHooks(ctx as unknown as Parameters<typeof registerToolsAndHooks>[0])

  return {
    directory,
    descriptions: new Map([...tools.entries()].map(([name, tool]) => [name, tool.description])),
    call: async (tool, input, signal) => {
      const definition = tools.get(tool)
      if (definition === undefined) throw new Error(`tool ${tool} was not registered`)
      const result = await definition.execute(input, { signal })
      if (typeof result.content !== "string") throw new Error(`expected string content from ${tool}`)
      return result.content
    },
    listRpc: () => listRpc(),
    invokeRpc: (tool, input, signal) => invokeRpc(tool, input, signal),
  }
}

async function writeTree(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, relativePath)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, content, "utf8")
  }
}

async function gitInit(root: string): Promise<void> {
  await execFileAsync("git", ["init", "-q"], { cwd: root })
}

function resultPaths(output: string): string[] {
  if (output === "No files found" || output.startsWith("Error:")) return []
  return output
    .split("\n")
    .slice(2)
    .filter((line) => line.startsWith("/"))
}

afterEach(async () => {
  jest.useRealTimers()
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

describe("v2 glob/grep registration", () => {
  it("registers both tools and lists them through the omo.tools RPC", async () => {
    const root = await makeTempRoot()
    const harness = await createHarness(root)

    const listed = await harness.listRpc()
    expect(listed.tools).toContain("glob")
    expect(listed.tools).toContain("grep")
  })
})

describe("v2 glob/grep event-loop responsiveness", () => {
  it("#given a multi-directory tree #when glob runs #then it yields to pending macrotasks before finishing", async () => {
    const root = await makeTempRoot()
    const files: Record<string, string> = {}
    for (let dir = 0; dir < 30; dir++) {
      for (let file = 0; file < 20; file++) files[`d${dir}/f${file}.ts`] = "export {}\n"
    }
    await writeTree(root, files)
    const harness = await createHarness(root)

    let yieldedBeforeFinish = false
    let finished = false
    setImmediate(() => {
      if (!finished) yieldedBeforeFinish = true
    })

    const output = await harness.call("glob", { pattern: "**/*.ts" })
    finished = true

    expect(yieldedBeforeFinish).toBe(true)
    expect(output.startsWith("Found 100 file(s)\n\n")).toBe(true)
    expect(resultPaths(output)).toHaveLength(100)
  })

  it("#given many matching files #when grep runs #then it yields to pending macrotasks before finishing", async () => {
    const root = await makeTempRoot()
    const files: Record<string, string> = {}
    for (let index = 0; index < 100; index++) files[`f${index}.txt`] = "needle\n".repeat(50)
    await writeTree(root, files)
    const harness = await createHarness(root)

    let yieldedBeforeFinish = false
    let finished = false
    setImmediate(() => {
      if (!finished) yieldedBeforeFinish = true
    })

    const output = await harness.call("grep", { pattern: "needle", output_mode: "content", head_limit: 5 })
    finished = true

    expect(yieldedBeforeFinish).toBe(true)
    expect(output).toStartWith("Found 5 match(es) in 1 file(s)")
  })
})

describe("v2 glob/grep .gitignore support", () => {
  const fixture = {
    ".gitignore": "ignored/\n*.log\n!keep.log\n/root-only.txt\n**/deep-skip.txt\ncache/**/tmp.txt\n",
    "src/index.ts": "export const needle = 1\n",
    "src/.gitignore": "generated/\n",
    "src/generated/skip.ts": "export const needle = 2\n",
    "src/nested/deep-skip.txt": "needle deep\n",
    "src/nested/keep-deep.txt": "needle keep deep\n",
    "cache/a/b/tmp.txt": "needle cache\n",
    "cache/a/b/keep.txt": "needle cache keep\n",
    "ignored/secret.ts": "export const needle = 3\n",
    "debug.log": "needle log\n",
    "keep.log": "needle keep\n",
    "root-only.txt": "needle root\n",
    "src/root-only.txt": "needle nested root\n",
  }

  it("#given a non-git directory with nested .gitignore files #when glob and grep run #then ignored paths are excluded", async () => {
    const root = await makeTempRoot()
    await writeTree(root, fixture)
    const harness = await createHarness(root)

    const globbed = resultPaths(await harness.call("glob", { pattern: "**/*" }))
    expect(globbed).toContain(join(root, "src/index.ts"))
    expect(globbed).toContain(join(root, "keep.log"))
    expect(globbed).toContain(join(root, "src/nested/keep-deep.txt"))
    expect(globbed).toContain(join(root, "cache/a/b/keep.txt"))
    expect(globbed).toContain(join(root, "src/root-only.txt"))
    expect(globbed).not.toContain(join(root, "ignored/secret.ts"))
    expect(globbed).not.toContain(join(root, "debug.log"))
    expect(globbed).not.toContain(join(root, "src/generated/skip.ts"))
    expect(globbed).not.toContain(join(root, "src/nested/deep-skip.txt"))
    expect(globbed).not.toContain(join(root, "cache/a/b/tmp.txt"))
    expect(globbed).not.toContain(join(root, "root-only.txt"))

    const grepped = await harness.call("grep", { pattern: "needle", output_mode: "files_with_matches" })
    expect(grepped).toContain(join(root, "src/index.ts"))
    expect(grepped).toContain(join(root, "keep.log"))
    expect(grepped).toContain(join(root, "src/nested/keep-deep.txt"))
    expect(grepped).toContain(join(root, "src/root-only.txt"))
    expect(grepped).not.toContain("ignored/secret.ts")
    expect(grepped).not.toContain("debug.log")
    expect(grepped).not.toContain("src/generated/skip.ts")
    expect(grepped).not.toContain("deep-skip.txt")
    expect(grepped).not.toContain("tmp.txt")
    expect(grepped).not.toContain(join(root, "root-only.txt"))
  })

  it("#given a git work tree with parent-dir excludes and a tracked ignored file #when glob and grep run #then git ignore rules hold", async () => {
    const root = await makeTempRoot()
    await writeTree(root, {
      ".gitignore": ".omo/*\n!.omo/rules/\n!.omo/rules/**\n*.log\n!keep.log\n",
      ".omo/teams/state.json": "needle state\n",
      ".omo/rules/rule.md": "needle rule\n",
      "tracked.log": "needle tracked\n",
      "keep.log": "needle keep\n",
    })
    await gitInit(root)
    await execFileAsync("git", ["add", "-f", "tracked.log"], { cwd: root })
    const harness = await createHarness(root)

    const globbed = resultPaths(await harness.call("glob", { pattern: "**/*" }))
    expect(globbed).toContain(join(root, ".omo/rules/rule.md"))
    expect(globbed).toContain(join(root, "keep.log"))
    expect(globbed).toContain(join(root, "tracked.log"))
    expect(globbed).not.toContain(join(root, ".omo/teams/state.json"))

    const viaRpc = await harness.invokeRpc("grep", { pattern: "needle" })
    expect(viaRpc.ok).toBe(true)
    expect(viaRpc.content).toContain(join(root, ".omo/rules/rule.md"))
    expect(viaRpc.content).toContain(join(root, "tracked.log"))
    expect(viaRpc.content).not.toContain(".omo/teams/state.json")
  })

  it("#given a git work tree with an ignored directory #when path points into it #then glob and grep search it without the parent rules", async () => {
    const root = await makeTempRoot()
    await writeTree(root, {
      ".gitignore": "logs/\n*.skip\n",
      "logs/.gitignore": "junk.txt\n",
      "logs/a.txt": "needle a\n",
      "logs/b.skip": "needle b\n",
      "logs/junk.txt": "needle junk\n",
      "logs/plain/c.txt": "needle c\n",
      "top.txt": "needle top\n",
    })
    await gitInit(root)
    const harness = await createHarness(root)

    // Without `path` git still decides: the ignored directory stays excluded.
    const fromRoot = await harness.call("grep", { pattern: "needle" })
    expect(fromRoot).toContain(join(root, "top.txt"))
    expect(fromRoot).not.toContain("logs/")

    // With `path` the directory is the search root: the parent `logs/` and `*.skip`
    // rules do not reach it, while a `.gitignore` found inside the root still applies.
    const grepped = await harness.call("grep", { pattern: "needle", path: "logs" })
    expect(grepped).toContain(join(root, "logs/a.txt"))
    expect(grepped).toContain(join(root, "logs/b.skip"))
    expect(grepped).toContain(join(root, "logs/plain/c.txt"))
    expect(grepped).not.toContain("junk.txt")
    expect(grepped).not.toContain(join(root, "top.txt"))

    const globbed = resultPaths(await harness.call("glob", { pattern: "**/*", path: join(root, "logs") }))
    expect(globbed.sort()).toEqual(
      [".gitignore", "a.txt", "b.skip", join("plain", "c.txt")].map((entry) => join(root, "logs", entry)).sort(),
    )

    // A plain directory under the ignored path is ignored by git the same way.
    const nested = await harness.call("grep", { pattern: "needle", path: join("logs", "plain") })
    expect(nested).toContain(join(root, "logs/plain/c.txt"))
  })

  it("#given a git work tree whose ignored directory holds a tracked file #when path points into it #then glob and grep search the whole directory", async () => {
    const root = await makeTempRoot()
    await writeTree(root, {
      ".gitignore": "logs/\n",
      "logs/.gitkeep": "needle keep\n",
      "logs/a.log": "needle a\n",
      "top.txt": "needle top\n",
    })
    await gitInit(root)
    // `git check-ignore` answers "not ignored" for a path that is in the index
    // unless it is given `--no-index`.
    await execFileAsync("git", ["add", "-f", "logs/.gitkeep"], { cwd: root })
    const harness = await createHarness(root)

    // Without `path` git still decides: the untracked file in the ignored
    // directory stays excluded, while the tracked one is listed like any other.
    const fromRoot = await harness.call("grep", { pattern: "needle" })
    expect(fromRoot).toContain(join(root, "top.txt"))
    expect(fromRoot).not.toContain("logs/a.log")

    const grepped = await harness.call("grep", { pattern: "needle", path: "logs" })
    expect(grepped).toContain(join(root, "logs/.gitkeep"))
    expect(grepped).toContain(join(root, "logs/a.log"))
    expect(grepped).not.toContain(join(root, "top.txt"))

    expect(resultPaths(await harness.call("glob", { pattern: "**/*", path: "logs" })).sort()).toEqual(
      [".gitkeep", "a.log"].map((entry) => join(root, "logs", entry)).sort(),
    )
  })

  it("#given a git work tree whose .gitignore opens with the catch-all rule #when glob and grep run at the root #then the force-added file is still listed", async () => {
    const root = await makeTempRoot()
    await writeTree(root, {
      ".gitignore": "*\n!*/\n!*.md\n",
      "readme.md": "needle readme\n",
      "forced.txt": "needle forced\n",
      "secret.env": "needle secret\n",
    })
    await gitInit(root)
    // Under `--no-index` `git check-ignore` reports this top level as ignored.
    // Listing keeps the force-added file; the walk would apply `*` to it.
    await execFileAsync("git", ["add", "-f", "forced.txt"], { cwd: root })
    const harness = await createHarness(root)

    const globbed = resultPaths(await harness.call("glob", { pattern: "**/*" }))
    expect(globbed).toContain(join(root, "readme.md"))
    expect(globbed).toContain(join(root, "forced.txt"))
    expect(globbed).not.toContain(join(root, "secret.env"))

    const grepped = await harness.call("grep", { pattern: "needle" })
    expect(grepped).toContain(join(root, "readme.md"))
    expect(grepped).toContain(join(root, "forced.txt"))
    expect(grepped).not.toContain("secret.env")
  })

  it("#given a git work tree with files named like ignored directories #when glob runs #then only real directories are pruned", async () => {
    const root = await makeTempRoot()
    await writeTree(root, { build: "x\n", "src/dist": "x\n", "out/skip.ts": "x\n" })
    await gitInit(root)
    const harness = await createHarness(root)

    expect(resultPaths(await harness.call("glob", { pattern: "**/*" })).sort()).toEqual([
      join(root, "build"),
      join(root, "src/dist"),
    ])
  })
})

describe("v2 glob/grep deadline and cancellation", () => {
  it("#given a deep tree and fake timers #when glob crosses 60s mid-walk #then it stops at the deadline", async () => {
    const root = await makeTempRoot()
    const files: Record<string, string> = {}
    for (let dir = 0; dir < 400; dir++) files[`d${String(dir).padStart(3, "0")}/f.ts`] = "x\n"
    await writeTree(root, files)
    const harness = await createHarness(root)

    jest.useFakeTimers()
    try {
      const pending = harness.call("glob", { pattern: "**/*.ts" })
      for (let turn = 0; turn < 4; turn++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        jest.advanceTimersByTime(15_000)
      }
      const output = await pending
      expect(output).toContain("Search timeout after 60000ms")
      expect(resultPaths(output).length).toBeLessThan(100)
    } finally {
      jest.useRealTimers()
    }
  })

  it("#given many matching files and fake timers #when grep crosses 60s mid-scan #then it stops at the deadline", async () => {
    const root = await makeTempRoot()
    const files: Record<string, string> = {}
    for (let dir = 0; dir < 400; dir++) files[`d${String(dir).padStart(3, "0")}/f.txt`] = "needle\n"
    await writeTree(root, files)
    const harness = await createHarness(root)

    jest.useFakeTimers()
    try {
      const pending = harness.call("grep", { pattern: "needle", output_mode: "count" })
      for (let turn = 0; turn < 4; turn++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        jest.advanceTimersByTime(15_000)
      }
      const output = await pending
      expect(output).toContain("Search timeout after 60000ms")
    } finally {
      jest.useRealTimers()
    }
  })

  it("#given an AbortSignal #when the caller aborts mid-walk #then grep rejects with an abort error", async () => {
    const root = await makeTempRoot()
    const files: Record<string, string> = {}
    for (let dir = 0; dir < 400; dir++) files[`d${String(dir).padStart(3, "0")}/f.txt`] = "needle\n"
    await writeTree(root, files)
    const harness = await createHarness(root)

    const controller = new AbortController()
    setImmediate(() => controller.abort())

    await expect(harness.call("grep", { pattern: "needle" }, controller.signal)).rejects.toThrow(/abort/i)
  })
})

describe("v2 grep read budget", () => {
  it("#given sparse files totaling more than 256MB #when grep scans in count mode #then it stops at the cumulative read cap", async () => {
    const root = await makeTempRoot()
    const fileSize = 2 * 1024 * 1024 - 1
    for (let index = 0; index < 132; index++) {
      const handle = await open(join(root, `sparse-${String(index).padStart(3, "0")}.txt`), "w")
      try {
        await handle.write("needle\n", 0, "utf8")
        await handle.truncate(fileSize)
      } finally {
        await handle.close()
      }
    }
    const harness = await createHarness(root)

    const output = await harness.call("grep", { pattern: "needle", output_mode: "count" })

    expect(output).toContain("read limit")
    const countedFiles = output.split("\n").filter((line) => /^\s+\d+: /.test(line)).length
    expect(countedFiles).toBeLessThan(132)
    expect(countedFiles).toBeGreaterThan(0)
  })
})

describe("v2 glob/grep output contracts", () => {
  it("glob sorts matches by mtime descending and reports empty results", async () => {
    const root = await makeTempRoot()
    await writeTree(root, { "old.ts": "", "new.ts": "", "readme.md": "" })
    await utimes(join(root, "old.ts"), new Date(1_000), new Date(1_000))
    await utimes(join(root, "new.ts"), new Date(2_000), new Date(2_000))
    const harness = await createHarness(root)

    const output = await harness.call("glob", { pattern: "**/*.ts" })
    expect(output).toBe(`Found 2 file(s)\n\n${join(root, "new.ts")}\n${join(root, "old.ts")}`)
    expect(await harness.call("glob", { pattern: "**/*.missing" })).toBe("No files found")
  })

  it("grep preserves content, count, include, head_limit, invalid-regex, and oversize-file behavior", async () => {
    const root = await makeTempRoot()
    await writeTree(root, {
      "a.ts": "const needle = 1\nconst needle2 = 2\n",
      "b.js": "const needle = 3\n",
      "large.txt": `needle\n${"x".repeat(2 * 1024 * 1024)}`,
    })
    const harness = await createHarness(root)

    const content = await harness.call("grep", {
      pattern: "needle",
      include: "*.ts",
      output_mode: "content",
      head_limit: 1,
    })
    expect(content).toBe(
      `Found 1 match(es) in 1 file(s)\n[Output truncated due to size limit]\n\n${join(root, "a.ts")}\n  1: const needle = 1\n\n[Output truncated due to size limit]`,
    )

    const count = await harness.call("grep", { pattern: "needle", output_mode: "count" })
    expect(count).toBe(
      `Found 3 match(es) in 2 file(s):\n\n       2: ${join(root, "a.ts")}\n       1: ${join(root, "b.js")}`,
    )

    expect(await harness.call("grep", { pattern: "absent" })).toBe("No matches found")
    expect(await harness.call("grep", { pattern: "[" })).toStartWith("Error: invalid regex:")
  })
})
