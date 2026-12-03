/**
 * Anthropic Messages API ↔ Chat Completions.
 *
 * Claude Code (and anything else speaking `/v1/messages`) can point at the
 * gateway. Translates request bodies, and encodes streamed chat chunks into
 * the Anthropic event sequence (message_start / content_block_* / message_delta
 * / message_stop) including `thinking` and `tool_use` blocks.
 */
import { randomId } from '../assemble.mjs'

/** Messages request → Chat Completions body. Returns { body, effort }. */
export function messagesToChat(req) {
  const messages = []
  if (typeof req.system === 'string' && req.system.trim()) messages.push({ role: 'system', content: req.system })
  else if (Array.isArray(req.system)) {
    const text = req.system.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n')
    if (text) messages.push({ role: 'system', content: text })
  }

  for (const message of req.messages ?? []) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    if (typeof message.content === 'string') { messages.push({ role, content: message.content }); continue }
    if (!Array.isArray(message.content)) continue

    if (role === 'assistant') {
      let text = ''
      const toolCalls = []
      for (const block of message.content) {
        if (block?.type === 'text') text += block.text ?? ''
        else if (block?.type === 'tool_use') {
          toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } })
        }
      }
      if (toolCalls.length) messages.push({ role: 'assistant', content: text || null, tool_calls: toolCalls })
      else if (text) messages.push({ role: 'assistant', content: text })
      continue
    }

    // user turn: text / image / tool_result blocks
    const parts = []
    const toolMessages = []
    for (const block of message.content) {
      if (block?.type === 'text') parts.push({ type: 'text', text: block.text ?? '' })
      else if (block?.type === 'image') {
        const source = block.source ?? {}
        const url = source.type === 'url' ? source.url : `data:${source.media_type ?? 'image/png'};base64,${source.data ?? ''}`
        parts.push({ type: 'image_url', image_url: { url } })
      } else if (block?.type === 'tool_result') {
        const content = Array.isArray(block.content)
          ? block.content.filter((part) => part?.type === 'text').map((part) => part.text ?? '').join('\n')
          : typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')
        toolMessages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: block.is_error ? content : content })
      }
    }
    // tool results must follow the assistant tool_calls message directly
    messages.push(...toolMessages)
    if (parts.length) messages.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts })
    else if (!toolMessages.length) messages.push({ role: 'user', content: '' })
  }

  const body = { messages }
  if (Array.isArray(req.tools)) {
    const tools = req.tools.filter((tool) => tool?.name).map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema ?? { type: 'object', properties: {} } },
    }))
    if (tools.length) body.tools = tools
  }
  if (req.tool_choice?.type === 'any') body.tool_choice = 'required'
  else if (req.tool_choice?.type === 'tool') body.tool_choice = { type: 'function', function: { name: req.tool_choice.name } }
  else if (req.tool_choice?.type === 'auto') body.tool_choice = 'auto'
  else if (req.tool_choice?.type === 'none') body.tool_choice = 'none'
  if (Number(req.max_tokens) > 0) body.max_tokens = Math.trunc(req.max_tokens)
  if (req.temperature != null) body.temperature = req.temperature
  if (req.top_p != null) body.top_p = req.top_p
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) body.stop = req.stop_sequences
  let effort
  if (req.thinking?.type === 'enabled') effort = 'high'
  else if (req.thinking?.type === 'adaptive') effort = 'medium'
  if (req.output_config?.effort) effort = req.output_config.effort
  return { body, effort }
}

function stopReason(finishReason, hasToolCalls) {
  if (finishReason === 'length' || finishReason === 'max_tokens') return 'max_tokens'
  if (hasToolCalls || finishReason === 'tool_calls') return 'tool_use'
  if (finishReason === 'content_filter') return 'refusal'
  return 'end_turn'
}

/**
 * Streaming encoder: feed normalized chunks, emit Anthropic SSE events.
 * @param {(event: string, data: object) => void} emit
 */
