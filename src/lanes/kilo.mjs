/**
 * Kilo AI's public gateway free pool.
 *
 * `https://api.kilo.ai/api/gateway` answers the models flagged `isFree: true` in
 * its own listing without any credential: no key, no login, no client
 * fingerprint. It is OpenAI Chat Completions compatible (SSE streaming).
 *
 * The listing's model cards state that prompts on the free pool may be logged
 * by the upstream provider and used to improve their services, so nothing
 * sensitive should travel through this lane.
 */
import { sseData } from '../sse.mjs'
import { LaneError, laneErrorFromResponse, shapeStreamBody } from './base.mjs'

export const KILO_BASE = (process.env.FMG_KILO_BASE ?? 'https://api.kilo.ai/api/gateway').replace(/\/+$/, '')
export const LANE = 'kilo'

const USER_AGENT = 'free-model-gateway/0.1 (+https://github.com/Zephyr-Song/free-model-gateway)'
const LISTING_TIMEOUT_MS = 20_000
const CACHE_TTL_MS = 10 * 60 * 1000

/** Fields Kilo's validator accepts; anything else is dropped before sending. */
const ALLOWED_PARAMS = new Set([
  'model', 'messages', 'tools', 'tool_choice', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p',
  'stop', 'seed', 'response_format', 'reasoning', 'reasoning_effort', 'include_reasoning', 'user', 'stream',
  'stream_options',
])

let cache = { at: 0, models: [] }

/**
 * @returns {Promise<Array<{id:string, lane:string, context:number, maxOutput:number|null, params:string[], vision:boolean, reasoning:boolean}>>}
 */
export async function listModels({ force = false } = {}) {
  if (!force && cache.models.length && Date.now() - cache.at < CACHE_TTL_MS) return cache.models
  const res = await fetch(`${KILO_BASE}/models`, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
  }).catch((error) => {
    throw new LaneError(`kilo listing failed: ${error?.message ?? error}`, { lane: LANE })
  })
  const text = await res.text()
  if (!res.ok) throw laneErrorFromResponse(res, text, LANE)
  let payload
  try { payload = JSON.parse(text) } catch { throw new LaneError('kilo listing returned non-JSON', { lane: LANE }) }
  const rows = Array.isArray(payload) ? payload : payload?.data ?? []
  const models = rows
    .filter((row) => row?.id && row.isFree === true)
    .map((row) => ({
      id: row.id,
      lane: LANE,
      context: Number(row.context_length) || 0,
      maxOutput: Number(row.top_provider?.max_completion_tokens) || null,
      params: Array.isArray(row.supported_parameters) ? row.supported_parameters : [],
      vision: Array.isArray(row.architecture?.input_modality) && row.architecture.input_modality.includes('image'),
      reasoning: Array.isArray(row.supported_parameters) && row.supported_parameters.includes('reasoning'),
    }))
  cache = { at: Date.now(), models }
  return models
}

/** Look up a Kilo model's capability row; returns null when the id is unknown. */
export async function describe(modelId) {
  const models = await listModels()
  return models.find((row) => row.id === modelId) ?? null
}

/** True when `modelId` is one of Kilo's free ids. */
export async function owns(modelId) {
  return (await describe(modelId)) !== null
}

/**
 * Apply the reasoning effort in the dialect this model declares support for.
 * Some Kilo models take `reasoning_effort`, others only `reasoning: { effort }`.
 */
export function applyReasoning(body, meta, effort) {
  if (!effort || !meta) return
  if (meta.params.includes('reasoning_effort')) body.reasoning_effort = effort
  else if (meta.params.includes('reasoning')) body.reasoning = { effort }
}

/**
 * Stream one turn. `onChunk` receives every parsed `chat.completion.chunk`.
 * @param {{body: any, signal?: AbortSignal, onChunk: (chunk: any) => void, meta?: any}} params
 */
export async function chatStream({ body, signal, onChunk, meta }) {
  const shaped = shapeStreamBody(body)
  for (const key of Object.keys(shaped)) if (!ALLOWED_PARAMS.has(key)) delete shaped[key]
  if (meta?.params && !meta.params.includes('tools') && shaped.tools) {
    // Model declared no tool support: strip rather than let the gateway 400.
    delete shaped.tools
    delete shaped.tool_choice
  }
  let response
  try {
    response = await fetch(`${KILO_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': USER_AGENT },
      body: JSON.stringify(shaped),
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw new LaneError('aborted', { code: 'aborted', lane: LANE })
    throw new LaneError(`kilo request failed: ${error?.message ?? error}`, { code: 'transport', lane: LANE })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw laneErrorFromResponse(response, text, LANE)
  }
  if (!response.body) throw new LaneError('kilo returned no body', { code: 'empty', lane: LANE })

  for await (const data of sseData(response.body, signal)) {
    let chunk
    try { chunk = JSON.parse(data) } catch { continue }
    // A 200 stream may still carry an error frame; surface it instead of
    // letting the turn end with an empty answer.
    if (chunk?.error) throw new LaneError(chunk.error.message ?? 'upstream error', { status: chunk.error.code ? 502 : 502, code: chunk.error.code ?? 'upstream_error', lane: LANE })
    onChunk(chunk)
  }
}
