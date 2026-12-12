import { omoV2Plugin } from "../v2"

// OpenCode 2 entry point. Runs the full V2 wiring (tools, hooks, agents, orchestration, MCP,
// skills) from the ported community implementation in src/v2/; the V1 `server` export next to
// it keeps running the full plugin on OpenCode 1.x.
export const opencodeV2Server = omoV2Plugin
