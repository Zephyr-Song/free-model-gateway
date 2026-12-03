/**
 * A lane is one upstream that speaks OpenAI Chat Completions.
 * Every lane returns the same normalized chunk shape the gateway consumes.
 */
export class LaneError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, code?: string, lane?: string, retryAfterMs?: number}} [meta]
   */
  constructor(message, meta = {}) {
    super(message)
    this.name = 'LaneError'
    this.status = meta.status ?? 502
    this.code = meta.code ?? 'upstream_error'
    this.lane = meta.lane ?? 'unknown'
    this.retryAfterMs = meta.retryAfterMs
  }
}

/**
 * Strip fields a strict OpenAI-compatible upstream may reject, and force the
 * streaming shape the gateway relies on.
 */
export function shapeStreamBody(body) {
  const out = { ...body }
  delete out.store
  delete out.metadata
  delete out.service_tier
  delete out.prediction
  delete out.logprobs
  delete out.top_logprobs
  out.stream = true
  out.stream_options = { include_usage: true }
  return out
}

/** Parse an upstream error body into a LaneError with a stable code. */
export function laneErrorFromResponse(response, text, lane) {
  let payload
  try { payload = JSON.parse(text) } catch { payload = null }
  const message = payload?.error?.message ?? payload?.message ?? (text || `HTTP ${response.status}`).slice(0, 400)
  const retryAfter = Number(response.headers.get('retry-after'))
  const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.trunc(retryAfter * 1000) : undefined
  return new LaneError(message, { status: response.status, lane, retryAfterMs })
}
