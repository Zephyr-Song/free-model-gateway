/**
 * OpenAI Responses API ↔ Chat Completions.
 *
 * Codex speaks the Responses wire (`wire_api = "responses"`). Kilo speaks
 * Chat Completions. This module translates in both directions, including the
 * streaming event sequence Codex parses (output_item / output_text /
 * function_call_arguments / completed).
 */
import { randomId } from '../assemble.mjs'

/** Responses request → Chat Completions body. Returns { body, effort, customTools }. */
export function responsesToChat(req) {
  // Codex (desktop) registers its exec/apply-patch style tools as Responses
  // `custom` (freeform) tools. Third-party chat models only understand JSON
  // schema `function` tools, so we translate custom → function on the way in
  // and function_call → custom_tool_call on the way out. Without this the
  // gateway silently drops Codex's core tools and the model imitates tool
  // calls as literal XML text in its message body.
  const customTools = new Set()
  const messages = []
  if (typeof req.instructions === 'string' && req.instructions.trim()) messages.push({ role: 'system', content: req.instructions })
  const input = req.input ?? []
  const items = typeof input === 'string' ? [{ type: 'message', role: 'user', content: input }] : Array.isArray(input) ? input : []

  const flushCalls = (calls) => {
    if (!calls.length) return
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: calls.map((call, index) => ({
        id: call.call_id || `call_${index}`,
        type: 'function',
        function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) },
      })),
    })
  }

  let pending = []
  for (const item of items) {
    if (typeof item === 'string') { flushCalls(pending); pending = []; messages.push({ role: 'user', content: item }); continue }
    if (!item || typeof item !== 'object') continue
    switch (item.type) {
      case 'function_call':
        pending.push(item)
        continue
      case 'custom_tool_call':
        // Codex replays past custom tool calls as { name, input } freeform
        // items; upstream saw them as function calls with an `input` arg.
        pending.push({ call_id: item.call_id, name: item.name, arguments: typeof item.input === 'string' ? JSON.stringify({ input: item.input }) : JSON.stringify(item.input ?? {}) })
        continue
      case 'function_call_output':
        flushCalls(pending); pending = []
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '') })
        continue
      case 'custom_tool_call_output':
        flushCalls(pending); pending = []
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '') })
        continue
      case 'message': {
        flushCalls(pending); pending = []
        const role = item.role === 'developer' ? 'system' : item.role ?? 'user'
        messages.push({ role, content: contentToChat(item.content) })
        continue
      }
      default:
        // reasoning / item_reference / anything else carries no new turns
        continue
    }
  }
  flushCalls(pending)

  const body = { messages }
  if (Array.isArray(req.tools)) {
    const tools = []
    for (const tool of req.tools) {
      if (tool?.type === 'function') {
        tools.push({ type: 'function', function: { name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? { type: 'object', properties: {} } } })
      } else if (tool?.type === 'custom') {
        customTools.add(tool.name)
        tools.push({
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description ?? '',
            parameters: { type: 'object', properties: { input: { type: 'string', description: 'Freeform command or payload text' } }, required: ['input'] },
          },
        })
      }
    }
    if (tools.length) body.tools = tools
  }
  if (req.tool_choice != null) {
    const choice = req.tool_choice
    if (typeof choice === 'string') body.tool_choice = choice
    else if (choice.type === 'function') body.tool_choice = { type: 'function', function: { name: choice.name } }
    else if (choice.type === 'auto' || choice.type === 'none') body.tool_choice = choice.type
  }
  if (Number(req.max_output_tokens) > 0) body.max_tokens = Math.trunc(req.max_output_tokens)
  if (req.temperature != null) body.temperature = req.temperature
  if (req.top_p != null) body.top_p = req.top_p
  const format = req.text?.format
  if (format?.type === 'json_schema') body.response_format = { type: 'json_schema', json_schema: { name: format.name ?? 'response', schema: format.schema ?? {}, strict: Boolean(format.strict) } }
  else if (format?.type === 'json_object') body.response_format = { type: 'json_object' }
  const effort = typeof req.reasoning?.effort === 'string' ? req.reasoning.effort : undefined
  return { body, effort, customTools }
}

/** Extract the freeform `input` payload a custom tool expects from upstream function-call arguments. */
export function customInputFromArguments(argumentsText) {
  const raw = typeof argumentsText === 'string' ? argumentsText : JSON.stringify(argumentsText ?? {})
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && typeof parsed.input === 'string') return parsed.input
    if (typeof parsed === 'string') return parsed
  } catch { /* not JSON */ }
  return raw
}

function contentToChat(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  if (content.every((part) => part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text')) {
    return content.map((part) => part.text ?? '').join('')
  }
  return content.map((part) => {
    if (part?.type === 'input_image' || part?.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
      return { type: 'image_url', image_url: { url } }
    }
    return { type: 'text', text: part?.text ?? '' }
  })
}

/** Build the `response` object served for `response.created` / non-stream. */
export function responseEnvelope({ id, model, status, output, usage }) {
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output,
    usage: usage ?? null,
    error: null,
    incomplete_details: null,
  }
}

