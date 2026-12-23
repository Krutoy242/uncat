/*
 * Universal law runner that derives every case from the discovered features'
 * own codecs and grammar tables, checking round trips, recognition of printed
 * tokens, literal readings, quota conservation and idempotent expansion
 * without naming a single feature or writing a single concrete token.
 */
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep as pathSep } from 'node:path'
import { execPath, platform } from 'node:process'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { assert, describe, expect, it } from '@effect/vitest'
import { Arbitrary, Effect, Exit, Predicate, Schema } from 'effect'
import spawn from 'nano-spawn'
import * as mr from 'multi-integer-range'
import { Ahead, Ambient } from '../src/kernel/index.ts'
import { Lines, diagnostics, expand, recognize, render, visit } from '../src/program/engine.ts'
import { applicable, decode, encode, escapeRegex, print, syntaxOf } from '../src/program/grammar.ts'
import { Chunk, Diagnostic, Fault, Meta, Outcome, OutputFile, Position, Presenter, Report, Signal, Source, Span, WalkOptions, WalkResult, Warning } from '../src/program/model.ts'
import { ActivePresenter, Program, base, verdict, whole } from '../src/program/program.ts'
import { Request, execute, resolveSettings, shared } from '../src/program/run.ts'
import { features, program } from '../src/program/synthesis.ts'
import { expandText, plant, scratch, within } from './harness.ts'

const Word = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,12}$/))

const prose = Arbitrary.schema(Schema.Struct({ left: Word, right: Word }))

const json = (value: unknown): string => JSON.stringify(value)

const sorted = (record: Readonly<Record<string, string>>): string =>
  json(Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)))

const matchCache = new Map<string, Arbitrary.Arbitrary<string>>()

const matching = (pattern: string): Arbitrary.Arbitrary<string> => {
  const cached = matchCache.get(pattern)
  if (cached !== undefined) return cached
  const arb = Arbitrary.schema(Schema.String.check(Schema.isPattern(new RegExp(`^(?:${pattern})$`, 'u'))))
  matchCache.set(pattern, arb)
  return arb
}

const cwd = process.cwd()

const dummyNode = (marks: Readonly<Record<string, string>>) =>
  Ahead.lift(
    new Meta({
      id: '0',
      feature: '',
      text: '',
      line: 1,
      placement: 'standalone',
      span: new Span({ start: 0, end: 0 }),
      marks,
      label: '',
      tentative: false,
    }),
  )({})

const dummySource = new Source({
  tag: 'file',
  attrs: [],
  identity: 'dummy:test',
  label: 'dummy.txt',
  scope: cwd,
  kind: 'txt',
  text: '',
  extent: whole,
})

const identityWrapper = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => effect

const sigilsFor = (fragment: (typeof program.fragments)[number]): ReadonlyArray<string> => [
  ...new Set(program.bodies.filter((body) => applicable(fragment, body)).map((body) => body.sigil)),
]

const armingMarks = (scanner: (typeof program.scanners)[number]): Readonly<Record<string, string>> | undefined => {
  if (!scanner.tentative) return undefined
  const sample = scanner.samples[0]
  if (sample === undefined) return undefined
  const token = encode(scanner.codec, sample)
  for (const fragment of program.fragments) {
    for (const s of sigilsFor(fragment).flatMap((sigil) => fragment.samples(sigil))) {
      const mark = encode(fragment.codec, s)
      const wrapper = program.nest(dummyNode({ [fragment.feature]: mark }), dummySource)
      const hits = Effect.runSync(Effect.map(scanner.scan(token), (h) => h.length).pipe(wrapper))
      if (hits > 0) return { [fragment.feature]: mark }
    }
  }
  return undefined
}

const oneShotArmingMarks = (
  scanner: (typeof program.scanners)[number],
): Readonly<Record<string, string>> | undefined => {
  if (!scanner.tentative) return undefined
  const sample = scanner.samples[0]
  if (sample === undefined) return undefined
  const token = encode(scanner.codec, sample)
  for (const fragment of program.fragments) {
    for (const s of sigilsFor(fragment).flatMap((sigil) => fragment.samples(sigil))) {
      const mark = encode(fragment.codec, s)
      const parentNest = program.nest(dummyNode({ [fragment.feature]: mark }), dummySource)
      const childNest = program.nest(dummyNode({}), dummySource)
      const parentHits = Effect.runSync(Effect.map(scanner.scan(token), (h) => h.length).pipe(parentNest))
      const childHits = Effect.runSync(Effect.map(scanner.scan(token), (h) => h.length).pipe(childNest, parentNest))
      if (parentHits > 0 && childHits === 0) return { [fragment.feature]: mark }
    }
  }
  return undefined
}

const armed =
  (scanner: (typeof program.scanners)[number]): (<A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) => {
    const marks = armingMarks(scanner)
    return marks === undefined ? identityWrapper : program.nest(dummyNode(marks), dummySource)
  }

const tokenCache = new Map<
  string,
  Arbitrary.Arbitrary<{
    readonly ast: unknown
    readonly encoded: string
    readonly marks: Readonly<Record<string, string>>
    readonly token: string
  }>
>()

const tokens = (body: (typeof program.bodies)[number], positions: ReadonlyArray<'lead' | 'prefix' | 'suffix'>) => {
  const key = `${body.feature}:${positions.join(',')}`
  const cached = tokenCache.get(key)
  if (cached !== undefined) return cached
  const fragments = program.fragments.filter(
    (fragment) => applicable(fragment, body) && positions.includes(fragment.position),
  )
  const marks = Arbitrary.all(
    fragments.map((fragment) =>
      Arbitrary.all([
        Arbitrary.schema(Schema.Boolean),
        Arbitrary.filter(matching(fragment.pattern(body.sigil)), (text) =>
          Exit.isSuccess(decode(fragment.codec, text)),
        ),
      ]),
    ),
  )
  const arb = Arbitrary.map(Arbitrary.all([Arbitrary.schema(body.codec), marks]), ([ast, picks]) => {
    const chosen = Object.fromEntries(
      fragments.flatMap((fragment, index) => {
        const [on, text] = picks[index] ?? [false, '']
        return on ? [[fragment.feature, text] as const] : []
      }),
    )
    const encoded = encode(body.codec, ast)
    return { ast, encoded, marks: chosen, token: print(body, encoded, program.fragments, chosen) }
  })
  tokenCache.set(key, arb)
  return arb
}

