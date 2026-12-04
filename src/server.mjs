/**
 * HTTP server: OpenAI Chat Completions (native), OpenAI Responses and
 * Anthropic Messages (translated), all served from the same lane chain.
 *
 *   GET  /health            liveness, no auth
 *   GET  /v1/models         every lane's models + combos
 *   POST /v1/chat/completions
 *   POST /v1/responses
 *   POST /v1/messages
 */
import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { collectChat } from './assemble.mjs'
import { runChain } from './router.mjs'
import { chatToResponses, createResponsesStream, responsesToChat } from './protocols/responses.mjs'
import { chatToMessages, createMessagesStream, messagesToChat } from './protocols/messages.mjs'
import { LaneError } from './lanes/base.mjs'
import { sseFrame } from './sse.mjs'

const MAX_BODY_BYTES = 16 * 1024 * 1024
const HEARTBEAT_MS = 15_000

class HttpError extends Error {
  constructor(status, message, code = 'bad_request') {
    super(message)
    this.status = status
    this.code = code
  }
}

function sendJson(res, status, payload, headers = {}) {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

function errorPayload(error) {
  const status = error.status ?? 500
  const code = status === 401 ? 'invalid_api_key'
    : status === 404 ? 'model_not_found'
      : status === 429 ? 'rate_limit_exceeded'
        : status === 400 ? 'invalid_request_error'
          : status >= 500 ? 'upstream_error' : 'bad_request'
  return { status, body: { error: { message: error.message ?? 'request failed', type: code === 'upstream_error' ? 'upstream_error' : 'invalid_request_error', code, param: null }, served_by: error.lane && error.lane !== 'unknown' ? error.lane : undefined } }
}

function keyMatches(provided, expected) {
  const a = Buffer.from(String(provided ?? ''))
  const b = Buffer.from(String(expected ?? ''))
  return a.length === b.length && timingSafeEqual(a, b)
}

function authorized(req, apiKey) {
  if (!apiKey) return true
  const header = req.headers.authorization ?? ''
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  return keyMatches(bearer, apiKey) || keyMatches(req.headers['x-api-key'], apiKey)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { reject(new HttpError(413, 'request body too large', 'request_too_large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try { resolve(text ? JSON.parse(text) : {}) } catch { reject(new HttpError(400, 'request body is not valid JSON')) }
    })
    req.on('error', reject)
  })
}

function beginStream(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n') }, HEARTBEAT_MS)
  heartbeat.unref?.()
  return () => clearInterval(heartbeat)
}

function abortSignalFor(req, res) {
  const controller = new AbortController()
  const abort = () => { if (!res.writableEnded) controller.abort() }
  req.on('aborted', abort)
  res.on('close', abort)
  return controller.signal
}

/** GET /v1/models */
export async function listAllModels({ cfg, lanes }) {
  const created = Math.floor(Date.now() / 1000)
  const rows = []
  for (const lane of lanes.values()) {
    try {
      for (const row of await lane.listModels()) rows.push({ id: row.id, object: 'model', created, owned_by: lane.name })
    } catch (error) {
      if (cfg.verbose) console.error(`[models] ${lane.name} listing failed: ${error.message}`)
    }
  }
  for (const name of Object.keys(cfg.combos)) rows.push({ id: `combo:${name}`, object: 'model', created, owned_by: 'combo' })
  if (!rows.some((row) => row.id === 'combo:free')) rows.push({ id: 'combo:free', object: 'model', created, owned_by: 'combo' })
  return { object: 'list', data: rows }
}

async function handleChat(req, res, body, ctx) {
  const model = body.model || ctx.cfg.defaultModel
  if (!Array.isArray(body.messages)) throw new HttpError(400, '`messages` must be an array')
  const stream = body.stream === true
  const run = (onChunk) => runChain({ model, body: { ...body, model }, onChunk, signal: abortSignalFor(req, res), effort: body.reasoning_effort, cfg: ctx.cfg, lanes: ctx.lanes })

  if (!stream) {
    const { _servedBy, ...final } = await collectChat(run)
    final.model = model
    sendJson(res, 200, final, { 'x-served-by': _servedBy?.lane, 'x-served-model': _servedBy?.model })
    return
  }
  const stopHeartbeat = beginStream(res)
  const write = (payload) => { if (!res.writableEnded) res.write(sseFrame('', JSON.stringify(payload))) }
  try {
    await run((chunk) => { if (!chunk?._fallback) write({ ...chunk, object: 'chat.completion.chunk', model }) })
    if (!res.writableEnded) res.write('data: [DONE]\n\n')
  } catch (error) {
    const { body: errBody } = errorPayload(error)
    write({ error: errBody.error, model })
    res.write('data: [DONE]\n\n')
  } finally { stopHeartbeat(); res.end() }
}

