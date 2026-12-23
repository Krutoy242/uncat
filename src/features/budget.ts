/*
 * Whole-output quota that caps the finished document at a line boundary and
 * appends a marker naming how much was dropped, protecting downstream agents
 * from contexts larger than they can accept.
 */
import { Effect, Schema } from 'effect'
import { utf8PrefixEnd } from '../program/engine.ts'
import { Signal, value } from '../program/model.ts'
import { Feature, defineFeature } from '../program/program.ts'

const limit = value({
  key: 'totalLimit',
  description: 'UTF-8 bytes allowed in the whole expanded output',
  placeholder: '<bytes>',
  codec: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  fallback: 2_000_000,
})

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
        if (Buffer.byteLength(finished, 'utf8') <= max) return finished
        const markerBytes = Buffer.byteLength(`\n⟪ output capped: ${finished.length} chars omitted ⟫\n`, 'utf8')
        const fitsMarker = max >= markerBytes
        const budget = fitsMarker ? max - markerBytes : max
        const cap = utf8PrefixEnd(finished, budget)
        const minCut = utf8PrefixEnd(finished, Math.floor(budget / 2))
        const boundary = fitsMarker ? finished.lastIndexOf('\n', cap) : cap > 0 ? finished.lastIndexOf('\n', cap - 1) : -1
        const cut = boundary >= minCut ? boundary : cap
        const omitted = finished.length - cut
        const omittedBytes = Buffer.byteLength(finished.slice(cut), 'utf8')
        yield* self.observe(
          new Signal({
            kind: 'fault',
            id: 'budget',
            parent: '',
            label: 'output',
            depth: 0,
            bytes: omittedBytes,
            detail: `output capped, ${omitted} chars omitted`,
          }),
        )
        return fitsMarker
          ? `${finished.slice(0, cut)}\n⟪ output capped: ${omitted} chars omitted ⟫\n`
          : finished.slice(0, cut)
      }),
  }),
})