describe('codec isomorphism', () => {
  it('every declared syntaxCodec is the codec of a contribution owned by the same feature', () => {
    const owned = new Map<string, Set<unknown>>()
    for (const part of [...program.bodies, ...program.fragments, ...program.scanners]) {
      owned.set(part.feature, (owned.get(part.feature) ?? new Set()).add(part.codec))
    }
    for (const feature of features) {
      if (feature.syntaxCodec === undefined) continue
      assert.isTrue(owned.get(feature.name)?.has(feature.syntaxCodec) ?? false, `${feature.name}: orphan syntaxCodec`)
    }
  })

  const parts = [
    ...program.bodies.map((body) => ({ name: `body ${body.feature}`, codec: body.codec })),
    ...program.fragments.map((fragment) => ({ name: `fragment ${fragment.feature}`, codec: fragment.codec })),
    ...program.scanners.map((scanner) => ({ name: `scanner ${scanner.feature}`, codec: scanner.codec })),
  ]
  for (const { name, codec } of parts) {
    it.effect(`${name} decodes every encoding back to itself`, () =>
      Effect.gen(function* () {
        const decodeAll = Schema.decodeUnknownSync(codec)
        const result = yield* Arbitrary.checkEffect(
          Arbitrary.schema(codec),
          (ast) => Effect.sync(() => json(decodeAll(encode(codec, ast))) === json(ast)),
          { runs: 30, seed: 42 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }
})

describe('grammar product recognition', () => {
  for (const body of program.bodies) {
    it.effect(`${body.feature} tokens with any applicable marks are recognized as themselves`, () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          Arbitrary.all([prose, tokens(body, ['lead', 'prefix', 'suffix'])]),
          ([{ left, right }, { ast, marks, token }]) =>
            Effect.map(recognize(program, `${left} ${token} ${right}`, whole), (nodes) => {
              const [node] = nodes
              return (
                nodes.length === 1 &&
                node !== undefined &&
                node.meta.feature === body.feature &&
                node.meta.span.start === left.length + 1 &&
                node.meta.span.end === left.length + 1 + token.length &&
                json(node.payload) === json(ast) &&
                sorted(node.meta.marks) === sorted(marks)
              )
            }).pipe(within(cwd)),
          { runs: 30, seed: 7 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }

  for (const scanner of program.scanners) {
    const codec = scanner.codec
    it.effect(`${scanner.feature} finds every encoding embedded in prose`, () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          Arbitrary.all([prose, Arbitrary.schema(codec)]),
          ([{ left, right }, ast]) => {
            const token = encode(codec, ast)
            return Effect.map(
              recognize(program, `${left} ${token} ${right}`, whole),
              (nodes) =>
                nodes.length === 1 &&
                nodes[0]?.meta.feature === scanner.feature &&
                json(nodes[0].payload) === json(ast),
            ).pipe(armed(scanner), within(cwd))
          },
          { runs: 30, seed: 11 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }

  for (const scanner of program.scanners.filter((s) => s.tentative)) {
    it.effect(`${scanner.feature} is inert at the root without an arming wrapper`, () =>
      Effect.gen(function* () {
        const sampleText = scanner.samples.map((s) => encode(scanner.codec, s)).join(' ')
        const hits = yield* scanner.scan(sampleText)
        expect(hits).toHaveLength(0)
      }),
    )

    it.effect(`${scanner.feature} distinguishes one-shot from inherited reach across nesting levels`, () =>
      Effect.gen(function* () {
        const sample = scanner.samples[0]
        assert.isDefined(sample)
        const token = encode(scanner.codec, sample)
        for (const fragment of program.fragments) {
          const samples = sigilsFor(fragment).flatMap((sigil) => fragment.samples(sigil))
          const results: Array<number> = []
          for (const s of samples) {
            const mark = encode(fragment.codec, s)
            const parentNest = program.nest(dummyNode({ [fragment.feature]: mark }), dummySource)
            const childNest = program.nest(dummyNode({}), dummySource)
            const hits = yield* scanner.scan(token).pipe(childNest, parentNest)
            results.push(hits.length)
          }
          if (results.some((r) => r > 0)) {
            assert.isTrue(results.includes(0), 'expected at least one sample to drop hits at child level')
            assert.isTrue(results.some((r) => r > 0), 'expected at least one sample to inherit hits at child level')
          }
        }
      }),
    )
  }

  const entries = syntaxOf(program)

  it('every body, fragment and scanner contributes non-empty documented syntax', () => {
    const counts = new Map<string, number>()
    for (const entry of entries) {
      assert.isAbove(entry.tokens.length, 0, `${entry.feature} has no syntax sample tokens`)
      assert.notStrictEqual(entry.description.trim(), '', `${entry.feature} has an empty description`)
      counts.set(entry.feature, (counts.get(entry.feature) ?? 0) + 1)
    }
    const expected = new Map<string, number>()
    for (const part of [...program.bodies, ...program.fragments, ...program.scanners]) {
      expected.set(part.feature, (expected.get(part.feature) ?? 0) + 1)
    }
    for (const [feature, count] of expected) {
      assert.strictEqual(counts.get(feature), count, `${feature}: documented syntax entry count mismatch`)
    }
  })

  for (const entry of entries) {
    it.effect(`${entry.feature} documented syntax tokens ${entry.tokens.join(' ')} are recognized as full tokens`, () =>
      Effect.gen(function* () {
        const matchingScanner = program.scanners.find((s) => s.feature === entry.feature)
        const wrapper = matchingScanner ? armed(matchingScanner) : identityWrapper
        for (const token of entry.tokens) {
          const nodes = yield* recognize(program, `left ${token} right`, whole).pipe(wrapper, within(cwd))
          const [node] = nodes
          assert.isTrue(
            nodes.length === 1 &&
              node !== undefined &&
              node.meta.text === token &&
              (node.meta.feature === entry.feature || node.meta.marks[entry.feature] !== undefined),
            `${entry.feature}: ${token}`,
          )
        }
      }),
    )
  }

  for (const body of program.bodies) {
    it.effect(`${body.feature} extent evaluation is valid across arbitrary line counts`, () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          Arbitrary.all([
            prose,
            tokens(body, ['lead', 'prefix', 'suffix']),
            Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
          ]),
          ([{ left, right }, { token }, total]) =>
            Effect.map(recognize(program, `${left} ${token} ${right}`, whole), (nodes) => {
              const [node] = nodes
              if (node === undefined) return false
              const ext = program.extent(node, total)
              const min = mr.min(ext)
              return ext.length === 0 || (min !== undefined && min >= 1)
            }).pipe(within(cwd)),
          { runs: 30, seed: 19 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }
})

describe('literal readings', () => {
  for (const body of program.bodies) {
    it.effect(`${body.feature} tokens with a literal reading splice exactly that reading`, () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          Arbitrary.all([prose, tokens(body, ['lead', 'prefix', 'suffix'])]),
          ([{ left, right }, { token }]) =>
            Effect.gen(function* () {
              const text = `${left} ${token} ${right}`
              const [node] = yield* recognize(program, text, whole)
              if (node === undefined) return false
              const literal = program.literal(node)
              const leads = program.fragments.filter(
                (fragment) => fragment.position === 'lead' && node.meta.marks[fragment.feature] !== undefined,
              )
              if (
                leads.length > 0 &&
                literal?.text !==
                  token.slice(
                    leads.reduce((size, fragment) => size + (node.meta.marks[fragment.feature] ?? '').length, 0),
                  )
              )
                return false
              if (literal === undefined) return true
              const expected =
                literal.collapse && literal.text === '' ? `${left} ${right}` : `${left} ${literal.text} ${right}`
              return (yield* expandText(text)) === expected
            }).pipe(within(cwd)),
          { runs: 30, seed: 13 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }
})

describe('quota conservation', () => {
  const numeric = program.settings.filter((setting) => typeof setting.fallback === 'number')
  const short = Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[a-z \n]{0,10}$/)))
  const long = Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[a-z \n]{240,600}$/)))
  it.effect.prop(
    'payload transforms keep head plus tail plus hidden equal to the original',
    [
      Arbitrary.flatMap(Arbitrary.schema(Schema.Boolean), (big) => (big ? long : short)),
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 12, maximum: 200 }))),
    ],
    ([text, limit]) =>
      Effect.gen(function* () {
        const source = new Source({
          tag: 'probe',
          attrs: [],
          identity: '',
          label: 'probe',
          scope: cwd,
          kind: 'txt',
          text,
          extent: whole,
        })
        const payload = yield* program.payload(source, text)
        if (payload.hidden === 0) return payload.body === text && text.length <= limit
        let prefix = 0
        while (prefix < text.length && payload.body[prefix] === text[prefix]) prefix++
        let suffix = 0
        while (
          suffix < payload.body.length - prefix &&
          payload.body[payload.body.length - 1 - suffix] === text[text.length - 1 - suffix]
        )
          suffix++
        return prefix + suffix + payload.hidden === text.length && payload.body.length < text.length
      }).pipe(within(cwd, Object.fromEntries(numeric.map((setting) => [setting.key, limit])))),
    { arbitrary: { runs: 5, seed: 5 } },
  )
})

const yieldBody = (index: number): (typeof program.bodies)[number] => {
  const body = program.bodies.at(index % Math.max(1, program.bodies.length))
  if (body === undefined) throw new Error('the synthesized program contributes no token bodies')
  return body
}

const PATH_LIKE = /^(?:\.\/)?\.?[a-z0-9_ -]+(?:\.[a-z0-9]{1,4})*(?:[/]\.?[a-z0-9_ -]+(?:\.[a-z0-9]{1,4})*)*$/

const materialize = (raw: string): ReadonlyArray<string> => {
  const clean = (raw.split('#')[0] ?? '')
    .replace(/\*\*\//g, '.d/')
    .replace(/\*/g, 'leaf')
    .replace(/\?/g, 'x')
    .replace(/^\.\//, '')
  const folder = clean.endsWith('/')
  const bare = folder ? clean.slice(0, -1) : clean
  if (bare.startsWith('-') || !PATH_LIKE.test(bare)) return []
  return folder ? [`${bare}/.leaf.txt`] : [bare]
}

const strings = (value: unknown): ReadonlyArray<string> =>
  typeof value === 'string'
    ? [value]
    : value !== null && typeof value === 'object'
      ? Object.values(value).flatMap(strings)
      : []

const pathsIn = (sample: { readonly ast: unknown; readonly token: string }): ReadonlyArray<string> =>
  strings(sample.ast).flatMap((text) => materialize(sample.token.includes(`${text}/`) ? `${text}/` : text))

// Absolute payloads (a bare slash, a drive letter) escape the scratch sandbox
// and reach the real filesystem, where time-bounded walks truncate at
// timing-dependent points.
const absolute = (text: string): boolean => isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)

const sandboxed = (sample: { readonly ast: unknown; readonly encoded: string }): boolean =>
  !absolute(sample.encoded) && strings(sample.ast).every((text) => !absolute(text))

const disjoint = (paths: ReadonlyArray<string>): boolean =>
  paths.every((p, i) =>
    paths.every((q, j) => i === j || (p !== q && !p.startsWith(`${q}/`) && !q.startsWith(`${p}/`))),
  )

const referencesIn = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .flatMap((line) => program.chunks(line.trim()))
    .filter((chunk) => chunk.reference)
    .map((chunk) => `${chunk.tag}:${chunk.label}`)
    .toSorted()

const canonical = (text: string): ReadonlyArray<string> =>
  program.chunks(text).flatMap((chunk) => (chunk.identity === '' ? [] : [chunk.identity]))

const unique = (items: ReadonlyArray<string>): boolean => new Set(items).size === items.length

const interpolating = (text: string) =>
  Effect.map(recognize(program, text, whole), (nodes) =>
    nodes.some(
      (node) =>
        !verdict(
          program.enveloping.map((policy) => policy(node)),
          true,
        ),
    ),
  )

const BIG_BODY = Array.from({ length: 50 }, (_, i) => `x line ${i}\n`).join('')
const BIG_LINES = new Set(BIG_BODY.split('\n').filter((line) => line !== ''))

const plantedProse = (skeleton: string, planted: ReadonlySet<string>): ReadonlyArray<string> =>
  skeleton
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => planted.has(l))

const proseLines = (skeleton: string): ReadonlyArray<string> =>
  skeleton
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && program.chunks(line).length === 0)

const reachesDepthTwo = ({ root, text }: { readonly root: string; readonly text: string }) =>
  Effect.map(expand(program, text), (tree) => {
    let found = false
    visit(tree, (_, branch) => {
      if (branch?.children?.nodes.some((child) => child.branches.length > 0)) found = true
    })
    return found
  }).pipe(within(root))

const isProseSource = (path: string): boolean => {
  const kind = extname(path).slice(1).toLowerCase()
  const src = new Source({ tag: 'file', attrs: [], identity: '', label: path, scope: '', kind, text: '', extent: whole })
  const frame = new Ambient.Frame({ correlationId: 'u', scope: '', root: '', depth: 0, lineage: [], settings: {} })
  const node = new Ahead.Annotated(
    new Meta({
      id: '',
      feature: '',
      span: new Span({ start: 0, end: 0 }),
      line: 1,
      placement: 'standalone',
      marks: {},
      label: '',
      text: '',
      tentative: false,
    }),
    {},
  )
  return Effect.runSync(
    Effect.map(
      Effect.forEach(program.recursion, (policy) => policy(node, src)),
      (votes) => verdict(votes, false),
    ).pipe(Effect.provideService(Ambient.Current, frame)),
  )
}

const fileFeature = features.find((f) => f.refine(base(), base()).open !== undefined)?.name

const walkFeature = features.find((f) => f.refine(base(), base()).walk !== undefined)?.name

const opensFile = (body: (typeof program.bodies)[number]): boolean => {
  if (body.feature === fileFeature) return true
  const feat = features.find((f) => f.name === body.feature)
  const usesWalk =
    feat !== undefined &&
    (feat.refine(base(), base()).walk !== undefined || (feat.requires ?? []).includes(walkFeature ?? ''))
  const hasLabel = body.samples.some((s) => Predicate.isObject(s) && typeof s.label === 'string')
  return !usesWalk && !hasLabel && (feat?.requires?.includes(fileFeature ?? '') ?? false)
}

const fileBodies = program.bodies.filter(opensFile)

const directFileBody = fileBodies.find((body) => body.feature === fileFeature)

const fileToken = (path: string): string =>
  directFileBody === undefined ? '' : print(directFileBody, path, program.fragments, {})

const globBody = program.bodies.find(
  (body) => features.find((feature) => feature.name === body.feature)?.refine(base(), base()).walk !== undefined,
)

const directoryBody = program.bodies.find(
  (candidate) =>
    candidate.samples.length > 0 && candidate.samples.every((sample) => encode(candidate.codec, sample).endsWith('/')),
)

const shellFeature = features.find((feature) => feature.refine(base(), base()).spawn !== undefined)?.name

const shellBody = program.bodies.find((body) => body.feature === shellFeature)

const shellSettingKey = program.settings.find((s) => s.kind === 'flag' && s.fallback === true)?.key
const shellSettings = shellSettingKey !== undefined ? { [shellSettingKey]: true } : {}

const envelopeOf = (rendered: string): { readonly head: string; readonly close: string; readonly body: string } => {
  const lines = rendered.trim().split('\n')
  const head = lines[0] ?? ''
  const close = lines[lines.length - 1] ?? ''
  const body = lines.slice(1, -1).join('\n')
  return { head, close, body }
}

const holdsLine = (output: string, text: string): boolean => output.split('\n').includes(text)

describe('file path grammar', () => {
  it.effect('multi-dot names, dot directories, anchored and parent paths are bodies', () =>
    Effect.gen(function* () {
      assert.isDefined(directFileBody, 'no direct file body found')
      for (const path of [
        'a.config.ts',
        'archive.tar.gz',
        '.env.local',
        '.dir/file.ts',
        './.dir/file.ext',
        '../../file.ext',
        'foo/../bar.ts',
      ]) {
        const text = fileToken(path)
        const nodes = yield* recognize(program, text, whole).pipe(within(cwd))
        assert.isTrue(
          nodes.some((node) => node.meta.feature === fileFeature && node.meta.text === text),
          path,
        )
      }
    }),
  )

  it.effect('a trailing sentence period stays outside the body', () =>
    Effect.gen(function* () {
      assert.isDefined(directFileBody, 'no direct file body found')
      for (const path of ['file.txt', 'tsdown.config.ts']) {
        const text = fileToken(path)
        const nodes = yield* recognize(program, `${text}.`, whole).pipe(within(cwd))
        const node = nodes.find((candidate) => candidate.meta.feature === fileFeature)
        assert.isDefined(node, path)
        if (node === undefined) continue
        assert.strictEqual(node.meta.text, text, path)
        assert.strictEqual(node.meta.span.end, text.length, path)
      }
    }),
  )

  it.effect('a directory token keeps a trailing sentence period in prose', () =>
    Effect.gen(function* () {
      assert.isDefined(directoryBody, 'no directory body found')
      if (directoryBody === undefined) return
      const directoryFeature = directoryBody.feature
      for (const path of ['../', './', '.dir/']) {
        const token = print(directoryBody, path, program.fragments, {})
        const text = `${token}.`
        const nodes = yield* recognize(program, text, whole).pipe(within(cwd))
        const found = nodes.find((node) => node.meta.feature === directoryFeature)
        assert.isDefined(found, text)
        if (found === undefined) continue
        assert.strictEqual(found.meta.text, token, path)
        assert.strictEqual(found.meta.span.end, token.length, path)
        assert.isFalse(nodes.some((node) => node.meta.feature === fileFeature), text)
      }
    }),
  )

  it.effect('a parent path that ends in a dot segment is not a file body', () =>
    Effect.gen(function* () {
      assert.isDefined(directFileBody, 'no direct file body found')
      for (const path of ['./..', '../..']) {
        const text = fileToken(path)
        const nodes = yield* recognize(program, text, whole).pipe(within(cwd))
        assert.isFalse(nodes.some((node) => node.meta.feature === fileFeature), text)
      }
    }),
  )

  it.effect('an extensionless scope-style mention is not a file body', () =>
    Effect.gen(function* () {
      assert.isDefined(directFileBody, 'no direct file body found')
      const text = fileToken('scope/pkg')
      const nodes = yield* recognize(program, text, whole).pipe(within(cwd))
      assert.isFalse(nodes.some((node) => node.meta.feature === fileFeature), text)
    }),
  )
})

const recording = () => {
  const kinds: Array<Signal['kind']> = []
  const presenter = new Presenter({
    name: 'recorder',
    priority: -Infinity,
    skeleton: false,
    auto: Effect.succeed(false),
    observe: (signal) =>
      Effect.sync(() => {
        kinds.push(signal.kind)
      }),
    present: () => Effect.void,
  })
  return { kinds, presenter }
}

const inspect = (root: string, text: string) => {
  const { kinds, presenter } = recording()
  return Effect.map(
    Effect.gen(function* () {
      const tree = yield* expand(program, text)
      const attested = yield* program.attest(text)
      return {
        rendered: yield* render(program, tree, attested),
        skeleton: yield* program.tree(tree, attested),
        faults: diagnostics(tree),
      }
    }).pipe(within(root), Effect.provideService(ActivePresenter, presenter)),
    (result) => ({ ...result, kinds }),
  )
}

const alternationBody = fileBodies.find(
  (body) =>
    body !== directFileBody &&
    body.samples.some((s) => Predicate.hasProperty(s, 'targets') && Predicate.hasProperty(s, 'optional')),
)

const cloneWith = (sample: object, props: object): unknown =>
  Object.assign(Object.create(Reflect.getPrototypeOf(sample)), props)

const nonOptionalAltSample = alternationBody?.samples.find(
  (s) => Predicate.hasProperty(s, 'optional') && typeof s.optional === 'boolean' && !s.optional,
)

const optionalAltSample = alternationBody?.samples.find(
  (s) => Predicate.hasProperty(s, 'optional') && typeof s.optional === 'boolean' && s.optional,
)

const altToken = (
  targets: readonly [string, ...string[]],
  optional: boolean,
  marks: Readonly<Record<string, string>> = {},
): string => {
  assert.isDefined(alternationBody, 'no alternation body found')
  if (alternationBody === undefined) return ''
  const baseSample = (optional ? optionalAltSample : nonOptionalAltSample) ?? alternationBody.samples[0]
  if (baseSample === undefined || !Predicate.isObject(baseSample)) return ''
  const ast = cloneWith(baseSample, { ...baseSample, targets, optional })
  return print(alternationBody, encode(alternationBody.codec, ast), program.fragments, marks)
}

const emptyExtentMark: Readonly<Record<string, string>> = (() => {
  const lines = new Lines('line 1\n')
  for (const fragment of program.fragments.filter((f) => f.position === 'suffix')) {
    for (const sample of fragment.samples('')) {
      const mark = encode(fragment.codec, sample)
      const marks = { [fragment.feature]: mark }
      if (lines.clip(program.extent(dummyNode(marks), lines.size)).length === 0) {
        return marks
      }
    }
  }
  return {}
})()

const sliceMarkFor = (
  total: number,
  predicate: (extent: mr.MIR) => boolean,
): Readonly<Record<string, string>> => {
  for (const fragment of program.fragments.filter((f) => f.position === 'suffix')) {
    const rawSamples = fragment.samples('')
    const candidateMarks: Array<string> = rawSamples.map((s) => encode(fragment.codec, s))
    for (const sample of rawSamples) {
      if (!Predicate.isObject(sample) || !Predicate.hasProperty(sample, 'from') || !Predicate.hasProperty(sample, 'to'))
        continue
      for (let from = 0; from <= total; from++) {
        for (let to = 1; to <= total; to++) {
          const cloned = cloneWith(sample, { ...sample, from, to })
          const exit = Effect.runSyncExit(Effect.try(() => encode(fragment.codec, cloned)))
          if (Exit.isSuccess(exit)) candidateMarks.push(exit.value)
        }
      }
    }
    const pick = (marksList: ReadonlyArray<string>): Readonly<Record<string, string>> | undefined => {
      for (const mark of marksList) {
        if (Exit.isFailure(decode(fragment.codec, mark))) continue
        const marks = { [fragment.feature]: mark }
        if (predicate(program.extent(dummyNode(marks), total))) return marks
      }
      return undefined
    }
    const found = pick(candidateMarks)
    if (found !== undefined) return found
    const sampled = Effect.runSyncExit(Arbitrary.sampleEffect(matching(fragment.pattern('')), { count: 200 }))
    const sampledFound = Exit.isSuccess(sampled) ? pick(sampled.value) : undefined
    if (sampledFound !== undefined) return sampledFound
  }
  return {}
}

const lineOneSliceMark = sliceMarkFor(3, (ext) => ext.length === 1 && ext[0]?.[0] === 1 && ext[0]?.[1] === 1)
const firstTwoLinesSliceMark = sliceMarkFor(
  3,
  (ext) => ext.length === 1 && ext[0]?.[0] === 1 && ext[0]?.[1] === 2,
)

const literalCollapsingBody = program.bodies.find((body) =>
  body.samples.some((sample) => {
    const meta = new Meta({
      id: '0',
      feature: body.feature,
      text: '',
      line: 1,
      placement: 'standalone',
      span: new Span({ start: 0, end: 0 }),
      marks: {},
      label: '',
      tentative: false,
    })
    const rep = program.literal(Ahead.lift(meta)(sample))
    return rep !== undefined && rep.collapse && rep.text === ''
  }),
)

const makeMultiLineToken = (text: string): string => {
  if (literalCollapsingBody === undefined) return ''
  for (const sample of literalCollapsingBody.samples) {
    if (!Predicate.isObject(sample)) continue
    const cloned = cloneWith(sample, { ...sample, text })
    const exit = Effect.runSyncExit(Effect.try(() => encode(literalCollapsingBody.codec, cloned)))
    if (Exit.isSuccess(exit)) {
      return print(literalCollapsingBody, exit.value, program.fragments, {})
    }
  }
  return ''
}

const multiLineLiteralToken = makeMultiLineToken('line1\nline2')

const labeledFileBody = program.bodies.find(
  (body) =>
    (features.find((f) => f.name === body.feature)?.requires?.includes(fileFeature ?? '') ?? false) &&
    body.samples.some((s) => Predicate.isObject(s) && 'label' in s && typeof s.label === 'string'),
)

const labeledFileSample = labeledFileBody?.samples.find((s) => Predicate.isObject(s) && 'target' in s)

describe('bracket alternation and recovery', () => {
  it.effect('alternation resolves the first existing target', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      yield* plant(root, { 'first.txt': 'first content\n', 'second.txt': 'second content\n' })
      const token = altToken(['first.txt', 'second.txt'], false)
      const res = yield* inspect(root, token)
      assert.include(res.rendered, 'first content')
      assert.notInclude(res.rendered, 'second content')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('alternation falls back to subsequent targets when earlier targets miss', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      yield* plant(root, { 'second.txt': 'second content\n' })
      const token = altToken(['first.txt', 'second.txt'], false)
      const res = yield* inspect(root, token)
      assert.include(res.rendered, 'second content')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('alternation fails with fault when all targets miss and no trailing pipe', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const token = altToken(['first.txt', 'second.txt'], false)
      const res = yield* inspect(root, token)
      assert.isAbove(res.faults.length, 0)
      assert.strictEqual(res.faults[0]?.code, 'not-found')
      assert.strictEqual(res.faults[0]?.subject, 'first.txt')
    }),
  )

  it.effect('trailing pipe elides cleanly when all targets miss', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const token = altToken(['first.txt', 'second.txt'], true)
      const res = yield* inspect(root, `before ${token} after`)
      assert.strictEqual(res.rendered.trim(), 'before after')
      assert.strictEqual(res.faults.length, 0)
      assert.include(res.kinds, 'skip')
    }),
  )

  it.effect('single target with trailing pipe elides when missing', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const token = altToken(['optional.txt'], true)
      const res = yield* inspect(root, `prefix ${token} suffix`)
      assert.strictEqual(res.rendered.trim(), 'prefix suffix')
      assert.strictEqual(res.faults.length, 0)
      assert.include(res.kinds, 'skip')
    }),
  )

  it.effect('multiple collapsing tokens on the same line collapse without dangling spaces', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const a = altToken(['a.txt'], true)
      const b = altToken(['b.txt'], true)
      const res = yield* inspect(root, `foo ${a} ${b}`)
      assert.strictEqual(res.rendered, 'foo')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('multiple collapsing tokens on their own line collapse the entire line', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const a = altToken(['a.txt'], true)
      const b = altToken(['b.txt'], true)
      const res = yield* inspect(root, `line1\n${a} ${b}\nline2`)
      assert.strictEqual(res.rendered, 'line1\nline2')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('consecutive collapsing tokens ending at EOF strip preceding newline', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const a = altToken(['a.txt'], true)
      const b = altToken(['b.txt'], true)
      const res = yield* inspect(root, `line1\n${a}\n${b}`)
      assert.strictEqual(res.rendered, 'line1')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('inline label in prose resolves to the chosen branch rather than the full pattern', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      yield* plant(root, { 'second.txt': 'payload\n' })
      const token = altToken(['missing.txt', 'second.txt'], false)
      const res = yield* inspect(root, `intro ${token} outro`)
      const expectedLabel = directFileBody?.label('second.txt', '') ?? ''
      assert.include(res.rendered, expectedLabel)
      assert.notInclude(res.rendered, token)
      assert.include(res.skeleton, expectedLabel)
    }),
  )

  it.effect('alternation does not fall back when target is a directory', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      yield* Effect.promise(() => mkdir(join(root, 'docs'), { recursive: true }))
      yield* plant(root, { 'fallback.txt': 'fallback content\n' })
      const token = altToken(['docs', 'fallback.txt'], false)
      const res = yield* inspect(root, token)
      assert.isAbove(res.faults.length, 0)
      assert.strictEqual(res.faults[0]?.code, 'is-directory')
      assert.notInclude(res.rendered, 'fallback content')
    }),
  )

  it.effect('optional elision does not swallow empty-extent faults', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      yield* plant(root, { 'existing.txt': 'line 1\n' })
      const token = altToken(['existing.txt'], true, emptyExtentMark)
      const res = yield* inspect(root, `before ${token} after`)
      assert.isAbove(res.faults.length, 0)
      assert.strictEqual(res.faults[0]?.code, 'empty-extent')
      assert.notInclude(res.kinds, 'skip')
    }),
  )

  it.effect('verbatim file inline label is preserved verbatim and matches ghost skeleton', () =>
    Effect.gen(function* () {
      assert.isDefined(labeledFileBody, 'no labeled file body found')
      assert.isDefined(labeledFileSample, 'no labeled file sample found')
      if (labeledFileBody === undefined || labeledFileSample === undefined) return
      const root = yield* scratch
      yield* plant(root, { 'path.ts': 'path content\n' })
      const token = print(labeledFileBody, encode(labeledFileBody.codec, labeledFileSample), program.fragments, {})
      const expectedLabel = labeledFileBody.label(encode(labeledFileBody.codec, labeledFileSample), '')
      const res = yield* inspect(root, `read ${token} here`)
      assert.include(res.rendered, expectedLabel)
      assert.include(res.skeleton, expectedLabel)
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('glob inline label is preserved as pattern and matches ghost skeleton', () =>
    Effect.gen(function* () {
      assert.isDefined(globBody, 'no glob body found')
      if (globBody === undefined) return
      const globSample = globBody.samples[0]
      const globPattern = globSample !== undefined ? encode(globBody.codec, globSample) : ''
      const token = print(globBody, globPattern, program.fragments, {})
      const expectedLabel = globBody.label(globPattern, '')
      const root = yield* scratch
      yield* plant(root, { 'path/a.ts': 'first\n' })
      const res = yield* inspect(root, `all files ${token} listed`)
      assert.include(res.rendered, expectedLabel)
      assert.include(res.skeleton, expectedLabel)
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('multi-line standalone collapsing token collapses without leaving blank line', () =>
    Effect.gen(function* () {
      assert.isDefined(literalCollapsingBody, 'no literal collapsing body found')
      assert.notStrictEqual(multiLineLiteralToken, '', 'failed to build multi-line literal token')
      if (literalCollapsingBody === undefined || multiLineLiteralToken === '') return
      const root = yield* scratch
      const res = yield* inspect(root, `before\n${multiLineLiteralToken}\nafter`)
      assert.strictEqual(res.rendered, 'before\nafter')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('trailing newline is preserved when content precedes it', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const a = altToken(['missing.txt'], true)
      const res = yield* inspect(root, `keep\n${a}\n`)
      assert.strictEqual(res.rendered, 'keep\n')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('blank line before standalone elision is preserved', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const a = altToken(['missing.txt'], true)
      const res = yield* inspect(root, `keep\n\n${a}\nnext`)
      assert.strictEqual(res.rendered, 'keep\n\nnext')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('elided line followed by indented inline elision collapses cleanly', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const a = altToken(['missing_a.txt'], true)
      const b = altToken(['missing_b.txt'], true)
      const res = yield* inspect(root, `${a}\n  indent ${b} rest`)
      assert.strictEqual(res.rendered, '  indent rest')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('escaped optional alternation renders literally rather than eliding', () =>
    Effect.gen(function* () {
      assert.isDefined(alternationBody, 'no alternation body found')
      const leadFragment = program.fragments.find((f) => f.position === 'lead')
      assert.isDefined(leadFragment, 'no lead escape fragment found')
      if (alternationBody === undefined || leadFragment === undefined) return
      const root = yield* scratch
      const plain = altToken(['missing.txt'], true)
      const escaped = altToken(['missing.txt'], true, {
        [leadFragment.feature]: encode(leadFragment.codec, leadFragment.samples(alternationBody.sigil)[0]),
      })
      const res = yield* inspect(root, escaped)
      assert.strictEqual(res.rendered, plain)
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('raw optional alternation elides when missing and interpolates inline when present', () =>
    Effect.gen(function* () {
      assert.isDefined(alternationBody, 'no alternation body found')
      if (alternationBody === undefined) return
      const root = yield* scratch
      yield* plant(root, { 'present.txt': 'present content\n' })
      const rawFragment = program.fragments.find(
        (f) => f.position === 'prefix' && f.pattern(alternationBody.sigil) === escapeRegex(alternationBody.sigil),
      )
      assert.isDefined(rawFragment, 'no raw prefix fragment found')
      if (rawFragment === undefined) return
      const rawMark = { [rawFragment.feature]: encode(rawFragment.codec, rawFragment.samples(alternationBody.sigil)[0]) }
      const missingToken = altToken(['missing.txt'], true, rawMark)
      const presentToken = altToken(['missing.txt', 'present.txt'], false, rawMark)
      const missingRes = yield* inspect(root, `before ${missingToken} after`)
      assert.strictEqual(missingRes.rendered.trim(), 'before after')
      const presentRes = yield* inspect(root, `intro ${presentToken} outro`)
      assert.include(presentRes.rendered, 'present content')
      assert.strictEqual(program.chunks(presentRes.rendered).length, 0)
    }),
  )

  it.effect('sliced alternation preserves suffix in rendered prose and ghost skeleton', () =>
    Effect.gen(function* () {
      const suffix = Object.values(lineOneSliceMark).join('')
      assert.notStrictEqual(suffix, '', 'failed to synthesize a single-line slice mark')
      const root = yield* scratch
      yield* plant(root, { 'real.txt': 'line 1\nline 2\nline 3\n' })
      const token = altToken(['missing.txt', 'real.txt'], false, lineOneSliceMark)
      const res = yield* inspect(root, `see ${token} here`)
      const expectedLabel = directFileBody?.label('real.txt', suffix) ?? ''
      assert.include(res.rendered, expectedLabel)
      assert.include(res.skeleton, expectedLabel)
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('whitespace around pipes is supported and malformed forms are rejected', () =>
    Effect.gen(function* () {
      assert.isDefined(alternationBody, 'no alternation body found')
      if (alternationBody === undefined) return
      const root = yield* scratch
      yield* plant(root, { 'b.txt': 'content b\n' })
      const baseToken = altToken(['a.txt', 'b.txt'], true)
      const baseEncoded = encode(alternationBody.codec, optionalAltSample ?? alternationBody.samples[0])
      const openChar = baseEncoded[0] ?? ''
      const closeChar = baseEncoded[baseEncoded.length - 1] ?? ''
      const twoTarget = altToken(['a.txt', 'b.txt'], false)
      const sep = twoTarget.slice(twoTarget.indexOf('a.txt') + 'a.txt'.length, twoTarget.indexOf('b.txt'))
      assert.notStrictEqual(sep, '', 'failed to derive alternation separator')
      const spaced = baseToken.replace('a.txt', ' a.txt ').replace('b.txt', ' b.txt ').replace(closeChar, ` ${closeChar}`)
      const res = yield* inspect(root, `before ${spaced} after`)
      assert.include(res.rendered, 'content b')
      assert.strictEqual(res.faults.length, 0)

      const malformedCases = [
        `${openChar}${closeChar}`,
        `${openChar} ${closeChar}`,
        ...(sep !== ''
          ? [
              `${openChar}${sep}${closeChar}`,
              baseEncoded.replace(sep, `${sep}${sep}`),
              `${openChar}a${sep} ${sep}${closeChar}`,
            ]
          : []),
      ]
      for (const malformed of malformedCases) {
        assert.isTrue(Exit.isFailure(decode(alternationBody.codec, malformed)), malformed)
        const token = print(alternationBody, malformed, program.fragments, {})
        const nodes = yield* recognize(program, token, whole).pipe(within(cwd))
        assert.isFalse(nodes.some((n) => n.meta.feature === alternationBody.feature), malformed)
      }
    }),
  )

  it.effect('nested optional elision at sliced window boundary does not crash MagicString', () =>
    Effect.gen(function* () {
      assert.isDefined(directFileBody, 'no direct file body found')
      assert.isAbove(Object.keys(firstTwoLinesSliceMark).length, 0, 'failed to synthesize a 1-2 slice mark')
      const root = yield* scratch
      const eliding = altToken(['missing.txt'], true)
      yield* plant(root, {
        'child.md': `first\n${eliding}\nthird\n`,
      })
      const ref =
        directFileBody !== undefined
          ? print(directFileBody, 'child.md', program.fragments, firstTwoLinesSliceMark)
          : ''
      const res = yield* inspect(root, ref)
      assert.include(res.rendered, 'first')
      assert.notInclude(res.rendered, 'third')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('standalone active token followed by EOF eliding token on CRLF does not crash MagicString', () =>
    Effect.gen(function* () {
      assert.isDefined(directFileBody, 'no direct file body found')
      const root = yield* scratch
      yield* plant(root, { 'existing.txt': 'existing content\n' })
      const existingToken =
        directFileBody !== undefined ? print(directFileBody, 'existing.txt', program.fragments, {}) : ''
      const eliding = altToken(['missing.txt'], true)
      const res = yield* inspect(root, `${existingToken}\r\n${eliding}`)
      assert.include(res.rendered, 'existing content')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('multi-line inline elision does not leak internal newlines', () =>
    Effect.gen(function* () {
      assert.isDefined(literalCollapsingBody, 'no literal collapsing body found')
      assert.notStrictEqual(multiLineLiteralToken, '', 'failed to build multi-line literal token')
      if (literalCollapsingBody === undefined || multiLineLiteralToken === '') return
      const root = yield* scratch
      const res = yield* inspect(root, `abc ${multiLineLiteralToken} def`)
      assert.strictEqual(res.rendered, 'abc def')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('adjacent multi-line collapsing tokens sharing an intermediate line collapse cleanly', () =>
    Effect.gen(function* () {
      assert.isDefined(literalCollapsingBody, 'no literal collapsing body found')
      const t1 = makeMultiLineToken('a\nb')
      const t2 = makeMultiLineToken('c\nd')
      assert.notStrictEqual(t1, '', 'failed to build first multi-line token')
      assert.notStrictEqual(t2, '', 'failed to build second multi-line token')
      if (t1 === '' || t2 === '') return
      const root = yield* scratch
      const res = yield* inspect(root, `foo ${t1} ${t2} bar`)
      assert.strictEqual(res.rendered, 'foo bar')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('multi-line collapsing token ending at EOF on CRLF does not crash MagicString', () =>
    Effect.gen(function* () {
      assert.isDefined(literalCollapsingBody, 'no literal collapsing body found')
      const t = makeMultiLineToken('a\r\nb')
      assert.notStrictEqual(t, '', 'failed to build CRLF multi-line token')
      if (t === '') return
      const root = yield* scratch
      const res = yield* inspect(root, `foo ${t}`)
      assert.strictEqual(res.rendered, 'foo')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('inline elision before CRLF strips trailing spaces cleanly', () =>
    Effect.gen(function* () {
      const root = yield* scratch
      const eliding = altToken(['missing.txt'], true)
      const res = yield* inspect(root, `foo ${eliding} \r\nbar`)
      assert.strictEqual(res.rendered, 'foo\r\nbar')
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('multi-line inline elision followed by an active inline token hoists cleanly in render and ghost', () =>
    Effect.gen(function* () {
      assert.isDefined(literalCollapsingBody, 'no literal collapsing body found')
      assert.isDefined(directFileBody, 'no direct file body found')
      const t = makeMultiLineToken('a\nb')
      assert.notStrictEqual(t, '', 'failed to build multi-line token')
      if (t === '' || directFileBody === undefined) return
      const root = yield* scratch
      yield* plant(root, { 'other.txt': 'other content\n' })
      const active = print(directFileBody, 'other.txt', program.fragments, {})
      const expectedLabel = directFileBody.label('other.txt', '')
      const res = yield* inspect(root, `foo ${t} ${active}`)
      assert.include(res.rendered, 'other content')
      assert.include(res.rendered, `foo ${expectedLabel}`)
      assert.include(res.skeleton, `foo ${expectedLabel}`)
      assert.strictEqual(res.faults.length, 0)
    }),
  )

  it.effect('malformed percent encoding and invalid file URI fail with invalid-uri fault', () =>
    Effect.gen(function* () {
      assert.isDefined(labeledFileBody, 'no labeled file body found')
      assert.isDefined(labeledFileSample, 'no labeled file sample found')
      const root = yield* scratch
      if (labeledFileBody !== undefined && typeof labeledFileSample === 'object' && labeledFileSample !== null) {
        const malformedAst = cloneWith(labeledFileSample, { ...labeledFileSample, target: '%zz' })
        const malformedLink = print(labeledFileBody, encode(labeledFileBody.codec, malformedAst), program.fragments, {})
        const linkRes = yield* inspect(root, malformedLink)
        assert.isAbove(linkRes.faults.length, 0)
        assert.strictEqual(linkRes.faults[0]?.code, 'invalid-uri')
      }
      const uriScanner = program.scanners.find((s) => !s.tentative)
      assert.isDefined(uriScanner, 'no non-tentative URI scanner found')
      const uriSample = uriScanner?.samples[0]
      if (uriScanner !== undefined && typeof uriSample === 'object' && uriSample !== null) {
        const malformedUri = encode(uriScanner.codec, cloneWith(uriSample, { ...uriSample, path: '/%zz', fragment: '' }))
        const uriRes = yield* inspect(root, malformedUri)
        assert.isAbove(uriRes.faults.length, 0)
        assert.strictEqual(uriRes.faults[0]?.code, 'invalid-uri')
      }
    }),
  )
})

describe('expansion over a scratch project', () => {
  const lines = Arbitrary.array(
    Arbitrary.all([
      Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Math.max(0, program.bodies.length - 1) })),
      ),
      Arbitrary.schema(Schema.Literals(['standalone', 'inline', 'fenced'])),
      prose,
    ]),
    { minLength: 2, maxLength: 3 },
  )
  const documents = Arbitrary.filter(
    Arbitrary.flatMap(lines, (shape) =>
      Arbitrary.map(Arbitrary.all(shape.map(([index]) => tokens(yieldBody(index), ['prefix', 'suffix']))), (generated) =>
        generated.flatMap((sample, position) => {
          const row = shape[position]
          return row === undefined ? [] : [[row, sample] as const]
        }),
      ),
    ),
    (rows) => rows.every(([, sample]) => sandboxed(sample)) && disjoint(rows.flatMap(([, sample]) => pathsIn(sample))),
  )

  type DocumentRow = (typeof documents) extends Arbitrary.Arbitrary<ReadonlyArray<infer Item>> ? Item : never

  const plainFileTokens = Arbitrary.filter(
    Arbitrary.flatMap(
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Math.max(0, fileBodies.length - 1) }))),
      (idx) => tokens(fileBodies[idx] ?? yieldBody(0), []),
    ),
    (s) => {
      const paths = pathsIn(s)
      return sandboxed(s) && paths.length > 0 && paths.every(isProseSource)
    },
  )
  const nestedDocuments = Arbitrary.filter(
    Arbitrary.map(
      Arbitrary.all([plainFileTokens, plainFileTokens, prose, prose]),
      ([parent, child, p1, p2]): ReadonlyArray<DocumentRow> => [
        [[0, 'standalone', p1], parent],
        [[0, 'standalone', p2], child],
      ],
    ),
    (rows) => {
      const parent = rows[0]?.[1]
      const child = rows[1]?.[1]
      if (parent === undefined || child === undefined) return false
      const allPaths = [...pathsIn(parent), ...pathsIn(child)]
      return pathsIn(parent).length > 0 && pathsIn(child).length > 0 && disjoint(allPaths)
    },
  )

  const scenario = (
    law: (fixture: {
      readonly root: string
      readonly text: string
      readonly fenced: ReadonlyArray<string>
      readonly planted: ReadonlySet<string>
    }) => Effect.Effect<boolean>,
    {
      nested = false,
      big = false,
      echo = false,
      witness,
    }: {
      readonly nested?: boolean
      readonly big?: boolean
      readonly echo?: boolean
      readonly witness?: (fixture: {
        readonly root: string
        readonly text: string
        readonly planted: ReadonlySet<string>
      }) => Effect.Effect<boolean>
    } = {},
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        let runId = 0
        let witnessed = 0
        const result = yield* Arbitrary.checkEffect(
          nested ? nestedDocuments : documents,
          (rows) =>
            Effect.gen(function* () {
              const runDir = join(root, `r${runId++}`)
              const targetIndex = nested ? 0 : -1
              const nextToken = nested ? rows[1]?.[1].token : undefined
              const planted = new Set<string>()

              const files = Object.fromEntries(
                rows.flatMap(([, sample], rowIndex) => {
                  const isParent = nested && rowIndex === targetIndex
                  const tokenToEmbed = isParent ? nextToken : undefined
                  return pathsIn(sample).map((path) => {
                    const content = big
                      ? BIG_BODY
                      : nested
                        ? Array.from({ length: 30 }, (_, i) => `${path} line ${i}\n`).join('')
                        : `${path} body\n`
                    if (tokenToEmbed !== undefined) {
                      planted.add(`prose before ${path}`)
                      planted.add(`prose after ${path}`)
                    } else {
                      for (const line of content.split('\n')) {
                        if (line.trim() !== '') planted.add(line.trim())
                      }
                    }
                    return [
                      path,
                      tokenToEmbed !== undefined
                        ? `prose before ${path}\n${tokenToEmbed}\nprose after ${path}\n`
                        : content,
                    ] as const
                  })
                }),
              )
              yield* plant(runDir, files)
              const blocks = rows.map(([[, place, { left, right }], { token }]) => {
                planted.add(left)
                planted.add(right)
                return place === 'standalone'
                  ? token
                  : place === 'inline'
                    ? `${left} ${token} ${right}`
                    : `~~~~\n${token}\n~~~~`
              })
              const fenced = blocks.filter((_, index) => rows[index]?.[0][1] === 'fenced')
              const parentToken = rows[0]?.[1].token ?? ''
              const childToken = rows[1]?.[1].token ?? ''
              const text = !nested ? blocks.join('\n\n') : echo ? `${parentToken}\n\n${childToken}` : parentToken
              if (witness !== undefined && (yield* witness({ root: runDir, text, planted }))) witnessed++
              return yield* law({ root: runDir, text, fenced, planted })
            }),
          { runs: 50, seed: 3 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
        if (witness !== undefined) expect(witnessed, 'precondition reached too rarely').toBeGreaterThanOrEqual(1)
      }),
    )

  it.live('expanding an expansion changes nothing when no payload is interpolated', () =>
    scenario(({ root, text }) =>
      Effect.gen(function* () {
        if (yield* interpolating(text)) return true
        const once = yield* expandText(text)
        return (yield* expandText(once)) === once
      }).pipe(within(root)),
    ),
  )

  it.live('doubling a document never doubles a canonical source', () =>
    scenario(({ root, text }) =>
      Effect.map(expandText(`${text}\n\n${text}`), (output) => unique(canonical(output))).pipe(within(root)),
    ),
  )

  it.live('sources already present in the input are attested instead of repeated', () =>
    scenario(({ root, text }) =>
      Effect.gen(function* () {
        const once = yield* expandText(text)
        return unique(canonical(yield* expandText(`${once}\n\n${text}`)))
      }).pipe(within(root)),
    ),
  )

  it.live('host-language code blocks survive verbatim', () =>
    scenario(({ root, text, fenced }) =>
      Effect.map(expandText(text), (output) => fenced.every((block) => output.includes(block))).pipe(within(root)),
    ),
  )

  it.live('computing the skeleton never alters the rendered text', () =>
    scenario(({ root, text }) =>
      Effect.gen(function* () {
        const attested = yield* program.attest(text)
        const tree = yield* expand(program, text)
        const rendered = yield* render(program, tree, attested)
        const skeleton = yield* program.tree(tree, attested)
        const secondRender = yield* render(program, tree, attested)
        return rendered === secondRender && (rendered.trim() === '' || skeleton.length > 0)
      }).pipe(within(root)),
    ),
  )

  it.live('the default skeleton keeps every top-level prose line of the input', () =>
    scenario(({ root, text }) =>
      Effect.gen(function* () {
        const tree = yield* expand(program, text)
        const attested = yield* program.attest(text)
        const skeleton = yield* program.tree(tree, attested)
        const docLines = new Lines(text)
        const active = tree.nodes.filter(
          (expanded) =>
            expanded.literal === undefined && expanded.fault === undefined && expanded.branches.length > 0,
        )
        const literals = tree.nodes.filter((expanded) => expanded.literal !== undefined)
        return Array.from({ length: docLines.count }, (_, i) => i + 1).every((lineNum) => {
          const from = docLines.start(lineNum)
          const to = docLines.end(lineNum)
          const lineText = text.slice(from, to)
          if (lineText.trim() === '') return true
          if (literals.some((expanded) => expanded.node.meta.span.start < to && expanded.node.meta.span.end > from))
            return true
          const onLine = active.filter(
            (expanded) => expanded.node.meta.span.start < to && expanded.node.meta.span.end > from,
          )
          if (onLine.length === 0) return skeleton.includes(lineText)
          if (onLine.some((expanded) => expanded.node.meta.placement !== 'inline'))
            return true
          let expected = lineText
          for (const expanded of [...onLine].toReversed()) {
            const relStart = expanded.node.meta.span.start - from
            const relEnd = expanded.node.meta.span.end - from
            expected = `${expected.slice(0, relStart)}${expanded.label}${expected.slice(relEnd)}`
          }
          return skeleton.includes(expected)
        })
      }).pipe(within(root)),
    ),
  )

  it.live('the skeleton preserves the exact multiset of reference chunks emitted by render', () =>
    scenario(({ root, text }) =>
      Effect.gen(function* () {
        const tree = yield* expand(program, text)
        const attested = yield* program.attest(text)
        const rendered = yield* render(program, tree, attested)
        const skeleton = yield* program.tree(tree, attested)
        return json(referencesIn(rendered)) === json(referencesIn(skeleton))
      }).pipe(within(root)),
      {
        nested: true,
        echo: true,
        witness: ({ root, text }) =>
          Effect.gen(function* () {
            const attested = yield* program.attest(text)
            const tree = yield* expand(program, text)
            return referencesIn(yield* render(program, tree, attested)).length > 0
          }).pipe(within(root)),
      },
    ),
  )

  it.live('the skeleton preserves the exact multiset of reference chunks in unnested documents', () =>
    scenario(({ root, text }) =>
      Effect.gen(function* () {
        const tree = yield* expand(program, text)
        const attested = yield* program.attest(text)
        const rendered = yield* render(program, tree, attested)
        const skeleton = yield* program.tree(tree, attested)
        return json(referencesIn(rendered)) === json(referencesIn(skeleton))
      }).pipe(within(root)),
    ),
  )

  const skeletonCountSettings = program.settings.filter(
    (s) => s.kind === 'count' && program.presenters.some((p) => p.skeleton && p.name === s.key),
  )

  for (const setting of skeletonCountSettings) {
    it.live(`raising ${setting.key} never hides prose that a lower level showed`, () =>
      scenario(
        ({ root, text, planted }) =>
          Effect.gen(function* () {
            const attested = yield* program.attest(text)
            const tree = yield* expand(program, text)
            const at = (level: number) =>
              program.tree(tree, attested).pipe(within(root, { [setting.key]: level }))
            const higher = new Set(plantedProse(yield* at(2), planted))
            return plantedProse(yield* at(1), planted).every((line) => higher.has(line))
          }).pipe(within(root)),
        {
          nested: true,
          witness: ({ root, text, planted }) =>
            Effect.gen(function* () {
              if (!(yield* reachesDepthTwo({ root, text }))) return false
              const attested = yield* program.attest(text)
              const tree = yield* expand(program, text)
              const at = (level: number) => program.tree(tree, attested).pipe(within(root, { [setting.key]: level }))
              const lower = new Set(plantedProse(yield* at(1), planted))
              return plantedProse(yield* at(2), planted).some((line) => !lower.has(line))
            }).pipe(within(root)),
        },
      ),
    )

    it.live(`oversized nested prose is never revealed as bare text under ${setting.key}`, () =>
      scenario(
        ({ root, text }) =>
          Effect.gen(function* () {
            const limit = Math.floor(BIG_BODY.length / 2)
            const probe = new Source({
              tag: 'probe',
              attrs: [],
              identity: '',
              label: 'probe',
              scope: root,
              kind: 'txt',
              text: BIG_BODY,
              extent: whole,
            })
            const quotaKeys = yield* Effect.filter(
              program.settings.filter((s) => s.kind === 'value' && typeof s.fallback === 'number'),
              (s) =>
                Effect.map(program.payload(probe, BIG_BODY), (p) => p.hidden > 0).pipe(
                  within(root, { [s.key]: limit }),
                ),
            )
            assert.isTrue(quotaKeys.length > 0, 'at least one quota setting must exist')
            const quotas = Object.fromEntries(quotaKeys.map((s) => [s.key, limit] as const))
            const attested = yield* program.attest(text)
            const tree = yield* expand(program, text)
            const skeleton = yield* program
              .tree(tree, attested)
              .pipe(within(root, { ...quotas, [setting.key]: 3 }))
            const shown = proseLines(skeleton)
            return shown.some((line) => line.startsWith('prose before')) && shown.every((line) => !BIG_LINES.has(line))
          }).pipe(within(root)),
        {
          nested: true,
          big: true,
          witness: (fixture) =>
            Effect.gen(function* () {
              if (!(yield* reachesDepthTwo(fixture))) return false
              const attested = yield* program.attest(fixture.text)
              const tree = yield* expand(program, fixture.text)
              const open = yield* program.tree(tree, attested).pipe(within(fixture.root, { [setting.key]: 3 }))
              return proseLines(open).some((line) => BIG_LINES.has(line))
            }).pipe(within(fixture.root)),
        },
      ),
    )
  }

  it.effect('engine wiring: tentative scanner in nested expansion expands only when armed by fragment marks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        const scanner = program.scanners.find((s) => s.tentative)
        if (scanner === undefined) return
        const marks = armingMarks(scanner)
        if (marks === undefined) return
        const fileBody = fileBodies[0]
        if (fileBody === undefined) return
        const childSample = scanner.samples[0]
        if (childSample === undefined) return

        const parentSample = fileBody.samples[0]
        if (parentSample === undefined) return
        const plainParentToken = print(fileBody, encode(fileBody.codec, parentSample), program.fragments, {})
        const armedParentToken = print(fileBody, encode(fileBody.codec, parentSample), program.fragments, marks)

        const parentRel = pathsIn({ ast: parentSample, token: plainParentToken })[0]
        if (parentRel === undefined) return
        const childToken = encode(scanner.codec, childSample)
        const childRel = pathsIn({ ast: childSample, token: childToken })[0]
        if (childRel === undefined) return

        yield* Effect.promise(() => mkdir(join(root, parentRel, '..'), { recursive: true }))
        yield* Effect.promise(() => mkdir(join(root, childRel, '..'), { recursive: true }))
        yield* Effect.promise(() => writeFile(join(root, parentRel), `parent prose ${childToken} text\n`))
        yield* Effect.promise(() => writeFile(join(root, childRel), 'child content\n'))

        const plainOutcome = yield* expandText(plainParentToken).pipe(within(root))
        const armedOutcome = yield* expandText(armedParentToken).pipe(within(root))

        expect(plainOutcome).not.toContain('child content')
        expect(armedOutcome).toContain('child content')

        const childLine = 'child content'
        const scopedLine = 'scoped child content'
        const sub = join(root, 'sub')
        const deepToken = armedParentToken.replace(parentRel, `sub/${parentRel}`)
        yield* Effect.promise(() => mkdir(join(sub, parentRel, '..'), { recursive: true }))
        yield* Effect.promise(() => writeFile(join(sub, parentRel), `parent prose ${childToken} text\n`))

        const outside = yield* expandText(deepToken).pipe(within(root))
        expect(holdsLine(outside, childLine)).toBe(false)

        yield* Effect.promise(() => mkdir(join(sub, childRel, '..'), { recursive: true }))
        yield* Effect.promise(() => writeFile(join(sub, childRel), `${scopedLine}\n`))
        const inside = yield* expandText(deepToken).pipe(within(root))
        expect(holdsLine(inside, scopedLine)).toBe(true)
        expect(holdsLine(inside, childLine)).toBe(false)
      }),
    ),
  )

  for (const scanner of program.scanners.filter((s) => s.tentative)) {
    it.live(`${scanner.feature} root setting arms depth-0 pipe/text expansion monotonically across API and CLI`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sample = scanner.samples[0]
          assert.isDefined(sample)
          if (sample === undefined) return
          const fileBody = fileBodies[0]
          assert.isDefined(fileBody)
          if (fileBody === undefined) return
          const token = encode(scanner.codec, sample)
          const rel = pathsIn({ ast: sample, token })[0]
          assert.isDefined(rel)
          if (rel === undefined) return
          const armingSetting = program.settings.find(
            (s) =>
              s.kind === 'count' &&
              Effect.runSync(scanner.scan(token).pipe(within(cwd, { [s.key]: 1 }))).length > 0,
          )
          assert.isDefined(armingSetting, `no count setting arms tentative scanner ${scanner.feature}`)
          if (armingSetting === undefined) return

          const root = yield* scratch
          const childPath = 'nested-child.md'
          const grandPath = 'nested-grand.md'
          const childToken = token.replace(rel, childPath)
          const grandToken = token.replace(rel, grandPath)
          yield* plant(root, {
            [childPath]: `child sees ${grandToken}\n`,
            [grandPath]: `grand sees ${token}\n`,
            [rel]: 'leaf_payload\n',
          })

          const off = yield* expandText(`root ${token}\n`).pipe(within(root, { [armingSetting.key]: 0 }))
          assert.notInclude(off, 'leaf_payload')

          for (const variant of scanner.samples) {
            const variantToken = encode(scanner.codec, variant)
            const variantOut = yield* expandText(`root ${variantToken}\n`).pipe(within(root, { [armingSetting.key]: 1 }))
            assert.include(variantOut, 'leaf_payload')
          }

          const onceNested = yield* expandText(`root ${childToken}\n`).pipe(within(root, { [armingSetting.key]: 1 }))
          assert.include(onceNested, 'child sees')
          assert.notInclude(onceNested, 'grand sees')
          assert.notInclude(onceNested, 'leaf_payload')

          const deepNested = yield* expandText(`root ${childToken}\n`).pipe(within(root, { [armingSetting.key]: 2 }))
          assert.include(deepNested, 'leaf_payload')

          const onceMarks = oneShotArmingMarks(scanner)
          const parentSample = fileBody.samples[0]
          assert.isDefined(onceMarks)
          assert.isDefined(parentSample)
          if (onceMarks !== undefined && parentSample !== undefined) {
            const plainParent = print(fileBody, encode(fileBody.codec, parentSample), program.fragments, {})
            const parentRel = pathsIn({ ast: parentSample, token: plainParent })[0]
            assert.isDefined(parentRel)
            const armedChild = print(fileBody, encode(fileBody.codec, parentSample), program.fragments, onceMarks).replace(
              parentRel ?? '',
              childPath,
            )
            const baselineOnce = yield* expandText(`root ${armedChild}\n`).pipe(within(root, { [armingSetting.key]: 0 }))
            assert.include(baselineOnce, 'grand sees')
            assert.notInclude(baselineOnce, 'leaf_payload')
            const deepAcrossOnce = yield* expandText(`root ${armedChild}\n`).pipe(within(root, { [armingSetting.key]: 2 }))
            assert.include(deepAcrossOnce, 'leaf_payload')
          }

          const workdirSetting = program.settings.find((s) => s.kind === 'value' && s.fallback === '')
          assert.isDefined(workdirSetting)
          if (workdirSetting !== undefined) {
            yield* plant(root, { 'sub/prompt.md': `sub sees ${token}\n` })
            const scopedMiss = yield* execute(
              program,
              new Request({
                input: 'sub/prompt.md',
                output: 'sub/out-miss.md',
                text: undefined,
                settings: { [workdirSetting.key]: root, [armingSetting.key]: true },
                present: false,
              }),
            )
            assert.notInclude(scopedMiss.text, 'leaf_payload')

            yield* plant(root, { [`sub/${rel}`]: 'scoped_payload\n' })
            const scopedHit = yield* execute(
              program,
              new Request({
                input: 'sub/prompt.md',
                output: 'sub/out-hit.md',
                text: undefined,
                settings: { [workdirSetting.key]: root, [armingSetting.key]: true },
                present: false,
              }),
            )
            assert.include(scopedHit.text, 'scoped_payload')
            assert.notInclude(scopedHit.text, 'leaf_payload')
          }

          const onceFlag = armingSetting.alias !== '' ? `-${armingSetting.alias}` : `--${armingSetting.key}`
          const deepFlags =
            armingSetting.alias !== ''
              ? [`-${armingSetting.alias}${armingSetting.alias}`]
              : [`--${armingSetting.key}`, `--${armingSetting.key}`]
          const cliArgs = [
            '--import',
            pathToFileURL(resolve(cwd, 'build/register.ts')).href,
            resolve(cwd, 'src/cli.ts'),
          ]
          const cliOnce = yield* Effect.promise(() =>
            spawn(execPath, [...cliArgs, onceFlag], { stdin: { string: `root ${token}\n` }, cwd: root }),
          )
          assert.include(cliOnce.stdout, 'leaf_payload')

          const cliOnceNested = yield* Effect.promise(() =>
            spawn(execPath, [...cliArgs, onceFlag], { stdin: { string: `root ${childToken}\n` }, cwd: root }),
          )
          assert.include(cliOnceNested.stdout, 'child sees')
          assert.notInclude(cliOnceNested.stdout, 'grand sees')
          assert.notInclude(cliOnceNested.stdout, 'leaf_payload')

          const cliDeep = yield* Effect.promise(() =>
            spawn(execPath, [...cliArgs, ...deepFlags], { stdin: { string: `root ${childToken}\n` }, cwd: root }),
          )
          assert.include(cliDeep.stdout, 'leaf_payload')
        }),
      ),
    )
  }

  assert.isTrue(program.bodies.length > 0)
})

describe('setting codecs', () => {
  for (const setting of program.settings.filter((s) => s.kind === 'count')) {
    it(`${setting.key} decodes boolean shorthand, arrays and rejects negatives`, () => {
      const decodeCount = Schema.decodeUnknownSync(setting.codec)
      assert.strictEqual(decodeCount(true), 1)
      assert.strictEqual(decodeCount(false), 0)
      assert.strictEqual(decodeCount(3), 3)
      assert.strictEqual(decodeCount([true, false, true]), 1)
      assert.strictEqual(decodeCount([true, true]), 2)
      assert.throws(() => decodeCount(-1))
    })

    it.effect(`${setting.key} accepts the boolean shorthand through the API`, () =>
      Effect.gen(function* () {
        const resolved = yield* resolveSettings(program, { [setting.key]: true })
        assert.strictEqual(resolved[setting.key], 1)
        const multiple = yield* resolveSettings(program, { [setting.key]: [true, true] })
        assert.strictEqual(multiple[setting.key], 2)
        const frame = new Ambient.Frame({
          correlationId: 'u',
          scope: '',
          root: '',
          depth: 0,
          lineage: [],
          settings: resolved,
        })
        const level = yield* setting.read.pipe(Effect.provideService(Ambient.Current, frame))
        assert.strictEqual(level, 1)
      }),
    )
  }
})

describe('working directory override', () => {
  it.effect('executing with workdir setting matches executing within target directory', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        const sub = join(root, 'sub')
        yield* Effect.promise(() => mkdir(sub, { recursive: true }))
        const realSub = yield* Effect.promise(() => realpath(sub))

        const fileBody = fileBodies[0]
        assert.isDefined(fileBody, 'no file body found')
        const sample = fileBody.samples[0]
        assert.isDefined(sample, 'no file body sample found')
        const token = print(fileBody, encode(fileBody.codec, sample), program.fragments, {})
        const targetRel = pathsIn({ ast: sample, token })[0]
        assert.isDefined(targetRel, 'no target path found in sample')
        const targetFile = join(sub, targetRel)
        yield* Effect.promise(() => mkdir(join(targetFile, '..'), { recursive: true }))
        yield* Effect.promise(() => writeFile(targetFile, 'hello from sub\n'))

        let workdirKey: string | undefined
        for (const setting of program.settings) {
          if (setting.kind !== 'value') continue
          const resolved = yield* program.workdir(cwd).pipe(
            within(cwd, { [setting.key]: sub }),
          )
          if (resolved === realSub) {
            workdirKey = setting.key
            break
          }
        }
        assert.isDefined(workdirKey, 'no workdir setting found')
        const key = workdirKey ?? ''

        const outcomeWithSetting = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: token,
            settings: { [key]: sub },
            present: false,
          }),
        )
        const expected = yield* expandText(token).pipe(within(realSub))
        assert.strictEqual(outcomeWithSetting.text, expected)

        const outcomeWithOutput = yield* execute(
          program,
          new Request({
            input: undefined,
            output: 'out.txt',
            text: 'test content',
            settings: { [key]: sub },
            present: false,
          }),
        )
        const expectedOut = join(realSub, 'out.txt')
        assert.strictEqual(outcomeWithOutput.report.outputs[0]?.path, expectedOut)
        const written = yield* Effect.promise(() => readFile(expectedOut, 'utf8'))
        assert.strictEqual(written, 'test content')
      }),
    ),
  )

  it.effect('workdir with non-existent target fails with bad-cwd fault', () =>
    Effect.gen(function* () {
      let workdirKey: string | undefined
      for (const setting of program.settings) {
        if (setting.kind === 'value' && setting.fallback === '') {
          workdirKey = setting.key
          break
        }
      }
      assert.isDefined(workdirKey, 'no workdir setting found')
      const outcome = yield* execute(
        program,
        new Request({
          input: undefined,
          output: undefined,
          text: 'test',
          settings: { [workdirKey]: join(cwd, 'non_existent_folder_xyz') },
          present: false,
        }),
      ).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(outcome))
    }),
  )
})

const walkBudget = (limit: number, breadthFirst: boolean): WalkOptions =>
  new WalkOptions({ limit, maxDirs: 1_000, maxEntries: 20_000, timeoutMs: 2_000, breadthFirst, respect: true })

const shellQuote = (path: string): string => (platform === 'win32' ? `"${path}"` : `'${path}'`)

describe('bounded traversal and shell resilience', () => {
  const budget = walkBudget

  it.live('a walk over more files than the limit reports truncation and never exceeds it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        const wide = join(root, 'wide')
        yield* plant(
          root,
          Object.fromEntries(Array.from({ length: 40 }, (_, i) => [join('wide', `leaf${i}.txt`), 'x'])),
        )
        for (const breadthFirst of [true, false]) {
          const walked = yield* program
            .walk('**/*', wide, budget(10, breadthFirst))
            .pipe(
              within(wide),
              Effect.orElseSucceed(() => new WalkResult({ files: [], directories: [], truncated: true })),
            )
          assert.isAtMost(walked.files.length, 10, 'limit not respected')
          assert.isTrue(walked.truncated, 'truncation not reported')
        }
      }),
    ),
  )

  it.live(
    'anchored walks skip ignore rules yet prune hard directories unless targeted',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* scratch
          yield* plant(root, {
            '.gitignore': 'secret/\nignored.txt\n',
            'secret/package.json': '{}',
            'src/package.json': '{}',
            'node_modules/pkg/package.json': '{}',
            '.git/package.json': '{}',
          })
          const options = new WalkOptions({
            limit: 100,
            maxDirs: 1_000,
            maxEntries: 10_000,
            timeoutMs: 5_000,
            breadthFirst: false,
            respect: false,
          })
          const show = (files: ReadonlyArray<string>): ReadonlyArray<string> =>
            files.map((file) => relative(root, file).split(/[\\/]/).join('/')).toSorted()
          const started = performance.now()
          const walked = yield* program.walk('./**/package.json', root, options).pipe(within(root))
          const elapsed = performance.now() - started
          const names = show(walked.files)
          assert.include(names, 'secret/package.json', 'gitignored match missing')
          assert.include(names, 'src/package.json')
          assert.notInclude(names, 'node_modules/pkg/package.json')
          assert.notInclude(names, '.git/package.json')
          assert.isFalse(walked.truncated)
          assert.isBelow(elapsed, 5_000)
          const targeted = yield* program.walk('./node_modules/**/package.json', root, options).pipe(within(root))
          assert.include(show(targeted.files), 'node_modules/pkg/package.json')
        }),
      ),
    20_000,
  )

  it.live(
    'an anchored glob expands end to end from the root and from a nested scope',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* scratch
          assert.isDefined(globBody, 'no glob body found')
          if (globBody === undefined) return
          yield* plant(root, {
            '.gitignore': 'secret/\n',
            'secret/package.json': 'SECRET_BODY',
            'src/package.json': 'SRC_BODY',
            'node_modules/pkg/package.json': 'NODE_BODY',
            '.git/package.json': 'GIT_BODY',
            'artifacts/task/prompt.md': 'nested document',
          })
          const text = print(globBody, './**/package.json', program.fragments, {})
          const topLevel = yield* expandText(text).pipe(within(root))
          assert.include(topLevel, 'SRC_BODY')
          assert.include(topLevel, 'SECRET_BODY', 'anchored pattern must skip ignore rules')
          assert.notInclude(topLevel, 'NODE_BODY')
          assert.notInclude(topLevel, 'GIT_BODY')
          const nested = yield* expandText(text).pipe(within(root, {}, join(root, 'artifacts', 'task')))
          assert.include(nested, 'SRC_BODY', 'nested scope must fall back to the root')
          assert.include(nested, 'SECRET_BODY')
          assert.notInclude(nested, 'NODE_BODY')
          assert.notInclude(nested, 'GIT_BODY')
        }),
      ),
    20_000,
  )

  it.live(
    'a directory tree truncated on its first wave never shows an empty root entry',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = yield* scratch
          assert.isDefined(directoryBody, 'no directory body found')
          const body = directoryBody
          if (body === undefined) return
          const sample = body.samples[0]
          assert.isDefined(sample, 'no directory sample found')
          if (sample === undefined) return
          const dir = encode(body.codec, sample).replace(/\/+$/, '')
          yield* plant(
            root,
            Object.fromEntries(Array.from({ length: 2_001 }, (_, i) => [join(dir, `leaf${i}.txt`), 'x'])),
          )
          const output = yield* expandText(print(body, `${dir}/`, program.fragments, {})).pipe(within(root))
          assert.include(output, 'leaf')
          assert.isFalse(
            output.split('\n').some((line) => line.trimEnd().endsWith('── /')),
            'empty root entry leaked into the tree',
          )
        }),
      ),
    30_000,
  )

  it.live('walking a tree with a symlink cycle terminates quickly without repeating entries', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        const looped = join(root, 'looped')
        yield* plant(root, { 'looped/a/f.txt': 'x' })
        yield* Effect.promise(() =>
          symlink(root, join(looped, 'a', 'back'), platform === 'win32' ? 'junction' : 'dir'),
        )
        const started = performance.now()
        const walked = yield* program
          .walk('**/*', looped, budget(200, true))
          .pipe(
            within(looped),
            Effect.orElseSucceed(() => new WalkResult({ files: [], directories: [], truncated: true })),
          )
        const elapsed = performance.now() - started
        assert.isBelow(elapsed, 5_000, 'cycle walk took too long')
        assert.isTrue(unique(walked.files), 'cycle produced repeated entries')
      }),
    ),
  )

  it.live('diagnosing a missing path stays fast even inside a wide tree', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        yield* plant(
          root,
          Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`deep/folder${i}/leaf.txt`, 'x'])),
        )
        const started = performance.now()
        const fault = yield* program
          .diagnose(new Fault({ code: 'not-found', message: 'missing', subject: 'nope.txt', hint: '' }))
          .pipe(within(root))
        const elapsed = performance.now() - started
        assert.isBelow(elapsed, 5_000, 'diagnosis took too long')
        assert.isTrue(fault.hint !== undefined && fault.hint.length > 0)
      }),
    ),
  )

  it.live('a spawned command reports clean line endings, exit codes and directory changes', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        yield* plant(root, { 'sub/inner.txt': 'x' })
        const plain = yield* program.spawn('echo hello').pipe(within(root))
        assert.strictEqual(plain.exitCode, 0)
        assert.notInclude(plain.stdout, '\r', 'carriage return leaked into stdout')
        const failing = yield* program.spawn('exit 7').pipe(within(root))
        assert.strictEqual(failing.exitCode, 7)
        const moved = yield* program.spawn(`cd ${shellQuote(join(root, 'sub'))}`).pipe(within(root))
        assert.isTrue(moved.cwd !== root, 'directory change not observed')
      }),
    ),
  )

  it.live('a bash-specific array expression still runs under the resolved shell', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        const result = yield* program.spawn('a=(x y); printf %s "${a[1]}"').pipe(
          within(root, { shell: true }),
        )
        assert.strictEqual(result.exitCode, 0)
      }),
    ),
  )
})

