/*
 * Aggressive expansion prefix and root flag that treats sigil-free path
 * mentions inside the targeted source, bare or in code, as tentative
 * inclusions of real files.
 */
import { Context, Effect, Schema, SchemaGetter } from 'effect'
import { Fragment, Hit, Scanner, Span, count } from '../program/model.ts'
import { Feature, defineFeature, owns } from '../program/program.ts'

const NAME = 'aggressive'

const aggressive = count({
  key: NAME,
  alias: 'A',
  description: 'Aggressively expand bare or inline-code paths in root input; repeat (-AA) for the whole subtree',
})

const Reach = Context.Reference<'off' | 'once' | 'deep' | undefined>('uncat/aggressive/Reach', {
  defaultValue: () => undefined,
})

const reachFromLevel = (level: number): 'off' | 'once' | 'deep' =>
  level <= 0 ? 'off' : level === 1 ? 'once' : 'deep'

const effectiveReach: Effect.Effect<'off' | 'once' | 'deep'> = Effect.flatMap(Reach, (reach) =>
  reach !== undefined ? Effect.succeed(reach) : Effect.map(aggressive.read, reachFromLevel),
)

class ReachMark extends Schema.Class<ReachMark>('uncat/aggressive/ReachMark')({ deep: Schema.Boolean }) {}

const markCodec = Schema.Literals(['+', '++']).pipe(
  Schema.decodeTo(ReachMark, {
    decode: SchemaGetter.transform((text: '+' | '++') => ({ deep: text === '++' })),
    encode: SchemaGetter.transform((mark: { readonly deep: boolean }) => (mark.deep ? '++' : '+')),
  }),
)

const decodeMark = Schema.decodeUnknownSync(markCodec)

const SEGMENT = String.raw`\.?[\p{L}\p{N}_@+-][\p{L}\p{N}_.@+-]*`

const BARE = String.raw`(?:\.{1,2}[\\/]|~[\\/]|/)?${SEGMENT}(?:[\\/]${SEGMENT})*\.[\p{L}\p{N}]{1,10}`

const TICK = '`'

const SCAN = new RegExp(
  String.raw`(?<![\p{L}\p{N}_@!\\/.~:-])(?:${TICK}(?<quoted>${BARE})${TICK}|(?<bare>${BARE}))(?![\p{L}\p{N}_/\\])`,
  'gu',
)

class BareToken extends Schema.Class<BareToken>('uncat/aggressive/BareToken')({
  path: Schema.String.check(
    Schema.isPattern(new RegExp(`^${BARE}$`, 'u'), {
      arbitraryConstraint: {
        patterns: [{ source: '^\\.?[a-z0-9_-]{1,8}(?:/\\.?[a-z0-9_-]{1,8}){0,2}\\.[a-z]{1,3}$', flags: '' }],
      },
    }),
  ),
  quoted: Schema.Boolean,
}) {}

const syntaxCodec = Schema.String.pipe(
  Schema.decodeTo(BareToken, {
    decode: SchemaGetter.transform((text: string) =>
      text.startsWith('`') ? { path: text.slice(1, -1), quoted: true } : { path: text, quoted: false },
    ),
    encode: SchemaGetter.transform((token: { readonly path: string; readonly quoted: boolean }) =>
      token.quoted ? `\`${token.path}\`` : token.path,
    ),
  }),
)

const scan = (text: string): Effect.Effect<ReadonlyArray<Hit>> =>
  Effect.map(effectiveReach, (reach) =>
    reach === 'off'
      ? []
      : [...text.matchAll(SCAN)].map((match) => {
          const quoted = match.groups?.['quoted']
          const path = quoted ?? match.groups?.['bare'] ?? ''
          return new Hit({
            span: new Span({ start: match.index, end: match.index + match[0].length }),
            payload: new BareToken({ path, quoted: quoted !== undefined }),
            label: `\`${path}\``,
          })
        }),
  )

export const feature: Feature = defineFeature({
  name: NAME,
  requires: ['file', 'scope'],
  syntaxCodec,
  refine: (self, base) => ({
    settings: [...base.settings, aggressive],
    fragments: [
      ...base.fragments,
      new Fragment({
        feature: NAME,
        position: 'prefix',
        rank: 2,
        sigils: ['@'],
        pattern: () => String.raw`\+\+?`,
        codec: markCodec,
        description: 'Aggressive expansion of this source (+) or of its whole subtree (++)',
        samples: () => [new ReachMark({ deep: false }), new ReachMark({ deep: true })],
      }),
    ],
    scanners: [
      ...base.scanners,
      new Scanner({
        feature: NAME,
        priority: 0,
        tentative: true,
        codec: syntaxCodec,
        description: 'Bare or inline-code path inside a @+ source or under -A',
        samples: [
          new BareToken({ path: 'path/file.ts', quoted: false }),
          new BareToken({ path: 'path/file.ts', quoted: true }),
        ],
        scan,
      }),
    ],
    nest: (node, source) => {
      const inner = base.nest(node, source)
      const mark = node.meta.marks[NAME]
      return (effect) =>
        Effect.flatMap(effectiveReach, (reach) =>
          Effect.provideService(
            inner(effect),
            Reach,
            reach === 'deep' || (mark !== undefined && decodeMark(mark).deep)
              ? 'deep'
              : mark !== undefined
                ? 'once'
                : 'off',
          ),
        )
    },
    interpret: (node) =>
      owns(NAME)(node) && Schema.is(BareToken)(node.payload)
        ? Effect.map(self.open(node.payload.path.replaceAll('\\', '/')), (source) => [source])
        : base.interpret(node),
  }),
})
