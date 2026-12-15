import { spawn } from "node:child_process"
import type { Dirent, Stats } from "node:fs"
import { lstat, readdir, readFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { type GitIgnoreScope, isIgnoredByGitIgnore, parseGitIgnore } from "./gitignore"

/**
 * Non-blocking file walker for the V2 glob/grep tools.
 *
 * Inside a git work tree, candidates come from `git ls-files --exclude-standard`
 * (tracked plus untracked-not-ignored) so git's own ignore semantics apply, in
 * git's sorted order. An explicit `path` into an ignored directory would list
 * only the files git still tracks there, so it is served by the directory walk
 * rooted at the search path, which does not apply the parent rules. Any git
 * failure or non-git directory falls back to that same async `node:fs/promises`
 * walk, which prunes `.gitignore` rules per directory in depth-first `readdir`
 * order. Neither path follows symlinks, and both honor the caller's AbortSignal
 * and the search deadline.
 */

export const DEFAULT_SEARCH_TIMEOUT_MS = 60_000

const MAX_SCANNED_FILES = 20_000
const GIT_LIST_TIMEOUT_MS = 10_000
const MAX_GIT_STDOUT_BYTES = 16 * 1024 * 1024

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  "out",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  ".venv",
  "__pycache__",
])

export interface WalkedFile {
  readonly absolute: string
  readonly relative: string
  readonly mtime: number
  readonly size: number
}

export type WalkStopReason = "deadline" | "aborted"

export interface WalkResult {
  readonly files: WalkedFile[]
  readonly stopped?: WalkStopReason
}

export interface SearchOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly now?: () => number
}

export interface SearchContext {
  readonly userSignal: AbortSignal | undefined
  readonly signal: AbortSignal
  readonly deadline: number
  readonly timeoutMs: number
  readonly now: () => number
}

export function createSearchContext(options: SearchOptions = {}): SearchContext & { dispose(): void } {
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal])
  return {
    userSignal: options.signal,
    signal,
    deadline: now() + timeoutMs,
    timeoutMs,
    now,
    dispose: () => clearTimeout(timer),
  }
}

export function stopReasonOf(context: SearchContext): WalkStopReason | undefined {
  if (context.userSignal?.aborted === true) return "aborted"
  if (context.signal.aborted || context.now() >= context.deadline) return "deadline"
  return undefined
}

export function createAbortError(): Error {
  return new DOMException("Search aborted", "AbortError")
}

export function toPosixPath(path: string): string {
  return path.split(sep).join("/")
}

async function safeLstat(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch {
    return undefined
  }
}

function runGit(args: readonly string[], cwd: string, context: SearchContext): Promise<string | undefined> {
  const remainingMs = Math.max(1, Math.min(GIT_LIST_TIMEOUT_MS, context.deadline - context.now()))
  return new Promise((resolve) => {
    const child = spawn("git", [...args], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"] as const,
      windowsHide: true,
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false

    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      context.signal.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const stop = (): void => {
      child.kill("SIGKILL")
      finish(undefined)
    }
    const timer = setTimeout(stop, remainingMs)
    const onAbort = (): void => stop()

    if (context.signal.aborted) {
      stop()
      return
    }
    context.signal.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > MAX_GIT_STDOUT_BYTES) {
        stop()
        return
      }
      chunks.push(chunk)
    })
    child.stdout.on("error", () => finish(undefined))
    child.on("error", () => finish(undefined))
    child.on("close", (code) => {
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined)
    })
  })
}

/**
 * `git check-ignore -q --no-index -- .` exits 0 when git ignores `root` itself.
 * `--no-index` keeps a file tracked inside the directory from answering for it.
 * That is the only exit for which `runGit` resolves, with empty stdout.
 */
async function isIgnoredRoot(root: string, context: SearchContext): Promise<boolean> {
  return (await runGit(["check-ignore", "-q", "--no-index", "--", "."], root, context)) !== undefined
}