describe('shell command grammar and backtick resilience', () => {
  it.live('a plain shell token executes end-to-end via both API and CLI under default settings', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const workdirKey = program.settings.find((s) => s.kind === 'value' && s.fallback === '')?.key
        assert.isDefined(workdirKey, 'no workdir setting found')
        if (workdirKey === undefined) return
        const ast = cloneWith(sample, { command: "printf '%s%s' plain _ok" })
        const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const apiOutcome = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: token,
            settings: { [workdirKey]: root },
            present: false,
          }),
        )
        assert.strictEqual(apiOutcome.report.diagnostics.length, 0)
        const apiEnv = envelopeOf(apiOutcome.text)
        assert.include(apiEnv.head, 'exit="0"', 'API shell command exited non-zero')
        assert.strictEqual(apiEnv.body, 'plain_ok', 'API shell stdout mismatch')
        const cliResult = yield* Effect.promise(() =>
          spawn(
            execPath,
            [
              '--import',
              pathToFileURL(resolve(process.cwd(), 'build/register.ts')).href,
              resolve(process.cwd(), 'src/cli.ts'),
              '-',
            ],
            {
              stdin: { string: `${token}\n` },
              cwd: root,
            },
          ),
        )
        const cliEnv = envelopeOf(cliResult.stdout)
        assert.include(cliEnv.head, 'exit="0"', 'CLI shell command exited non-zero')
        assert.strictEqual(cliEnv.body, 'plain_ok', 'CLI stdout mismatch')
      }),
    ),
  )

  it('shell codec round-trips commands containing single and double backticks', () => {
    assert.isDefined(shellBody, 'no shell body found')
    if (shellBody === undefined) return
    const sample = shellBody.samples[0]
    assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
    if (!Predicate.isObject(sample)) return
    for (const cmd of [
      'echo `printf ok`',
      "printf %s '`x`'",
      'echo ``nested``',
      '`echo hi`',
      'echo `hi` there',
      ' ',
      '  ',
      ' echo ',
      '`',
      '``',
      ' `hi`',
      '`hi` ',
    ]) {
      const ast = cloneWith(sample, { command: cmd })
      const encoded = encode(shellBody.codec, ast)
      const decoded = decode(shellBody.codec, encoded)
      assert.isTrue(Exit.isSuccess(decoded), `decoding failed for ${cmd}`)
      if (Exit.isSuccess(decoded) && Predicate.hasProperty(decoded.value, 'command')) {
        assert.strictEqual(decoded.value.command, cmd)
        const reencoded = encode(shellBody.codec, decoded.value)
        assert.strictEqual(reencoded, encoded)
      }
    }
  })

  it.live('multi-backtick shell tokens are recognized and expanded without truncating commands', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const command = "echo `printf '%s%s' tick _ok`"
        const ast = cloneWith(sample, { command })
        const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const recognized = yield* recognize(program, token, whole).pipe(within(root))
        assert.strictEqual(recognized.length, 1, 'multi-backtick token not recognized as a single node')
        assert.strictEqual(recognized[0]?.meta.feature, shellBody.feature)
        const output = yield* expandText(token).pipe(within(root, shellSettings))
        const env = envelopeOf(output)
        assert.include(env.head, 'exit="0"', 'backtick shell command exited non-zero')
        assert.strictEqual(env.body, 'tick_ok', 'backtick shell command failed to execute or truncated stdout')
      }),
    ),
  )

  it.live('multi-backtick shell token sharing a line with a file token preserves both', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        assert.isDefined(directFileBody, 'no direct file body found')
        if (shellBody === undefined || directFileBody === undefined) return
        yield* plant(root, { 'neighbor.txt': 'neighbor payload\n' })
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const ast = cloneWith(sample, { command: "echo `printf '%s%s' shared _ok`" })
        const shellTok = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const fTok = fileToken('neighbor.txt')
        const sharedLine = `${shellTok} ${fTok}`
        const recognized = yield* recognize(program, sharedLine, whole).pipe(within(root))
        assert.isTrue(recognized.some((n) => n.meta.feature === shellBody.feature))
        assert.isTrue(recognized.some((n) => n.meta.feature === directFileBody.feature))
      }),
    ),
  )

  it.live('multi-backtick shell token expands idempotently', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const ast = cloneWith(sample, { command: "echo `printf '%s%s' idem _ok`" })
        const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const once = yield* expandText(token).pipe(within(root, shellSettings))
        const twice = yield* expandText(once).pipe(within(root, shellSettings))
        assert.strictEqual(twice, once)
      }),
    ),
  )

  it.live('raw and escaped multi-backtick shell tokens expand raw or render literally', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const command = "echo `printf '%s%s' raw _ok`"
        const ast = cloneWith(sample, { command })
        const plainToken = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const rawFrag = program.fragments.find(
          (f) => f.position === 'prefix' && f.pattern(shellBody.sigil) === escapeRegex(shellBody.sigil),
        )
        const leadFrag = program.fragments.find((f) => f.position === 'lead')
        assert.isDefined(rawFrag, 'no raw prefix fragment found')
        assert.isDefined(leadFrag, 'no lead fragment found')
        if (rawFrag !== undefined) {
          const rawMark = { [rawFrag.feature]: encode(rawFrag.codec, rawFrag.samples(shellBody.sigil)[0]) }
          const rawToken = print(shellBody, encode(shellBody.codec, ast), program.fragments, rawMark)
          const rawOutput = yield* expandText(rawToken).pipe(within(root, shellSettings))
          assert.strictEqual(rawOutput.trim(), 'raw_ok')
        }
        if (leadFrag !== undefined) {
          const leadMark = { [leadFrag.feature]: encode(leadFrag.codec, leadFrag.samples(shellBody.sigil)[0]) }
          const escToken = print(shellBody, encode(shellBody.codec, ast), program.fragments, leadMark)
          const escOutput = yield* expandText(escToken).pipe(within(root, shellSettings))
          assert.strictEqual(escOutput.trim(), plainToken.trim())
          assert.notInclude(escOutput, 'raw_ok')
        }
      }),
    ),
  )

  it.live('timed out shell commands preserve partial output and clean up process trees', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const timeoutKey = program.settings.find((s) => s.kind === 'value' && s.fallback === 30_000)?.key
        assert.isDefined(timeoutKey, 'no timeout setting found')
        if (timeoutKey === undefined) return
        const workdirKey = program.settings.find((s) => s.kind === 'value' && s.fallback === '')?.key
        assert.isDefined(workdirKey, 'no workdir setting found')
        if (workdirKey === undefined) return

        const command =
          'node -e "const { spawn } = require(\'node:child_process\'); const os = require(\'node:os\'); process.stdout.write(\'partial_out\\n\'); process.stderr.write(\'partial_err\\n\'); spawn(process.execPath, [\'-e\', \'setTimeout(()=>{}, 10000)\'], { stdio: \'inherit\', cwd: os.tmpdir() }); setTimeout(()=>{}, 10000);"'
        const ast = cloneWith(sample, { command })
        const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})

        const startTime = Date.now()
        const outcome = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: token,
            settings: { [workdirKey]: root, [timeoutKey]: 500, ...shellSettings },
            present: false,
          }),
        )
        const elapsed = Date.now() - startTime

        assert.isBelow(elapsed, 5000, 'command did not terminate promptly; process tree may have leaked pipes')
        assert.include(outcome.text, token, 'timed-out token must remain unexpanded in text')
        assert.strictEqual(outcome.report.diagnostics.length, 1, 'must emit exactly one diagnostic')
        const diag = outcome.report.diagnostics[0]
        assert.isDefined(diag)
        if (diag === undefined) return
        assert.strictEqual(diag.code, 'timeout')
        assert.isDefined(diag.details, 'diagnostic must have details')
        const details = diag.details
        assert.isDefined(details)
        if (details === undefined) return
        assert.isString(details['stdout'])
        assert.isString(details['stderr'])
        assert.strictEqual(details['stdout'], 'partial_out')
        assert.strictEqual(details['stderr'], 'partial_err')
        assert.notInclude(String(details['stdout']), '\r', 'stdout must normalize CRLF')
        assert.notInclude(String(details['stdout']), '\u001e', 'stdout must strip internal mark')
      }),
    ),
  )

  it.live('commands terminated without timeout trigger are not classified as timeout', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample), 'no shell sample found')
        if (!Predicate.isObject(sample)) return
        const workdirKey = program.settings.find((s) => s.kind === 'value' && s.fallback === '')?.key
        assert.isDefined(workdirKey, 'no workdir setting found')
        if (workdirKey === undefined) return

        if (platform === 'win32') {
          // On Windows, child processes terminated by external signals exit with numeric exit codes rather than signal codes
          const command = 'node -e "process.exit(7)"'
          const ast = cloneWith(sample, { command })
          const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
          const outcome = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: token,
              settings: { [workdirKey]: root, ...shellSettings },
              present: false,
            }),
          )
          assert.isFalse(
            outcome.report.diagnostics.some((diag) => diag.code === 'timeout'),
            'non-zero exit must not be classified as timeout',
          )
          assert.include(envelopeOf(outcome.text).head, 'exit="7"')
          return
        }

        const command = 'kill -TERM $$'
        const ast = cloneWith(sample, { command })
        const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const outcome = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: token,
            settings: { [workdirKey]: root, ...shellSettings },
            present: false,
          }),
        )
        assert.isAbove(outcome.report.diagnostics.length, 0)
        assert.strictEqual(outcome.report.diagnostics[0]?.code, 'spawn')
      }),
    ),
  )
})

