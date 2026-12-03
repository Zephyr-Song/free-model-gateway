#!/usr/bin/env node
/**
 * free-model-gateway CLI
 *   free-model-gateway serve   HTTP gateway (default)
 *   free-model-gateway mcp     MCP stdio server (for WorkBuddy / Claude Code / Codex)
 *   free-model-gateway models  print the model listing and exit
 */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.mjs'
import { createServer, listAllModels } from '../src/server.mjs'
import { startMcp } from '../src/mcp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const command = process.argv[2] ?? 'serve'
const ctx = loadConfig()
const { cfg, lanes } = ctx

if (command === 'mcp') {
  await startMcp()
} else if (command === 'models') {
  const listing = await listAllModels({ cfg, lanes })
  for (const row of listing.data) console.log(`${row.id}\t${row.owned_by}`)
} else if (command === 'serve') {
  const server = createServer({ cfg, lanes })
  server.on('error', (error) => {
    if (error?.code === 'EADDRINUSE') {
      console.error(`port ${cfg.port} is busy; set FMG_PORT to another value`)
    } else console.error(error)
    process.exit(1)
  })
  server.listen(cfg.port, cfg.host, async () => {
    console.log(`free-model-gateway listening on http://${cfg.host}:${cfg.port}`)
    console.log(`  base URL   http://127.0.0.1:${cfg.port}/v1`)
    console.log(`  api key    ${cfg.apiKey ? 'required (set via FMG_API_KEY / config)' : 'none (loopback only)'}`)
    console.log(`  lanes      ${[...lanes.keys()].join(', ') || '(none)'}`)
    console.log(`  default    ${cfg.defaultModel}`)
    console.log(`  MCP entry  node "${path.join(here, '..', 'bin', 'fmg.mjs')}" mcp`)
    try {
      const listing = await listAllModels({ cfg, lanes })
      console.log(`  models     ${listing.data.length} available`)
    } catch (error) {
      console.error(`  models     listing failed: ${error.message}`)
    }
  })
} else if (command === '--help' || command === '-h' || command === 'help') {
  printHelp(here)
} else {
  console.error(`unknown command "${command}"`)
  printHelp(here)
  process.exit(1)
}

function printHelp(dir) {
  console.log(`free-model-gateway — zero-dependency local gateway to free models

Usage:
  node ${path.join(dir, 'fmg.mjs')} serve     start the HTTP gateway (default)
  node ${path.join(dir, 'fmg.mjs')} mcp       start the MCP stdio server
  node ${path.join(dir, 'fmg.mjs')} models    print the model listing

Environment:
  FMG_PORT            HTTP port (default ${cfg.port})
  FMG_HOST            bind address (default ${cfg.host}; use 0.0.0.0 with care)
  FMG_API_KEY         when set, clients must send "Authorization: Bearer <key>"
  FMG_DEFAULT_MODEL   default model or combo (default ${cfg.defaultModel})
  FMG_CONFIG           config file path (default ${path.join(os.homedir(), '.free-model-gateway', 'config.json')})
  FMG_KILO=0           disable the Kilo lane
  FMG_VERBOSE=1        log every request and fallback to stderr

Config file (optional) may define: port, host, apiKey, defaultModel, combos, providers[]
  providers[] entries: { name, baseUrl, apiKey | apiKeyEnv, models?, enabled? }`)
}
