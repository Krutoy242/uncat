/*
 * Application service shared by the command line and the library facade,
 * turning one request into an expanded document, written shards and a report
 * so both entry points behave identically for the same settings.
 */
import { writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { text as readAll } from 'node:stream/consumers'
import { Clock, Data, Effect, Layer, Schema } from 'effect'
import { Ambient } from '../kernel/index.ts'
import { Lines, diagnostics, expand, render, visit } from './engine.ts'
import { Chunk, Fault, OutputFile, Outcome, Report, Setting, Signal, Warning } from './model.ts'
import { ActivePresenter, Program, UnrestrictedRead, WarningSink } from './program.ts'

export class Request extends Data.Class<{
  readonly input: string | undefined
  readonly output: string | undefined
  readonly text: string | undefined
  readonly settings: Readonly<Record<string, unknown>>
  readonly present: boolean
}> {}

const settingsOf = (program: Program): ReadonlyArray<Setting<unknown>> => program.settings

export const resolveSettings: (
  program: Program,
  given: Readonly<Record<string, unknown>>,
) => Effect.Effect<Readonly<Record<string, unknown>>, Fault> = Effect.fnUntraced(function* (
  program: Program,
  given: Readonly<Record<string, unknown>>,
) {
  const known = settingsOf(program)
  const keys = new Set(known.map((setting) => setting.key))
  const stray = Object.keys(given).find((key) => !keys.has(key))
  if (stray !== undefined) {
    return yield* fault('unknown-setting', `unknown setting "${stray}"`, stray, `known: ${[...keys].join(', ')}`)
  }
  const entries = yield* Effect.forEach(known, (setting) =>
    Schema.decodeUnknownEffect(Schema.toType(setting.codec))(given[setting.key] ?? setting.fallback).pipe(
      Effect.catch((typed) =>
        Schema.decodeUnknownEffect(setting.codec)(given[setting.key] ?? setting.fallback).pipe(
          Effect.mapError(() => typed),
        ),
      ),
      Effect.map((decoded) => [setting.key, decoded] as const),
      Effect.mapError((issue) =>
        fault('invalid-setting', `invalid value for "${setting.key}"`, setting.key, String(issue)),
      ),
    ),
  )
  return Object.fromEntries(entries)
})

const fault = (code: string, message: string, subject: string, hint: string): Fault =>
  new Fault({ code, message, subject, hint })

const measure = (text: string): { readonly bytes: number; readonly chars: number; readonly lines: number } => ({
  bytes: Buffer.byteLength(text),
  chars: text.length,
  lines: new Lines(text).size,
})

const defaultTarget = (path: string): string => {
  const extension = extname(path)
  return join(dirname(path), `${basename(path, extension)}_${extension}`)
}

class Origin extends Data.Class<{
  readonly text: string
  readonly scope: string
  readonly identity: string
  readonly target: string | undefined
}> {}

const origin = Effect.fnUntraced(function* (program: Program, request: Request, root: string) {
  if (request.text !== undefined)
    return new Origin({
      text: request.text.replace(/\r\n?/g, '\n'),
      scope: root,
      identity: '',
      target: request.output === undefined ? undefined : resolve(root, request.output),
    })
  if (request.input !== undefined && request.input !== '-') {
    const source = yield* program.open(request.input).pipe(Effect.provideService(UnrestrictedRead, true))
    if (source.tag === 'asset')
      return yield* fault('binary', `${request.input} looks binary`, request.input, 'only text files can be expanded')
    const target =
      request.output === undefined ? defaultTarget(resolve(root, request.input)) : resolve(root, request.output)
    return new Origin({ text: source.text, scope: source.scope, identity: source.identity, target })
  }
  if (process.stdin.isTTY)
    return yield* fault('no-input', 'nothing to expand', '', 'pipe text into uncat or pass a file path')
  const text = yield* Effect.tryPromise({
    try: () => readAll(process.stdin),
    catch: (cause) => fault('stdin', `cannot read standard input: ${String(cause)}`, '', ''),
  })
  return new Origin({
    text: text.replace(/\r\n?/g, '\n'),
    scope: root,
    identity: '',
    target: request.output === undefined ? undefined : resolve(root, request.output),
  })
})

const persist = Effect.fnUntraced(function* (program: Program, text: string, target: string) {
  const shards = yield* program.split(text)
  return yield* Effect.forEach(shards, (shard, index) =>
    Effect.gen(function* () {
      const path = program.name(target, index + 1, shards.length)
      yield* Effect.tryPromise({
        try: () => writeFile(path, shard),
        catch: (cause) => fault('write', `cannot write ${path}: ${String(cause)}`, path, 'check the output directory'),
      })
      const stats = measure(shard)
      yield* program.observe(
        new Signal({
          kind: 'write',
          id: path,
          parent: '',
          label: path,
          depth: 0,
          bytes: stats.bytes,
          detail: `${index + 1}/${shards.length}`,
        }),
      )
      return [new OutputFile({ path, ...stats }), shard] as const
    }),
  )
})

export const run: (program: Program, request: Request) => Effect.Effect<Outcome, Fault> = Effect.fnUntraced(function* (
  program: Program,
  request: Request,
) {
  const started = yield* Clock.currentTimeMillis
  const settings = yield* resolveSettings(program, request.settings)
  const bootstrap = new Ambient.Frame({ correlationId: 'u', scope: '', root: '', depth: 0, lineage: [], settings })
  const presenter = yield* program.selectPresenter().pipe(Effect.provideService(Ambient.Current, bootstrap))
  const root = yield* program.workdir(process.cwd()).pipe(Effect.provideService(Ambient.Current, bootstrap))
  const frame = new Ambient.Frame({ correlationId: 'u', scope: root, root, depth: 0, lineage: [], settings })
  const active = request.present ? presenter : undefined
  const warnings: Array<Warning> = []
  const outcome = yield* Effect.gen(function* () {
    const input = yield* origin(program, request, root)
    yield* program.beforeRun(input.target)
    return yield* Effect.gen(function* () {
      yield* program.observe(
        new Signal({
          kind: 'begin',
          id: 'u',
          parent: '',
          label: input.target ?? 'stdout',
          depth: 0,
          bytes: Buffer.byteLength(input.text, 'utf8'),
          detail: '',
        }),
      )
      const attested = yield* program.attest(input.text)
      const tree = yield* expand(program, input.text)
      const planned = yield* program.planAssets(tree, attested, input.target)
      const needsSkeleton = !request.present || presenter.skeleton
      const [rendered, skeleton] = yield* Effect.all([
        render(program, tree, attested),
        needsSkeleton
          ? program.tree(tree, attested).pipe(
              Effect.provideService(WarningSink, undefined),
              Effect.provideService(ActivePresenter, undefined),
            )
          : Effect.succeed(''),
      ]).pipe(planned.provide)
      const text = yield* program.finalize(rendered)
      if (input.target !== undefined) yield* program.materializeAssets(planned.assets)
      const written = input.target === undefined ? [] : yield* persist(program, text, input.target)
      const chunks =
        input.target === undefined
          ? program.chunks(text)
          : written.flatMap(([file, shard]) =>
              program.chunks(shard).map((chunk) => new Chunk({ ...chunk, file: file.path })),
            )
      let sources = 0
      visit(tree, (_, branch) => {
        if (branch !== undefined) sources += 1
      })
      const elapsedMs = (yield* Clock.currentTimeMillis) - started
      const report = new Report({
        mode: request.present ? presenter.name : 'silent',
        skeleton,
        outputs: written.map(([file]) => file),
        assets: planned.assets,
        chunks,
        diagnostics: diagnostics(tree),
        warnings,
        sources,
        ...measure(text),
        elapsedMs,
      })
      yield* program.observe(
        new Signal({
          kind: 'end',
          id: 'u',
          parent: '',
          label: '',
          depth: 0,
          bytes: report.bytes,
          detail: `${elapsedMs}`,
        }),
      )
      return new Outcome({ text, report, toStdout: input.target === undefined })
    }).pipe(Ambient.within({ scope: input.scope, lineage: input.identity === '' ? [] : [input.identity] }))
  }).pipe(
    program.wrapRun,
    Effect.provideService(Ambient.Current, frame),
    Effect.provideService(ActivePresenter, active),
    Effect.provideService(WarningSink, warnings),
  )
  if (request.present) yield* presenter.present(outcome).pipe(Effect.provideService(Ambient.Current, frame))
  yield* program.afterRun(program, outcome).pipe(Effect.provideService(Ambient.Current, frame))
  return outcome
})

export const shared = (program: Program): Layer.Layer<never> =>
  program.layers.reduce((merged, layer) => Layer.merge(merged, layer), Layer.empty)

export const execute = (program: Program, request: Request): Effect.Effect<Outcome, Fault> =>
  run(program, request).pipe(Effect.provide(shared(program)))