describe('envelope tag parsing and non-standalone closer resilience', () => {
  it.live('glued closing tag does not swallow subsequent blocks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n', 'c.txt': 'payload C\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const tokenC = fileToken('c.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const renderedC = yield* expandText(tokenC).pipe(within(root))
        const { head: headA, close: closeA, body: bodyA } = envelopeOf(renderedA)
        const glued = `${headA}\n${bodyA}${closeA}\n\n${tokenB}\n\n${renderedC}`
        const attested = yield* program.attest(glued).pipe(within(root))
        const chunks = program.chunks(glued)
        assert.strictEqual(attested.length, 2, 'glued closing tag dropped or swallowed a block')
        assert.strictEqual(chunks.length, 2, 'chunks must report both distinct blocks')
        const expanded = yield* expandText(glued).pipe(within(root))
        assert.include(expanded, 'payload B', 'intervening tokenB was swallowed')
      }),
    ),
  )

  it.live('indented closing tag and trailing prose does not swallow subsequent blocks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n', 'c.txt': 'payload C\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const tokenC = fileToken('c.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const renderedC = yield* expandText(tokenC).pipe(within(root))
        const { head: headA, close: closeA, body: bodyA } = envelopeOf(renderedA)
        const indented = `${headA}\n${bodyA}\n  ${closeA} trailing note\n\n${tokenB}\n\n${renderedC}`
        const attested = yield* program.attest(indented).pipe(within(root))
        assert.strictEqual(attested.length, 2, 'indented closing tag swallowed a block')
        const expanded = yield* expandText(indented).pipe(within(root))
        assert.include(expanded, 'payload B')
      }),
    ),
  )

  it.live('single-line envelope is attested and masks its span without swallowing following tokens', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const singleLine = `${headA}${tokenB}${closeA}\n\n${tokenB}`
        const attested = yield* program.attest(singleLine).pipe(within(root))
        assert.strictEqual(attested.length, 1, 'single line envelope not attested')
        const expanded = yield* expandText(singleLine).pipe(within(root))
        assert.strictEqual(expanded.split('payload B').length - 1, 1, 'tokenB inside body was not masked')
      }),
    ),
  )

  it.live('unclosed opening tag does not swallow subsequent valid blocks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n', 'c.txt': 'payload C\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const tokenC = fileToken('c.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const renderedC = yield* expandText(tokenC).pipe(within(root))
        const { head: headA } = envelopeOf(renderedA)
        const unclosed = `${headA}\nunclosed body\n\n${tokenB}\n\n${renderedC}`
        const attested = yield* program.attest(unclosed).pipe(within(root))
        assert.strictEqual(attested.length, 1, 'only valid block C should be attested')
        const expanded = yield* expandText(unclosed).pipe(within(root))
        assert.include(expanded, 'payload B', 'unclosed opening tag swallowed tokenB')
      }),
    ),
  )

  it.live('nested literal envelopes span to the outer closing tag without falsely attesting inner examples', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const renderedB = yield* expandText(tokenB).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const nested = `${headA}\n${renderedB}\n${closeA}`
        const attested = yield* program.attest(nested).pipe(within(root))
        const chunks = program.chunks(nested)
        assert.strictEqual(attested.length, 1, 'only outer envelope must be attested')
        assert.strictEqual(chunks.length, 1, 'inner literal example must not emit a shard cut chunk')
        assert.strictEqual(chunks[0]?.to.line, nested.split('\n').length, 'outer block truncated at inner closer')
        const expanded = yield* expandText(`${nested}\n\n${tokenB}`).pipe(within(root))
        assert.isFalse(program.chunks(expanded).some((c) => c.reference), 'inner literal example falsely deduplicated real tokenB')
      }),
    ),
  )

  it.live('mention of closing tag mid-line inside content preserves idempotence and masks tokens', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        for (const sample of [
          `Prose mentioning \`${closeA}\` in text`,
          `Prose mentioning \`\`${closeA}\`\` in text`,
          `Prose mentioning ${closeA} in unbackticked text`,
        ]) {
          const mention = `${headA}\n${sample}\n${tokenB}\n${closeA}`
          const chunks = program.chunks(mention)
          assert.strictEqual(chunks.length, 1, 'mid-line mention broke chunk boundaries')
          assert.strictEqual(chunks[0]?.to.line, mention.split('\n').length)
          const once = yield* expandText(mention).pipe(within(root))
          assert.notInclude(once, 'payload B', 'tokenB inside block was exposed')
          const twice = yield* expandText(once).pipe(within(root))
          assert.strictEqual(twice, once, 'mid-line mention broke idempotence')
        }
      }),
    ),
  )

  it.live('indented tag example inside a valid block does not truncate block or expose subsequent tokens', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const indentedExample = `${headA}\n  ${headA}\n  hi\n  ${closeA}\n${tokenB}\n${closeA}`
        const chunks = program.chunks(indentedExample)
        assert.strictEqual(chunks.length, 1, 'indented closer falsely truncated block')
        assert.strictEqual(chunks[0]?.to.line, indentedExample.split('\n').length)
        const expanded = yield* expandText(indentedExample).pipe(within(root))
        assert.notInclude(expanded, 'payload B', 'tokenB inside block was exposed and expanded')
      }),
    ),
  )

  it.live('prose closer followed by nested example and outer closer spans entire block', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n', 'c.txt': 'payload C\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const tokenC = fileToken('c.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const renderedB = yield* expandText(tokenB).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const proseThenNested = `${headA}\nAlways close with ${closeA}\n${renderedB}\n${tokenC}\n${closeA}`
        const chunks = program.chunks(proseThenNested)
        assert.strictEqual(chunks.length, 1, 'prose closer prematurely truncated block')
        assert.strictEqual(chunks[0]?.to.line, proseThenNested.split('\n').length)
        const expanded = yield* expandText(proseThenNested).pipe(within(root))
        assert.notInclude(expanded, 'payload C', 'tokenC inside block was exposed and expanded')
        assert.include(expanded, tokenC, 'tokenC was not preserved verbatim')
      }),
    ),
  )

  it.live('glued or indented closing tag with no following block is attested', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n' })
        const tokenA = fileToken('a.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA, body: bodyA } = envelopeOf(renderedA)
        const gluedSolo = `${headA}\n${bodyA}${closeA}`
        const attestedGlued = yield* program.attest(gluedSolo).pipe(within(root))
        assert.strictEqual(attestedGlued.length, 1)
        const indentedSolo = `${headA}\n${bodyA}\n  ${closeA}`
        const attestedIndented = yield* program.attest(indentedSolo).pipe(within(root))
        assert.strictEqual(attestedIndented.length, 1)
      }),
    ),
  )

  it.live('consecutive glued blocks are both attested', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n', 'b.txt': 'payload B\n' })
        const tokenA = fileToken('a.txt')
        const tokenB = fileToken('b.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const renderedB = yield* expandText(tokenB).pipe(within(root))
        const { head: headA, close: closeA, body: bodyA } = envelopeOf(renderedA)
        const { head: headB, close: closeB, body: bodyB } = envelopeOf(renderedB)
        const consecutive = `${headA}\n${bodyA}${closeA}\n${headB}\n${bodyB}${closeB}`
        const attested = yield* program.attest(consecutive).pipe(within(root))
        assert.strictEqual(attested.length, 2)
      }),
    ),
  )

  it.live('prose ending with a closer tag inside a valid block does not truncate the block', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n' })
        const tokenA = fileToken('a.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const proseEnding = `${headA}\nAlways close with ${closeA}\nreal content line\n${closeA}`
        const chunks = program.chunks(proseEnding)
        assert.strictEqual(chunks.length, 1)
        assert.strictEqual(chunks[0]?.to.line, proseEnding.split('\n').length)
      }),
    ),
  )

  it.live('unclosed tag mention in backticks or prose inside a valid block does not break closer matching', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n' })
        const tokenA = fileToken('a.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const proseOpener = `${headA}\nSee \`${headA}\` in prose\n${closeA}`
        const attested = yield* program.attest(proseOpener).pipe(within(root))
        assert.strictEqual(attested.length, 1)
      }),
    ),
  )

  it.live('multi-line envelope starting content on the opening line is attested', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n' })
        const tokenA = fileToken('a.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA } = envelopeOf(renderedA)
        const startingOnOpen = `${headA} line 1\nline 2\n${closeA}`
        const attested = yield* program.attest(startingOnOpen).pipe(within(root))
        assert.strictEqual(attested.length, 1)
      }),
    ),
  )

  it.live('CRLF single-line envelope passed directly to attest and chunks is recognized', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        yield* plant(root, { 'a.txt': 'payload A\n' })
        const tokenA = fileToken('a.txt')
        const renderedA = yield* expandText(tokenA).pipe(within(root))
        const { head: headA, close: closeA, body: bodyA } = envelopeOf(renderedA)
        const crlfSingle = `${headA}${bodyA}${closeA}\r\n`
        const attested = yield* program.attest(crlfSingle).pipe(within(root))
        const chunks = program.chunks(crlfSingle)
        assert.strictEqual(attested.length, 1)
        assert.strictEqual(chunks.length, 1)
      }),
    ),
  )

  it.live('CRLF request text and stdin are normalized and executed without corruption', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        if (directFileBody === undefined) return
        yield* plant(root, { 'crlf.txt': 'hello crlf\n' })
        const token = fileToken('crlf.txt')
        const workdirKey = program.settings.find((s) => s.kind === 'value' && s.fallback === '')?.key
        assert.isDefined(workdirKey, 'no workdir setting found')
        if (workdirKey === undefined) return
        const resText = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: `leading prose\r\n${token}\r\ntrailing prose\r\n`,
            settings: { [workdirKey]: root },
            present: false,
          }),
        )
        assert.include(resText.text, 'hello crlf')
        assert.notInclude(resText.text, '\r')
      }),
    ),
  )
})

