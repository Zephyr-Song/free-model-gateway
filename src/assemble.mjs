/**
 * Assemble streamed chunks into one `chat.completion` object (for
 * non-streaming callers) — the gateway always streams upstream, so every
 * protocol has a single code path.
 */
export function createAssembler() {
  const state = { role: 'assistant', content: '', reasoning: '', toolCalls: [], finishReason: null, usage: null }
  const byIndex = new Map()
  return {
    state,
    push(chunk) {
      const choice = chunk?.choices?.[0]
      if (chunk?.usage) state.usage = { ...state.usage, ...chunk.usage }
      if (!choice) return
      const delta = choice.delta ?? {}
      if (delta.role) state.role = delta.role
      if (typeof delta.content === 'string') state.content += delta.content
      const reasoning = delta.reasoning ?? delta.reasoning_content ?? delta.reasoning_text
      if (typeof reasoning === 'string') state.reasoning += reasoning
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const key = call.index ?? 0
          const slot = byIndex.get(key) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (call.id) slot.id = call.id
          if (call.function?.name) slot.function.name += call.function.name
          if (typeof call.function?.arguments === 'string') slot.function.arguments += call.function.arguments
          byIndex.set(key, slot)
        }
      }
      if (choice.finish_reason) state.finishReason = choice.finish_reason
    },
    finish({ id, model, created }) {
      const toolCalls = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, call], index) => ({
        id: call.id || `call_${index}`,
        type: 'function',
        function: { name: call.function.name, arguments: call.function.arguments || '{}' },
      }))
      const message = { role: 'assistant', content: state.content || (toolCalls.length ? null : '') }
      if (state.reasoning) message.reasoning_content = state.reasoning
      if (toolCalls.length) message.tool_calls = toolCalls
      return {
        id: id ?? `chatcmpl-${Date.now().toString(36)}`,
        object: 'chat.completion',
        created: created ?? Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, logprobs: null, finish_reason: state.finishReason ?? (toolCalls.length ? 'tool_calls' : 'stop') }],
        usage: state.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }
    },
  }
}

/** Collect every chunk into an assembler and return the final chat.completion. */
export async function collectChat(run) {
  const assembler = createAssembler()
  const result = await run((chunk) => assembler.push(chunk))
  const final = assembler.finish({ id: `chatcmpl-${randomId()}`, model: result.model })
  return { ...final, _servedBy: result }
}

export function randomId(prefix = '') {
  return prefix + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6)
}
