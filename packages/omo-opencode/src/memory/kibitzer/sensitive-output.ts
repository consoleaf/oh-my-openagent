// Mirror of omo-senpi `components/memory/kibitzer/sensitive-output`, which is itself a mirror of senpi
// `core/sensitive-output` (2026.10.31-2). Neither module is exported from a package entry the V2 plugin can
// import, so this V2 port carries the same rules verbatim, documented per the packages/AGENTS.md duplication
// rule: the environment-assignment and bearer patterns here, and senpi-ai's `redactCredentialShapes` in
// `sensitive-output-shapes.ts`. The sidecar redaction order (memory-core credential/URL masks first, then this
// pass) must stay identical across the Native and Ultimate editions or the same event redacts differently per host.

import { redactCredentialShapes } from "./sensitive-output-shapes"

// An environment assignment whose name contains a credential word. One class up to the "=", anchored at a word start,
// keeps the match linear (senpi#4283). The name test runs once per assignment on that name only.
const ENV_ASSIGNMENT = /\b([A-Z][A-Z0-9_]*)=([^\s'"]+)/g
const ENV_SECRET_WORD = /API_KEY|SECRET|TOKEN|PASSWORD|AUTH/

export function redactSensitiveOutput(text: string): string {
  return redactSensitiveTokenValues(
    text
      .replace(ENV_ASSIGNMENT, (all, name: string) =>
        ENV_SECRET_WORD.test(name.slice(1)) ? `${name}=[REDACTED]` : all,
      )
      .replace(/\b(Authorization:\s*Bearer\s+)([^\s'"]+)/gi, "$1[REDACTED]")
      .replace(/\b(Bearer\s+)(sk-[A-Za-z0-9._-]+)/g, "$1[REDACTED]"),
  )
}

export function redactSensitiveTokenValues(text: string, replacement = "[REDACTED]"): string {
  return redactCredentialShapes(text, replacement)
}
