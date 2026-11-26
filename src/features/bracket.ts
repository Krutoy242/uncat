/*
 * Bracketed path syntax for file names containing spaces, fallback alternatives,
 * and optional elision when terminated with a trailing pipe.
 */
import { Effect, Schema, SchemaGetter } from 'effect'
import { suffixOf } from '../program/grammar.ts'
import { Body, Fault, Replacement } from '../program/model.ts'
import { Feature, defineFeature, owns } from '../program/program.ts'

const NAME = 'bracket'

const PATTERN = String.raw`\[[ \t]*[^\s|\][\r\n][^|\][\r\n]*(?:\|[ \t]*[^\s|\][\r\n][^|\][\r\n]*)*(?:\|[ \t]*)?\](?!\()`

const TargetString = Schema.String.check(
  Schema.isPattern(/^[^\s|\][\r\n](?:[^|\][\r\n]*[^\s|\][\r\n])?$/, {
    arbitraryConstraint: {
      patterns: [{ source: '^[a-z0-9][a-z0-9_-]{0,5}(?: [a-z0-9_-]{1,6}){0,2}(?:\\.[a-z]{1,3})?$', flags: '' }],
    },
  }),
)

class BracketToken extends Schema.Class<BracketToken>('uncat/bracket/BracketToken')({
  targets: Schema.NonEmptyArray(TargetString),
  optional: Schema.Boolean,
}) {}

const decodeBracket = (
  text: string,
): { readonly targets: readonly [string, ...string[]]; readonly optional: boolean } => {
  const content = text.slice(1, -1)
  const parts = content.split('|')
  const last = parts[parts.length - 1]
  const optional = parts.length > 1 && last !== undefined && last.trim() === ''
  const rawTargets = optional ? parts.slice(0, -1) : parts
  const targets = rawTargets.map((t) => t.trim())
  const first = targets[0] ?? ''
  return { targets: [first, ...targets.slice(1)], optional }
}

const encodeBracket = (token: { readonly targets: ReadonlyArray<string>; readonly optional: boolean }): string =>
  `[${token.targets.join('|')}${token.optional ? '|' : ''}]`

const syntaxCodec = Schema.String.check(Schema.isPattern(new RegExp(`^(?:${PATTERN})$`))).pipe(
  Schema.decodeTo(BracketToken, {
    decode: SchemaGetter.transform(decodeBracket),
    encode: SchemaGetter.transform(encodeBracket),
  }),
)

export const feature: Feature = defineFeature({
  name: NAME,
  requires: ['file', 'directory'],
  syntaxCodec,
  refine: (self, base) => {
    const body = new Body({
      feature: NAME,
      sigil: '@',
      pattern: PATTERN,
      accepts: ['lead', 'prefix', 'suffix'],
      priority: 20,
      label: (text, suffix) => `\`${text.slice(1, -1)}${suffix}\``,
      codec: syntaxCodec,
      description: 'Path with spaces or fallback alternatives (trailing | elides misses)',
      samples: [
        new BracketToken({ targets: ['file with spaces.txt'], optional: false }),
        new BracketToken({ targets: ['file1.txt', 'file2.txt'], optional: true }),
      ],
    })
    return {
      bodies: [...base.bodies, body],
      interpret: (node) => {
        if (!owns(NAME)(node) || !Schema.is(BracketToken)(node.payload)) return base.interpret(node)
        const token = node.payload
        return Effect.gen(function* () {
          for (const target of token.targets) {
            const attempt = yield* (target.endsWith('/') || target.endsWith('\\') ? self.openDir(target) : self.open(target)).pipe(
              Effect.map((source) => [source] as const),
              Effect.catch((fault) => (fault.code === 'not-found' ? Effect.succeed(undefined) : Effect.fail(fault))),
            )
            if (attempt !== undefined) return attempt
          }
          // When all alternatives miss, the primary target serves as the diagnostic subject for typo suggestions.
          const subject = token.targets[0]
          const message =
            token.targets.length === 1 ? `cannot find ${subject}` : `cannot find ${token.targets.join(' or ')}`
          return yield* new Fault({ code: 'not-found', message, subject, hint: '' })
        })
      },
      recover: (node, fault) =>
        owns(NAME)(node) && Schema.is(BracketToken)(node.payload) && node.payload.optional && fault.code === 'not-found'
          ? Effect.succeed(new Replacement({ text: '', collapse: true }))
          : base.recover(node, fault),
      label: (node, branches) => {
        if (!owns(NAME)(node) || !Schema.is(BracketToken)(node.payload)) return base.label(node, branches)
        const primary = branches[0]?.source.label
        if (primary === undefined || primary === '') return base.label(node, branches)
        const suffix = suffixOf(self.fragments, body, node.meta.marks)
        return `\`${primary}${suffix}\``
      },
    }
  },
})
