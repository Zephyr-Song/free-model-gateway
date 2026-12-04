/**
 * Router: resolves a model to its candidate chain and runs it with the
 * fallback rule borrowed from dsh-our-free-model:
 *
 *   A candidate that fails *before producing any output* is discarded and the
 *   next candidate is tried; the switch is invisible to the caller. Thinking
 *   deltas deliberately do not count as output — "reasoned for a minute, then
 *   hit the quota wall" is exactly the case fallback exists for.
 *
 *   Once any content or tool-call delta has been delivered, a later failure
 *   ends the turn normally (replaying would duplicate output or tool runs).
 */
import { LaneError } from './lanes/base.mjs'

function carriesOutput(chunk) {
  const delta = chunk?.choices?.[0]?.delta
  if (!delta) return false
  if (typeof delta.content === 'string' && delta.content.length) return true
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return true
  return false
}

/**
 * @param {{model: string, body: any, onChunk: (chunk: any) => void, signal?: AbortSignal, effort?: string, cfg: any, lanes: Map<string, any>}} params
 * @returns {Promise<{model: string, lane: string}>}
 */
export async function runChain({ model, body, onChunk, signal, effort, cfg, lanes }) {
  const { resolveCandidates } = await import('./config.mjs')
  // Some UIs offer "ultra"; the free pool only understands up to high.
  if (effort === 'ultra') effort = 'high'
  const candidates = await resolveCandidates(model, { cfg, lanes, body })
  let lastError
  for (const candidate of candidates) {
    if (!candidate.lane) {
      lastError = new LaneError(`lane for "${candidate.id}" is not available`, { status: 404, code: 'model_not_found' })
      continue
    }
    let produced = false
    let sawReasoning = false
    const sink = (chunk) => {
      if (carriesOutput(chunk)) produced = true
      if (chunk?.choices?.[0]?.delta?.reasoning || chunk?.choices?.[0]?.delta?.reasoning_content) sawReasoning = true
      onChunk(chunk, { model: candidate.id, lane: candidate.lane.name })
    }
    const laneBody = { ...body, model: candidate.id }
    try {
      let meta = null
      try { meta = await candidate.lane.describe(candidate.id) } catch { meta = null }
      if (!meta && candidate.lane.applyReasoning) meta = { params: ['reasoning_effort', 'tools'] }
      if (effort) {
        // Re-express the caller's effort in the dialect this model declares;
        // a stale copy in the other dialect would be rejected upstream.
        delete laneBody.reasoning_effort
        delete laneBody.reasoning
        candidate.lane.applyReasoning?.(laneBody, meta, effort)
        if (!candidate.lane.applyReasoning) laneBody.reasoning_effort = effort
      }
      await candidate.lane.chatStream({ body: laneBody, signal, onChunk: sink, meta })
      return { model: candidate.id, lane: candidate.lane.name }
    } catch (error) {
      lastError = error
      if (error?.code === 'aborted' || signal?.aborted) throw error
      if (produced) throw error
      if (cfg.verbose) console.error(`[fallback] ${candidate.id} failed before output (${error?.status ?? '?'} ${error?.message ?? error}); trying next`)
      // A chain link that only thought and then died is still worth replacing,
      // but tell the caller so encoders can close any open reasoning block.
      if (sawReasoning) onChunk({ _fallback: true, from: candidate.id }, { model: candidate.id, lane: candidate.lane.name })
      continue
    }
  }
  throw lastError ?? new LaneError('no candidate model available', { status: 404, code: 'model_not_found' })
}
