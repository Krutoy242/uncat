/*
 * Whole-output quota that preserves root prompt prose by shedding middle
 * blocks first and falling back to head-and-tail elision, keeping output
 * valid and within the UTF-8 byte ceiling.
 */
import { Effect, Schema } from 'effect'
import { Lines, utf8PrefixEnd, utf8SuffixStart } from '../program/engine.ts'
import { Warning, value } from '../program/model.ts'
import { Feature, defineFeature } from '../program/program.ts'

const limit = value({
  key: 'totalLimit',
  description: 'UTF-8 bytes allowed in the whole expanded output',
  placeholder: '<bytes>',
  codec: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  fallback: 4_000_000,
})

const blockMarker = (blocks: number, chars: number): string =>
  `⟪ output capped: ${blocks} ${blocks === 1 ? 'block' : 'blocks'} (${chars} chars) omitted ⟫`

const textMarker = (chars: number, skipped = 0): string =>
  skipped > 0
    ? `⟪ output capped: ${chars} chars omitted, ${skipped} bytes skipped on read ⟫`
    : `⟪ output capped: ${chars} chars omitted ⟫`

const sumNestedSkipped = (text: string): number => {
  let total = 0
  for (const match of text.matchAll(/⟪ (?:(?:\d+ chars hidden|output capped: \d+ chars omitted), )?(\d+) bytes skipped on read ⟫/g)) {
    total += Number(match[1] ?? 0)
  }
  return total
}

const elideMiddle = (text: string, max: number): { readonly text: string; readonly omitted: number } => {
  const maxNested = sumNestedSkipped(text)
  const probe = `\n${textMarker(text.length, maxNested)}\n`
  const markerBytes = Buffer.byteLength(probe, 'utf8')
  if (max < markerBytes) {
    const cut = utf8PrefixEnd(text, max)
    return { text: text.slice(0, cut), omitted: text.length - cut }
  }
  const budget = max - markerBytes
  const half = Math.floor(budget / 2)
  const headCap = utf8PrefixEnd(text, half)
  const headMin = utf8PrefixEnd(text, Math.floor(half / 2))
  const headBreak = headCap > 0 ? text.lastIndexOf('\n', headCap - 1) : -1
  const head = headBreak >= headMin ? headBreak + 1 : headCap
  const tailFloor = utf8SuffixStart(text, budget - Buffer.byteLength(text.slice(0, head), 'utf8'))
  const tailMax = utf8SuffixStart(text, Math.floor(half / 2))
  const tailBreak = text.indexOf('\n', tailFloor)
  const tail = tailBreak !== -1 && tailBreak <= tailMax ? tailBreak + 1 : tailFloor
  const end = Math.max(head, tail)
  const omitted = end - head
  const nestedSkipped = sumNestedSkipped(text.slice(head, end))
  const lead = head === 0 || text[head - 1] === '\n' ? '' : '\n'
  const trail = end >= text.length || text[end] === '\n' ? '' : '\n'
  return {
    text: `${text.slice(0, head)}${lead}${textMarker(omitted, nestedSkipped)}${trail}${text.slice(end)}`,
    omitted,
  }
}

const elideInsideChunk = (
  chunkText: string,
  budget: number,
): { readonly text: string; readonly omitted: number } | undefined => {
  const firstNl = chunkText.indexOf('\n')
  const lastNl = chunkText.lastIndexOf('\n')
  if (firstNl === -1 || lastNl <= firstNl) return undefined
  const openLine = chunkText.slice(0, firstNl + 1)
  const closeLine = chunkText.slice(lastNl)
  const shellBytes = Buffer.byteLength(openLine, 'utf8') + Buffer.byteLength(closeLine, 'utf8')
  const inner = chunkText.slice(firstNl + 1, lastNl)
  const minMarker = Buffer.byteLength(`\n${textMarker(inner.length, sumNestedSkipped(inner))}\n`, 'utf8')
  if (budget < shellBytes + minMarker + 64) return undefined
  const elided = elideMiddle(inner, budget - shellBytes)
  return { text: `${openLine}${elided.text}${closeLine}`, omitted: elided.omitted }
}

type SpanInfo = {
  readonly start: number
  readonly end: number
  readonly bytes: number
  readonly midByte: number
}

