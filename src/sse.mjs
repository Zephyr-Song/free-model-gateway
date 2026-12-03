/**
 * Minimal SSE reader for a fetch Response body.
 * Yields the `data:` payload of every event; `[DONE]` ends the stream.
 *
 * @param {ReadableStream<Uint8Array>} body
 * @param {AbortSignal} [signal]
 */
export async function* sseData(body, signal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).replace(/^ /, '')
        if (data === '[DONE]') return
        if (data) yield data
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
}

/** Serialize one SSE frame. */
export function sseFrame(event, data) {
  return `${event ? `event: ${event}\n` : ''}data: ${data}\n\n`
}
