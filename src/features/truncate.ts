/*
 * Per-source quota that elides the middle of an oversized payload, keeping its
 * opening and closing lines around a marker that states exactly how much was
 * hidden, so one huge file cannot crowd out the rest of the context.
 */
import { Effect, Schema } from 'effect'
import { utf8PrefixEnd, utf8SuffixStart } from '../program/engine.ts'
import { Payload, value } from '../program/model.ts'
import { Feature, defineFeature } from '../program/program.ts'

const limit = value({
  key: 'sourceLimit',
  description: 'UTF-8 bytes kept from a single source before its middle is elided',
  placeholder: '<bytes>',
  codec: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  fallback: 340_000,
})

const markerOf = (hidden: number): string => `⟪ ${hidden} chars hidden ⟫`

const elide = (text: string, max: number): { readonly body: string; readonly hidden: number } => {
  const markerBytes = Buffer.byteLength(markerOf(text.length), 'utf8')
  if (max < markerBytes) {
    const cut = utf8PrefixEnd(text, max)
    return { body: text.slice(0, cut), hidden: text.length - cut }
  }
  const budget = max - markerBytes
  const halfBytes = Math.floor(budget / 2)
  const headCap = utf8PrefixEnd(text, halfBytes)
  const headMin = utf8PrefixEnd(text, Math.floor(halfBytes / 2))
  const breakBefore = headCap > 0 ? text.lastIndexOf('\n', headCap - 1) : -1
  const head = breakBefore >= headMin ? breakBefore + 1 : headCap
  const tailFloor = utf8SuffixStart(text, halfBytes)
  const tailMax = utf8SuffixStart(text, Math.floor(halfBytes / 2))
  const breakAfter = text.indexOf('\n', tailFloor)
  const tail = breakAfter !== -1 && breakAfter <= tailMax ? breakAfter : tailFloor
  const end = Math.max(head, tail)
  const hidden = end - head
  return { body: `${text.slice(0, head)}${markerOf(hidden)}${text.slice(end)}`, hidden }
}

export const feature: Feature = defineFeature({
  name: 'truncate',
  refine: (_, base) => ({
    settings: [...base.settings, limit],
    payload: (source, body) =>
      Effect.gen(function* () {
        const payload = yield* base.payload(source, body)
        const max = yield* limit.read
        if (Buffer.byteLength(payload.body, 'utf8') <= max) return payload
        const cut = elide(payload.body, max)
        return new Payload({ attrs: payload.attrs, body: cut.body, hidden: payload.hidden + cut.hidden })
      }),
  }),
})