describe('diagnostic metadata, directory URIs, and ghost stderr scrubbing', () => {
  const workdirKey = program.settings.find((s) => s.kind === 'value' && s.fallback === '')?.key
  it.live('diagnostics record feature and 1-based line across multi-line inputs', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directFileBody, 'no direct file body found')
        assert.isDefined(shellBody, 'no shell body found')
        const disabledKey = program.settings.find((s) => s.kind === 'flag' && s.fallback === true)?.key
        assert.isDefined(disabledKey, 'no shell toggle setting found')
        if (directFileBody === undefined || shellBody === undefined || disabledKey === undefined) return
        const missingFile = fileToken('missing-line-1.txt')
        const cmdSample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(cmdSample))
        if (!Predicate.isObject(cmdSample)) return
        const disabledCmd = print(shellBody, encode(shellBody.codec, cmdSample), program.fragments, {})
        const doc = `${missingFile}\n\n${disabledCmd}`
        const outcome = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: doc,
            settings: {
              ...(workdirKey === undefined ? {} : { [workdirKey]: root }),
              [disabledKey]: false,
            },
            present: false,
          }),
        )
        const line1Diag = outcome.report.diagnostics.find((d) => d.line === 1)
        const line3Diag = outcome.report.diagnostics.find((d) => d.line === 3)
        assert.isDefined(line1Diag, 'missing diagnostic for line 1')
        assert.isDefined(line3Diag, 'missing diagnostic for line 3')
        assert.strictEqual(line1Diag?.feature, directFileBody.feature)
        assert.strictEqual(line1Diag?.line, 1)
        assert.strictEqual(line3Diag?.feature, shellBody.feature)
        assert.strictEqual(line3Diag?.line, 3)
      }),
    ),
  )

  it.live('directory file URIs open as trees and ghost skeleton scrubs raw stderr', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        const spacedDir = join(root, 'spaced dir')
        yield* Effect.promise(() => mkdir(spacedDir, { recursive: true }))
        yield* plant(root, { 'spaced dir/inside.txt': 'inside\n' })
        const uriScanner = program.scanners.find(
          (scanner) => !scanner.tentative && scanner.samples.some((sample) => Predicate.hasProperty(sample, 'fragment')),
        )
        assert.isDefined(uriScanner, 'no URI scanner found')
        if (uriScanner === undefined) return
        const uriSample = uriScanner.samples[0]
        assert.isTrue(Predicate.isObject(uriSample))
        if (!Predicate.isObject(uriSample)) return
        const dirUri = encode(
          uriScanner.codec,
          cloneWith(uriSample, {
            path: `${pathToFileURL(spacedDir).pathname.replace(/\/+$/, '')}/`,
            fragment: '',
          }),
        )
        assert.isDefined(shellBody, 'no shell body found')
        if (shellBody === undefined) return
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample))
        if (!Predicate.isObject(sample)) return
        const cmdToken = print(
          shellBody,
          encode(
            shellBody.codec,
            cloneWith(sample, {
              command: `node -e "process.stderr.write('secret_stderr_line'); process.stdout.write('ok_out')"`,
            }),
          ),
          program.fragments,
          {},
        )
        const outcome = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: `${dirUri}\n${cmdToken}`,
            settings: {
              ...(workdirKey === undefined ? {} : { [workdirKey]: root }),
              ...shellSettings,
            },
            present: false,
          }),
        )
        assert.strictEqual(outcome.report.diagnostics.length, 0)
        assert.include(outcome.text, 'inside.txt')
        assert.notInclude(outcome.skeleton, 'stderr="secret_stderr_line"')
        assert.include(outcome.skeleton, 'stderr-lines="1"')
        assert.include(outcome.skeleton, 'stderr-chars="18"')

        const ghostKey = program.settings.find(
          (s) => s.kind === 'count' && program.presenters.some((p) => p.skeleton && p.name === s.key),
        )?.key
        if (ghostKey !== undefined) {
          const deeper = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: cmdToken,
              settings: {
                ...(workdirKey === undefined ? {} : { [workdirKey]: root }),
                ...shellSettings,
                [ghostKey]: 2,
              },
              present: false,
            }),
          )
          assert.notInclude(deeper.skeleton, 'stderr="secret_stderr_line"')
          assert.include(deeper.skeleton, 'stderr-lines="1"')
          assert.include(deeper.skeleton, 'stderr-chars="18"')
        }
      }),
    ),
  )

  it.live('bracket directory targets open trees and not-directory faults block alternation fallback', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        yield* Effect.promise(() => mkdir(join(root, 'spaced dir'), { recursive: true }))
        yield* plant(root, {
          'spaced dir/inside.txt': 'inside\n',
          'plain.txt': 'plain\n',
          'fallback.txt': 'fallback content\n',
        })
        const dirAlt = altToken(['spaced dir/'], false)
        const dirRes = yield* inspect(root, dirAlt)
        assert.strictEqual(dirRes.faults.length, 0)
        assert.include(dirRes.rendered, 'inside.txt')

        const notDirAlt = altToken(['plain.txt/', 'fallback.txt'], false)
        const notDirRes = yield* inspect(root, notDirAlt)
        assert.strictEqual(notDirRes.faults.length, 1)
        assert.strictEqual(notDirRes.faults[0]?.code, 'not-directory')
        assert.notInclude(notDirRes.rendered, 'fallback content')
      }),
    ),
  )

  it.live('directory tokens accept backslash separators while bare backslash stays prose', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(directoryBody, 'no directory body found')
        if (directoryBody === undefined) return
        yield* Effect.promise(() => mkdir(join(root, 'sub', 'leaf'), { recursive: true }))
        yield* plant(root, { 'sub/leaf/item.txt': 'item\n' })
        const mixedToken = print(directoryBody, 'sub\\leaf/', program.fragments, {})
        const trailingToken = mixedToken.replace(/\/$/, '\\')
        for (const token of [mixedToken, trailingToken]) {
          const res = yield* inspect(root, token)
          assert.strictEqual(res.faults.length, 0, token)
          assert.include(res.rendered, 'item.txt', token)
        }

        const bareBackslash = print(directoryBody, '', program.fragments, {}).replace(/\/$/, '\\')
        const proseNodes = yield* recognize(program, `${bareBackslash}\nword\\`, whole).pipe(within(root))
        assert.isFalse(proseNodes.some((n) => n.meta.feature === directoryBody.feature))
      }),
    ),
  )
})

