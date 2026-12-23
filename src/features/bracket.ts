/*
 * Bracketed path syntax for file names containing spaces, nested brackets,
 * globs, fallback alternatives, and optional elision via a trailing pipe.
 */
import { Effect, Schema, SchemaGetter } from 'effect'
import { suffixOf } from '../program/grammar.ts'
import { Body, Fault, Replacement, Resolution } from '../program/model.ts'
import { Feature, defineFeature, owns } from '../program/program.ts'

const NAME = 'bracket'

const NESTED = String.raw`\[[^\[\]\r\n]+\]`

const CHAR = String.raw`[^|\[\]\r\n]`

const NONSPACE = String.raw`[^\s|\[\]\r\n]`

const ATOM = String.raw`(?:${CHAR}|${NESTED})`

const START = String.raw`(?:${NONSPACE}|${NESTED})`

const TARGET = String.raw`${START}${ATOM}*`

const PATTERN = String.raw`\[[ \t]*${TARGET}(?:\|[ \t]*${TARGET})*(?:\|[ \t]*)?\](?!\()`

const TargetString = Schema.String.check(
  Schema.isPattern(new RegExp(`^${START}(?:${ATOM}*${START})?$`), {
    arbitraryConstraint: {
      patterns: [{ source: '^[a-z0-9][a-z0-9_-]{0,5}(?: [a-z0-9_-]{1,6}){0,2}(?:\\.[a-z]{1,3})?$', flags: '' }],
    },
  }),
)

class BracketToken extends Schema.Class<BracketToken>('uncat/bracket/BracketToken')({
  targets: Schema.NonEmptyArray(TargetString),
  optional: Schema.Boolean,
}) {}

const splitTopLevel = (content: string): ReadonlyArray<string> => {
  const parts: Array<string> = []
  let depth = 0
  let start = 0
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]
    if (ch === '[') depth += 1
    else if (ch === ']' && depth > 0) depth -= 1
    else if (ch === '|' && depth === 0) {
      parts.push(content.slice(start, i))
      start = i + 1
    }
  }
  parts.push(content.slice(start))
  return parts
}

const decodeBracket = (
  text: string,
): { readonly targets: readonly [string, ...string[]]; readonly optional: boolean } => {
  const content = text.slice(1, -1)
  const parts = splitTopLevel(content)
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
  requires: ['file'],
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
      description: 'Path or glob with spaces, nested brackets, or fallback alternatives (trailing | elides misses)',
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
          const misses: Array<Fault> = []
          const suffix = suffixOf(self.fragments, body, node.meta.marks)
          for (const target of token.targets) {
            const attempt = yield* self.openTarget(target).pipe(
              Effect.map((sources) => ({ ok: true as const, sources })),
              Effect.catchIf(
                (fault) => fault.miss === true,
                (fault) => Effect.succeed({ ok: false as const, fault }),
              ),
            )
            if (attempt.ok) {
              return new Resolution({ sources: attempt.sources, label: `\`${target}${suffix}\`` })
            }
            misses.push(attempt.fault)
          }
          const first = misses[0]
          if (token.targets.length === 1 && first !== undefined) return yield* first
          // When all alternatives miss, prefer the first literal miss as the diagnostic subject for typo suggestions.
          const literalMiss = misses.find((fault) => fault.code !== 'no-match')
          if (literalMiss === undefined) {
            return yield* new Fault({
              code: 'no-match',
              message: `${token.targets.join(' or ')} matched no files`,
              subject: token.targets[0],
              hint: 'check the patterns or your ignore rules',
              miss: true,
            })
          }
          return yield* new Fault({
            code: 'not-found',
            message: `cannot find ${token.targets.join(' or ')}`,
            subject: literalMiss.subject,
            hint: '',
            miss: true,
          })
        })
      },
      recover: (node, fault) =>
        owns(NAME)(node) && Schema.is(BracketToken)(node.payload) && node.payload.optional && fault.miss === true
          ? Effect.succeed(new Replacement({ text: '', collapse: true }))
          : base.recover(node, fault),
    }
  },
})
