/**
 * Bring-your-own-key lanes: any OpenAI Chat Completions endpoint the user
 * configures (Ollama, OpenRouter free `:free` models with a free key, NVIDIA
 * NIM, Groq, DeepSeek, ...). Keys never leave the process; the /v1/models
 * listing and logs never echo them.
 */
import { sseData } from '../sse.mjs'
import { LaneError, laneErrorFromResponse, shapeStreamBody } from './base.mjs'

export const LANE = 'byok'
const USER_AGENT = 'free-model-gateway/0.1'

/**
 * @param {{name: string, baseUrl: string, apiKey?: string, models?: string[], headers?: Record<string,string>}} provider
 */
export function byokLane(provider) {
  const base = provider.baseUrl.replace(/\/+$/, '')
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': USER_AGENT,
    ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
    ...(provider.headers ?? {}),
  }
  let cache = { at: 0, models: [] }

  async function listModels({ force = false } = {}) {
    if (provider.models?.length) {
      return provider.models.map((id) => ({ id, lane: provider.name, context: 0, maxOutput: null, params: [], vision: false, reasoning: false }))
    }
    if (!force && cache.models.length && Date.now() - cache.at < 10 * 60_000) return cache.models
    const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(15_000) }).catch((error) => {
      throw new LaneError(`${provider.name} listing failed: ${error?.message ?? error}`, { lane: provider.name })
    })
    const text = await res.text()
    if (!res.ok) throw laneErrorFromResponse(res, text, provider.name)
    let payload
    try { payload = JSON.parse(text) } catch { throw new LaneError(`${provider.name} listing returned non-JSON`, { lane: provider.name }) }
    const rows = Array.isArray(payload) ? payload : payload?.data ?? []
    cache = {
      at: Date.now(),
      models: rows.filter((row) => row?.id).map((row) => ({
        id: row.id,
        lane: provider.name,
        context: Number(row.context_length || row.context_window) || 0,
        maxOutput: null,
        params: [],
        vision: false,
        reasoning: false,
      })),
    }
    return cache.models
  }

  async function chatStream({ body, signal, onChunk }) {
    let response
    try {
      response = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(shapeStreamBody(body)), signal })
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw new LaneError('aborted', { code: 'aborted', lane: provider.name })
      throw new LaneError(`${provider.name} request failed: ${error?.message ?? error}`, { code: 'transport', lane: provider.name })
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw laneErrorFromResponse(response, text, provider.name)
    }
    if (!response.body) throw new LaneError(`${provider.name} returned no body`, { code: 'empty', lane: provider.name })
    for await (const data of sseData(response.body, signal)) {
      let chunk
      try { chunk = JSON.parse(data) } catch { continue }
      if (chunk?.error) throw new LaneError(chunk.error.message ?? 'upstream error', { code: chunk.error.code ?? 'upstream_error', lane: provider.name })
      onChunk(chunk)
    }
  }

  return { name: provider.name, lane: provider.name, listModels, chatStream, describe: async (id) => (await listModels()).find((row) => row.id === id) ?? null }
}
