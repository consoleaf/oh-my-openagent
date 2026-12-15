import { relative, sep } from "node:path"

/**
 * Minimal gitignore rule compiler and matcher for the V2 file walker.
 *
 * Rules are scoped to the directory holding their `.gitignore` and linked to the
 * parent scope so nested files override outer rules without leaking into sibling
 * directories. Git's traversal rule applies: once a directory is ignored the walk
 * never enters it, so negations inside an excluded directory have no effect.
 */

interface GitIgnoreRule {
  readonly regex: RegExp
  readonly negated: boolean
  readonly dirOnly: boolean
}

export interface GitIgnoreScope {
  readonly parent: GitIgnoreScope | undefined
  readonly baseDir: string
  readonly rules: readonly GitIgnoreRule[]
}

const POSIX_CLASSES: Readonly<Record<string, string>> = {
  alnum: "a-zA-Z0-9",
  alpha: "a-zA-Z",
  digit: "0-9",
  lower: "a-z",
  space: "\\s",
  upper: "A-Z",
}

function escapeRegExpChar(char: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char
}

function stripUnescapedTrailingSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === " ") {
    let backslashes = 0
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i--) backslashes++
    if (backslashes % 2 === 1) break
    end--
  }
  return line.slice(0, end)
}

function findClassEnd(pattern: string, open: number): number {
  let i = open + 1
  if (pattern[i] === "!" || pattern[i] === "^") i++
  if (pattern[i] === "]") i++
  while (i < pattern.length) {
    if (pattern[i] === "\\" && i + 1 < pattern.length) {
      i += 2
      continue
    }
    if (pattern.startsWith("[:", i)) {
      const posixEnd = pattern.indexOf(":]", i + 2)
      if (posixEnd !== -1) {
        i = posixEnd + 2
        continue
      }
    }
    if (pattern[i] === "]") return i
    i++
  }
  return -1
}

function translateClass(raw: string): string {
  let body = raw.startsWith("!") ? `^${raw.slice(1)}` : raw
  body = body.replace(/\[:([a-z]+):\]/g, (match, name: string) => POSIX_CLASSES[name] ?? match)
  return `[${body}]`
}

function gitIgnoreBodyToRegex(pattern: string): string {
  let out = ""
  let i = 0
  while (i < pattern.length) {
    const char = pattern[i]
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        const segmentStart = i === 0 || pattern[i - 1] === "/"
        if (segmentStart && pattern[i + 2] === "/") {
          out = i === 0 ? `${out}(?:[^/]+/)*` : `${out.slice(0, -1)}(?:/|/.*/)`
          i += 3
          continue
        }
        if (segmentStart && i + 2 === pattern.length) {
          out += ".*"
          i += 2
          continue
        }
        out += "[^/]*"
        i += 2
        continue
      }
      out += "[^/]*"
      i += 1
    } else if (char === "?") {
      out += "[^/]"
      i += 1
    } else if (char === "[") {
      const close = findClassEnd(pattern, i)
      if (close === -1) {
        out += "\\["
        i += 1
      } else {
        out += translateClass(pattern.slice(i + 1, close))
        i = close + 1
      }
    } else if (char === "\\" && i + 1 < pattern.length) {
      out += escapeRegExpChar(pattern[i + 1])
      i += 2
    } else {
      out += escapeRegExpChar(char)
      i += 1
    }
  }
  return out
}

function compileGitIgnoreLine(rawLine: string): GitIgnoreRule | undefined {
  let line = stripUnescapedTrailingSpaces(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine)
  if (line === "" || line.startsWith("#")) return undefined

  let negated = false
  if (line.startsWith("!")) {
    negated = true
    line = line.slice(1)
  } else if (line.startsWith("\\#") || line.startsWith("\\!")) {
    line = line.slice(1)
  }

  let dirOnly = false
  if (line.endsWith("/") && line.length > 1) {
    dirOnly = true
    line = line.slice(0, -1)
  }

  let anchored = line.startsWith("/")
  if (anchored) line = line.slice(1)
  if (line.includes("/")) anchored = true
  if (line === "") return undefined

  const prefix = anchored ? "^" : "(?:^|/)"
  return { regex: new RegExp(`${prefix}${gitIgnoreBodyToRegex(line)}(?:$|/)`), negated, dirOnly }
}

export function parseGitIgnore(content: string, baseDir: string, parent?: GitIgnoreScope): GitIgnoreScope | undefined {
  const rules: GitIgnoreRule[] = []
  for (const rawLine of content.split("\n")) {
    const rule = compileGitIgnoreLine(rawLine)
    if (rule !== undefined) rules.push(rule)
  }
  return rules.length === 0 ? undefined : { parent, baseDir, rules }
}

export function isIgnoredByGitIgnore(
  scope: GitIgnoreScope | undefined,
  absolute: string,
  isDirectory: boolean,
): boolean {
  let current = scope
  while (current !== undefined) {
    const rel = relative(current.baseDir, absolute).split(sep).join("/")
    if (rel !== "" && rel !== ".." && !rel.startsWith("../")) {
      for (let i = current.rules.length - 1; i >= 0; i--) {
        const rule = current.rules[i]
        if (rule.dirOnly && !isDirectory) continue
        if (rule.regex.test(rel)) return !rule.negated
      }
    }
    current = current.parent
  }
  return false
}
