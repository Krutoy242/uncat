/*
 * Extension-slot record of the text-expansion program family together with
 * its neutral base, the ports every feature must reach through one shared
 * provision channel, and the references carrying the active presenter and
 * tentative resolution mode.
 */
import { Context, Effect, Layer, Option, Schema } from 'effect'
import * as mr from 'multi-integer-range'
import { Ahead } from '../kernel/index.ts'
import {
  AssetFile,
  Attestation,
  Body,
  Chunk,
  Expansion,
  Fault,
  Fragment,
  Meta,
  Occurrence,
  Outcome,
  Payload,
  Presenter,
  Replacement,
  Resolution,
  Scanner,
  Setting,
  Signal,
  Source,
  Spawned,
  WalkOptions,
  WalkResult,
  Warning,
} from './model.ts'
export class Program {
  declare traits: Readonly<Record<string, 'parallel' | 'sequential'>>
  declare settings: ReadonlyArray<Setting<unknown>>
  declare layers: ReadonlyArray<Layer.Layer<never>>
  declare bodies: ReadonlyArray<Body>
  declare fragments: ReadonlyArray<Fragment>
  declare scanners: ReadonlyArray<Scanner>
  declare presenters: ReadonlyArray<Presenter>
  declare mask: (text: string) => Effect.Effect<mr.MIR>
  declare attest: (text: string) => Effect.Effect<ReadonlyArray<Attestation>>
  declare literal: (node: Ahead.Annotated<Meta, unknown>) => Replacement | undefined
  declare interpret: (node: Ahead.Annotated<Meta, unknown>) => Effect.Effect<Resolution, Fault>
  declare recover: (
    node: Ahead.Annotated<Meta, unknown>,
    fault: Fault,
  ) => Effect.Effect<Replacement | undefined>
  declare extent: (node: Ahead.Annotated<Meta, unknown>, total: number) => mr.MIR
  declare enveloping: ReadonlyArray<(node: Ahead.Annotated<Meta, unknown>) => 'yes' | 'no' | 'abstain'>
  declare recursion: ReadonlyArray<
    (node: Ahead.Annotated<Meta, unknown>, source: Source) => Effect.Effect<'yes' | 'no' | 'abstain'>
  >
  declare plan: (
    occurrences: ReadonlyArray<Occurrence>,
    attested: ReadonlyArray<Attestation>,
  ) => ReadonlyMap<string, mr.MIR>
  declare tree: (root: Expansion, attested: ReadonlyArray<Attestation>) => Effect.Effect<string>
  declare payload: (source: Source, body: string) => Effect.Effect<Payload>
  declare envelope: (source: Source, payload: Payload) => string
  declare reference: (source: Source) => string
  declare scrub: (source: Source) => Source
  declare chunks: (text: string) => ReadonlyArray<Chunk>
  declare locate: (path: string) => Effect.Effect<string | undefined>
  declare open: (path: string) => Effect.Effect<Source, Fault>
  declare openDir: (path: string) => Effect.Effect<Source, Fault>
  declare openTarget: (target: string) => Effect.Effect<ReadonlyArray<Source>, Fault>
  declare walk: (
    pattern: string,
    cwd: string,
    options: WalkOptions,
  ) => Effect.Effect<WalkResult, Fault>
  declare spawn: (command: string) => Effect.Effect<Spawned, Fault>
  declare diagnose: (fault: Fault) => Effect.Effect<Fault>
  declare finalize: (text: string) => Effect.Effect<string>
  declare split: (text: string) => Effect.Effect<ReadonlyArray<string>>
  declare name: (target: string, index: number, total: number) => string
  declare observe: (signal: Signal) => Effect.Effect<void>
  declare warn: (warning: Warning) => Effect.Effect<void>
  declare nest: (
    node: Ahead.Annotated<Meta, unknown>,
    source: Source,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  declare workdir: (start: string) => Effect.Effect<string, Fault>
  declare selectPresenter: () => Effect.Effect<Presenter, Fault>
  declare beforeRun: (target: string | undefined) => Effect.Effect<void, Fault>
  declare validate: (node: Ahead.Annotated<Meta, unknown>, source: Source, requested: mr.MIR) => Effect.Effect<void, Fault>
  declare onGlobFault: (fault: Fault) => Effect.Effect<'skip' | 'fail'>
  declare planAssets: (
    root: Expansion,
    attested: ReadonlyArray<Attestation>,
    target: string | undefined,
  ) => Effect.Effect<{
    readonly assets: ReadonlyArray<AssetFile>
    readonly provide: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  }>
  declare materializeAssets: (assets: ReadonlyArray<AssetFile>) => Effect.Effect<void, Fault>
  declare reveal: (paths: ReadonlyArray<string>) => Effect.Effect<void, Fault>
  declare afterRun: (program: Program, outcome: Outcome) => Effect.Effect<void>
  declare wrapRun: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  declare readLimit: () => Effect.Effect<number>
  constructor(slots: Program) {
    Object.assign(this, slots)
  }
}

export const ActivePresenter: Context.Reference<Presenter | undefined> = Context.Reference<Presenter | undefined>(
  'uncat/program/ActivePresenter',
  { defaultValue: () => undefined },
)

export const WarningSink: Context.Reference<Array<Warning> | undefined> = Context.Reference<
  Array<Warning> | undefined
>('uncat/program/WarningSink', { defaultValue: () => undefined })

export const Tentative: Context.Reference<boolean> = Context.Reference<boolean>('uncat/program/Tentative', {
  defaultValue: () => false,
})

export const UnrestrictedRead: Context.Reference<boolean> = Context.Reference<boolean>(
  'uncat/program/UnrestrictedRead',
  { defaultValue: () => false },
)

export const silentPresenter: Presenter = new Presenter({
  name: 'silent',
  priority: -Infinity,
  skeleton: false,
  auto: Effect.succeed(false),
  observe: () => Effect.void,
  present: () => Effect.void,
})

export const requirePort = <Id, S>(service: Context.Key<Id, S>): Effect.Effect<S> =>
  Effect.flatMap(Effect.serviceOption(service), (found) =>
    Option.isSome(found) ? Effect.succeed(found.value) : Effect.die(new Error(`missing port layer "${service.key}"`)),
  )

const missing = (capability: string) => (subject: string) =>
  Effect.fail(new Fault({ code: 'unsupported', message: `no feature provides ${capability}`, subject, hint: '' }))

export const base = (): Program =>
  new Program({
    traits: {},
    settings: [],
    layers: [],
    bodies: [],
    fragments: [],
    scanners: [],
    presenters: [],
    mask: () => Effect.succeed([]),
    attest: () => Effect.succeed([]),
    literal: () => undefined,
    interpret: (node) => missing('an interpreter')(node.meta.text),
    recover: () => Effect.succeed(undefined),
    extent: () => [[1, Infinity]],
    enveloping: [],
    recursion: [],
    plan: () => new Map(),
    tree: () => Effect.succeed(''),
    payload: (_, body) => Effect.succeed(new Payload({ attrs: [], body, hidden: 0 })),
    envelope: (_, payload) => payload.body,
    reference: (source) => source.label,
    scrub: (source) => source,
    chunks: () => [],
    locate: () => Effect.succeed(undefined),
    open: missing('file access'),
    openDir: missing('directory listing'),
    openTarget: missing('target resolution'),
    walk: (pattern) => missing('directory walking')(pattern),
    spawn: missing('subprocess execution'),
    diagnose: Effect.succeed,
    finalize: Effect.succeed,
    split: (text) => Effect.succeed([text]),
    name: (target) => target,
    observe: (signal) =>
      Effect.flatMap(ActivePresenter, (active) => (active === undefined ? Effect.void : active.observe(signal))),
    warn: (warning) =>
      Effect.gen(function* () {
        const sink = yield* WarningSink
        if (sink !== undefined) sink.push(warning)
        const active = yield* ActivePresenter
        if (active === undefined) return
        yield* active.observe(
          new Signal({
            kind: 'warn',
            id: warning.code,
            parent: '',
            label: warning.subject,
            depth: 0,
            bytes: warning.bytes ?? 0,
            detail: warning.message,
          }),
        )
      }),
    nest: () => (effect) => effect,
    workdir: Effect.succeed,
    selectPresenter: () => Effect.succeed(silentPresenter),
    beforeRun: () => Effect.void,
    validate: () => Effect.void,
    onGlobFault: () => Effect.succeed('fail'),
    planAssets: () => Effect.succeed({ assets: [], provide: (effect) => effect }),
    materializeAssets: () => Effect.void,
    reveal: () => Effect.void,
    afterRun: () => Effect.void,
    wrapRun: (effect) => effect,
    readLimit: () => Effect.succeed(Infinity),
  })

export class Feature extends Ahead.FeatureSpec<Program, string, string, string, Schema.Codec<unknown, string>> {}

export const defineFeature = (spec: ConstructorParameters<typeof Feature>[0]): Feature => new Feature(spec)

export const verdict = (votes: ReadonlyArray<'yes' | 'no' | 'abstain'>, fallback: boolean): boolean =>
  votes.includes('no') ? false : votes.includes('yes') ? true : fallback

export const whole: mr.MIR = [[1, Infinity]]

export const resolved = (source: Source): Resolution => new Resolution({ sources: [source] })

export const owns =
  (name: string): ((node: Ahead.Annotated<Meta, unknown>) => boolean) =>
  (node) =>
    node.meta.feature === name
