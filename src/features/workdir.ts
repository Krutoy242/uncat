/*
 * Working-root override that makes a run behave exactly as if uncat had been
 * started after changing into the given directory, for every path and shell.
 */
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Context, Effect, Layer, Schema } from 'effect'
import { Fault, value } from '../program/model.ts'
import { Feature, defineFeature, requirePort } from '../program/program.ts'

const dir = value({
  key: 'cwd',
  alias: 'C',
  description: 'Run as if uncat was started in <path>',
  placeholder: '<path>',
  codec: Schema.String,
  fallback: '',
})

class DirPort extends Context.Service<DirPort>()('uncat/workdir/DirPort', {
  make: Effect.sync(() => ({
    enter: (path: string): Effect.Effect<string, Fault> =>
      Effect.tryPromise({
        try: async () => {
          if (!(await stat(path)).isDirectory()) throw new Error('not a directory')
          return realpath(path)
        },
        catch: (cause) =>
          new Fault({ code: 'bad-cwd', message: `cannot enter ${path}`, subject: path, hint: String(cause) }),
      }),
  })),
}) {
  static readonly layer: Layer.Layer<DirPort> = Layer.unwrap(Effect.sync(() => Layer.effect(DirPort, DirPort.make)))
}

export const feature: Feature = defineFeature({
  name: 'workdir',
  refine: (_, base) => ({
    layers: [...base.layers, DirPort.layer],
    settings: [...base.settings, dir],
    workdir: (start) =>
      Effect.gen(function* () {
        const from = yield* base.workdir(start)
        const wanted = yield* dir.read
        if (wanted === '') return from
        const port = yield* requirePort(DirPort)
        return yield* port.enter(resolve(from, wanted))
      }),
  }),
})
