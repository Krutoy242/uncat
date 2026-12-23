/*
 * Per-source quota that elides the middle of an oversized payload, keeping its
 * opening and closing lines around a marker that states exactly how much was
 * hidden, so one huge file cannot crowd out the rest of the context.
 */
import { Effect, Schema } from 'effect'
import { utf8PrefixEnd, utf8SuffixStart } from '../program/engine.ts'
import { Payload, Warning, value } from '../program/model.ts'
import { Feature, defineFeature } from '../program/program.ts'

const limit = value({
  key: 'sourceLimit',
  description: 'UTF-8 bytes kept from a single source before its middle is elided',
  placeholder: '<bytes>',
  codec: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  fallback: 340_000,
})

const markerOf = (hidden: number, skipped = 0): string =>
  skipped > 0
    ? hidden > 0
      ? `⟪ ${hidden} chars hidden, ${skipped} bytes skipped on read ⟫`
      : `⟪ ${skipped} bytes skipped on read ⟫`
    : `⟪ ${hidden} chars hidden ⟫`

const elide = (
  text: string,
  max: number,
  skipped = 0,
  seam?: number,
): { readonly body: string; readonly hidden: number } => {
  const markerBytes = Buffer.byteLength(markerOf(text.length, skipped), 'utf8')
  if (max < markerBytes) {
    const cut = utf8PrefixEnd(text, max)
    return { body: text.slice(0, cut), hidden: text.length - cut }
  }
  const budget = max - markerBytes
  const halfBytes = Math.floor(budget / 2)
  const seamOffset = seam === undefined ? undefined : Math.max(0, Math.min(text.length, seam))
  const headCap =
    seamOffset === undefined ? utf8PrefixEnd(text, halfBytes) : Math.min(utf8PrefixEnd(text, halfBytes), seamOffset)
  const headMin = Math.min(utf8PrefixEnd(text, Math.floor(halfBytes / 2)), headCap)
  const breakBefore = headCap > 0 ? text.lastIndexOf('\n', headCap - 1) : -1
  const head = breakBefore >= headMin ? breakBefore + 1 : headCap
  const tailFloor =
    seamOffset === undefined
      ? utf8SuffixStart(text, halfBytes)
      : Math.max(utf8SuffixStart(text, halfBytes), seamOffset)
  const tailMax = Math.max(utf8SuffixStart(text, Math.floor(halfBytes / 2)), tailFloor)
  const breakAfter = text.indexOf('\n', tailFloor)
  const tail = breakAfter !== -1 && breakAfter <= tailMax ? breakAfter : tailFloor
  const end = Math.max(head, tail)
  const hidden = end - head
  return { body: `${text.slice(0, head)}${markerOf(hidden, skipped)}${text.slice(end)}`, hidden }
}

export const feature: Feature = defineFeature({
  name: 'truncate',
  refine: (self, base) => ({
    settings: [...base.settings, limit],
    payload: (source, body) =>
      Effect.gen(function* () {
        const payload = yield* base.payload(source, body)
        const max = yield* limit.read
        const skipped = source.skipped ?? 0
        const attrs = skipped > 0 ? [...payload.attrs, ['skipped-bytes', String(skipped)] as const] : payload.attrs
        const bodyBytes = Buffer.byteLength(payload.body, 'utf8')
        if (skipped === 0 && bodyBytes <= max) return payload
        if (skipped > 0 && payload.body === '') return new Payload({ ...payload, attrs })
        if (skipped > 0) {
          const at = Math.max(0, Math.min(payload.body.length, source.skippedAt ?? Math.floor(payload.body.length / 2)))
          const lead = at > 0 && payload.body[at - 1] === '\n' ? '' : '\n'
          const marker = `${lead}${markerOf(0, skipped)}\n`
          if (bodyBytes + Buffer.byteLength(marker, 'utf8') <= max) {
            yield* self.warn(
              new Warning({
                code: source.tag === 'stderr' ? 'stderr-truncated' : 'read-truncated',
                message: `${source.label}${source.tag === 'stderr' ? ' (stderr)' : ''}: ${skipped} bytes skipped on read`,
                subject: source.label,
                hint: 'raise --total-limit to read the full source',
                bytes: skipped,
              }),
            )
            return new Payload({
              ...payload,
              attrs,
              body: `${payload.body.slice(0, at)}${marker}${payload.body.slice(at)}`,
            })
          }
        }
        const cut = elide(payload.body, max, skipped, source.skippedAt)
        const hiddenBytes = Math.max(0, bodyBytes - Buffer.byteLength(cut.body, 'utf8')) + skipped
        const reason =
          skipped > 0
            ? `${cut.hidden} chars hidden, ${skipped} bytes skipped on read`
            : `${cut.hidden} chars hidden`
        yield* self.warn(
          new Warning({
            code: source.tag === 'stderr' ? 'stderr-truncated' : 'source-truncated',
            message: `${source.label}${source.tag === 'stderr' ? ' (stderr)' : ''}: ${reason}`,
            subject: source.label,
            hint: skipped > 0 ? 'raise --source-limit and --total-limit' : 'raise --source-limit',
            bytes: hiddenBytes,
            chars: cut.hidden,
          }),
        )
        return new Payload({ attrs, body: cut.body, hidden: payload.hidden + cut.hidden })
      }),
  }),
})
