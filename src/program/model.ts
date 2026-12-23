/*
 * Dual-space carriers shared by the expansion engine and every feature, each
 * a value that is also its own type, so contracts travel between independently
 * written modules without separate type declarations or duplication.
 */
import { Data, Effect, Schema, SchemaGetter } from 'effect'
import * as mr from 'multi-integer-range'
import { Ahead, Ambient } from '../kernel/index.ts'

export class Span extends Data.Class<{ readonly start: number; readonly end: number }> {}

export class WalkOptions extends Data.Class<{
  readonly limit: number
  readonly maxDirs: number
  readonly maxEntries: number
  readonly timeoutMs: number
  readonly breadthFirst: boolean
  readonly respect: boolean
}> {}

export class WalkResult extends Data.Class<{
  readonly files: ReadonlyArray<string>
  readonly directories: ReadonlyArray<string>
  readonly truncated: boolean
}> {}

export class Meta extends Data.Class<{
  readonly id: string
  readonly feature: string
  readonly span: Span
  readonly line: number
  readonly placement: 'standalone' | 'inline'
  readonly marks: Readonly<Record<string, string>>
  readonly label: string
  readonly text: string
  readonly tentative: boolean
}> {}

export class Hit extends Data.Class<{ readonly span: Span; readonly payload: unknown; readonly label: string }> {}

export class Body extends Data.Class<{
  readonly feature: string
  readonly sigil: string
  readonly pattern: string
  readonly accepts: ReadonlyArray<'lead' | 'prefix' | 'suffix'>
  readonly priority: number
  readonly label: (body: string, suffix: string) => string
  readonly codec: Schema.Codec<unknown, string>
  readonly description: string
  readonly samples: ReadonlyArray<unknown>
}> {}

export const quoted = (body: string, suffix: string): string => `\`${body}${suffix}\``

export const verbatim = (body: string, suffix: string): string => `${body}${suffix}`

export const identityOf = (tag: string, location: string): string => `${tag}:${location}`

export class Fragment extends Data.Class<{
  readonly feature: string
  readonly position: 'lead' | 'prefix' | 'suffix'
  readonly rank: number
  readonly sigils: ReadonlyArray<string>
  readonly pattern: (sigil: string) => string
  readonly codec: Schema.Codec<unknown, string>
  readonly description: string
  readonly samples: (sigil: string) => ReadonlyArray<unknown>
}> {}

export class Scanner extends Data.Class<{
  readonly feature: string
  readonly priority: number
  readonly tentative: boolean
  readonly codec: Schema.Codec<unknown, string>
  readonly description: string
  readonly samples: ReadonlyArray<unknown>
  readonly scan: (text: string) => Effect.Effect<ReadonlyArray<Hit>>
}> {}

export class SyntaxEntry extends Data.Class<{
  readonly feature: string
  readonly tokens: ReadonlyArray<string>
  readonly description: string
}> {}

export class Source extends Data.Class<{
  readonly tag: string
  readonly attrs: ReadonlyArray<readonly [string, string]>
  readonly identity: string
  readonly label: string
  readonly scope: string
  readonly kind: string
  readonly text: string
  readonly extent: mr.MIR
  readonly skipped?: number
  readonly skippedAt?: number
}> {}

export class Payload extends Data.Class<{
  readonly attrs: ReadonlyArray<readonly [string, string]>
  readonly body: string
  readonly hidden: number
}> {}

export class Replacement extends Data.Class<{ readonly text: string; readonly collapse: boolean }> {}

export class Branch extends Data.Class<{
  readonly id: string
  readonly source: Source
  readonly children: Expansion | undefined
}> {}

export class Resolution extends Data.Class<{
  readonly sources: ReadonlyArray<Source>
  readonly label?: string
}> {}

export class Expanded extends Data.Class<{
  readonly node: Ahead.Annotated<Meta, unknown>
  readonly label: string
  readonly literal: Replacement | undefined
  readonly branches: ReadonlyArray<Branch>
  readonly fault: Fault | undefined
  readonly enveloped: boolean
  readonly depth: number
}> {}

export class Expansion extends Data.Class<{
  readonly text: string
  readonly window: mr.MIR
  readonly nodes: ReadonlyArray<Expanded>
}> {}

export class Attestation extends Data.Class<{ readonly identity: string; readonly extent: mr.MIR }> {}

export class Occurrence extends Data.Class<{ readonly identity: string; readonly extent: mr.MIR }> {}

export class Spawned extends Data.Class<{
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly durationMs: number
  readonly cwd: string
  readonly stdoutSkipped?: number
  readonly stdoutSkippedAt?: number
  readonly stderrSkipped?: number
  readonly stderrSkippedAt?: number
}> {}

export class Fault extends Data.Error<{
  readonly code: string
  readonly message: string
  readonly subject: string
  readonly hint: string
  readonly miss?: boolean
  readonly details?: Readonly<Record<string, unknown>>
}> {
  readonly _tag = 'Fault' as const
}

export class Position extends Data.Class<{ readonly line: number; readonly column: number }> {}

