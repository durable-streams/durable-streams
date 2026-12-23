/**
 * SSE (Server-Sent Events) parsing utilities for the durable streams protocol.
 *
 * SSE format from protocol:
 * - `event: data` events contain the stream data
 * - `event: control` events contain `streamNextOffset` and optional `streamCursor` and `upToDate`
 */

import { DurableStreamError } from "./error"
import type { Offset } from "./types"

/**
 * Parsed SSE event from the stream.
 */
export interface SSEDataEvent {
  type: `data`
  data: string
}

export interface SSEControlEvent {
  type: `control`
  streamNextOffset: Offset
  streamCursor?: string
  upToDate?: boolean
  streamClosed?: boolean
}

export type SSEEvent = SSEDataEvent | SSEControlEvent

/**
 * Parse SSE events from a ReadableStream<Uint8Array>.
 * Yields parsed events as they arrive.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SSEEvent, void, undefined> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ``
  let skipLeadingLF = false
  let currentEvent: { type?: string; data: Array<string> } = { data: [] }

  try {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    while (true) {
      if (signal?.aborted) {
        break
      }

      const { done, value } = await reader.read()
      if (done) break

      let text = decoder.decode(value, { stream: true })
      if (!text) continue

      // A CR ends the line immediately. Only swallow the LF of a split CRLF.
      if (skipLeadingLF && text.startsWith(`\n`)) text = text.slice(1)
      skipLeadingLF = text.endsWith(`\r`)

      const lines = text.split(/\r\n?|\n/)
      const tail = lines.pop() ?? ``
      for (const part of lines) {
        const line = buffer + part
        buffer = ``
        if (line === ``) {
          // Empty line signals end of event
          if (currentEvent.type && currentEvent.data.length > 0) {
            const dataStr = currentEvent.data.join(`\n`)

            if (currentEvent.type === `data`) {
              yield { type: `data`, data: dataStr }
            } else if (currentEvent.type === `control`) {
              try {
                const control = JSON.parse(dataStr) as {
                  streamNextOffset: Offset
                  streamCursor?: string
                  upToDate?: boolean
                  streamClosed?: boolean
                }
                yield {
                  type: `control`,
                  streamNextOffset: control.streamNextOffset,
                  streamCursor: control.streamCursor,
                  upToDate: control.upToDate,
                  streamClosed: control.streamClosed,
                }
              } catch (err) {
                // Control events contain critical offset data - don't silently ignore
                const preview =
                  dataStr.length > 100 ? dataStr.slice(0, 100) + `...` : dataStr
                throw new DurableStreamError(
                  `Failed to parse SSE control event: ${err instanceof Error ? err.message : String(err)}. Data: ${preview}`,
                  `PARSE_ERROR`
                )
              }
            }
            // Unknown event types are silently skipped per protocol
          }
          currentEvent = { data: [] }
        } else if (line.startsWith(`event:`)) {
          // Per SSE spec, strip only one optional space after "event:"
          const eventType = line.slice(6)
          currentEvent.type = eventType.startsWith(` `)
            ? eventType.slice(1)
            : eventType
        } else if (line.startsWith(`data:`)) {
          // Per SSE spec, strip the optional space after "data:"
          const content = line.slice(5)
          currentEvent.data.push(
            content.startsWith(` `) ? content.slice(1) : content
          )
        }
        // Ignore other fields (id, retry, comments)
      }
      buffer += tail
    }
    // Only a blank line dispatches an event. Drop any pending data at EOF.
  } finally {
    reader.releaseLock()
  }
}
