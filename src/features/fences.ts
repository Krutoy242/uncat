/*
 * Markdown code awareness that hides fenced blocks and the interior of inline
 * code spans from recognition, following fence length and character rules so
 * longer outer fences may safely contain shorter inner ones.
 */
import { Effect } from 'effect'
import * as mr from 'multi-integer-range'
import { Feature, defineFeature } from '../program/program.ts'

const OPENER = /^ {0,3}(`{3,}|~{3,})(.*)$/

const fenced = (text: string): ReadonlyArray<readonly [number, number]> => {
  const ranges: Array<readonly [number, number]> = []
  let offset = 0
  let open: { readonly start: number; readonly char: string; readonly size: number } | undefined
  for (const line of text.split('\n')) {
    const end = offset + line.length
    if (open === undefined) {
      const match = OPENER.exec(line)
      const fence = match?.[1]
      if (fence !== undefined && !(fence.startsWith('`') && (match?.[2] ?? '').includes('`'))) {
        open = { start: offset, char: fence.charAt(0), size: fence.length }
      }
    } else {
      const closer = new RegExp(`^ {0,3}${open.char === '`' ? '`' : '~'}{${open.size},}\\s*$`)
      if (closer.test(line)) {
        ranges.push([open.start, end])
        open = undefined
      }
    }
    offset = end + 1
  }
  if (open !== undefined) ranges.push([open.start, Math.max(open.start, text.length - 1)])
  return ranges
}

const scanInlineParagraph = (text: string, base: number, start: number, end: number, out: Array<readonly [number, number]>): void => {
  const runs: Array<{ readonly pos: number; readonly len: number }> = []
  const byLen = new Map<number, Array<number>>()
  for (let i = start; i < end; ) {
    if (text.charCodeAt(i) !== 96) {
      i += 1
      continue
    }
    let j = i + 1
    while (j < end && text.charCodeAt(j) === 96) j += 1
    const len = j - i
    const idx = runs.length
    runs.push({ pos: i, len })
    const bucket = byLen.get(len)
    if (bucket !== undefined) bucket.push(idx)
    else byLen.set(len, [idx])
    i = j
  }
  const cursors = new Map<number, number>()
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i]
    if (open === undefined) continue
    const bucket = byLen.get(open.len)
    if (bucket === undefined) continue
    let ptr = cursors.get(open.len) ?? 0
    while (ptr < bucket.length && (bucket[ptr] ?? -1) <= i) ptr += 1
    cursors.set(open.len, ptr)
    const matchIdx = bucket[ptr]
    if (matchIdx === undefined) continue
    const close = runs[matchIdx]
    if (close === undefined) continue
    const contentStart = open.pos + open.len
    const contentEnd = close.pos - 1
    if (contentEnd >= contentStart) out.push([base + contentStart, base + contentEnd])
    i = matchIdx
  }
}

const spans = (text: string, hidden: mr.MIR): ReadonlyArray<readonly [number, number]> => {
  if (text.length === 0) return []
  const out: Array<readonly [number, number]> = []
  for (const [from, to] of mr.subtract([[0, text.length - 1]], hidden)) {
    const segment = text.slice(from, to + 1)
    let paraStart = 0
    while (paraStart < segment.length) {
      const brk = segment.indexOf('\n\n', paraStart)
      const paraEnd = brk === -1 ? segment.length : brk
      scanInlineParagraph(segment, from, paraStart, paraEnd, out)
      if (brk === -1) break
      paraStart = brk + 2
    }
  }
  return out
}

export const feature: Feature = defineFeature({
  name: 'fences',
  refine: (_, base) => ({
    mask: (text) =>
      Effect.map(base.mask(text), (masked) => {
        const hidden = mr.append(masked, mr.normalize(fenced(text)))
        return mr.append(hidden, mr.normalize(spans(text, hidden)))
      }),
  }),
})