export class Chunk extends Data.Class<{
  readonly tag: string
  readonly label: string
  readonly identity: string
  readonly reference: boolean
  readonly file: string
  readonly from: Position
  readonly to: Position
}> {}

export class Diagnostic extends Data.Class<{
  readonly code: string
  readonly message: string
  readonly subject: string
  readonly hint: string
  readonly depth: number
  readonly feature: string
  readonly line: number
  readonly details?: Readonly<Record<string, unknown>>
}> {}

export class Warning extends Data.Class<{
  readonly code: string
  readonly message: string
  readonly subject: string
  readonly hint: string
  readonly bytes?: number
  readonly chars?: number
}> {}

export class OutputFile extends Data.Class<{
  readonly path: string
  readonly bytes: number
  readonly chars: number
  readonly lines: number
}> {}

export class AssetFile extends Data.Class<{
  readonly source: string
  readonly path: string
  readonly name: string
  readonly bytes: number
}> {}

export class Report extends Data.Class<{
  readonly mode: string
  readonly skeleton: string
  readonly outputs: ReadonlyArray<OutputFile>
  readonly assets: ReadonlyArray<AssetFile>
  readonly chunks: ReadonlyArray<Chunk>
  readonly diagnostics: ReadonlyArray<Diagnostic>
  readonly warnings: ReadonlyArray<Warning>
  readonly sources: number
  readonly bytes: number
  readonly chars: number
  readonly lines: number
  readonly elapsedMs: number
}> {}

export class Outcome extends Data.Class<{
  readonly text: string
  readonly report: Report
  readonly toStdout: boolean
}> {
  get skeleton(): string {
    return this.report.skeleton
  }
}

export class Signal extends Data.Class<{
  readonly kind: 'begin' | 'open' | 'close' | 'skip' | 'fault' | 'warn' | 'write' | 'end'
  readonly id: string
  readonly parent: string
  readonly label: string
  readonly depth: number
  readonly bytes: number
  readonly detail: string
}> {}

export class Presenter extends Data.Class<{
  readonly name: string
  readonly priority: number
  readonly skeleton: boolean
  readonly auto: Effect.Effect<boolean>
  readonly observe: (signal: Signal) => Effect.Effect<void>
  readonly present: (outcome: Outcome) => Effect.Effect<void>
}> {}

export class Setting<out A> {
  readonly key: string
  readonly kind: 'flag' | 'count' | 'value'
  readonly description: string
  readonly alias: string
  readonly placeholder: string
  readonly codec: Schema.Codec<A, unknown>
  readonly fallback: A
  readonly cli: {
    readonly type: BooleanConstructor | readonly [BooleanConstructor] | ReturnType<typeof Schema.toStandardSchemaV1>
  }
  readonly read: Effect.Effect<A>

  constructor(spec: {
    readonly key: string
    readonly kind: 'flag' | 'count' | 'value'
    readonly description: string
    readonly alias?: string
    readonly placeholder?: string
    readonly codec: Schema.Codec<A, unknown>
    readonly fallback: A
    readonly cli: {
      readonly type: BooleanConstructor | readonly [BooleanConstructor] | ReturnType<typeof Schema.toStandardSchemaV1>
    }
  }) {
    this.key = spec.key
    this.kind = spec.kind
    this.description = spec.description
    this.alias = spec.alias ?? ''
    this.placeholder = spec.placeholder ?? ''
    this.codec = spec.codec
    this.fallback = spec.fallback
    this.cli = spec.cli
    const guard = Schema.decodeUnknownSync(Schema.toType(spec.codec))
    this.read = Effect.map(Ambient.Current, (frame) => {
      const raw = frame.settings[spec.key]
      if (raw === undefined || raw === spec.fallback) return spec.fallback
      return guard(raw)
    })
  }
}

export const flag = (spec: {
  readonly key: string
  readonly description: string
  readonly alias?: string
  readonly fallback?: boolean
}): Setting<boolean> =>
  new Setting({
    ...spec,
    kind: 'flag',
    codec: Schema.Boolean,
    fallback: spec.fallback ?? false,
    cli: { type: Boolean },
  })

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const countCodec = Schema.Union([Count, Schema.Boolean, Schema.Array(Schema.Boolean)]).pipe(
  Schema.decodeTo(Count, {
    decode: SchemaGetter.transform((v: number | boolean | ReadonlyArray<boolean>) =>
      typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : v.length - v.lastIndexOf(false) - 1,
    ),
    encode: SchemaGetter.transform((v: number) => v),
  }),
)

export const count = (spec: {
  readonly key: string
  readonly description: string
  readonly alias?: string
}): Setting<number> =>
  new Setting({
    ...spec,
    kind: 'count',
    codec: countCodec,
    fallback: 0,
    cli: { type: [Boolean] as const },
  })

export const value = <A>(spec: {
  readonly key: string
  readonly description: string
  readonly alias?: string
  readonly placeholder?: string
  readonly codec: Schema.Codec<A, string>
  readonly fallback: A
}): Setting<A> =>
  new Setting({
    ...spec,
    kind: 'value',
    cli: { type: Schema.toStandardSchemaV1(spec.codec) },
  })