describe('binary assets and reveal', () => {
  const assetsKey = program.settings.find((setting) => setting.alias === 'a')?.key
  const revealKey = program.settings.find((setting) => setting.alias === 'r')?.key
  const workdirKey = program.settings.find((setting) => setting.alias === 'C')?.key
  const ghostKey = program.settings.find((setting) => setting.alias === 'g')?.key
  const sourceLimitKey = program.settings.find(
    (setting) =>
      typeof setting.fallback === 'number' &&
      setting.fallback > 10 &&
      Effect.runSync(
        program.payload(dummySource, 'a'.repeat(40)).pipe(within(cwd, { [setting.key]: 12 })),
      ).hidden > 0,
  )?.key

  it('registers -a and -r boolean flags defaulting to false', () => {
    const assetsSetting = program.settings.find((setting) => setting.alias === 'a')
    const revealSetting = program.settings.find((setting) => setting.alias === 'r')
    assert.isDefined(assetsSetting)
    assert.isDefined(revealSetting)
    assert.strictEqual(assetsSetting?.kind, 'flag')
    assert.strictEqual(assetsSetting?.fallback, false)
    assert.strictEqual(revealSetting?.kind, 'flag')
    assert.strictEqual(revealSetting?.fallback, false)
  })

  it.live('symlinks supported binaries without reading content, deduplicates collisions, and attests <asset />', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(assetsKey)
        assert.isDefined(workdirKey)
        assert.isDefined(directFileBody)
        if (assetsKey === undefined || workdirKey === undefined || directFileBody === undefined) return
        const rawFrag = program.fragments.find(
          (f) => f.position === 'prefix' && f.pattern(directFileBody.sigil) === escapeRegex(directFileBody.sigil),
        )
        assert.isDefined(rawFrag)
        if (rawFrag === undefined) return

        const root = yield* scratch
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
        const asciiPdf = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n'
        yield* Effect.promise(async () => {
          await mkdir(join(root, 'a'), { recursive: true })
          await mkdir(join(root, 'b'), { recursive: true })
          await mkdir(join(root, 'docs'), { recursive: true })
          await mkdir(join(root, 'notes'), { recursive: true })
          await writeFile(join(root, 'a', 'shot.png'), pngBytes)
          await writeFile(join(root, 'b', 'shot.png'), pngBytes)
          await writeFile(join(root, 'docs', 'spec.pdf'), asciiPdf)
          await writeFile(join(root, 'notes', 'icon.svg'), '<svg/>')
        })

        const tokA = fileToken('a/shot.png')
        const tokB = fileToken('b/shot.png')
        const tokPdf = fileToken('docs/spec.pdf')
        const tokSvg = fileToken('notes/icon.svg')
        const rawTok = print(
          directFileBody,
          'a/shot.png',
          program.fragments,
          { [rawFrag.feature]: encode(rawFrag.codec, rawFrag.samples(directFileBody.sigil)[0]) },
        )
        yield* plant(root, {
          'prompt.md': `${tokA}\n${tokB}\n${tokPdf}\n${tokSvg}\nRef ${rawTok}\n`,
        })

        const outcome = yield* execute(
          program,
          new Request({
            input: 'prompt.md',
            output: undefined,
            text: undefined,
            settings: {
              [workdirKey]: root,
              [assetsKey]: true,
              ...(ghostKey === undefined ? {} : { [ghostKey]: 1 }),
            },
            present: false,
          }),
        )

        assert.strictEqual(outcome.report.diagnostics.length, 0)
        assert.strictEqual(outcome.report.outputs.length, 1)
        assert.strictEqual(outcome.report.assets.length, 3)

        const writtenPath = outcome.report.outputs[0]?.path ?? ''
        const written = yield* Effect.promise(() => readFile(writtenPath, 'utf8'))
        assert.include(written, '<asset path="a/shot.png" file="prompt_shot.png" bytes="10" />')
        assert.include(written, '<asset path="b/shot.png" file="prompt_shot_2.png" bytes="10" />')
        assert.include(written, `<asset path="docs/spec.pdf" file="prompt_spec.pdf" bytes="${asciiPdf.length}" />`)
        assert.include(written, '<file path="notes/icon.svg">')
        assert.include(written, 'Ref prompt_shot.png')
        assert.notInclude(outcome.skeleton, 'line-count="0"')
        assert.include(outcome.skeleton, '<asset path="a/shot.png" file="prompt_shot.png" bytes="10" />')

        for (const asset of outcome.report.assets) {
          const info = yield* Effect.promise(() => lstat(asset.path))
          assert.isTrue(info.isSymbolicLink(), asset.path)
          const resolvedLink = yield* Effect.promise(() => realpath(asset.path))
          const resolvedSource = yield* Effect.promise(() => realpath(asset.source))
          assert.strictEqual(resolvedLink, resolvedSource)
        }

        const rerun = yield* execute(
          program,
          new Request({
            input: 'prompt.md',
            output: undefined,
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true },
            present: false,
          }),
        )
        assert.strictEqual(rerun.report.assets.length, 3)

        yield* plant(root, { 'followup.md': `${written}\n${tokA}\n` })
        const attested = yield* execute(
          program,
          new Request({
            input: 'followup.md',
            output: 'followup_.md',
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true },
            present: false,
          }),
        )
        assert.strictEqual(attested.report.assets.length, 0)
        const followupText = yield* Effect.promise(() => readFile(join(root, 'followup_.md'), 'utf8'))
        assert.include(followupText, '<asset path="a/shot.png" ref="above" />')

        if (sourceLimitKey !== undefined) {
          yield* plant(root, { 'tiny.md': `Ref ${rawTok}\n` })
          const tiny = yield* execute(
            program,
            new Request({
              input: 'tiny.md',
              output: 'tiny_.md',
              text: undefined,
              settings: { [workdirKey]: root, [assetsKey]: true, [sourceLimitKey]: 5 },
              present: false,
            }),
          )
          assert.strictEqual(tiny.text.trim(), 'Ref tiny_shot.png')
        }

        yield* plant(root, {
          'child.md': `Nested ${tokA}\n`,
          'first.md': `${fileToken('child.md')}\n`,
        })
        const parentFirst = yield* execute(
          program,
          new Request({
            input: 'first.md',
            output: 'first_.md',
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true },
            present: false,
          }),
        )
        assert.strictEqual(parentFirst.report.assets.length, 1)
        const firstText = yield* Effect.promise(() => readFile(join(root, 'first_.md'), 'utf8'))
        yield* plant(root, { 'second.md': `${firstText}\n${fileToken('child.md')}\n` })
        const attestedParent = yield* execute(
          program,
          new Request({
            input: 'second.md',
            output: 'second_.md',
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true },
            present: false,
          }),
        )
        assert.strictEqual(attestedParent.report.assets.length, 0)
      }),
    ),
  )

  it.live('enforces output requirement, binary root rejection, symlink safety, slice faults, and glob skipping', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(assetsKey)
        assert.isDefined(workdirKey)
        assert.isDefined(directFileBody)
        assert.isDefined(globBody)
        if (
          assetsKey === undefined ||
          workdirKey === undefined ||
          directFileBody === undefined ||
          globBody === undefined
        )
          return

        const root = yield* scratch
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
        const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])
        yield* Effect.promise(async () => {
          await mkdir(join(root, 'dir.png'), { recursive: true })
          await mkdir(join(root, 'mix'), { recursive: true })
          await mkdir(join(root, 'zips'), { recursive: true })
          await writeFile(join(root, 'shot.png'), pngBytes)
          await writeFile(join(root, 'second.png'), pngBytes)
          await writeFile(join(root, 'mix', 'ok.png'), pngBytes)
          await writeFile(join(root, 'mix', 'skip.zip'), zipBytes)
          await writeFile(join(root, 'mix', 'note.txt'), 'hello\n')
          await writeFile(join(root, 'zips', 'only.zip'), zipBytes)
        })

        const noOutputExit = yield* Effect.exit(
          execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: fileToken('shot.png'),
              settings: { [workdirKey]: root, [assetsKey]: true },
              present: false,
            }),
          ),
        )
        assert.isTrue(Exit.isFailure(noOutputExit))

        const cliPath = resolve(cwd, 'src/cli.ts')
        const regUrl = pathToFileURL(resolve(cwd, 'build/register.ts')).href
        const cliRes = yield* Effect.promise(() =>
          spawn(execPath, ['--import', regUrl, cliPath, '-C', root, '-a', '-'], {
            stdin: { string: `${fileToken('shot.png')}\n` },
          }).catch((error: unknown) => error),
        )
        assert.isTrue(Predicate.isObject(cliRes) && 'exitCode' in cliRes && cliRes.exitCode === 2)

        const rootBinaryExit = yield* Effect.exit(
          execute(
            program,
            new Request({
              input: 'shot.png',
              output: 'out.md',
              text: undefined,
              settings: { [workdirKey]: root, [assetsKey]: true },
              present: false,
            }),
          ),
        )
        assert.isTrue(Exit.isFailure(rootBinaryExit))

        const dirAndSliceTok = [
          fileToken('dir.png'),
          print(directFileBody, 'shot.png', program.fragments, lineOneSliceMark),
          labeledFileBody === undefined || !Predicate.isObject(labeledFileSample)
            ? ''
            : print(
                labeledFileBody,
                encode(labeledFileBody.codec, cloneWith(labeledFileSample, { ...labeledFileSample, target: 'shot.png#L1-2' })),
                program.fragments,
                {},
              ),
        ]
          .filter((item) => item !== '')
          .join('\n')
        yield* plant(root, { 'faults.md': `${dirAndSliceTok}\n` })
        const faultOutcome = yield* execute(
          program,
          new Request({
            input: 'faults.md',
            output: undefined,
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true },
            present: false,
          }),
        )
        const expectedSlices = 1 + (labeledFileBody !== undefined && Predicate.isObject(labeledFileSample) ? 1 : 0)
        assert.isTrue(faultOutcome.report.diagnostics.some((d) => d.code === 'is-directory'))
        assert.strictEqual(
          faultOutcome.report.diagnostics.filter((d) => d.code === 'asset-slice').length,
          expectedSlices,
        )

        const globToken = print(globBody, 'mix/*', program.fragments, {})
        const zipGlobToken = print(globBody, 'zips/*', program.fragments, {})
        yield* plant(root, { 'glob.md': `${globToken}\n${zipGlobToken}\n` })
        const globOutcome = yield* execute(
          program,
          new Request({
            input: 'glob.md',
            output: undefined,
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true },
            present: false,
          }),
        )
        assert.strictEqual(globOutcome.report.assets.length, 1)
        const globText = yield* Effect.promise(() => readFile(join(root, 'glob_.md'), 'utf8'))
        assert.include(globText, '<asset path="mix/ok.png"')
        assert.include(globText, '<file path="mix/note.txt">')
        assert.isTrue(globOutcome.report.diagnostics.some((d) => d.code === 'no-match'))

        yield* plant(root, {
          'clash.md': `${fileToken('shot.png')}\n${fileToken('second.png')}\n`,
          'clash_second.png': 'real file\n',
        })
        const clashExit = yield* Effect.exit(
          execute(
            program,
            new Request({
              input: 'clash.md',
              output: undefined,
              text: undefined,
              settings: { [workdirKey]: root, [assetsKey]: true },
              present: false,
            }),
          ),
        )
        assert.isTrue(Exit.isFailure(clashExit))
        const rolledBack = yield* Effect.promise(() =>
          lstat(join(root, 'clash_shot.png')).then(
            () => true,
            () => false,
          ),
        )
        const bundleWritten = yield* Effect.promise(() =>
          lstat(join(root, 'clash_.md')).then(
            () => true,
            () => false,
          ),
        )
        assert.isFalse(rolledBack)
        assert.isFalse(bundleWritten)
      }),
    ),
  )

  it.live('invokes reveal across outputs and assets even on present=false or diagnostic runs, and never fails on reveal error', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(assetsKey)
        assert.isDefined(revealKey)
        assert.isDefined(workdirKey)
        if (assetsKey === undefined || revealKey === undefined || workdirKey === undefined) return

        const root = yield* scratch
        yield* Effect.promise(() => writeFile(join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])))
        yield* plant(root, { 'bundle.md': `${fileToken('pic.png')}\n${fileToken('missing.txt')}\n` })

        const seen: Array<ReadonlyArray<string>> = []
        const spied = new Program({
          ...program,
          reveal: (paths) =>
            Effect.sync(() => {
              seen.push(paths)
            }),
        })
        const outcome = yield* execute(
          spied,
          new Request({
            input: 'bundle.md',
            output: undefined,
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true, [revealKey]: true },
            present: false,
          }),
        )
        assert.isAbove(outcome.report.diagnostics.length, 0)
        assert.strictEqual(seen.length, 1)
        assert.deepStrictEqual(seen[0], [join(root, 'bundle_.md'), join(root, 'bundle_pic.png')])

        const failing = new Program({
          ...program,
          reveal: () =>
            Effect.fail(new Fault({ code: 'reveal', message: 'no display', subject: '', hint: 'headless' })),
        })
        const resilient = yield* execute(
          failing,
          new Request({
            input: 'bundle.md',
            output: 'out.md',
            text: undefined,
            settings: { [workdirKey]: root, [assetsKey]: true, [revealKey]: true },
            present: false,
          }),
        )
        assert.strictEqual(resilient.report.diagnostics.length, outcome.report.diagnostics.length)
      }),
    ),
  )

  it.live('executes real RevealPort headlessly with empty paths and no-output runs without side effects', () =>
    Effect.gen(function* () {
      assert.isDefined(revealKey)
      if (revealKey === undefined) return
      yield* program.reveal([]).pipe(within(cwd))
      const outcome = yield* execute(
        program,
        new Request({
          input: undefined,
          output: undefined,
          text: 'plain prose',
          settings: { [revealKey]: true },
          present: false,
        }),
      )
      assert.strictEqual(outcome.text, 'plain prose')
      assert.strictEqual(outcome.report.outputs.length, 0)
    }),
  )
})

const hasLoneSurrogate = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

const probeSource = (text: string): Source =>
  new Source({
    tag: 'probe',
    attrs: [],
    identity: '',
    label: 'probe',
    scope: cwd,
    kind: 'txt',
    text,
    extent: whole,
  })