export function mapUsage(chatUsage) {
  const prompt = Number(chatUsage?.prompt_tokens) || 0
  const completion = Number(chatUsage?.completion_tokens) || 0
  const reasoning = Number(chatUsage?.completion_tokens_details?.reasoning_tokens) || 0
  const cached = Number(chatUsage?.prompt_tokens_details?.cached_tokens) || 0
  return { input_tokens: prompt, output_tokens: completion, total_tokens: prompt + completion, input_tokens_details: { cached_tokens: cached }, output_tokens_details: { reasoning_tokens: reasoning } }
}

/**
 * Streaming encoder: feed normalized chunks, emit Responses SSE events as strings.
 * @param {(event: string, data: object) => void} emit
 */
export function createResponsesStream(emit, { model, customTools } = {}) {
  const id = `resp_${randomId()}`
  const output = []
  let nextIndex = 0
  let openReasoning = null
  let openMessage = null
  const calls = new Map()
  let seq = 0
  const isCustom = (name) => customTools?.has?.(name)

  const envelope = (status) => responseEnvelope({ id, model, status, output, usage: mapUsage(lastUsage) })
  let lastUsage = null
  emit('response.created', { type: 'response.created', sequence_number: seq++, response: envelope('in_progress') })
  emit('response.in_progress', { type: 'response.in_progress', sequence_number: seq++, response: envelope('in_progress') })

  function closeReasoning() {
    if (!openReasoning) return
    const item = { ...openReasoning.item, summary: [{ type: 'summary_text', text: openReasoning.text }] }
    emit('response.reasoning_summary_text.done', { type: 'response.reasoning_summary_text.done', sequence_number: seq++, item_id: item.id, output_index: openReasoning.index, summary_index: 0, text: openReasoning.text })
    emit('response.reasoning_summary_part.done', { type: 'response.reasoning_summary_part.done', sequence_number: seq++, item_id: item.id, output_index: openReasoning.index, summary_index: 0, part: { type: 'summary_text', text: openReasoning.text } })
    emit('response.output_item.done', { type: 'response.output_item.done', sequence_number: seq++, output_index: openReasoning.index, item })
    output.push(item)
    openReasoning = null
  }

  function closeMessage() {
    if (!openMessage) return
    const part = { type: 'output_text', text: openMessage.text, annotations: [] }
    const item = { ...openMessage.item, status: 'completed', content: [part] }
    emit('response.output_text.done', { type: 'response.output_text.done', sequence_number: seq++, item_id: item.id, output_index: openMessage.index, content_index: 0, text: openMessage.text })
    emit('response.content_part.done', { type: 'response.content_part.done', sequence_number: seq++, item_id: item.id, output_index: openMessage.index, content_index: 0, part })
    emit('response.output_item.done', { type: 'response.output_item.done', sequence_number: seq++, output_index: openMessage.index, item })
    output.push(item)
    openMessage = null
  }

  function closeCall(key) {
    const call = calls.get(key)
    if (!call || call.closed) return
    call.closed = true
    if (isCustom(call.name)) {
      const input = customInputFromArguments(call.arguments)
      const item = { ...call.item, type: 'custom_tool_call', status: 'completed', input, arguments: undefined }
      delete item.arguments
      emit('response.custom_tool_call_input.done', { type: 'response.custom_tool_call_input.done', sequence_number: seq++, item_id: item.id, input })
      emit('response.output_item.done', { type: 'response.output_item.done', sequence_number: seq++, output_index: call.index, item })
      output.push(item)
      return
    }
    const item = { ...call.item, status: 'completed', arguments: call.arguments }
    emit('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', sequence_number: seq++, item_id: item.id, output_index: call.index, arguments: call.arguments })
    emit('response.output_item.done', { type: 'response.output_item.done', sequence_number: seq++, output_index: call.index, item })
    output.push(item)
  }

  return {
    id,
    push(chunk, meta) {
      if (chunk?._fallback) { closeReasoning(); return }
      if (chunk?.usage) lastUsage = chunk.usage
      const choice = chunk?.choices?.[0]
      if (!choice) return
      const delta = choice.delta ?? {}
      const reasoning = delta.reasoning ?? delta.reasoning_content ?? delta.reasoning_text
      if (typeof reasoning === 'string' && reasoning.length) {
        closeMessage()
        if (!openReasoning) {
          const item = { id: `rs_${randomId()}`, type: 'reasoning', status: 'in_progress', summary: [] }
          openReasoning = { index: nextIndex++, item, text: '' }
          emit('response.output_item.added', { type: 'response.output_item.added', sequence_number: seq++, output_index: openReasoning.index, item })
          emit('response.reasoning_summary_part.added', { type: 'response.reasoning_summary_part.added', sequence_number: seq++, item_id: item.id, output_index: openReasoning.index, summary_index: 0, part: { type: 'summary_text', text: '' } })
        }
        openReasoning.text += reasoning
        emit('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', sequence_number: seq++, item_id: openReasoning.item.id, output_index: openReasoning.index, summary_index: 0, delta: reasoning })
      }
      if (typeof delta.content === 'string' && delta.content.length) {
        closeReasoning()
        if (!openMessage) {
          const item = { id: `msg_${randomId()}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] }
          openMessage = { index: nextIndex++, item, text: '' }
          emit('response.output_item.added', { type: 'response.output_item.added', sequence_number: seq++, output_index: openMessage.index, item })
          emit('response.content_part.added', { type: 'response.content_part.added', sequence_number: seq++, item_id: item.id, output_index: openMessage.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
        }
        openMessage.text += delta.content
        emit('response.output_text.delta', { type: 'response.output_text.delta', sequence_number: seq++, item_id: openMessage.item.id, output_index: openMessage.index, content_index: 0, delta: delta.content })
      }
      if (Array.isArray(delta.tool_calls)) {
        closeReasoning(); closeMessage()
        for (const call of delta.tool_calls) {
          const key = call.index ?? 0
          let slot = calls.get(key)
          if (!slot) {
            slot = { id: '', name: '', arguments: '', index: -1, closed: false, emittedArgs: false }
            calls.set(key, slot)
          }
          if (call.id) slot.id = call.id
          if (call.function?.name) slot.name += call.function.name
          const args = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          if (slot.index < 0 && slot.name && (slot.id || args)) {
            slot.index = nextIndex++
            slot.item = { id: `fc_${randomId()}`, type: 'function_call', status: 'in_progress', arguments: '', call_id: slot.id || `call_${key}`, name: slot.name }
            if (isCustom(slot.name)) {
              // Emit the added item already shaped as a custom_tool_call; text
              // deltas stream through the custom_tool_call_input channel.
              slot.item = { ...slot.item, type: 'custom_tool_call', arguments: undefined }
              delete slot.item.arguments
              emit('response.output_item.added', { type: 'response.output_item.added', sequence_number: seq++, output_index: slot.index, item: { ...slot.item, input: '' } })
            } else {
              emit('response.output_item.added', { type: 'response.output_item.added', sequence_number: seq++, output_index: slot.index, item: slot.item })
            }
          }
          if (slot.index >= 0 && args) {
            slot.arguments += args
            if (isCustom(slot.name)) {
              emit('response.custom_tool_call_input.delta', { type: 'response.custom_tool_call_input.delta', sequence_number: seq++, item_id: slot.item.id, output_index: slot.index, delta: args })
            } else {
              emit('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', sequence_number: seq++, item_id: slot.item.id, output_index: slot.index, delta: args })
            }
          } else if (slot.index < 0) slot.arguments += args
        }
      }
    },
    /** Close all open items and emit response.completed. */
    finish(served) {
      closeReasoning(); closeMessage()
      for (const key of [...calls.keys()]) closeCall(key)
      const response = responseEnvelope({ id, model: served ?? model, status: 'completed', output, usage: mapUsage(lastUsage) })
      emit('response.completed', { type: 'response.completed', sequence_number: seq++, response })
      return response
    },
    fail(error) {
      const response = responseEnvelope({ id, model, status: 'failed', output, usage: mapUsage(lastUsage) })
      response.error = { code: error?.code ?? 'upstream_error', message: error?.message ?? 'upstream failed' }
      emit('response.failed', { type: 'response.failed', sequence_number: seq++, response })
      return response
    },
  }
}

/** Non-streaming: assemble a Responses object from a finished chat.completion. */
export function chatToResponses(chat, { customTools } = {}) {
  const output = []
  const message = chat.choices?.[0]?.message ?? {}
  if (message.reasoning_content) output.push({ id: `rs_${randomId()}`, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: message.reasoning_content }] })
  if (typeof message.content === 'string' && message.content.length) output.push({ id: `msg_${randomId()}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: message.content, annotations: [] }] })
  for (const call of message.tool_calls ?? []) {
    if (customTools?.has?.(call.function?.name)) {
      output.push({ id: `fc_${randomId()}`, type: 'custom_tool_call', status: 'completed', call_id: call.id, name: call.function?.name, input: customInputFromArguments(call.function?.arguments) })
      continue
    }
    output.push({ id: `fc_${randomId()}`, type: 'function_call', status: 'completed', arguments: call.function?.arguments ?? '{}', call_id: call.id, name: call.function?.name })
  }
  return responseEnvelope({ id: `resp_${randomId()}`, model: chat.model, status: 'completed', output, usage: mapUsage(chat.usage) })
}
