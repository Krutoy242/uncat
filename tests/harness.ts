/*
 * Shared harness for the law suites that runs effects inside an ambient frame
 * rooted at a scratch directory with every setting at its declared default,
 * optionally scoped to a nested working directory, so each law can override
 * only the settings it is actually about.
 */
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect, Layer, Scope } from 'effect'
import * as Ambient from '../src/kernel/ambient.ts'
import { expand, render } from '../src/program/engine.ts'
import { program } from '../src/program/synthesis.ts'
import { shared } from '../src/program/run.ts'

const ports: Layer.Layer<never> = shared(program)

export const defaults: Readonly<Record<string, unknown>> = Object.fromEntries(
  program.settings.map((setting) => [setting.key, setting.fallback]),
)

export const within =
  (root: string, settings: Readonly<Record<string, unknown>> = {}, scope: string = root) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(
        Ambient.Current,
        new Ambient.Frame({
          correlationId: 't',
          scope,
          root,
          depth: 0,
          lineage: [],
          settings: { ...defaults, shell: false, ...settings },
        }),
      ),
      Effect.provide(ports),
    )

export const expandText = (text: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const attested = yield* program.attest(text)
    return yield* render(program, yield* expand(program, text), attested)
  })

export const scratch: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), 'uncat-laws-')))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
)

export const plant = (root: string, files: Readonly<Record<string, string>>): Effect.Effect<void> =>
  Effect.promise(async () => {
    await Promise.all(
      Object.entries(files).map(async ([path, text]) => {
        const full = join(root, path)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, text)
      }),
    )
  })
