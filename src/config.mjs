/**
 * Configuration: defaults < config file < environment.
 *
 * Config file: %USERPROFILE%/.free-model-gateway/config.json (override with FMG_CONFIG)
 *   {
 *     "port": 18777,
 *     "apiKey": "...",                  // optional; when set, clients must send it
 *     "defaultModel": "combo:free",
 *     "combos": { "free": ["a", "b"] }, // model ids tried in order
 *     "providers": [                    // optional BYOK lanes, model ids are "name/model"
 *       { "name": "openrouter", "baseUrl": "https://openrouter.ai/api/v1", "apiKeyEnv": "OPENROUTER_API_KEY", "models": ["meta-llama/llama-3.3-70b-instruct:free"] },
 *       { "name": "ollama", "baseUrl": "http://127.0.0.1:11434/v1", "enabled": false }
 *     ]
 *   }
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { byokLane } from './lanes/byok.mjs'
import * as kilo from './lanes/kilo.mjs'

export const DEFAULT_PORT = 18777
export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_COMBOS = {
  free: ['nvidia/nemotron-3.5-lightning:free', 'kilo-auto/free', 'openrouter/free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  // The default free chain is text-only: sending an image to it answers
  // "multimodal processing is not enabled". This chain starts from a VLM.
  vision: ['nvidia/nemotron-3.5-super-vl:free', 'openrouter/free'],
  // Codex turns carry a large tool schema; a text model that "says it will
  // read the file" without emitting tool_calls produces no visible answer.
  tools: ['nvidia/nemotron-3-ultra-550b-a55b:free', 'scaledown/toolcall:free', 'nvidia/nemotron-3.5-lightning:free'],
}

function hasImages(body) {
  for (const message of body?.messages ?? []) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    if (content.some((part) => part?.type === 'image_url' || part?.type === 'input_image')) return true
  }
  return false
}

export function configPath() {
  return process.env.FMG_CONFIG ?? path.join(os.homedir(), '.free-model-gateway', 'config.json')
}

function readConfigFile(file) {
  try {
    if (!fs.existsSync(file)) return {}
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`config file ${file} is not valid JSON: ${error.message}`)
  }
}

/** Build the runtime config and the lane registry. */
export function loadConfig() {
  const file = readConfigFile(configPath())
  const env = process.env
  const cfg = {
    port: Number(env.FMG_PORT ?? file.port ?? DEFAULT_PORT),
    host: env.FMG_HOST ?? file.host ?? DEFAULT_HOST,
    apiKey: env.FMG_API_KEY ?? file.apiKey ?? '',
    defaultModel: env.FMG_DEFAULT_MODEL ?? file.defaultModel ?? 'combo:free',
    combos: { ...DEFAULT_COMBOS, ...(file.combos ?? {}) },
    kiloEnabled: (env.FMG_KILO ?? file.kilo ?? '1') !== '0' && (env.FMG_KILO ?? file.kilo ?? '1') !== false,
    mapUnknownToDefault: (env.FMG_MAP_UNKNOWN ?? file.mapUnknownToDefault ?? '1') !== '0' && (env.FMG_MAP_UNKNOWN ?? file.mapUnknownToDefault ?? '1') !== false,
    providers: [],
    verbose: env.FMG_VERBOSE === '1' || file.verbose === true,
  }

  const lanes = new Map()
  if (cfg.kiloEnabled) {
    lanes.set('kilo', { name: 'kilo', listModels: kilo.listModels, chatStream: kilo.chatStream, describe: kilo.describe, applyReasoning: kilo.applyReasoning })
  }
  for (const provider of file.providers ?? []) {
    if (provider.enabled === false || !provider.baseUrl) continue
    const apiKey = provider.apiKeyEnv ? env[provider.apiKeyEnv] : provider.apiKey
    const lane = byokLane({ ...provider, apiKey })
    lanes.set(provider.name, lane)
    cfg.providers.push({ name: provider.name, baseUrl: provider.baseUrl, hasKey: Boolean(apiKey), models: provider.models ?? [] })
  }
  return { cfg, lanes, file }
}

/**
 * Resolve a requested model id to an ordered list of { id, lane } candidates.
 *   "combo:<name>"  → the named chain
 *   "combo:free" / "free" → default chain
 *   "<provider>/<model>" → that BYOK lane when `<provider>` is configured
 *   known free id   → its lane
 *   unknown id      → the default free chain (Codex desktop's model picker can
 *                     pin an arbitrary model name; the gateway only serves its
 *                     own lanes, so remap rather than forward a paid id upstream)
 */
export async function resolveCandidates(model, { cfg, lanes, body } = {}) {
  const id = String(model || cfg.defaultModel)
  if (id === 'combo:free' || id === 'free') {
    const chain = hasImages(body) && cfg.combos.vision?.length ? cfg.combos.vision
      : Array.isArray(body?.tools) && body.tools.length && cfg.combos.tools?.length ? cfg.combos.tools
        : cfg.combos.free ?? DEFAULT_COMBOS.free
    return resolveChain(chain, { cfg, lanes })
  }
  if (id.startsWith('combo:')) {
    const name = id.slice(6)
    const chain = cfg.combos[name]
    if (!chain?.length) throw Object.assign(new Error(`unknown combo "${name}"`), { status: 404, code: 'model_not_found' })
    return resolveChain(chain, { cfg, lanes })
  }
  const provider = id.split('/')[0]
  if (provider !== id && cfg.providers.some((row) => row.name === provider)) return resolveChain([id], { cfg, lanes })
  // An explicitly chosen, known model is honored even for tools/images.
  for (const lane of lanes.values()) {
    try { if (await lane.describe(id)) return resolveChain([id], { cfg, lanes }) } catch { /* a lane may be offline */ }
  }
  // A pinned model name that we do not serve: pick a chain suited to the turn.
  if (hasImages(body) && cfg.combos.vision?.length) return resolveChain(cfg.combos.vision, { cfg, lanes })
  if (Array.isArray(body?.tools) && body.tools.length && cfg.combos.tools?.length) return resolveChain(cfg.combos.tools, { cfg, lanes })
  if (cfg.mapUnknownToDefault !== false) {
    if (cfg.verbose) console.error(`[route] model "${id}" is not served by any lane; mapping to combo:free`)
    return resolveChain(cfg.combos.free ?? DEFAULT_COMBOS.free, { cfg, lanes })
  }
  throw Object.assign(new Error(`model "${id}" is not available on any configured lane`), { status: 404, code: 'model_not_found' })
}

function resolveChain(chain, { cfg, lanes }) {
  return chain.map((candidate) => {
    const provider = candidate.split('/')[0]
    if (provider !== candidate && cfg.providers.some((row) => row.name === provider)) return { id: candidate, lane: lanes.get(provider) }
    if (!lanes.has('kilo')) throw Object.assign(new Error(`model "${candidate}" needs the kilo lane, which is disabled`), { status: 404, code: 'model_not_found' })
    return { id: candidate, lane: lanes.get('kilo') }
  })
}
