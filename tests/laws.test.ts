/*
 * Universal law runner that derives every case from the discovered features'
 * own codecs and grammar tables, checking round trips, recognition of printed
 * tokens, literal readings, quota conservation and idempotent expansion
 * without naming a single feature or writing a single concrete token.
 */
import { join } from 'node:path'
import { assert, describe, expect, it } from '@effect/vitest'
import { Arbitrary, Effect, Exit, Schema } from 'effect'
import * as mr from 'multi-integer-range'
import { discoveredFeatures } from 'virtual:ahead-features'
import { Ahead, Ambient } from '../src/kernel/index.ts'
import { Lines, expand, recognize, render, visit } from '../src/program/engine.ts'
import { applicable, decode, encode, print, syntaxOf } from '../src/program/grammar.ts'
import { Meta, Source, Span, Fault } from '../src/program/model.ts'
import { Program, verdict, whole } from '../src/program/program.ts'
import { resolveSettings, settingsOf } from '../src/program/run.ts'
import { program } from '../src/program/synthesis.ts'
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

const flagsOn: Readonly<Record<string, unknown>> = Object.fromEntries(
  settingsOf(program)
    .filter((setting) => setting.kind === 'flag')
    .map((setting) => [setting.key, true]),
)

const cwd = process.cwd()

const tokenCache = new Map<
  string,
  Arbitrary.Arbitrary<{
    readonly ast: unknown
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
    return { ast, marks: chosen, token: print(body, encode(body.codec, ast), program.fragments, chosen) }
  })
  tokenCache.set(key, arb)
  return arb
}

describe('codec isomorphism', () => {
  for (const feature of discoveredFeatures) {
    const codec = feature.syntaxCodec
    if (codec === undefined) continue
    it.effect(`${feature.name} decodes every encoding back to itself`, () =>
      Effect.gen(function* () {
        const decodeAll = Schema.decodeUnknownSync(codec)
        const result = yield* Arbitrary.checkEffect(
          Arbitrary.schema(codec),
          (ast) => Effect.sync(() => json(decodeAll(encode(codec, ast))) === json(ast)),
          { runs: 5, seed: 42 },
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
          { runs: 5, seed: 7 },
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
            ).pipe(within(cwd, flagsOn))
          },
          { runs: 5, seed: 11 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }

  const entries = syntaxOf(program)

  it('every feature with a syntaxCodec contributes non-empty documented syntax', () => {
    const documented = new Map(entries.map((entry) => [entry.feature, entry]))
    for (const feature of discoveredFeatures) {
      if (feature.syntaxCodec === undefined) continue
      const entry = documented.get(feature.name)
      assert.isDefined(entry, `${feature.name} is missing from syntaxOf(program)`)
      assert.isAbove(entry.tokens.length, 0, `${feature.name} has no syntax sample tokens`)
      assert.notStrictEqual(entry.description.trim(), '', `${feature.name} has an empty description`)
    }
  })

  for (const entry of entries) {
    it.effect(`${entry.feature} documented syntax tokens are recognized as full tokens`, () =>
      Effect.gen(function* () {
        for (const token of entry.tokens) {
          const nodes = yield* recognize(program, `left ${token} right`, whole).pipe(within(cwd, flagsOn))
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
            }).pipe(within(cwd, flagsOn)),
          { runs: 5, seed: 19 },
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
          { runs: 5, seed: 13 },
        )
        expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
      }),
    )
  }
})

describe('quota conservation', () => {
  const numeric = settingsOf(program).filter((setting) => typeof setting.fallback === 'number')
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
          suffix < text.length - prefix &&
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

const PATH_LIKE = /^\.?[a-z0-9_ -]+(?:\/\.?[a-z0-9_ -]+)*(?:\.[a-z]{1,3})?$/

const materialize = (raw: string): ReadonlyArray<string> => {
  const clean = (raw.split('#')[0] ?? '').replace(/\*\*\//g, '.d/').replace(/\*/g, 'leaf')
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
  const kind = path.includes('.') ? (path.split('.').pop() ?? '').toLowerCase() : ''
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

const opensFile = (body: (typeof program.bodies)[number]): boolean =>
  body.samples.some((sample) => {
    const token = print(body, encode(body.codec, sample), program.fragments, {})
    const node = new Ahead.Annotated(
      new Meta({
        id: '',
        feature: body.feature,
        span: new Span({ start: 0, end: token.length }),
        line: 1,
        placement: 'standalone',
        marks: {},
        label: token,
        text: token,
        tentative: false,
      }),
      sample,
    )
    if (program.literal(node) !== undefined) return false
    let calledOpen = false
    const intercepted = new Program({
      ...program,
      open: (path) => {
        calledOpen = true
        return Effect.succeed(
          new Source({
            tag: 'file',
            attrs: [],
            identity: path,
            label: path,
            scope: '',
            kind: 'txt',
            text: '',
            extent: whole,
          }),
        )
      },
      walk: () => Effect.succeed([]),
      spawn: () => Effect.fail(new Fault({ code: 'spawn', message: '', subject: '', hint: '' })),
    })
    const frame = new Ambient.Frame({ correlationId: 'test', scope: '', root: '', depth: 0, lineage: [], settings: {} })
    try {
      Effect.runSync(intercepted.interpret(node).pipe(Effect.provideService(Ambient.Current, frame), Effect.ignore))
    } catch {
      // ignore
    }
    return calledOpen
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
    (rows) => disjoint(rows.flatMap(([, sample]) => pathsIn(sample))),
  )

  type DocumentRow = (typeof documents) extends Arbitrary.Arbitrary<ReadonlyArray<infer Item>> ? Item : never

  const fileBodies = program.bodies.filter(opensFile)
  const plainFileTokens = Arbitrary.filter(
    Arbitrary.flatMap(
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Math.max(0, fileBodies.length - 1) }))),
      (idx) => tokens(fileBodies[idx] ?? yieldBody(0), []),
    ),
    (s) => pathsIn(s).every(isProseSource),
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
            expected = `${expected.slice(0, relStart)}${expanded.node.meta.label}${expected.slice(relEnd)}`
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

  for (const setting of settingsOf(program).filter((s) => s.kind === 'count')) {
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
              settingsOf(program).filter((s) => s.kind === 'value' && typeof s.fallback === 'number'),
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

  assert.isTrue(program.bodies.length > 0)
})

describe('setting codecs', () => {
  for (const setting of settingsOf(program).filter((s) => s.kind === 'count')) {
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
