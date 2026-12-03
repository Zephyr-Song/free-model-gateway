/**
 * MCP server over stdio (JSON-RPC 2.0, newline-delimited).
 *
 * WorkBuddy (and any MCP client) cannot swap its own model for an arbitrary
 * OpenAI-compatible endpoint, so the gateway is exposed as tools instead:
 *
 *   list_models  → every model the gateway can serve, grouped by lane
 *   chat         → one completion through the fallback chain, text in, text out
 *
 * Only JSON-RPC goes to stdout; diagnostics go to stderr.
 */
import readline from 'node:readline'
import { collectChat } from './assemble.mjs'
import { loadConfig } from './config.mjs'
import { runChain } from './router.mjs'
import { listAllModels } from './server.mjs'

const PROTOCOL_VERSION = '2025-06-18'

const TOOLS = [
  {
    name: 'list_models',
    description: 'List the models this gateway can serve (Kilo free pool, configured providers and fallback combos). Free models may log prompts upstream: do not send secrets through `chat`.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'chat',
    description: 'Send one prompt to a free model and return the assistant text. Use for drafts, summaries, translations, brainstorming and other non-sensitive work; it costs nothing and needs no API key.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The user message to answer.' },
        model: { type: 'string', description: 'Model id from list_models, or a combo such as "combo:free" (default).' },
        system: { type: 'string', description: 'Optional system / role instruction.' },
        max_tokens: { type: 'number', description: 'Optional output cap, shared by reasoning and answer; defaults to 8192.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
]

async function callTool(name, args, ctx) {
  if (name === 'list_models') {
    const listing = await listAllModels(ctx)
    const text = listing.data.map((row) => `${row.id}\t${row.owned_by}`).join('\n')
    return { content: [{ type: 'text', text }], structuredContent: { models: listing.data } }
  }
  if (name === 'chat') {
    const prompt = String(args?.prompt ?? '')
    if (!prompt.trim()) return { content: [{ type: 'text', text: 'prompt is empty' }], isError: true }
    const model = args?.model || ctx.cfg.defaultModel
    const messages = [...(args?.system ? [{ role: 'system', content: String(args.system) }] : []), { role: 'user', content: prompt }]
    const run = async (maxTokens) => {
      const { _servedBy, ...final } = await collectChat((onChunk) => runChain({ model, body: { messages, max_tokens: maxTokens }, onChunk, cfg: ctx.cfg, lanes: ctx.lanes }))
      return { final, servedBy: _servedBy }
    }
    const requested = Number(args?.max_tokens) || 8192
    let { final, servedBy } = await run(requested)
    // Reasoning models spend the same output budget on thinking; an answer
    // that ran out before the first visible token gets one retry with 4x budget.
    const messageOf = (result) => result.choices?.[0]?.message ?? {}
    if (!messageOf(final).content && final.choices?.[0]?.finish_reason === 'length') {
      const retry = await run(requested * 4)
      if (messageOf(retry.final).content) { final = retry.final; servedBy = retry.servedBy }
    }
    const message = messageOf(final)
    const text = message.content
      || (message.tool_calls?.length ? '(model requested tools, none are available here)' : '(模型把输出预算全部用在了思考上，没有给出正文；请提高 max_tokens 或换用 combo:free 中的其它模型)')
    return {
      content: [{ type: 'text', text }],
      structuredContent: { text, model: servedBy?.model, lane: servedBy?.lane, reasoning: message.reasoning_content ?? '', usage: final.usage },
    }
  }
  throw Object.assign(new Error(`unknown tool "${name}"`), { code: -32602 })
}

/** Run the MCP server on the given stdio streams. Returns when stdin closes. */
export function startMcp({ input = process.stdin, output = process.stdout, log = console.error } = {}) {
  const ctx = loadConfig()
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  const send = (payload) => output.write(`${JSON.stringify(payload)}\n`)

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    const { id, method, params } = msg ?? {}
    const isNotification = id === undefined || id === null
    const reply = (result) => { if (!isNotification) send({ jsonrpc: '2.0', id, result }) }
    const fail = (code, message, data) => { if (!isNotification) send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }) }

    try {
      switch (method) {
        case 'initialize':
          reply({
            protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'free-model-gateway', version: '0.1.0' },
            instructions: 'Free LLM access via Kilo AI\'s public free model pool. Use list_models to discover ids, then chat to get completions. Prompts may be logged upstream: never pass secrets or personal data.',
          })
          return
        case 'notifications/initialized':
        case 'notifications/cancelled':
        case 'notifications/roots/list_changed':
          return
        case 'ping':
          reply({})
          return
        case 'tools/list':
          reply({ tools: TOOLS })
          return
        case 'tools/call': {
          const result = await callTool(params?.name, params?.arguments ?? {}, ctx)
          reply(result)
          return
        }
        case 'resources/list':
          reply({ resources: [] })
          return
        case 'resources/templates/list':
          reply({ resourceTemplates: [] })
          return
        case 'prompts/list':
          reply({ prompts: [] })
          return
        default:
          fail(-32601, `method not found: ${method}`)
      }
    } catch (error) {
      if (method === 'tools/call') reply({ content: [{ type: 'text', text: `error: ${error?.message ?? error}` }], isError: true })
      else fail(-32603, 'internal error', { message: error?.message ?? String(error) })
      log(`[mcp] ${method} failed: ${error?.message ?? error}`)
    }
  })
  return new Promise((resolve) => rl.on('close', resolve))
}