export function createMessagesStream(emit, { model }) {
  const id = `msg_${randomId()}`
  const blocks = []
  let open = null // { kind: 'thinking' | 'text' | 'tool_use', index, ... }
  const tools = new Map()
  let finishReason = null
  let usage = null

  emit('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
  emit('ping', { type: 'ping' })

  function closeBlock() {
    if (!open) return
    if (open.kind === 'tool_use') open.block.input = safeParse(open.args)
    emit('content_block_stop', { type: 'content_block_stop', index: open.index })
    blocks.push(open.block)
    open = null
  }
  function openBlock(kind, extra = {}) {
    closeBlock()
    const index = blocks.length
    const block = kind === 'thinking' ? { type: 'thinking', thinking: '', signature: '' }
      : kind === 'text' ? { type: 'text', text: '' }
        : { type: 'tool_use', id: extra.id, name: extra.name, input: {} }
    open = { kind, index, block, text: '', args: '' }
    emit('content_block_start', { type: 'content_block_start', index, content_block: block })
  }

  return {
    id,
    push(chunk, meta) {
      if (chunk?._fallback) { closeBlock(); return }
      if (chunk?.usage) usage = chunk.usage
      const choice = chunk?.choices?.[0]
      if (!choice) return
      const delta = choice.delta ?? {}
      const reasoning = delta.reasoning ?? delta.reasoning_content ?? delta.reasoning_text
      if (typeof reasoning === 'string' && reasoning.length) {
        if (!open || open.kind !== 'thinking') openBlock('thinking')
        open.text += reasoning
        open.block.thinking = open.text
        emit('content_block_delta', { type: 'content_block_delta', index: open.index, delta: { type: 'thinking_delta', thinking: reasoning } })
      }
      if (typeof delta.content === 'string' && delta.content.length) {
        if (!open || open.kind !== 'text') openBlock('text')
        open.text += delta.content
        open.block.text = open.text
        emit('content_block_delta', { type: 'content_block_delta', index: open.index, delta: { type: 'text_delta', text: delta.content } })
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const key = call.index ?? 0
          let slot = tools.get(key)
          if (!slot) { slot = { id: '', name: '', args: '' }; tools.set(key, slot) }
          if (call.id) slot.id = call.id
          if (call.function?.name) slot.name += call.function.name
          const args = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          if (!open || open.kind !== 'tool_use' || open.id !== key) openBlock('tool_use', { id: slot.id || `toolu_${key}`, name: slot.name })
          if (args) {
            open.args += args
            emit('content_block_delta', { type: 'content_block_delta', index: open.index, delta: { type: 'input_json_delta', partial_json: args } })
          }
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    },
    finish() {
      closeBlock()
      const hasTools = blocks.some((block) => block.type === 'tool_use')
      const outputTokens = Number(usage?.completion_tokens) || 0
      const inputTokens = Number(usage?.prompt_tokens) || 0
      emit('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason(finishReason, hasTools), stop_sequence: null }, usage: { input_tokens: inputTokens, output_tokens: outputTokens } })
      emit('message_stop', { type: 'message_stop' })
      return { id, type: 'message', role: 'assistant', model, content: blocks, stop_reason: stopReason(finishReason, hasTools), stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: outputTokens } }
    },
    fail(error) {
      emit('error', { type: 'error', error: { type: 'overloaded_error', message: error?.message ?? 'upstream failed' } })
    },
  }
}

function safeParse(text) {
  try { return JSON.parse(text || '{}') } catch { return {} }
}

/** Non-streaming: chat.completion → Anthropic message object. */
export function chatToMessages(chat) {
  const message = chat.choices?.[0]?.message ?? {}
  const content = []
  if (message.reasoning_content) content.push({ type: 'thinking', thinking: message.reasoning_content, signature: '' })
  if (typeof message.content === 'string' && message.content.length) content.push({ type: 'text', text: message.content })
  for (const call of message.tool_calls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.function?.name, input: safeParse(call.function?.arguments) })
  const inputTokens = Number(chat.usage?.prompt_tokens) || 0
  const outputTokens = Number(chat.usage?.completion_tokens) || 0
  return { id: `msg_${randomId()}`, type: 'message', role: 'assistant', model: chat.model, content, stop_reason: stopReason(chat.choices?.[0]?.finish_reason, Boolean(message.tool_calls?.length)), stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: outputTokens } }
}