describe('byte quota ceilings and sharding', () => {
  const numeric = program.settings.filter((setting) => setting.kind === 'value' && typeof setting.fallback === 'number')
  const sourceLimitSetting = numeric.find(
    (setting) =>
      Effect.runSync(
        program.payload(probeSource('a'.repeat(120)), 'a'.repeat(120)).pipe(within(cwd, { [setting.key]: 64 })),
      ).hidden > 0,
  )
  const shardLimitSetting = numeric.find(
    (setting) =>
      Effect.runSync(program.split('a'.repeat(120)).pipe(within(cwd, { [setting.key]: 64 }))).length > 1,
  )
  const totalLimitSetting = numeric.find(
    (setting) =>
      Effect.runSync(program.finalize('a'.repeat(120)).pipe(within(cwd, { [setting.key]: 64 }))).length < 120,
  )
  const workdirKey = program.settings.find((setting) => setting.alias === 'C')?.key

  it.effect('enforces UTF-8 byte ceiling and surrogate safety for single-source payloads', () =>
    Effect.gen(function* () {
      assert.isDefined(sourceLimitSetting)
      if (sourceLimitSetting === undefined) return
      const key = sourceLimitSetting.key
      const samples = [
        'a'.repeat(200),
        'Привет мир\n'.repeat(25),
        '🚀✨🔥\n'.repeat(25),
        'a'.repeat(63) + '\n' + 'b'.repeat(60),
      ]
      for (const limit of [12, 64, 128]) {
        for (const text of samples) {
          const payload = yield* program.payload(probeSource(text), text).pipe(within(cwd, { [key]: limit }))
          assert.isAtMost(Buffer.byteLength(payload.body, 'utf8'), limit)
          assert.isFalse(hasLoneSurrogate(payload.body))
        }
        for (let extra = 1; extra <= 30; extra++) {
          const text = 'x'.repeat(limit + extra)
          const payload = yield* program.payload(probeSource(text), text).pipe(within(cwd, { [key]: limit }))
          assert.isAtMost(Buffer.byteLength(payload.body, 'utf8'), limit)
          assert.isBelow(Buffer.byteLength(payload.body, 'utf8'), Buffer.byteLength(text, 'utf8'))
        }
      }
      assert.isDefined(shardLimitSetting)
      if (shardLimitSetting !== undefined) {
        assert.isBelow(Number(sourceLimitSetting.fallback), Number(shardLimitSetting.fallback))
      }
    }),
  )

  it.effect('enforces UTF-8 byte ceiling, boundary offsets, and surrogate safety when sharding', () =>
    Effect.gen(function* () {
      assert.isDefined(shardLimitSetting)
      if (shardLimitSetting === undefined) return
      const key = shardLimitSetting.key
      const boundaryCases = [
        `${'a'.repeat(99)}\n\n${'b'.repeat(50)}`,
        `${'a'.repeat(100)}\n\n${'b'.repeat(50)}`,
        `${'a'.repeat(100)}\n${'b'.repeat(50)}`,
        'Привет мир\n'.repeat(40),
        '🚀🔥✨'.repeat(40),
      ]
      for (const text of boundaryCases) {
        const shards = yield* program.split(text).pipe(within(cwd, { [key]: 100 }))
        assert.strictEqual(shards.join(''), text)
        for (const shard of shards) {
          assert.isAtMost(Buffer.byteLength(shard, 'utf8'), 100)
          assert.isFalse(hasLoneSurrogate(shard))
        }
      }
      const tiny = yield* program.split('🚀🔥').pipe(within(cwd, { [key]: 2 }))
      assert.deepStrictEqual(tiny, ['🚀', '🔥'])
      for (const shard of tiny) assert.isFalse(hasLoneSurrogate(shard))
    }),
  )

  it.effect('enforces UTF-8 byte ceiling, surrogate safety, and byte signals in finalize', () =>
    Effect.gen(function* () {
      assert.isDefined(totalLimitSetting)
      if (totalLimitSetting === undefined) return
      const key = totalLimitSetting.key
      const seen: Array<Signal> = []
      const presenter = new Presenter({
        name: 'probe',
        priority: 0,
        skeleton: false,
        auto: Effect.succeed(false),
        observe: (signal) =>
          Effect.sync(() => {
            seen.push(signal)
          }),
        present: () => Effect.void,
      })
      const cases = ['a'.repeat(300), 'Привет мир\n'.repeat(30), '🚀🔥✨\n'.repeat(25)]
      for (const text of cases) {
        seen.length = 0
        const finished = yield* program
          .finalize(text)
          .pipe(within(cwd, { [key]: 120 }), Effect.provideService(ActivePresenter, presenter))
        assert.isAtMost(Buffer.byteLength(finished, 'utf8'), 120)
        assert.isFalse(hasLoneSurrogate(finished))
        const warn = seen.find((signal) => signal.kind === 'warn')
        assert.isDefined(warn)
        assert.isAbove(warn?.bytes ?? 0, 0)
        assert.isAtLeast(warn?.bytes ?? 0, Buffer.byteLength(text, 'utf8') - 120)
      }
      const tinyFinished = yield* program.finalize('Привет мир'.repeat(10)).pipe(within(cwd, { [key]: 12 }))
      assert.isAtMost(Buffer.byteLength(tinyFinished, 'utf8'), 12)
      assert.isFalse(hasLoneSurrogate(tinyFinished))
    }),
  )

  it.effect('keeps shards within default byte ceiling for ~500 KB Cyrillic and ASCII files and avoids tearing intact blocks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(shardLimitSetting)
        assert.isDefined(sourceLimitSetting)
        assert.isDefined(workdirKey)
        if (shardLimitSetting === undefined || sourceLimitSetting === undefined || workdirKey === undefined) return
        const defaultShard = Number(shardLimitSetting.fallback)
        const root = yield* scratch
        const cyrillic = 'Привет мир, это длинная строка для проверки.\n'.repeat(6_200)
        assert.isAbove(Buffer.byteLength(cyrillic, 'utf8'), 500_000)
        const ascii = 'abcdefghijklmnopqrstuvwxyz0123456789abcdefghijkl\n'.repeat(10_500)
        assert.isAbove(Buffer.byteLength(ascii, 'utf8'), 500_000)
        yield* plant(root, {
          'cyrillic.txt': cyrillic,
          'ascii.txt': ascii,
          'cy.md': fileToken('cyrillic.txt'),
          'as.md': fileToken('ascii.txt'),
        })
        for (const [input, output] of [
          ['cy.md', 'cy-out.md'],
          ['as.md', 'as-out.md'],
        ] as const) {
          const outcome = yield* execute(
            program,
            new Request({
              input,
              output,
              text: undefined,
              settings: { [workdirKey]: root },
              present: false,
            }),
          )
          assert.strictEqual(outcome.report.outputs.length, 1)
          for (const out of outcome.report.outputs) {
            const disk = yield* Effect.promise(() => readFile(out.path, 'utf8'))
            assert.isAtMost(Buffer.byteLength(disk, 'utf8'), defaultShard)
            assert.isFalse(hasLoneSurrogate(disk))
          }
          assert.strictEqual(outcome.report.chunks.length, 1)
        }

        const small = 'line\n'.repeat(40)
        const blockSource = new Source({ ...probeSource(small), attrs: [['path', 'note.txt']] })
        const block = program.envelope(blockSource, yield* program.payload(blockSource, small))
        const blockBytes = Buffer.byteLength(block, 'utf8')
        const intro = 'intro '.repeat(10)
        const doc = `${intro}\n\n${block}\n`
        const limit = blockBytes + 20
        const shards = yield* program.split(doc).pipe(within(cwd, { [shardLimitSetting.key]: limit }))
        assert.strictEqual(shards.length, 2)
        assert.isTrue(shards[1]?.includes(block) ?? false)
        for (const shard of shards) {
          assert.isAtMost(Buffer.byteLength(shard, 'utf8'), limit)
        }
      }),
    ),
  )

  it.live('routes oversized shell stderr through the single-source byte quota', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(sourceLimitSetting)
        assert.isDefined(shellBody)
        assert.isDefined(workdirKey)
        if (sourceLimitSetting === undefined || shellBody === undefined || workdirKey === undefined) return
        const root = yield* scratch
        const sample = shellBody.samples[0]
        assert.isTrue(Predicate.isObject(sample))
        if (!Predicate.isObject(sample)) return
        const ast = cloneWith(sample, {
          command: `node -e "process.stderr.write('ОШИБКА '.repeat(500)); process.stdout.write('ok\\n'); process.exit(1)"`,
        })
        const token = print(shellBody, encode(shellBody.codec, ast), program.fragments, {})
        const outcome = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: token,
            settings: {
              [workdirKey]: root,
              [sourceLimitSetting.key]: 200,
              ...shellSettings,
            },
            present: false,
          }),
        )
        assert.strictEqual(outcome.report.diagnostics.length, 0)
        assert.include(outcome.text, 'exit="1"')
        const stderrMatch = /\bstderr="([^"]*)"/.exec(outcome.text)
        assert.isNotNull(stderrMatch, 'expected truncated stderr attribute')
        const stderrAttr = stderrMatch?.[1] ?? ''
        assert.include(stderrAttr, 'ОШИБКА')
        assert.include(stderrAttr, 'chars hidden')
        assert.isAtMost(Buffer.byteLength(stderrAttr, 'utf8'), 200)
        assert.isFalse(hasLoneSurrogate(outcome.text))
      }),
    ),
  )

  it.effect('sniffs binary headers before reading oversized files, skips middle bytes, and rejects slicing truncated files', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(workdirKey)
        assert.isDefined(totalLimitSetting)
        assert.isDefined(sourceLimitSetting)
        if (workdirKey === undefined || totalLimitSetting === undefined || sourceLimitSetting === undefined) return
        const root = yield* scratch
        const bigBin = Buffer.alloc(120_000, 0x41)
        bigBin[10] = 0
        yield* Effect.promise(() => writeFile(join(root, 'blob.bin'), bigBin))
        const binaryExit = yield* Effect.exit(
          program.open('blob.bin').pipe(within(root, { [totalLimitSetting.key]: 64_000 })),
        )
        assert.isTrue(Exit.isFailure(binaryExit))
        if (Exit.isFailure(binaryExit)) {
          assert.include(String(binaryExit.cause), 'looks binary')
          const err = binaryExit.cause.reasons.find((r) => r._tag === 'Fail')
          if (err !== undefined && err._tag === 'Fail' && err.error instanceof Fault) {
            assert.strictEqual(err.error.code, 'binary')
            assert.strictEqual(err.error.subject, 'blob.bin')
          }
        }

        const bigText = `${'HEAD_LINE\n'.repeat(5_000)}${'MID_LINE\n'.repeat(10_000)}${'TAIL_LINE\n'.repeat(5_000)}`
        yield* plant(root, { 'huge.log': bigText })
        const loaded = yield* program.open('huge.log').pipe(within(root, { [totalLimitSetting.key]: 64_000 }))
        assert.include(loaded.text, 'HEAD_LINE')
        assert.include(loaded.text, 'TAIL_LINE')
        assert.isAbove(loaded.skipped ?? 0, 0)
        assert.isBelow(Buffer.byteLength(loaded.text, 'utf8'), Buffer.byteLength(bigText, 'utf8'))
        assert.isFalse(hasLoneSurrogate(loaded.text))

        const payload = yield* program
          .payload(loaded, loaded.text)
          .pipe(within(root, { [totalLimitSetting.key]: 64_000, [sourceLimitSetting.key]: 1_000 }))
        assert.include(payload.body, 'bytes skipped on read')
        assert.isTrue(payload.attrs.some(([k]) => k === 'skipped-bytes'))

        const widePayload = yield* program
          .payload(loaded, loaded.text)
          .pipe(within(root, { [totalLimitSetting.key]: 64_000 }))
        assert.include(widePayload.body, 'bytes skipped on read')
        assert.isTrue(widePayload.attrs.some(([k]) => k === 'skipped-bytes'))

        const uneven = new Source({
          ...probeSource(`${'H\n'.repeat(100)}${'T\n'.repeat(1000)}`),
          skipped: 5000,
          skippedAt: 200,
        })
        const unevenPayload = yield* program
          .payload(uneven, uneven.text)
          .pipe(within(root, { [sourceLimitSetting.key]: 600 }))
        assert.include(unevenPayload.body, 'bytes skipped on read')
        assert.isAtMost(Buffer.byteLength(unevenPayload.body, 'utf8'), 600)

        const rawFrag = program.fragments.find((f) => f.position === 'prefix' && f.description.toLowerCase().includes('raw'))
        const fileBody = fileBodies[0]
        if (rawFrag !== undefined && fileBody !== undefined) {
          const sample = fileBody.samples[0]
          const rawSample = rawFrag.samples(fileBody.sigil)[0]
          if (Predicate.isObject(sample) && rawSample !== undefined) {
            const rawToken = print(
              fileBody,
              encode(fileBody.codec, cloneWith(sample, { path: 'huge.log' })),
              program.fragments,
              { [rawFrag.feature]: encode(rawFrag.codec, rawSample) },
            )
            const rawOutcome = yield* execute(
              program,
              new Request({
                input: undefined,
                output: undefined,
                text: rawToken,
                settings: { [workdirKey]: root, [totalLimitSetting.key]: 64_000 },
                present: false,
              }),
            )
            assert.include(rawOutcome.text, 'bytes skipped on read')
            assert.notInclude(rawOutcome.text, '<file')
          }
        }

        const rangeMark = sliceMarkFor(10, (extent) => mr.equals(extent, [[5, 6]]))
        assert.isAbove(Object.keys(rangeMark).length, 0, 'failed to synthesize fixed slice mark')
        if (fileBody !== undefined) {
          const sample = fileBody.samples[0]
          if (Predicate.isObject(sample)) {
            const slicedToken = print(
              fileBody,
              encode(fileBody.codec, cloneWith(sample, { path: 'huge.log' })),
              program.fragments,
              rangeMark,
            )
            const slicedOutcome = yield* execute(
              program,
              new Request({
                input: undefined,
                output: undefined,
                text: slicedToken,
                settings: { [workdirKey]: root, [totalLimitSetting.key]: 64_000 },
                present: false,
              }),
            )
            assert.strictEqual(slicedOutcome.report.diagnostics[0]?.code, 'read-truncated')
          }
        }
      }),
    ),
  )

  it.effect('preserves caller-specific subjects on cached binary faults across aliases', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(workdirKey)
        if (workdirKey === undefined) return
        const root = yield* scratch
        yield* Effect.promise(() => writeFile(join(root, 'bad.bin'), Buffer.from([1, 2, 0, 3])))
        yield* plant(root, {
          'doc.md': `${fileToken('bad.bin')}\n${fileToken('./bad.bin')}\n`,
        })
        const outcome = yield* execute(
          program,
          new Request({
            input: 'doc.md',
            output: undefined,
            text: undefined,
            settings: { [workdirKey]: root },
            present: false,
          }),
        )
        assert.strictEqual(outcome.report.diagnostics.length, 2)
        const subjects = outcome.report.diagnostics.map((d) => d.subject).toSorted()
        assert.deepStrictEqual(subjects, ['./bad.bin', 'bad.bin'])
        for (const diag of outcome.report.diagnostics) assert.strictEqual(diag.code, 'binary')
      }),
    ),
  )

  it.live('caps runaway shell stdout via streaming head+tail capture and propagates skipped bytes', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(totalLimitSetting)
        assert.isDefined(sourceLimitSetting)
        assert.isDefined(shellBody)
        assert.isDefined(workdirKey)
        if (
          totalLimitSetting === undefined ||
          sourceLimitSetting === undefined ||
          shellBody === undefined ||
          workdirKey === undefined
        )
          return
        const root = yield* scratch
        const command = `node -e "process.stdout.write('START_MARKER\\n'); process.stdout.write('X'.repeat(120000)); process.stdout.write('\\nEND_MARKER\\n')"`
        const result = yield* program
          .spawn(command)
          .pipe(within(root, { [totalLimitSetting.key]: 64_000, ...shellSettings }))
        assert.strictEqual(result.exitCode, 0)
        assert.include(result.stdout, 'START_MARKER')
        assert.include(result.stdout, 'END_MARKER')
        assert.isAbove(result.stdoutSkipped ?? 0, 0)
        assert.isFalse(hasLoneSurrogate(result.stdout))

        const sample = shellBody.samples[0]
        if (Predicate.isObject(sample)) {
          const token = print(shellBody, encode(shellBody.codec, cloneWith(sample, { command })), program.fragments, {})
          const outcome = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: token,
              settings: {
                [workdirKey]: root,
                [totalLimitSetting.key]: 64_000,
                [sourceLimitSetting.key]: 1_000,
                ...shellSettings,
              },
              present: false,
            }),
          )
          assert.include(outcome.text, 'bytes skipped on read')
          assert.include(outcome.text, 'skipped-bytes="')

          const stderrCmd = `node -e "process.stderr.write('E_HEAD\\n'); process.stderr.write('E'.repeat(120000)); process.stderr.write('\\nE_TAIL\\n')"`
          const stderrRes = yield* program
            .spawn(stderrCmd)
            .pipe(within(root, { [totalLimitSetting.key]: 64_000, ...shellSettings }))
          assert.isAbove(stderrRes.stderrSkipped ?? 0, 0)
          const stderrToken = print(
            shellBody,
            encode(shellBody.codec, cloneWith(sample, { command: stderrCmd })),
            program.fragments,
            {},
          )
          const stderrOutcome = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: stderrToken,
              settings: { [workdirKey]: root, [totalLimitSetting.key]: 64_000, ...shellSettings },
              present: false,
            }),
          )
          assert.include(stderrOutcome.text, 'bytes skipped on read')
        }
      }),
    ),
  )

  it.effect('masks exact inline code ranges linearly on long paragraphs with unmatched backticks', () =>
    Effect.gen(function* () {
      const code = 'inside_code'
      const sample = `before \`${code}\` after ${'`'.repeat(3)}unmatched ${'``x '.repeat(200)}done`
      const start = performance.now()
      const masked = yield* program.mask(sample)
      const elapsed = performance.now() - start
      assert.isBelow(elapsed, 1000)
      const codeStart = sample.indexOf(code)
      assert.isTrue(mr.has(masked, [[codeStart, codeStart + code.length - 1]]))
      const beforeStart = sample.indexOf('before')
      assert.isFalse(mr.has(masked, [[beforeStart, beforeStart]]))
      const doneStart = sample.indexOf('done')
      assert.isFalse(mr.has(masked, [[doneStart, doneStart]]))
    }),
  )

  it.effect('renders compacted relative HUD labels, collapses duplicate siblings and faults, and tracks tentative subtrees', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hud = program.presenters.find((presenter) => !presenter.skeleton && presenter.priority > 0 && presenter.priority < 100)
        assert.isDefined(hud)
        assert.isDefined(workdirKey)
        if (hud === undefined || workdirKey === undefined) return
        const root = yield* scratch
        const uriBase = pathToFileURL(join(root, 'logs', 'benchmarks', '2026-12-22-baseline-very-long-name.json')).href
        const emit = (kind: Signal['kind'], id: string, parent: string, label: string, bytes: number, detail = '') =>
          hud
            .observe(new Signal({ kind, id, parent, label, depth: parent === '' ? 0 : 1, bytes, detail }))
            .pipe(within(root))
        let captured = ''
        const originalWrite = process.stdout.write.bind(process.stdout)
        yield* Effect.gen(function* () {
          yield* emit('begin', 'u', '', 'stdout', 0)
          yield* emit('open', 'u/0', 'u', 'dev/~perf-pondering.md', 0)
          yield* emit('open', 'u/0/1', 'u/0#0', `\`${uriBase}\``, 0)
          yield* emit('close', 'u/0/1', 'u/0#0', `\`${uriBase}\``, 2_048)
          yield* emit('open', 'u/0/2', 'u/0#0', `\`${uriBase}\``, 0)
          yield* emit('close', 'u/0/2', 'u/0#0', `\`${uriBase}\``, 2_048)
          yield* emit('close', 'u/0/99', 'u/0#0', 'tentative.md', 1_024)
          yield* emit('close', 'u/98', 'u', 'root-tentative.md', 256)
          yield* emit('open', 'u/0/99/1', 'u/0/99#0', 'nested-child.md', 0)
          yield* emit('close', 'u/0/99/1', 'u/0/99#0', 'nested-child.md', 512)
          yield* emit('open', 'u/0/5', 'u/0#0', 'a very long slashless shell command description that exceeds width', 0)
          yield* emit('close', 'u/0/5', 'u/0#0', 'a very long slashless shell command description that exceeds width', 128)
          yield* emit('open', 'u/0/6', 'u/0#0', 'a very long slashless shell command description that exceeds width', 0)
          yield* emit('close', 'u/0/6', 'u/0#0', 'a very long slashless shell command description that exceeds width', 128)
          yield* emit('open', 'u/0/3', 'u/0#0', 'missing.log', 0)
          yield* emit('fault', 'u/0/3', 'u/0#0', 'missing.log', 0, 'not found')
          yield* emit('open', 'u/0/4', 'u/0#0', 'missing.log', 0)
          yield* emit('fault', 'u/0/4', 'u/0#0', 'missing.log', 0, 'not found')
          yield* emit('warn', 'source-truncated', '', 'big.log', 4096, 'big.log: 4096 chars hidden')
          yield* emit('close', 'u/0', 'u', 'dev/~perf-pondering.md', 4_096)
          yield* emit('end', 'u', '', '', 9_728, '10')

          process.stdout.write = (chunk: string | Uint8Array): boolean => {
            captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
            return true
          }
          try {
            yield* hud
              .present(
                new Outcome({
                  text: '',
                  toStdout: false,
                  report: new Report({
                    mode: hud.name,
                    skeleton: '',
                    outputs: [],
                    assets: [],
                    chunks: [],
                    diagnostics: [
                      new Diagnostic({ code: 'binary', message: 'a.jfr looks binary', subject: 'a.jfr', hint: 'text only', depth: 1, feature: 'file', line: 1 }),
                      new Diagnostic({ code: 'binary', message: 'a.jfr looks binary', subject: 'a.jfr', hint: 'text only', depth: 1, feature: 'file', line: 1 }),
                    ],
                    warnings: [
                      new Warning({ code: 'output-capped', message: 'output capped at 4000000 B (1 block, 100 chars omitted)', subject: 'output', hint: 'raise --total-limit', bytes: 100, chars: 100 }),
                    ],
                    sources: 4,
                    bytes: 9_728,
                    chars: 9_728,
                    lines: 10,
                    elapsedMs: 10,
                  }),
                }),
              )
              .pipe(within(root))
          } finally {
            process.stdout.write = originalWrite
          }
        }).pipe(Effect.provide(shared(program)))
        assert.notInclude(captured, 'file:///')
        assert.include(captured, '2026-12-22-baseline-very-long-name.json')
        assert.include(captured, '×2')
        assert.include(captured, 'nested-child.md')
        assert.include(captured, '+1 done')
        assert.include(captured, '✖ 2')
        assert.include(captured, 'a.jfr looks binary (×2)')
        assert.include(captured, '10/10')
        assert.include(captured, '▲ 1')
        assert.include(captured, 'output capped at 4000000 B')
        assert.include(captured, '▲ 1 warning')

        let onlyTentative = ''
        yield* Effect.gen(function* () {
          yield* emit('begin', 'u', '', 'stdout', 0)
          yield* emit('open', 'u/0', 'u', 'parent.md', 0)
          yield* emit('close', 'u/0/1', 'u/0#0', 'only-tentative.md', 512)
          yield* emit('close', 'u/0', 'u', 'parent.md', 512)
          yield* emit('end', 'u', '', '', 512, '5')
          process.stdout.write = (chunk: string | Uint8Array): boolean => {
            onlyTentative += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
            return true
          }
          try {
            yield* hud
              .present(
                new Outcome({
                  text: '',
                  toStdout: false,
                  report: new Report({
                    mode: hud.name,
                    skeleton: '',
                    outputs: [
                      new OutputFile({ path: join(root, 'out_01.txt'), bytes: 2048, chars: 2048, lines: 20 }),
                      new OutputFile({ path: join(root, 'out_02.txt'), bytes: 1024, chars: 1024, lines: 10 }),
                    ],
                    assets: [],
                    chunks: [
                      new Chunk({
                        tag: 'file',
                        label: 'logs/huge-dump.json',
                        identity: 'file:logs/huge-dump.json',
                        reference: false,
                        file: join(root, 'out_01.txt'),
                        from: new Position({ line: 1, column: 1 }),
                        to: new Position({ line: 20, column: 1 }),
                      }),
                    ],
                    diagnostics: [],
                    warnings: [],
                    sources: 1,
                    bytes: 3072,
                    chars: 3072,
                    lines: 30,
                    elapsedMs: 5,
                  }),
                }),
              )
              .pipe(within(root))
          } finally {
            process.stdout.write = originalWrite
          }
        }).pipe(Effect.provide(shared(program)))
        assert.include(onlyTentative, '+1 done')
        assert.include(onlyTentative, '2/2')
        assert.include(onlyTentative, 'blocks')
        assert.include(onlyTentative, 'contents')
        assert.include(onlyTentative, 'logs/huge-dump.json')
        assert.include(onlyTentative, 'prose / continuation')
        assert.notInclude(onlyTentative, '█░░░░░░░')
      }),
    ),
  )

  it.effect('preserves root prompt prose and intact envelopes when capping total output, and emits non-duplicated warnings', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(totalLimitSetting)
        assert.isDefined(sourceLimitSetting)
        assert.isDefined(shardLimitSetting)
        assert.isDefined(workdirKey)
        if (
          totalLimitSetting === undefined ||
          sourceLimitSetting === undefined ||
          shardLimitSetting === undefined ||
          workdirKey === undefined
        )
          return
        assert.strictEqual(Number(totalLimitSetting.fallback), 4_000_000)
        const root = yield* scratch
        yield* plant(root, {
          'a.txt': 'AAA '.repeat(600),
          'b.txt': 'BBB '.repeat(600),
          'c.txt': 'CCC '.repeat(600),
          'prompt.md': [
            'ROOT_START_MARKER',
            fileToken('a.txt'),
            'ROOT_MID_MARKER',
            fileToken('b.txt'),
            fileToken('c.txt'),
            'ROOT_END_MARKER',
          ].join('\n'),
        })
        const outcome = yield* execute(
          program,
          new Request({
            input: 'prompt.md',
            output: undefined,
            text: undefined,
            settings: { [workdirKey]: root, [totalLimitSetting.key]: 4_000 },
            present: false,
          }),
        )
        assert.strictEqual(outcome.report.diagnostics.length, 0)
        assert.isAtMost(Buffer.byteLength(outcome.text, 'utf8'), 4_000)
        assert.include(outcome.text, 'ROOT_START_MARKER')
        assert.include(outcome.text, 'ROOT_MID_MARKER')
        assert.include(outcome.text, 'ROOT_END_MARKER')
        assert.include(outcome.text, 'output capped:')
        assert.isTrue(outcome.report.warnings.some((w) => w.code === 'output-capped'))
        const remainingLabels = outcome.report.chunks.filter((c) => !c.reference).map((c) => c.label)
        assert.include(remainingLabels, 'a.txt')
        assert.include(remainingLabels, 'c.txt')
        assert.notInclude(remainingLabels, 'b.txt')

        const falseSkip = 'prose saying 500 bytes skipped on read in plain text\n'.repeat(30)
        const cappedPlain = yield* program.finalize(falseSkip).pipe(within(cwd, { [totalLimitSetting.key]: 400 }))
        assert.match(cappedPlain, /⟪ output capped: \d+ chars omitted ⟫/)

        const single = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: fileToken('a.txt'),
            settings: { [workdirKey]: root, [totalLimitSetting.key]: 800 },
            present: false,
          }),
        )
        assert.isAtMost(Buffer.byteLength(single.text, 'utf8'), 800)
        assert.include(single.text, '<file path="a.txt">')
        assert.include(single.text, '</file>')
        assert.include(single.text, 'output capped:')

        const ghostKey = program.settings.find(
          (s) => s.kind === 'count' && program.presenters.some((p) => p.skeleton && p.name === s.key),
        )?.key
        yield* plant(root, { 'big.txt': 'Z'.repeat(5_000) })
        const warned = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: fileToken('big.txt'),
            settings: {
              [workdirKey]: root,
              [sourceLimitSetting.key]: 500,
              ...(ghostKey === undefined ? {} : { [ghostKey]: 2 }),
            },
            present: false,
          }),
        )
        const sourceWarnings = warned.report.warnings.filter((w) => w.code === 'source-truncated')
        assert.strictEqual(sourceWarnings.length, 1)

        const assetTag = '<asset path="very/long/nested/directory/path/image-name.png" file="out_image-name.png" bytes="123456" />'
        const assetDoc = `${assetTag}\n\n<file path="a.txt">\n${'x'.repeat(2_000)}\n</file>`
        const assetCapped = yield* program.finalize(assetDoc).pipe(within(cwd, { [totalLimitSetting.key]: 400 }))
        assert.include(assetCapped, assetTag)

        const bigText = `${'HEAD_LINE\n'.repeat(5_000)}${'MID_LINE\n'.repeat(10_000)}${'TAIL_LINE\n'.repeat(5_000)}`
        yield* plant(root, { 'readbig.log': bigText })
        const readWarned = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: fileToken('readbig.log'),
            settings: { [workdirKey]: root, [totalLimitSetting.key]: 64_000 },
            present: false,
          }),
        )
        assert.isTrue(readWarned.report.warnings.some((w) => w.code === 'read-truncated'))

        const rawPresenter = program.presenters.find((p) => p.name === 'raw')
        if (rawPresenter !== undefined) {
          let stderrOut = ''
          const origErr = process.stderr.write.bind(process.stderr)
          const origOut = process.stdout.write.bind(process.stdout)
          process.stderr.write = (chunk: string | Uint8Array): boolean => {
            stderrOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
            return true
          }
          process.stdout.write = (): boolean => true
          try {
            yield* rawPresenter.present(warned).pipe(within(root))
          } finally {
            process.stderr.write = origErr
            process.stdout.write = origOut
          }
          assert.include(stderrOut, 'uncat: warning:')
        }

        const dirFiles: Record<string, string> = {}
        for (let i = 0; i < 2005; i += 1) dirFiles[`many/f${i}.txt`] = 'x'
        yield* plant(root, dirFiles)
        const dirDup = yield* execute(
          program,
          new Request({
            input: undefined,
            output: undefined,
            text: `${fileToken('many/')}\n${fileToken('many/')}`,
            settings: { [workdirKey]: root },
            present: false,
          }),
        )
        assert.strictEqual(dirDup.report.warnings.filter((w) => w.code === 'dir-truncated').length, 1)

        yield* plant(root, {
          'm1.txt': 'line one\n'.repeat(150),
          'm2.txt': 'line two\n'.repeat(150),
          'm3.txt': 'line three\n'.repeat(150),
          'multi.md': [fileToken('m1.txt'), fileToken('m2.txt'), fileToken('m3.txt')].join('\n'),
        })
        const sharded = yield* execute(
          program,
          new Request({
            input: 'multi.md',
            output: 'multi-out.md',
            text: undefined,
            settings: { [workdirKey]: root, [shardLimitSetting.key]: 2_000 },
            present: false,
          }),
        )
        assert.isAbove(sharded.report.outputs.length, 1)
        assert.strictEqual(
          sharded.report.outputs.reduce((sum, item) => sum + item.lines, 0),
          sharded.report.lines,
        )
      }),
    ),
  )
})