async function handleResponses(req, res, body, ctx) {
  const model = body.model || ctx.cfg.defaultModel
  const { body: chatBody, effort, customTools } = responsesToChat(body)
  const stream = body.stream === true
  const signal = abortSignalFor(req, res)
  const run = (onChunk) => runChain({ model, body: chatBody, onChunk, signal, effort, cfg: ctx.cfg, lanes: ctx.lanes })

  if (!stream) {
    const chat = await collectChat(run)
    sendJson(res, 200, chatToResponses(chat, { customTools }), { 'x-served-by': chat._servedBy?.lane, 'x-served-model': chat._servedBy?.model })
    return
  }
  const stopHeartbeat = beginStream(res)
  const encoder = createResponsesStream((event, data) => { if (!res.writableEnded) res.write(sseFrame(event, JSON.stringify(data))) }, { model, customTools })
  try {
    await run((chunk, meta) => encoder.push(chunk, meta))
    encoder.finish(model)
  } catch (error) {
    if (error?.code !== 'aborted') encoder.fail(error)
  } finally { stopHeartbeat(); res.end() }
}

async function handleMessages(req, res, body, ctx) {
  const model = body.model || ctx.cfg.defaultModel
  const { body: chatBody, effort } = messagesToChat(body)
  const stream = body.stream === true
  const signal = abortSignalFor(req, res)
  const run = (onChunk) => runChain({ model, body: chatBody, onChunk, signal, effort, cfg: ctx.cfg, lanes: ctx.lanes })

  if (!stream) {
    const chat = await collectChat(run)
    const message = chatToMessages(chat)
    message.model = model
    sendJson(res, 200, message, { 'x-served-by': chat._servedBy?.lane, 'x-served-model': chat._servedBy?.model })
    return
  }
  const stopHeartbeat = beginStream(res)
  const encoder = createMessagesStream((event, data) => { if (!res.writableEnded) res.write(sseFrame(event, JSON.stringify(data))) }, { model })
  try {
    await run((chunk) => encoder.push(chunk))
    encoder.finish()
  } catch (error) {
    if (error?.code !== 'aborted') encoder.fail(error)
  } finally { stopHeartbeat(); res.end() }
}

/** Build the server. Returns an http.Server (not listening). */
export function createServer({ cfg, lanes }) {
  const ctx = { cfg, lanes }
  const startedAt = Date.now()
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
        return sendJson(res, 200, { ok: true, uptime_s: Math.floor((Date.now() - startedAt) / 1000), lanes: [...lanes.keys()], default_model: cfg.defaultModel })
      }
      if (!authorized(req, cfg.apiKey)) throw new HttpError(401, 'invalid api key', 'invalid_api_key')
      if (req.method === 'GET' && url.pathname === '/v1/models') return sendJson(res, 200, await listAllModels(ctx))
      const routes = { '/v1/chat/completions': handleChat, '/v1/responses': handleResponses, '/v1/messages': handleMessages }
      const handler = routes[url.pathname]
      if (!handler) throw new HttpError(404, `unknown path ${url.pathname}`, 'not_found')
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed', 'method_not_allowed')
      const body = await readBody(req)
      if (cfg.verbose) console.error(`[req] ${url.pathname} model=${body.model ?? cfg.defaultModel} stream=${body.stream !== false}`)
      await handler(req, res, body, ctx)
      if (cfg.verbose) console.error(`[res] ${url.pathname} ${res.statusCode}`)
    } catch (error) {
      if (res.headersSent) { try { res.end() } catch { /* closed */ } return }
      if (!(error instanceof HttpError) && !(error instanceof LaneError) && !(error?.status)) console.error('[error]', error)
      const { status, body: errBody } = errorPayload(error)
      const headers = {}
      if (error instanceof LaneError && error.retryAfterMs) headers['retry-after'] = String(Math.ceil(error.retryAfterMs / 1000))
      sendJson(res, status, errBody, headers)
    }
  })
}

export { HttpError }
