# V2 Config Normalization: verification dry run

> Task 3 (Wave 0) of `opencode-v2-migration`. Runtime evidence: the V1 → V2 config normalization
> happens **in-memory**, WITHOUT rewriting the config file.

## Status on `ultimate-v2` (restored copy)

This file was left behind when `f30ee4d89a` (`feat(v2): assemble Ultimate on OpenCode V2 from the fazulfi port`)
assembled `ultimate-v2`, while `packages/omo-opencode/src/v2/config-migration.ts` and `src/v2/mcp.ts` kept
citing it as their source of truth. It is restored from `b6941de9cf` (blob `d1ba790997`) as an English
rendering of the Indonesian original; identifiers, hashes and table rows are carried over unchanged.
Differences from the assembled code at `6caef841ad`:

- The `tui.json` → `cli.json` row in the mapping table is not in the original record. It is added from
  `planTuiConfigRename()` in `config-migration.ts`, whose header lists it next to the five field changes
  the original does contain.
- Both citing comments name the installed 2.0.20 `@opencode/schema`. `packages/omo-opencode/package.json`
  pins `@opencode/client` and `@opencode/plugin` at `2.5.1`.
- `config-migration.ts` sorts the field changes into three kinds. `plugin` and `provider` are renames it
  applies to an in-memory copy; `mcp` is a nested restructure it also applies; `enabled_providers`, `model`
  and `small_model` are semantic changes it only reports, because V2 performs them itself at boot.
- `mcp.ts` relies on the last point when it skips re-injecting user MCP servers. Of the example server
  names in that comment, only `tinyfish` is among the 15 servers recorded below.
- `docs/v2-isolation.md` (cited by the original next to the harness env) stayed on the `port/v2` fork
  (`d864cdc5fc`) and is not on this branch. The files listed under Evidence were working-tree artifacts
  and were never committed.

## Summary

OpenCode V2 (2.0.20) reads the V1 config format and normalizes it in-memory into the V2 shape. This dry
run proves:

1. The V1 config file (masked copy) is **NOT rewritten** by V2 (identical sha256 before and after).
2. The normalization mapping is documented (table below).
3. No secret leaks into the debug output.

## Dry-run procedure

| Step | Command | Result |
|---|---|---|
| 1. Mask secrets | `python mask-config.py` (key-regex `(key\|token\|secret\|password\|authorization\|credential)` case-insensitive + value-pattern `sk-...\|ghp_\|gho_\|xox[bpars]-\|Bearer ...\|AIza...`) | 10 key paths masked → `***MASKED***`; only key NAMES are printed |
| 2. Copy into the harness | output → `harness-root/config/opencode.json` | copy of the 555-line V1 config, pretty JSON |
| 3. Hash before | `sha256sum harness-root/config/opencode.json` | `ccfa8a9109a10e68900af4bfc49cf7ad6e8d1730fcf006577ecedaef91e8544f` |
| 4. Run V2 | `opencode debug config` (isolated harness env, cwd `test-project`) | EXIT=0, stdout 710 lines, stderr empty |
| 5. Hash after | `sha256sum harness-root/config/opencode.json` | **IDENTICAL** → no rewrite |
| 6. Secret-scan the output | grep the secret regex over the debug stdout | 0 matches |

Harness env: `OPENCODE_TEST_HOME`, `OPENCODE_CONFIG_DIR`, `OPENCODE_DISABLE_AUTOUPDATE=1`,
`OPENCODE_DISABLE_PROJECT_CONFIG=1` (+ alias), `XDG_{CONFIG,DATA,CACHE,STATE}_HOME`.

## Masked key paths (10)

- `mcp.github.environment.GITHUB_PERSONAL_ACCESS_TOKEN`
- `mcp.exa.environment.EXA_API_KEY`
- `mcp.brave-search.environment.BRAVE_API_KEY`
- `mcp.firecrawl.environment.FIRECRAWL_API_KEY`
- `mcp.tavily.environment.TAVILY_API_KEY`
- `mcp.enowx-rag.headers.Authorization`
- `mcp.tinyfish.headers.X-API-Key`
- `provider.inferhub.options.apiKey`
- `provider.zrouter.options.apiKey`
- `provider.markettabrak.options.apiKey`

## V1 → V2 normalization mapping

| V1 (top-level keys) | V2 (normalized) | Note |
|---|---|---|
| `$schema` | `$schema` | unchanged |
| `model` (string `provider/model`) | `model: {providerID, model}` | split into an object; `glm-5.3` via `inferhub` |
| `small_model` | *(absorbed into the V2 shape)* | does not appear explicitly in the debug output |
| `plugin` (array of strings) | `plugins` (array of strings) | key rename; contents identical: `oh-my-openagent@latest`, `@tarquinen/opencode-dcp@latest`, `@ramtinj95/opencode-tokenscope@latest` |
| `provider` (map) | `providers` (map) | each provider has keys `[name, package, settings, models]`; **the apiKey value is NOT echoed** by `debug config` (shows as None), so no secret leaks |
| `enabled_providers` (array) | `experimental.policies` | becomes the policy `provider.use deny *` + an explicit allowlist (zrouter, inferhub, openai, ...) |
| `mcp` (server map) | `mcp.servers` (map) | 15 servers: context7, grep_app, github, time, exa, sequential-thinking, playwright, brave-search, fetch, filesystem, text-editor, firecrawl, tavily, enowx-rag, tinyfish; env/headers are still carried over |
| `tui.json` (file) | `cli.json` (file) | file rename; added from `planTuiConfigRename()` in `config-migration.ts` on `ultimate-v2`, not in the original record |
| *(new in V2)* | `agents` | V2 agent shape (default) |

## Evidence

- `v2-home/config-hash-before.txt` / `config-hash-after.txt`: identical sha256.
- `v2-home/test-project/debug-config-stdout.log` (710 lines) / `debug-config-stderr.log` (empty).
- `v2-home/mask-config-run.log`: list of masked key paths (names only).
- Secret-scan of the debug output: 0 matches for the secret regex.

## Cutover implications (task 21)

- The production V1 config **needs no manual rewrite**: V2 auto-normalizes in-memory.
- Rollback to V1 is trivial because the config file is never modified by V2.
- The final as-is config check is redone in task 17 (addendum) and during the cutover rehearsal in task 20.
