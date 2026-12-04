/**
 * Offline suite: a local mock of Kilo's gateway replaces the real upstream, so
 * nothing here touches the network. Run with `npm test`.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'

// The lane reads FMG_KILO_BASE at import time: point it at the mock before
// any gateway module loads.
const received = []
const mock = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock')
  if (req.method === 'GET' && url.pathname === '/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({
      data: [
        { id: 'free/a:free', isFree: true, context_length: 1000, supported_parameters: ['tools', 'reasoning', 'reasoning_effort'], architecture: { input_modality: ['text', 'image'] } },
        { id: 'free/b:free', isFree: true, context_length: 2000, supported_parameters: ['tools', 'reasoning'] },
        { id: 'free/throttle:free', isFree: true, context_length: 2000, supported_parameters: ['tools'] },
        { id: 'free/cut:free', isFree: true, context_length: 2000, supported_parameters: ['tools'] },
        { id: 'free/think-throttle:free', isFree: true, context_length: 2000, supported_parameters: ['tools', 'reasoning'] },
        { id: 'paid/x', isFree: false, context_length: 4096 },
      ],
    }))
  }
  if (req.method === 'POST' && url.pathname === '/chat/completions') {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    received.push({ url: url.pathname, body, headers: req.headers })
    if (body.model === 'free/throttle:free') { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' }); return res.end(JSON.stringify({ error: { message: 'rate limited' } })) }
    if (body.model === 'free/cut:free') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'par' } }] })}\n\n`)
      res.flushHeaders()
      return setTimeout(() => res.destroy(), 20)
    }
    if (body.model === 'free/think-throttle:free') {
      // reasons for a while, then the gateway refuses mid-stream
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'gen_x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { reasoning: 'hmm' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ error: { code: 429, message: 'Free usage limit reached' } })}\n\n`)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const id = 'gen_test'
    const send = (obj) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: body.model, ...obj })}\n\n`)
    const wantsTools = Array.isArray(body.tools) && body.tools.length
    const thinking = body.model === 'free/b:free' || body.reasoning_effort || body.reasoning
    send({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
    if (thinking && body.model !== 'free/notext:free') send({ choices: [{ index: 0, delta: { reasoning: 'let me ' }, finish_reason: null }] })
    if (thinking && body.model !== 'free/notext:free') send({ choices: [{ index: 0, delta: { reasoning: 'think' }, finish_reason: null }] })
    if (wantsTools) {
      const toolName = body.tools[0].function.name
      const args = toolName === 'exec' ? '{"input":"cat file.txt"}' : '{"city":"Suzhou"}'
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: toolName, arguments: '' } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 9) } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(9) } }] }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    } else {
      send({ choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: { content: ' world' }, finish_reason: null }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    }
    send({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, completion_tokens_details: { reasoning_tokens: 2 } } })
    res.write('data: [DONE]\n\n')
    return res.end()
  }
  res.writeHead(404)
  res.end()
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
const mockPort = mock.address().port
after(() => mock.close())

process.env.FMG_KILO_BASE = `http://127.0.0.1:${mockPort}`
process.env.FMG_CONFIG = new URL('./no-such-config.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const { createServer } = await import('../src/server.mjs')
const { loadConfig } = await import('../src/config.mjs')
const { startMcp } = await import('../src/mcp.mjs')
const { runChain } = await import('../src/router.mjs')
const { responsesToChat } = await import('../src/protocols/responses.mjs')
const { messagesToChat } = await import('../src/protocols/messages.mjs')

const ctx = loadConfig()
const server = createServer({ cfg: { ...ctx.cfg, port: 0 }, lanes: ctx.lanes })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}`
after(() => server.close())

async function post(path, body, headers = {}) {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, text, json: (() => { try { return JSON.parse(text) } catch { return null } })(), headers: res.headers }
}
const sseEvents = (text) => text.split('\n\n').filter((f) => f.includes('data:')).map((frame) => {
  const event = frame.match(/^event: (.+)$/m)?.[1] ?? ''
  const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
  return { event, data }
})

test('GET /v1/models lists only free ids plus combos', async () => {
  const res = await fetch(`${base}/v1/models`)
  const json = await res.json()
  const ids = json.data.map((row) => row.id)
  assert.ok(ids.includes('combo:free'))
  assert.ok(!json.data.some((row) => row.owned_by === 'kilo' && !row.id.includes(':free')))
})

test('chat: non-stream assembles content, usage and served-by headers', async () => {
  const r = await post('/v1/chat/completions', { model: 'free/a:free', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(r.status, 200)
  assert.equal(r.json.choices[0].message.content, 'Hello world')
  assert.equal(r.json.choices[0].finish_reason, 'stop')
  assert.equal(r.json.usage.prompt_tokens, 11)
  assert.equal(r.headers.get('x-served-model'), 'free/a:free')
})

test('chat: stream relays chunks and terminates with [DONE]', async () => {
  const r = await post('/v1/chat/completions', { model: 'free/a:free', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  const events = sseEvents(r.text)
  assert.equal(events.at(-1).data, '[DONE]')
  const text = events.filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data).choices?.[0]?.delta?.content ?? '').join('')
  assert.equal(text, 'Hello world')
  assert.equal(r.headers.get('content-type').startsWith('text/event-stream'), true)
})

test('chat: reasoning_effort reaches the upstream in the dialect the model declares', async () => {
  await post('/v1/chat/completions', { model: 'free/b:free', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] })
  const sent = received.at(-1).body
  assert.equal(sent.reasoning.effort, 'high')
  assert.equal(sent.reasoning_effort, undefined, 'model declares no reasoning_effort param, must not send it')
  assert.equal(sent.stream, true)
  assert.equal(sent.store, undefined)
})

test('responses: request is translated to chat and back', async () => {
  const r = await post('/v1/responses', {
    model: 'free/a:free',
    instructions: 'be brief',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather?' }] },
      { type: 'function_call', call_id: 'call_9', name: 'get_weather', arguments: '{"city":"Suzhou"}' },
      { type: 'function_call_output', call_id: 'call_9', output: '22C' },
      { type: 'reasoning', id: 'rs_1', summary: [] },
    ],
    tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
    reasoning: { effort: 'low' },
  })
  assert.equal(r.status, 200)
  const sent = received.at(-1).body
  assert.deepEqual(sent.messages[0], { role: 'system', content: 'be brief' })
  assert.equal(sent.messages[1].role, 'user')
  assert.equal(sent.messages[2].tool_calls[0].id, 'call_9')
  assert.deepEqual(sent.messages[3], { role: 'tool', tool_call_id: 'call_9', content: '22C' })
  assert.deepEqual(sent.tools[0].function, { name: 'get_weather', description: '', parameters: { type: 'object' } })
  assert.equal(sent.reasoning_effort, 'low')
  const out = r.json
  assert.equal(out.object, 'response')
  assert.equal(out.output[0].type, 'reasoning')
  assert.equal(out.output[1].type, 'function_call')
  assert.equal(out.output[1].arguments, '{"city":"Suzhou"}')
  assert.equal(out.usage.input_tokens, 11)
  assert.equal(out.usage.output_tokens_details.reasoning_tokens, 2)
})

test('responses: stream emits the Codex event sequence', async () => {
  const r = await post('/v1/responses', { model: 'free/b:free', stream: true, input: 'hi' })
  const events = sseEvents(r.text).map((e) => ({ ...e, data: JSON.parse(e.data) }))
  const types = events.map((e) => e.type ?? e.data.type)
  assert.equal(types[0], 'response.created')
  assert.equal(types.at(-1), 'response.completed')
  for (const expected of ['response.output_item.added', 'response.reasoning_summary_text.delta', 'response.output_text.delta', 'response.output_item.done', 'response.completed']) assert.ok(types.includes(expected), `missing ${expected}`)
  const completed = events.at(-1).data.response
  assert.equal(completed.status, 'completed')
  assert.equal(completed.output.at(-1).content[0].text, 'Hello world')
  const seqs = events.map((e) => e.data.sequence_number)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'sequence_number must be monotonic')
})

test('responses: stream emits function_call items with arguments', async () => {
  const r = await post('/v1/responses', { model: 'free/a:free', stream: true, input: 'weather?', tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }] })
  const events = sseEvents(r.text).map((e) => JSON.parse(e.data))
  const added = events.find((e) => e.type === 'response.output_item.added' && e.item.type === 'function_call')
  assert.equal(added.item.name, 'get_weather')
  assert.equal(added.item.call_id, 'call_1')
  const done = events.find((e) => e.type === 'response.function_call_arguments.done')
  assert.equal(done.arguments, '{"city":"Suzhou"}')
  const final = events.at(-1).response.output.find((item) => item.type === 'function_call')
  assert.equal(final.status, 'completed')
})

test('messages: request translation and non-stream reply', async () => {
  const r = await post('/v1/messages', {
    model: 'free/a:free', max_tokens: 512, system: [{ type: 'text', text: 'sys' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run it' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Suzhou' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '22C' }, { type: 'text', text: 'thanks' }] },
    ],
    tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
    tool_choice: { type: 'any' },
  })
  assert.equal(r.status, 200)
  const sent = received.at(-1).body
  assert.deepEqual(sent.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user'])
  assert.equal(sent.messages[2].tool_calls[0].function.arguments, '{"city":"Suzhou"}')
  assert.equal(sent.tool_choice, 'required')
  assert.equal(sent.tools[0].function.parameters.type, 'object')
  assert.equal(r.json.type, 'message')
  assert.equal(r.json.stop_reason, 'tool_use')
  assert.equal(r.json.content.at(-1).type, 'tool_use')
  assert.deepEqual(r.json.content.at(-1).input, { city: 'Suzhou' })
})

test('messages: stream emits Anthropic events', async () => {
  const r = await post('/v1/messages', { model: 'free/b:free', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })
  const events = sseEvents(r.text).map((e) => ({ event: e.event || JSON.parse(e.data).type, data: JSON.parse(e.data) }))
  const types = events.map((e) => e.event)
  assert.equal(types[0], 'message_start')
  assert.equal(types.at(-1), 'message_stop')
  for (const expected of ['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta']) assert.ok(types.includes(expected), `missing ${expected}`)
  const deltas = events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta)
  assert.ok(deltas.some((d) => d.type === 'thinking_delta' && d.thinking))
  assert.ok(deltas.some((d) => d.type === 'text_delta'))
  assert.equal(events.at(-2).data.delta.stop_reason, 'end_turn')
})

test('turns with tools use the tool-capable chain; ultra effort is clamped', async () => {
  const r = await post('/v1/chat/completions', {
    model: 'gpt-6.2-sol',
    reasoning_effort: 'ultra',
    messages: [{ role: 'user', content: 'read the file' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  })
  assert.equal(r.status, 200)
  assert.equal(received.at(-1).body.model, 'nvidia/nemotron-3-ultra-550b-a55b:free')
  assert.equal(received.at(-1).body.reasoning_effort, 'high')
  assert.equal(received.at(-1).body.tools.length, 1)
  assert.equal(r.json.choices[0].message.tool_calls[0].function.name, 'read_file')
})

test('image attachments are routed to a vision-capable free model', async () => {
  const r = await post('/v1/chat/completions', {
    model: 'combo:free',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  })
  assert.equal(r.status, 200)
  assert.equal(received.at(-1).body.model, 'nvidia/nemotron-3.5-super-vl:free')
  assert.equal(r.headers.get('x-served-model'), 'nvidia/nemotron-3.5-super-vl:free')
})

test('unknown model ids are mapped to the default free chain', async () => {
  // Codex desktop's model picker can pin a paid model name such as gpt-6.2-sol.
  // The gateway must not forward that id upstream, where it answers "sign in".
  const r = await post('/v1/chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(r.status, 200)
  const served = received.at(-1).body.model
  assert.ok(served.endsWith(':free'), `expected a free model id upstream, got ${served}`)
  const strict = { ...ctx.cfg, mapUnknownToDefault: false }
  const { resolveCandidates } = await import('../src/config.mjs')
  await assert.rejects(resolveCandidates('gpt-6.2-sol', { cfg: strict, lanes: ctx.lanes }), /not available on any configured lane/)
})

test('combo: a link failing before output is replaced invisibly', async () => {
  const cfg = { ...ctx.cfg, combos: { free: ['free/throttle:free', 'free/a:free'] } }
  const chunks = []
  const served = await runChain({ model: 'combo:free', body: { messages: [{ role: 'user', content: 'hi' }] }, onChunk: (c) => chunks.push(c), cfg, lanes: ctx.lanes })
  assert.equal(served.model, 'free/a:free')
  assert.equal(received.slice(-2).map((row) => row.body.model).join(','), 'free/throttle:free,free/a:free')
  assert.equal(chunks.filter((c) => c?._fallback).length, 0, 'nothing was produced, so no marker is needed')
  assert.equal(chunks.map((c) => c?.choices?.[0]?.delta?.content ?? '').join(''), 'Hello world')
})

test('combo: a link that only reasoned and then died still falls back', async () => {
  const cfg = { ...ctx.cfg, combos: { free: ['free/think-throttle:free', 'free/b:free'] } }
  const chunks = []
  const served = await runChain({ model: 'combo:free', body: { messages: [{ role: 'user', content: 'hi' }] }, onChunk: (c) => chunks.push(c), cfg, lanes: ctx.lanes })
  assert.equal(served.model, 'free/b:free')
  assert.equal(chunks.filter((c) => c?._fallback).length, 1, 'encoder is told to close the dead reasoning block')
  assert.equal(chunks.map((c) => c?.choices?.[0]?.delta?.content ?? '').join(''), 'Hello world')
})

test('a turn that already produced output is not replayed', async () => {
  const cfg = { ...ctx.cfg, combos: { free: ['free/cut:free', 'free/a:free'] } }
  const chunks = []
  await assert.rejects(runChain({ model: 'combo:free', body: { messages: [{ role: 'user', content: 'hi' }] }, onChunk: (c) => chunks.push(c), cfg, lanes: ctx.lanes }))
  assert.ok(chunks.some((c) => c?.choices?.[0]?.delta?.content === 'par'))
  assert.equal(received.at(-1).body.model, 'free/cut:free', 'second link must not be tried')
})

test('every link failing maps to the upstream status (429 + retry-after)', async () => {
  const r = await post('/v1/chat/completions', { model: 'free/throttle:free', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(r.status, 429)
  assert.equal(r.json.error.code, 'rate_limit_exceeded')
  assert.equal(r.headers.get('retry-after'), '7')
  const s = await post('/v1/chat/completions', { model: 'free/throttle:free', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.ok(s.text.includes('"error"'))
})

test('responses stream reports failure as response.failed', async () => {
  const r = await post('/v1/responses', { model: 'free/throttle:free', stream: true, input: 'hi' })
  assert.ok(r.text.includes('response.failed'))
})

test('api key is enforced when configured', async () => {
  const locked = createServer({ cfg: { ...ctx.cfg, apiKey: 'secret-key', combos: ctx.cfg.combos }, lanes: ctx.lanes })
  locked.listen(0, '127.0.0.1'); await once(locked, 'listening')
  const url = `http://127.0.0.1:${locked.address().port}`
  try {
    assert.equal((await fetch(`${url}/v1/models`)).status, 401)
    assert.equal((await fetch(`${url}/v1/models`, { headers: { authorization: 'Bearer wrong' } })).status, 401)
    assert.equal((await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'secret-key' } })).status, 200)
    assert.equal((await fetch(`${url}/health`)).status, 200, 'health stays open')
  } finally { locked.close() }
})

test('mcp: initialize, tools/list, tools/call chat over stdio', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let buffer = ''
  output.on('data', (d) => { buffer += d.toString() })
  const done = startMcp({ input, output, log: () => {} })
  const lines = () => buffer.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const send = (obj) => input.write(`${JSON.stringify(obj)}\n`)
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'chat', arguments: { prompt: 'hi', model: 'free/a:free' } } })
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_models', arguments: {} } })
  send({ jsonrpc: '2.0', id: 5, method: 'nope/nope' })
  // wait until every reply (including the async chat call, id 3) has landed
  for (let i = 0; i < 100 && ![1, 2, 3, 4, 5].every((id) => lines().some((m) => m.id === id)); i++) await new Promise((r) => setTimeout(r, 20))
  input.end(); await done
  const replies = lines()
  const byId = (id) => replies.find((m) => m.id === id)
  assert.equal(byId(1).result.protocolVersion, '2025-06-18')
  assert.deepEqual(byId(2).result.tools.map((t) => t.name), ['list_models', 'chat'])
  assert.equal(byId(3).result.content[0].text, 'Hello world')
  assert.equal(byId(3).result.structuredContent.model, 'free/a:free')
  assert.ok(byId(4).result.content[0].text.includes('combo:free'))
  assert.equal(byId(5).error.code, -32601)
})

test('protocol helpers reject nothing silently', async () => {
  const { body } = messagesToChat({ messages: [{ role: 'user', content: 'x' }], max_tokens: 10 })
  assert.deepEqual(body, { messages: [{ role: 'user', content: 'x' }], max_tokens: 10 })
  const r = responsesToChat({ input: 'hello', tools: [{ type: 'web_search' }] })
  assert.equal(r.body.tools, undefined, 'non-function tools are dropped, not sent upstream')
})

test('responses: custom (freeform) tools are translated to functions and back', async () => {
  const r = await post('/v1/responses', {
    model: 'free/a:free',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'read the file' }] },
      { type: 'custom_tool_call', call_id: 'cst_1', name: 'exec', input: 'ls -la' },
      { type: 'custom_tool_call_output', call_id: 'cst_1', output: 'file.txt' },
    ],
    tools: [{ type: 'custom', name: 'exec', description: 'Run a command' }],
  })
  assert.equal(r.status, 200)
  const sent = received.at(-1).body
  // custom tool went upstream as a function with an `input` argument
  assert.equal(sent.tools[0].function.name, 'exec')
  assert.deepEqual(sent.tools[0].function.parameters.required, ['input'])
  // past custom_tool_call history became tool messages with an input payload
  const assistantTurn = sent.messages.find((m) => m.role === 'assistant' && m.tool_calls)
  assert.equal(assistantTurn.tool_calls[0].function.name, 'exec')
  assert.deepEqual(JSON.parse(assistantTurn.tool_calls[0].function.arguments), { input: 'ls -la' })
  assert.deepEqual(sent.messages.at(-1), { role: 'tool', tool_call_id: 'cst_1', content: 'file.txt' })
  // the reply's function_call came back as a custom_tool_call with freeform input
  const call = r.json.output.find((item) => item.type === 'custom_tool_call')
  assert.equal(call.name, 'exec')
  assert.equal(call.input, 'cat file.txt')
})

test('responses: stream emits custom_tool_call events for custom tools', async () => {
  const r = await post('/v1/responses', {
    model: 'free/b:free',
    stream: true,
    input: 'run it',
    tools: [{ type: 'custom', name: 'exec', description: 'Run a command' }],
  })
  const events = sseEvents(r.text).map((e) => ({ ...e, data: JSON.parse(e.data) }))
  const types = events.map((e) => e.type ?? e.data.type)
  for (const expected of ['response.custom_tool_call_input.delta', 'response.custom_tool_call_input.done']) {
    assert.ok(types.includes(expected), `missing ${expected}`)
  }
  const doneEvent = events.find((e) => e.data.type === 'response.output_item.done' && e.data.item?.type === 'custom_tool_call')
  assert.ok(doneEvent, 'a custom_tool_call item must be completed')
  const doneItem = doneEvent.data.item
  assert.equal(doneItem.type, 'custom_tool_call')
  assert.equal(doneItem.input, 'cat file.txt')
  const envelope = events.at(-1).data.response
  assert.equal(envelope.output.at(-1).type, 'custom_tool_call')
})