async function listGitFiles(root: string, context: SearchContext): Promise<string[] | undefined> {
  if (stopReasonOf(context) !== undefined) return undefined
  try {
    // Empty only at the work-tree top level; below it, the directories between.
    const prefix = (await runGit(["rev-parse", "--show-prefix"], root, context))?.trim()
    if (prefix === undefined) return undefined
    // git lists only what it tracks inside an ignored directory, so an explicit
    // `path` into one answers from the directory walk instead. The top level is
    // never asked: under `--no-index` a `.gitignore` that opens with `*` reports
    // the work tree itself as ignored, and a default search relies on listing.
    if (prefix !== "" && (await isIgnoredRoot(root, context))) return undefined
    const listed = await runGit(
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."],
      root,
      context,
    )
    if (listed === undefined) return undefined
    const paths: string[] = []
    for (const entry of listed.split("\0")) {
      if (entry === "") continue
      // Entries are files, so only the leading segments name a directory; a
      // file may share a directory's name.
      const directories = entry.split("/").slice(0, -1)
      if (directories.some((segment) => IGNORED_DIRS.has(segment))) continue
      paths.push(entry)
    }
    return paths
  } catch {
    return undefined
  }
}

async function statListedFiles(root: string, entries: readonly string[], context: SearchContext): Promise<WalkResult> {
  const files: WalkedFile[] = []
  for (const entry of entries) {
    if (files.length >= MAX_SCANNED_FILES) break
    const stopped = stopReasonOf(context)
    if (stopped !== undefined) return { files, stopped }
    const absolute = join(root, entry)
    const info = await safeLstat(absolute)
    if (info === undefined || !info.isFile()) continue
    files.push({
      absolute,
      relative: toPosixPath(relative(root, absolute)),
      mtime: info.mtime.getTime(),
      size: info.size,
    })
  }
  const stopped = stopReasonOf(context)
  return stopped === undefined ? { files } : { files, stopped }
}

interface PendingDir {
  readonly dir: string
  readonly scope: GitIgnoreScope | undefined
}

async function walkDirectoryTree(root: string, context: SearchContext): Promise<WalkResult> {
  const files: WalkedFile[] = []
  const stack: PendingDir[] = [{ dir: root, scope: undefined }]
  let visitedDirs = 0

  while (stack.length > 0 && files.length < MAX_SCANNED_FILES && visitedDirs < MAX_SCANNED_FILES) {
    const stopped = stopReasonOf(context)
    if (stopped !== undefined) return { files, stopped }
    const current = stack.pop()
    if (current === undefined) break
    visitedDirs += 1

    let entries: Dirent[]
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    let scope = current.scope
    if (entries.some((entry) => entry.isFile() && entry.name === ".gitignore")) {
      try {
        const content = await readFile(join(current.dir, ".gitignore"), "utf8")
        scope = parseGitIgnore(content, current.dir, scope) ?? scope
      } catch {
        // Unreadable .gitignore: keep the parent scope for this directory.
      }
    }

    for (const entry of entries) {
      if (files.length >= MAX_SCANNED_FILES) break
      const absolute = join(current.dir, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        if (isIgnoredByGitIgnore(scope, absolute, true)) continue
        stack.push({ dir: absolute, scope })
      } else if (entry.isFile()) {
        if (isIgnoredByGitIgnore(scope, absolute, false)) continue
        const info = await safeLstat(absolute)
        files.push({
          absolute,
          relative: toPosixPath(relative(root, absolute)),
          mtime: info?.mtime.getTime() ?? 0,
          size: info?.size ?? 0,
        })
      }
    }
  }

  const stopped = stopReasonOf(context)
  return stopped === undefined ? { files } : { files, stopped }
}

export async function walkFiles(root: string, context: SearchContext): Promise<WalkResult> {
  const fromGit = await listGitFiles(root, context)
  if (fromGit !== undefined) return statListedFiles(root, fromGit, context)
  return walkDirectoryTree(root, context)
}
