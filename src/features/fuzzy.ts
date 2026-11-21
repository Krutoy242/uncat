/*
 * Actionable diagnostics for references that cannot be found, ranking real
 * project paths against the missing one with a typo-tolerant fuzzy matcher so
 * every not-found error arrives with concrete suggestions to try instead.
 */
import { relative, sep } from 'node:path'
import uFuzzy from '@leeoniya/ufuzzy'
import { Context, Effect, Layer } from 'effect'
import { Ambient } from '../kernel/index.ts'
import { Fault, WalkOptions } from '../program/model.ts'
import { Feature, defineFeature } from '../program/program.ts'

const SUGGESTIONS = 3

class FuzzyPort extends Context.Service<FuzzyPort>()('uncat/fuzzy/FuzzyPort', {
  make: Effect.sync(() => {
    const finder = new uFuzzy({
      // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- the library publishes its modes as an ambient const enum that isolated modules cannot name
      intraMode: 1,
      intraIns: 1,
      intraSub: 1,
      intraTrn: 1,
      intraDel: 1,
      intraSlice: [0, Infinity],
    })
    return {
      rank: (haystack: ReadonlyArray<string>, needle: string): ReadonlyArray<string> => {
        const [indexes, info, order] = finder.search([...haystack], needle, 0, 1e3)
        const ranked =
          order === null || info === null ? (indexes ?? []) : order.map((position) => info.idx[position] ?? -1)
        return ranked.flatMap((index) => (index === -1 ? [] : [haystack[index] ?? '']))
      },
    }
  }),
}) {
  static readonly layer: Layer.Layer<FuzzyPort> = Layer.unwrap(
    Effect.sync(() => Layer.effect(FuzzyPort, FuzzyPort.make)),
  )
}

const MAX_ROOTS = 16

const TTL_MS = 10_000

type Entry = { readonly expires: number; readonly pending: Promise<ReadonlyArray<string>> }

const haystacks = new Map<string, Entry>()

/*
 * Bounded per-root haystack cache with in-flight deduplication: concurrent
 * diagnostics share one walk, failures are never cached, and stale roots are
 * evicted after a short lifetime so long-lived processes stay accurate.
 */
const recallOrWalk = (root: string, walk: () => Promise<ReadonlyArray<string>>): Promise<ReadonlyArray<string>> => {
  const now = Date.now()
  const existing = haystacks.get(root)
  if (existing !== undefined && existing.expires > now) {
    haystacks.delete(root)
    haystacks.set(root, existing)
    return existing.pending
  }
  const pending = walk().catch((error: unknown) => {
    if (haystacks.get(root)?.pending === pending) haystacks.delete(root)
    throw error
  })
  haystacks.delete(root)
  if (haystacks.size >= MAX_ROOTS) {
    const oldest = haystacks.keys().next().value
    if (oldest !== undefined) haystacks.delete(oldest)
  }
  haystacks.set(root, { expires: now + TTL_MS, pending })
  return pending
}

export const feature: Feature = defineFeature({
  name: 'fuzzy',
  requires: ['glob'],
  refine: (self, base) => ({
    layers: [...base.layers, FuzzyPort.layer],
    diagnose: (fault) =>
      fault.code !== 'not-found' || fault.hint !== ''
        ? base.diagnose(fault)
        : Effect.gen(function* () {
            const frame = yield* Ambient.Current
            const port = yield* FuzzyPort
            const haystack = yield* Effect.promise(() =>
              recallOrWalk(frame.root, async () => {
                const walked = await Effect.runPromise(
                  self.walk('**/*', frame.root, new WalkOptions({
                    limit: 5_000,
                    maxDirs: 1_000,
                    maxEntries: 12_000,
                    timeoutMs: 300,
                    breadthFirst: true,
                    respect: true,
                  })),
                )
                return walked.files.slice(0, 5_000).map((file) => relative(frame.root, file).split(sep).join('/'))
              }).catch(() => [] as ReadonlyArray<string>),
            )
            const needle = fault.subject.replace(/^\.\//, '')
            const folder = needle.includes('/') ? needle.slice(0, needle.lastIndexOf('/') + 1) : ''
            const needles = [needle, needle.slice(folder.length), folder]
            const best =
              needles
                .filter((term) => term !== '')
                .map((term) => port.rank(haystack, term))
                .find((ranked) => ranked.length > 0)
                ?.slice(0, SUGGESTIONS) ?? []
            const hint =
              best.length === 0
                ? 'no similar paths found'
                : `did you mean ${best.map((path) => `\`${path}\``).join(', ')}?`
            return yield* base.diagnose(
              new Fault({ code: fault.code, message: fault.message, subject: fault.subject, hint }),
            )
          }).pipe(Effect.provide(FuzzyPort.layer)),
  }),
})