describe('bracketed globs, nested brackets, and target resolution', () => {
  const workdirKey = program.settings.find((setting) => setting.alias === 'C')?.key
  const assetsKey = program.settings.find((setting) => setting.alias === 'a')?.key
  const totalLimitKey = program.settings.find(
    (setting) => setting.kind === 'value' && typeof setting.fallback === 'number' && setting.fallback > 1_000_000,
  )?.key
  const findMaterializeKey = (root: string): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      if (assetsKey === undefined) return undefined
      for (const setting of program.settings) {
        if (setting.kind !== 'flag' || setting.fallback !== true) continue
        const exit = yield* Effect.exit(
          program.beforeRun(undefined).pipe(within(root, { [assetsKey]: true, [setting.key]: false })),
        )
        if (Exit.isSuccess(exit)) return setting.key
      }
      return undefined
    })

  it.effect('bracketed globs expand, honor anchored ./ and spaces, fall back on misses, and preserve inline labels', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        yield* plant(root, {
          '.gitignore': '.agents/\nignored/\n',
          '.agents/a.md': 'agent a\n',
          '.agents/sub/b.md': 'agent b\n',
          '~docs/wiki/page.md': 'tilde doc\n',
          'my dir/one.txt': 'spaced one\n',
          'my dir/two.txt': 'spaced two\n',
          'src/only.ts': 'only ts\n',
          'fallback.txt': 'fallback body\n',
          'nested/prompt.md': `${altToken(['./.agents/**/*'], false)}\n`,
        })

        // Anchored ./ glob inside brackets bypasses .gitignore (including nested scope -> root fallback).
        const nestedRes = yield* inspect(root, altToken(['nested/prompt.md'], false))
        assert.strictEqual(nestedRes.faults.length, 0)
        assert.include(nestedRes.rendered, 'agent a')
        assert.include(nestedRes.rendered, 'agent b')

        // Local ./~docs path is not rewritten by expandHome.
        const tildeLocal = yield* inspect(root, altToken(['./~docs/wiki/**/*.md'], false))
        assert.strictEqual(tildeLocal.faults.length, 0)
        assert.include(tildeLocal.rendered, 'tilde doc')

        // Spaces in glob directories work inside brackets.
        const spaced = yield* inspect(root, altToken(['my dir/*.txt'], false))
        assert.strictEqual(spaced.faults.length, 0)
        assert.include(spaced.rendered, 'spaced one')
        assert.include(spaced.rendered, 'spaced two')

        // Empty glob falls through to the next alternative and elides cleanly when optional.
        const fallback = yield* inspect(root, altToken(['missing/*.ts', 'fallback.txt'], false))
        assert.strictEqual(fallback.faults.length, 0)
        assert.include(fallback.rendered, 'fallback body')

        const elided = yield* inspect(root, `before ${altToken(['missing/*.ts'], true)} after`)
        assert.strictEqual(elided.faults.length, 0)
        assert.strictEqual(elided.rendered, 'before after')

        // Single-target glob miss preserves no-match; all-glob miss yields no-match; mixed miss points at literal path.
        const singleMiss = yield* inspect(root, altToken(['missing/*.ts'], false))
        assert.strictEqual(singleMiss.faults[0]?.code, 'no-match')

        const allGlobMiss = yield* inspect(root, altToken(['missing/*.ts', 'other/*.md'], false))
        assert.strictEqual(allGlobMiss.faults[0]?.code, 'no-match')

        const mixedMiss = yield* inspect(root, altToken(['missing/*.ts', 'nope.txt'], false))
        assert.strictEqual(mixedMiss.faults[0]?.code, 'not-found')
        assert.strictEqual(mixedMiss.faults[0]?.subject, 'nope.txt')

        // Inline label preserves the glob pattern (even for 1 match) in both rendered prose and ghost skeleton.
        const inlineRes = yield* inspect(root, `see ${altToken(['src/*.ts'], false)} here`)
        const expectedLabel = directFileBody?.label('src/*.ts', '') ?? ''
        const resolvedLabel = directFileBody?.label('src/only.ts', '') ?? ''
        assert.strictEqual(inlineRes.faults.length, 0)
        assert.include(inlineRes.rendered, expectedLabel)
        assert.include(inlineRes.skeleton, expectedLabel)
        assert.notInclude(inlineRes.rendered, resolvedLabel)
      }),
    ),
  )

  it.effect('balanced nested brackets support literal-first routes (bracketed and unbracketed), glob classes, and inner pipes', () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.isDefined(globBody)
        if (globBody === undefined) return
        const root = yield* scratch
        yield* plant(root, {
          'app/[id]/page.tsx': 'route page\n',
          'app/i/page.tsx': 'wrong char class match\n',
          'src/item1.ts': 'item one\n',
          'src/item2.ts': 'item two\n',
          'b.txt': 'other b\n',
          ...(platform === 'win32' ? {} : { 'a[1|2].txt': 'inner pipe file\n' }),
        })

        // Both bracketed and unbracketed paths with brackets prefer the literal file over glob matching.
        const bracketedRoute = yield* inspect(root, altToken(['app/[id]/page.tsx'], false))
        assert.strictEqual(bracketedRoute.faults.length, 0)
        assert.include(bracketedRoute.rendered, 'route page')
        assert.notInclude(bracketedRoute.rendered, 'wrong char class match')

        const unbracketedRoute = yield* inspect(root, print(globBody, 'app/[id]/page.tsx', program.fragments, {}))
        assert.strictEqual(unbracketedRoute.faults.length, 0)
        assert.include(unbracketedRoute.rendered, 'route page')
        assert.notInclude(unbracketedRoute.rendered, 'wrong char class match')

        // Non-existent bracket pattern expands as a glob character class.
        const classRes = yield* inspect(root, altToken(['src/item[0-9].ts'], false))
        assert.strictEqual(classRes.faults.length, 0)
        assert.include(classRes.rendered, 'item one')
        assert.include(classRes.rendered, 'item two')

        // Pipe inside nested brackets does not split top-level alternation.
        if (alternationBody !== undefined) {
          const encoded = altToken(['a[1|2].txt', 'b.txt'], false).slice(alternationBody.sigil.length)
          const decoded = decode(alternationBody.codec, encoded)
          assert.isTrue(Exit.isSuccess(decoded))
          if (Exit.isSuccess(decoded) && Predicate.isObject(decoded.value) && Predicate.hasProperty(decoded.value, 'targets')) {
            assert.deepStrictEqual(decoded.value.targets, ['a[1|2].txt', 'b.txt'])
          }
        }
        if (platform === 'win32') {
          const pipeRes = yield* inspect(root, altToken(['miss[1|2].txt', 'b.txt'], false))
          assert.strictEqual(pipeRes.faults.length, 0)
          assert.include(pipeRes.rendered, 'other b')
        } else {
          const pipeRes = yield* inspect(root, altToken(['a[1|2].txt', 'b.txt'], false))
          assert.strictEqual(pipeRes.faults.length, 0)
          assert.include(pipeRes.rendered, 'inner pipe file')
          assert.notInclude(pipeRes.rendered, 'other b')
        }
      }),
    ),
  )

  it.effect('unbracketed globs ignore prose brackets/ellipses, respect root scope, handle Windows slashes and ~/, and bypass .gitignore for absolute paths', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(globBody)
        assert.isDefined(workdirKey)
        if (globBody === undefined || workdirKey === undefined) return

        yield* plant(root, {
          '.gitignore': 'ignored/\n',
          'ignored/secret.txt': 'hidden treasure\n',
          'nested/doc.md': 'nested doc\n',
          'nested/bad.bin': 'placeholder',
          'bin/bad.bin': 'placeholder',
          'node_modules/pkg/entry.js': 'module entry\n',
          'src/a.ts': 'alpha ts\n',
          'nested/prompt.md': `${print(globBody, 'bin/*.bin', program.fragments, {})}\n`,
        })
        yield* Effect.promise(() => writeFile(join(root, 'bin/bad.bin'), Buffer.from([1, 2, 0, 3])))
        yield* Effect.promise(() => writeFile(join(root, 'nested/bad.bin'), Buffer.from([1, 2, 0, 3])))

        // Ordinary prose with brackets, trailing dot, or non-expansion braces stays prose.
        const proseText = `See ${globBody.sigil}user[0], ${globBody.sigil}user[0]., ${globBody.sigil}items[i], and ${globBody.sigil}foo{bar} here.`
        const proseNodes = yield* recognize(program, proseText, whole).pipe(within(root))
        assert.isFalse(proseNodes.some((node) => node.meta.feature === globBody.feature))

        // Unbracketed glob followed by ellipsis still expands cleanly.
        const ellipsisRes = yield* inspect(root, `Check ${print(globBody, 'src/*.ts', program.fragments, {})}...`)
        assert.strictEqual(ellipsisRes.faults.length, 0)
        assert.include(ellipsisRes.rendered, 'alpha ts')

        // Nested document expanding a root-level glob does not get shadowed by scope.ts and reports root-relative subjects.
        const nestedGlob = yield* inspect(root, altToken(['nested/prompt.md'], false))
        assert.strictEqual(nestedGlob.faults[0]?.code, 'binary')
        assert.strictEqual(nestedGlob.faults[0]?.subject, 'bin/bad.bin')

        // Absolute glob (both bracketed and unbracketed) uses respect: false and extracts static prefix across node_modules.
        const absIgnored = join(root, 'ignored', '*.txt').replaceAll('\\', '/')
        const absBracketed = yield* inspect(root, altToken([absIgnored], false))
        assert.strictEqual(absBracketed.faults.length, 0)
        assert.include(absBracketed.rendered, 'hidden treasure')

        const absUnbracketed = yield* inspect(root, print(globBody, absIgnored, program.fragments, {}))
        assert.strictEqual(absUnbracketed.faults.length, 0)
        assert.include(absUnbracketed.rendered, 'hidden treasure')

        const absNodeModules = join(root, 'node_modules', '**', '*.js').replaceAll('\\', '/')
        const nmRes = yield* inspect(root, altToken([absNodeModules], false))
        assert.strictEqual(nmRes.faults.length, 0)
        assert.include(nmRes.rendered, 'module entry')

        // Backslash relative and absolute globs work on Windows.
        if (platform === 'win32') {
          const relWin = yield* inspect(root, print(globBody, '.\\ignored\\*.txt', program.fragments, {}))
          assert.strictEqual(relWin.faults.length, 0)
          assert.include(relWin.rendered, 'hidden treasure')
          const absWin = yield* inspect(root, print(globBody, join(root, 'src', '*.ts'), program.fragments, {}))
          assert.strictEqual(absWin.faults.length, 0)
          assert.include(absWin.rendered, 'alpha ts')
        }

        // Home-relative glob expands ~/ against os.homedir() while keeping raw pattern in diagnostics.
        const homeMissing = yield* inspect(root, altToken(['~/__uncat_nonexistent_dir__/*.txt'], false))
        assert.strictEqual(homeMissing.faults[0]?.code, 'no-match')
        assert.strictEqual(homeMissing.faults[0]?.subject, '~/__uncat_nonexistent_dir__/*.txt')

        // Non-miss binary fault is never swallowed by alternation or optional elision.
        const binaryAlt = yield* inspect(root, altToken(['bin/*.bin', 'nested/doc.md'], true))
        assert.strictEqual(binaryAlt.faults[0]?.code, 'binary')
        assert.notInclude(binaryAlt.rendered, 'nested doc')
        assert.notInclude(binaryAlt.kinds, 'skip')
        assert.strictEqual(binaryAlt.faults[0]?.subject, 'bin/bad.bin')

        // Binary asset skipping inside bracketed globs works under --assets (plan-only).
        const materializeKey = yield* findMaterializeKey(root)
        if (assetsKey !== undefined && materializeKey !== undefined) {
          yield* plant(root, { 'mix/note.txt': 'kept note\n' })
          yield* Effect.promise(() => writeFile(join(root, 'mix/raw.bin'), Buffer.from([1, 2, 0, 3])))
          const assetOutcome = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: altToken(['mix/*'], false),
              settings: { [workdirKey]: root, [assetsKey]: true, [materializeKey]: false },
              present: false,
            }),
          )
          assert.strictEqual(assetOutcome.report.diagnostics.length, 0)
          assert.include(assetOutcome.text, 'kept note')
        }
      }),
    ),
  )

  it.effect('globs accept slices atomically, preserve sliced labels, and fail on out-of-range, read-truncated, or asset branches', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        assert.isDefined(globBody)
        assert.isDefined(workdirKey)
        if (globBody === undefined || workdirKey === undefined) return

        yield* plant(root, {
          'logs/a.log': 'a1\na2\na3\n',
          'logs/b.log': 'b1\nb2\nb3\n',
          'short/one.log': '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n',
          'short/two.log': 'only one line\n',
          'pics/note.txt': 'l1\nl2\n',
          'big/huge.log': 'line payload for truncation test\n'.repeat(2_500),
        })
        yield* Effect.promise(() => writeFile(join(root, 'pics/pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0])))

        const unbracketed = print(globBody, 'logs/*.log', program.fragments, lineOneSliceMark)
        const unbRes = yield* inspect(root, unbracketed)
        assert.strictEqual(unbRes.faults.length, 0)
        assert.include(unbRes.rendered, 'a1')
        assert.notInclude(unbRes.rendered, 'a2')
        assert.include(unbRes.rendered, 'b1')
        assert.notInclude(unbRes.rendered, 'b2')

        const bracketed = altToken(['logs/*.log'], false, lineOneSliceMark)
        const brRes = yield* inspect(root, `see ${bracketed} here`)
        const suffix = Object.values(lineOneSliceMark).join('')
        const expectedLabel = directFileBody?.label('logs/*.log', suffix) ?? ''
        assert.strictEqual(brRes.faults.length, 0)
        assert.include(brRes.rendered, 'a1')
        assert.notInclude(brRes.rendered, 'a2')
        assert.include(brRes.rendered, expectedLabel)
        assert.include(brRes.skeleton, expectedLabel)

        // Out-of-range slice on one branch fails the whole glob atomically with root-relative subject.
        const midRangeMark = sliceMarkFor(10, (extent) => mr.equals(extent, [[5, 6]]))
        assert.isAbove(Object.keys(midRangeMark).length, 0, 'failed to synthesize fixed slice mark')
        const outOfRange = altToken(['short/*.log', 'logs/a.log'], true, midRangeMark)
        const emptyRes = yield* inspect(root, outOfRange)
        assert.strictEqual(emptyRes.faults[0]?.code, 'empty-extent')
        assert.strictEqual(emptyRes.faults[0]?.subject, 'short/two.log')
        assert.notInclude(emptyRes.kinds, 'skip')

        // Read-truncated file in a sliced glob fails atomically with read-truncated.
        if (totalLimitKey !== undefined) {
          const truncOutcome = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: altToken(['big/*.log'], false, midRangeMark),
              settings: { [workdirKey]: root, [totalLimitKey]: 64_000 },
              present: false,
            }),
          )
          assert.strictEqual(truncOutcome.report.diagnostics[0]?.code, 'read-truncated')
          assert.strictEqual(truncOutcome.report.diagnostics[0]?.subject, 'big/huge.log')
        }

        // Sliced glob hitting a supported asset under --assets fails atomically with asset-slice.
        const materializeKey = yield* findMaterializeKey(root)
        if (assetsKey !== undefined && materializeKey !== undefined) {
          const assetSlice = yield* execute(
            program,
            new Request({
              input: undefined,
              output: undefined,
              text: altToken(['pics/*'], false, lineOneSliceMark),
              settings: { [workdirKey]: root, [assetsKey]: true, [materializeKey]: false },
              present: false,
            }),
          )
          assert.strictEqual(assetSlice.report.diagnostics[0]?.code, 'asset-slice')
        }
      }),
    ),
  )

  it.effect('markdown directory links open as directory trees for relative paths and file URIs', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* scratch
        yield* plant(root, { 'sub/inside.txt': 'hello\n' })
        assert.isDefined(labeledFileBody)
        if (labeledFileBody === undefined) return
        const sample = labeledFileBody.samples[0]
        assert.isTrue(Predicate.isObject(sample))
        if (!Predicate.isObject(sample)) return

        const relLink = print(
          labeledFileBody,
          encode(labeledFileBody.codec, cloneWith(sample, { label: 'docs', target: 'sub/' })),
          program.fragments,
          {},
        )
        const relRes = yield* inspect(root, relLink)
        assert.strictEqual(relRes.faults.length, 0)
        assert.include(relRes.rendered, 'inside.txt')

        const dirUri = pathToFileURL(join(root, 'sub') + pathSep).href
        const uriLink = print(
          labeledFileBody,
          encode(labeledFileBody.codec, cloneWith(sample, { label: 'docs', target: dirUri })),
          program.fragments,
          {},
        )
        const uriRes = yield* inspect(root, uriLink)
        assert.strictEqual(uriRes.faults.length, 0)
        assert.include(uriRes.rendered, 'inside.txt')
      }),
    ),
  )
})
