/*
 * Output sharding that splits a document written to disk into numbered files
 * no larger than a configured size, preferring to cut between located blocks
 * so each shard stays independently readable by an agent.
 */
import { extname } from 'node:path'
import { Effect, Schema } from 'effect'
import { Lines, utf8FirstStep, utf8PrefixEnd } from '../program/engine.ts'
import { value } from '../program/model.ts'
import { Feature, Program, defineFeature } from '../program/program.ts'

const limit = value({
  key: 'shardLimit',
  description: 'UTF-8 bytes per output file before it is split into numbered shards',
  placeholder: '<bytes>',
  codec: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  fallback: 350_000,
})

const chunkSpans = (program: Program, text: string): ReadonlyArray<readonly [number, number]> => {
  const lines = new Lines(text)
  return program.chunks(text).map(
    (chunk) =>
      [lines.start(chunk.from.line) + chunk.from.column - 1, lines.start(chunk.to.line) + chunk.to.column] as const,
  )
}

const split = (program: Program, text: string, max: number): ReadonlyArray<string> => {
  const shards: Array<string> = []
  let rest = text
  while (Buffer.byteLength(rest, 'utf8') > max) {
    const cap = utf8PrefixEnd(rest, max)
    const minCut = utf8PrefixEnd(rest, Math.floor(max / 2))
    const spans = chunkSpans(program, rest)
    const block = spans
      .map(([start]) => start)
      .filter((offset) => offset > minCut && offset <= cap)
      .at(-1)
    const intactStraddler =
      block ??
      spans
        .filter(
          ([start, end]) =>
            start > 0 && start <= cap && end > cap && Buffer.byteLength(rest.slice(start, end), 'utf8') <= max,
        )
        .at(-1)?.[0]
    const paragraph = cap >= 2 ? rest.lastIndexOf('\n\n', cap - 2) : -1
    const line = cap >= 1 ? rest.lastIndexOf('\n', cap - 1) : -1
    const chosen = intactStraddler ?? (paragraph > minCut ? paragraph + 2 : line > minCut ? line + 1 : cap)
    const cut = Math.max(utf8FirstStep(rest), chosen)
    shards.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  return rest === '' && shards.length > 0 ? shards : [...shards, rest]
}

const numbered = (target: string, index: number, total: number): string => {
  const extension = extname(target)
  const stem = extension === '' ? target : target.slice(0, -extension.length)
  const digits = String(index).padStart(Math.max(2, String(total).length), '0')
  return `${stem}${stem.endsWith('_') ? '' : '_'}${digits}${extension}`
}

export const feature: Feature = defineFeature({
  name: 'shard',
  refine: (self, base) => ({
    settings: [...base.settings, limit],
    split: (text) =>
      Effect.gen(function* () {
        const parts = yield* base.split(text)
        const max = yield* limit.read
        return parts.flatMap((part) => split(self, part, max))
      }),
    name: (target, index, total) => (total === 1 ? base.name(target, index, total) : numbered(target, index, total)),
  }),
})