export const feature: Feature = defineFeature({
  name: 'budget',
  refine: (self, base) => ({
    settings: [...base.settings, limit],
    readLimit: () =>
      Effect.zipWith(base.readLimit(), limit.read, (inherited, max) => Math.min(inherited, Math.max(max, 64_000))),
    finalize: (text) =>
      Effect.gen(function* () {
        const finished = yield* base.finalize(text)
        const max = yield* limit.read
        const totalBytes = Buffer.byteLength(finished, 'utf8')
        if (totalBytes <= max) return finished

        const lines = new Lines(finished)
        const minDropBytes = Buffer.byteLength(blockMarker(999_999, finished.length), 'utf8') + 8
        const spans: Array<SpanInfo> = []
        let byteCursor = 0
        let charCursor = 0
        for (const chunk of self.chunks(finished)) {
          if (chunk.reference || chunk.tag === 'asset') continue
          const start = lines.start(chunk.from.line) + chunk.from.column - 1
          const end = lines.start(chunk.to.line) + chunk.to.column
          if (start < charCursor || end <= start) continue
          byteCursor += Buffer.byteLength(finished.slice(charCursor, start), 'utf8')
          const bytes = Buffer.byteLength(finished.slice(start, end), 'utf8')
          const midByte = byteCursor + Math.floor(bytes / 2)
          byteCursor += bytes
          charCursor = end
          if (bytes > minDropBytes) spans.push({ start, end, bytes, midByte })
        }

        let result = finished
        let omittedChars = 0
        let omittedBlocks = 0
        let trimmedBlock = false

        if (spans.length > 0) {
          const targetMid = Math.floor(totalBytes / 2)
          const order = spans
            .map((span, index) => ({ index, dist: Math.abs(span.midByte - targetMid) }))
            .toSorted((a, b) => a.dist - b.dist || a.index - b.index)

          const dropSet = (count: number): Set<number> => {
            const set = new Set<number>()
            for (let k = 0; k < count; k += 1) {
              const item = order[k]
              if (item !== undefined) set.add(item.index)
            }
            return set
          }

          const assemble = (
            dropped: ReadonlySet<number>,
            trimmed: { readonly index: number; readonly replacement: string; readonly omitted: number } | undefined,
          ): string => {
            const out: Array<string> = []
            let pos = 0
            let i = 0
            while (i < spans.length) {
              if (trimmed !== undefined && trimmed.index === i) {
                const span = spans[i]
                if (span !== undefined) {
                  out.push(finished.slice(pos, span.start), trimmed.replacement)
                  pos = span.end
                }
                i += 1
                continue
              }
              if (!dropped.has(i)) {
                i += 1
                continue
              }
              let j = i
              let chars = 0
              while (j < spans.length && dropped.has(j)) {
                const cur = spans[j]
                const next = spans[j + 1]
                if (cur === undefined) break
                chars += cur.end - cur.start
                if (next === undefined || !dropped.has(j + 1) || finished.slice(cur.end, next.start).trim() !== '')
                  break
                j += 1
              }
              const first = spans[i]
              const last = spans[j]
              if (first !== undefined && last !== undefined) {
                out.push(finished.slice(pos, first.start), blockMarker(j - i + 1, chars))
                pos = last.end
              }
              i = j + 1
            }
            out.push(finished.slice(pos))
            return out.join('')
          }

          let lo = 1
          let hi = order.length
          let bestCount = order.length
          let bestCandidate = ''
          let fits = false
          while (lo <= hi) {
            const mid = (lo + hi) >> 1
            const candidate = assemble(dropSet(mid), undefined)
            if (Buffer.byteLength(candidate, 'utf8') <= max) {
              fits = true
              bestCount = mid
              bestCandidate = candidate
              hi = mid - 1
            } else {
              lo = mid + 1
            }
          }

          const dropped = dropSet(bestCount)
          let trimmed: { readonly index: number; readonly replacement: string; readonly omitted: number } | undefined
          if (fits) {
            const candidateBytes = Buffer.byteLength(bestCandidate, 'utf8')
            const lastItem = order[bestCount - 1]
            const lastSpan = lastItem === undefined ? undefined : spans[lastItem.index]
            if (lastItem !== undefined && lastSpan !== undefined && max - candidateBytes > Math.floor(max / 3)) {
              dropped.delete(lastItem.index)
              const withoutTrim = Buffer.byteLength(assemble(dropped, undefined), 'utf8')
              const chunkBudget = lastSpan.bytes - (withoutTrim - max)
              const partial = elideInsideChunk(finished.slice(lastSpan.start, lastSpan.end), chunkBudget)
              if (partial !== undefined) {
                const attempt = { index: lastItem.index, replacement: partial.text, omitted: partial.omitted }
                const withPartial = assemble(dropped, attempt)
                if (Buffer.byteLength(withPartial, 'utf8') <= max) {
                  trimmed = attempt
                  result = withPartial
                } else {
                  dropped.add(lastItem.index)
                  result = bestCandidate
                }
              } else {
                dropped.add(lastItem.index)
                result = bestCandidate
              }
            } else {
              result = bestCandidate
            }
          } else {
            result = assemble(dropped, undefined)
          }
          omittedBlocks = dropped.size
          for (const idx of dropped) {
            const span = spans[idx]
            if (span !== undefined) omittedChars += span.end - span.start
          }
          if (trimmed !== undefined) {
            omittedChars += trimmed.omitted
            trimmedBlock = true
          }
        }

        if (Buffer.byteLength(result, 'utf8') > max) {
          const elided = elideMiddle(result, max)
          result = elided.text
          omittedChars += elided.omitted
        }

        const omittedBytes = Math.max(0, totalBytes - Buffer.byteLength(result, 'utf8'))
        const detail =
          omittedBlocks > 0
            ? `output capped at ${max} B (${omittedBlocks} ${omittedBlocks === 1 ? 'block' : 'blocks'}${trimmedBlock ? ' + 1 trimmed' : ''}, ${omittedChars} chars omitted)`
            : `output capped at ${max} B (${omittedChars} chars omitted)`
        yield* self.warn(
          new Warning({
            code: 'output-capped',
            message: detail,
            subject: 'output',
            hint: 'raise --total-limit or narrow included files',
            bytes: omittedBytes,
            chars: omittedChars,
          }),
        )
        return result
      }),
  }),
})
