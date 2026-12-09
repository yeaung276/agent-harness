import { randomBytes } from 'node:crypto'

import { logger } from '../../../logger.ts'
import type { RunnerEvent, RunnerItem } from './frames.recorder.ts'

const log = logger('turn-recorder')

const ITEM_PREFIXES: Record<string, string> = {
  message: 'msg_',
  reasoning: 'rs_',
  function_call: 'fc_',
  function_call_output: 'fco_',
}

type Item = Record<string, unknown> & { id: string; type: string; status: string }

const itemOf = (id: string, item: RunnerItem, status: string): Item =>
  item.type === 'message'
    ? {
        id,
        type: 'message',
        role: 'assistant',
        status,
        content: item.content.map(part => ({ ...part, annotations: [] })),
      }
    : { id, ...item, status }

export const createTurnState = (existing: Record<string, any>[] = []) => {
  // by the runner's item index; text is what the item's deltas have brought so far
  const items = new Map<number, { item: Item; text: string }>()
  for (const event of existing) {
    const current = items.get(event.output_index)
    if (event.type === 'response.output_item.added') items.set(event.output_index, { item: event.item, text: '' })
    else if (event.type === 'response.output_item.done' && current) current.item = event.item
    else if (typeof event.delta === 'string' && current) current.text += event.delta
  }

  return {
    // the UHP events of a runner event, as in "Runner events to UHP events"
    apply: (event: RunnerEvent): Record<string, unknown>[] => {
      if (event.kind === 'session') return []

      const output_index = event.index
      if (event.kind === 'item.added') {
        const item = itemOf(ITEM_PREFIXES[event.item.type] + randomBytes(12).toString('hex'), event.item, 'in_progress')
        items.set(output_index, { item, text: '' })
        const added = { type: 'response.output_item.added', output_index, item }
        if (item.type === 'message')
          return [
            added,
            {
              type: 'response.content_part.added',
              item_id: item.id,
              output_index,
              content_index: 0,
              part: { type: 'output_text', text: '', annotations: [] },
            },
          ]
        if (item.type === 'reasoning')
          return [
            added,
            {
              type: 'response.reasoning_summary_part.added',
              item_id: item.id,
              output_index,
              summary_index: 0,
              part: { type: 'summary_text', text: '' },
            },
          ]
        return [added]
      }

      const current = items.get(output_index)
      if (!current) {
        log.warn({ index: output_index, kind: event.kind }, 'runner event for an item not added')
        return []
      }
      const item_id = current.item.id

      if ('delta' in event) {
        current.text += event.delta
        const { delta } = event
        if (event.kind === 'text.delta')
          return [{ type: 'response.output_text.delta', item_id, output_index, content_index: 0, delta }]
        if (event.kind === 'reasoning.delta')
          return [{ type: 'response.reasoning_summary_text.delta', item_id, output_index, summary_index: 0, delta }]
        return [{ type: 'response.function_call_arguments.delta', item_id, output_index, delta }]
      }

      const item = itemOf(item_id, event.item, 'completed')
      current.item = item
      const done = { type: 'response.output_item.done', output_index, item }
      if (event.item.type === 'message') {
        const text = event.item.content.map(part => part.text).join('')
        const part = { type: 'output_text', text, annotations: [] }
        return [
          { type: 'response.output_text.done', item_id, output_index, content_index: 0, text },
          { type: 'response.content_part.done', item_id, output_index, content_index: 0, part },
          done,
        ]
      }
      if (event.item.type === 'reasoning') {
        const part = { type: 'summary_text', text: event.item.summary.map(summary => summary.text).join('') }
        return [{ type: 'response.reasoning_summary_part.done', item_id, output_index, summary_index: 0, part }, done]
      }
      if (event.item.type === 'function_call')
        return [
          { type: 'response.function_call_arguments.done', item_id, output_index, arguments: event.item.arguments },
          done,
        ]
      return [done]
    },

    // the items in order; one the runner never finished is incomplete, with the text its deltas brought
    output: () =>
      Array.from(items)
        .sort(([a], [b]) => a - b)
        .map(([, { item, text }]) => {
          if (item.status === 'completed') return item
          if (item.type === 'message')
            return { ...item, status: 'incomplete', content: [{ type: 'output_text', text, annotations: [] }] }
          if (item.type === 'reasoning')
            return { ...item, status: 'incomplete', summary: [{ type: 'summary_text', text }] }
          if (item.type === 'function_call') return { ...item, status: 'incomplete', arguments: text }
          return { ...item, status: 'incomplete' }
        }),
  }
}
