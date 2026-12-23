/*
 * Binary asset support that intercepts supported image and document files,
 * emits self-closing asset references, and materializes collision-free
 * symlinks alongside the written bundle shards.
 */
import { lstat, realpath, stat, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { platform } from 'node:process'
import { Context, Effect, Exit, Layer, Predicate } from 'effect'
import * as mr from 'multi-integer-range'
import { Ambient } from '../kernel/index.ts'
import { merge, visit } from '../program/engine.ts'
import { AssetFile, Branch, Expansion, Fault, Occurrence, Payload, Source, flag, identityOf } from '../program/model.ts'
import { Feature, defineFeature, requirePort, whole } from '../program/program.ts'

const NAME = 'assets'

const SUPPORTED: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'pdf',
  'docx',
  'xlsx',
  'pptx',
])

const assets = flag({
  key: NAME,
  alias: 'a',
  description: 'Symlink supported binary files alongside the output bundle',
  fallback: false,
})

const materialize = flag({
  key: 'materialize',
  description: 'Materialize asset symlinks on disk during the run',
  fallback: true,
})

const AssetContext: Context.Reference<ReadonlyMap<string, AssetFile>> = Context.Reference<
  ReadonlyMap<string, AssetFile>
>('uncat/assets/AssetContext', {
  defaultValue: () => new Map(),
})

const errorCodeOf = (cause: unknown): string =>
  Predicate.isObject(cause) && Predicate.hasProperty(cause, 'code') && Predicate.isString(cause.code) ? cause.code : ''

const failure = (code: string, subject: string, message: string, hint: string): Fault =>
  new Fault({ code, message, subject, hint })

class AssetPort extends Context.Service<AssetPort>()('uncat/assets/AssetPort', {
  make: Effect.sync(() => ({
    stat: (path: string): Effect.Effect<{ readonly directory: boolean; readonly size: number } | undefined> =>
      Effect.promise(() =>
        stat(path).then(
          (info) => ({ directory: info.isDirectory(), size: info.size }),
          () => undefined,
        ),
      ),
    symlink: (target: string, link: string): Effect.Effect<boolean, Fault> =>
      Effect.tryPromise({
        try: async () => {
          const linkDir = await realpath(dirname(link)).catch(() => resolve(dirname(link)))
          const normalizedLink = join(linkDir, basename(link))
          const same = await realpath(target).then(
            (resolvedTarget) =>
              platform === 'win32'
                ? resolvedTarget.toLowerCase() === normalizedLink.toLowerCase()
                : resolvedTarget === normalizedLink,
            () => false,
          )
          if (same) return false
          const existing = await lstat(link).catch((cause) => {
            if (errorCodeOf(cause) === 'ENOENT') return undefined
            throw cause
          })
          if (existing !== undefined) {
            if (!existing.isSymbolicLink()) {
              throw failure(
                'asset-exists',
                link,
                `cannot overwrite non-symlink ${link}`,
                'remove the existing file or choose another output path',
              )
            }
            await unlink(link)
          }
          await symlink(target, link, platform === 'win32' ? 'file' : undefined)
          return true
        },
        catch: (cause) => {
          if (cause instanceof Fault) return cause
          const code = errorCodeOf(cause)
          if (platform === 'win32' && code === 'EPERM') {
            return failure(
              'symlink-permission',
              link,
              `cannot create symlink ${link}: Developer Mode required on Windows`,
              'enable Windows Developer Mode or run elevated',
            )
          }
          return failure(
            'symlink',
            link,
            `cannot create symlink ${link}: ${cause instanceof Error ? cause.message : String(cause)}`,
            'check target path and directory permissions',
          )
        },
      }),
    unlink: (link: string): Effect.Effect<void> => Effect.promise(() => unlink(link).catch(() => undefined)),
  })),
}) {
  static readonly layer: Layer.Layer<AssetPort> = Layer.unwrap(Effect.sync(() => Layer.effect(AssetPort, AssetPort.make)))
}

const display = (root: string, path: string): string => {
  const shown = relative(root, path)
  return (shown === '' ? '.' : shown).split(sep).join('/')
}

const bytesOf = (source: Source): number => {
  const raw = source.attrs.find(([key]) => key === 'bytes')?.[1]
  const parsed = raw === undefined ? 0 : Number(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

const prefixOf = (target: string): string => {
  const stem = basename(target, extname(target))
  return stem.endsWith('_') ? stem : `${stem}_`
}

const nextName = (prefix: string, sourcePath: string, used: Set<string>): string => {
  const base = basename(sourcePath)
  const ext = extname(base)
  const stem = ext === '' ? base : base.slice(0, -ext.length)
  let candidate = `${prefix}${base}`
  let counter = 2
  while (used.has(candidate.toLowerCase())) {
    candidate = `${prefix}${stem}_${counter}${ext}`
    counter += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

const fallbackName = (source: Source): string => basename(source.identity.slice('asset:'.length))

export const feature: Feature = defineFeature({
  name: NAME,
  requires: ['file', 'envelope', 'truncate'],
  refine: (self, base) => ({
    layers: [...base.layers, AssetPort.layer],
    settings: [...base.settings, assets, materialize],
    beforeRun: Effect.fnUntraced(function* (target: string | undefined): Effect.fn.Return<void, Fault> {
      yield* base.beforeRun(target)
      if ((yield* assets.read) && (yield* materialize.read) && target === undefined) {
        return yield* failure(
          'assets-require-output',
          '',
          '--assets requires an output file path',
          'pass an input file or an explicit output path instead of stdout',
        )
      }
      return undefined
    }),
    open: (path) =>
      Effect.gen(function* () {
        if (!(yield* assets.read)) return yield* base.open(path)
        const located = yield* self.locate(path)
        if (located === undefined) return yield* base.open(path)
        const port = yield* requirePort(AssetPort)
        const info = yield* port.stat(located)
        if (info === undefined || info.directory) return yield* base.open(path)
        const kind = extname(located).slice(1).toLowerCase()
        if (!SUPPORTED.has(kind)) return yield* base.open(path)
        const frame = yield* Ambient.Current
        return new Source({
          tag: 'asset',
          attrs: [
            ['path', display(frame.root, located)],
            ['bytes', String(info.size)],
          ],
          identity: identityOf('asset', located),
          label: path,
          scope: dirname(located),
          kind,
          text: '',
          extent: whole,
        })
      }),
    validate: Effect.fnUntraced(function* (node, source, requested): Effect.fn.Return<void, Fault> {
      yield* base.validate(node, source, requested)
      if (source.tag === 'asset' && !mr.equals(requested, whole)) {
        return yield* failure(
          'asset-slice',
          source.label,
          `cannot slice binary asset ${source.label}`,
          'remove line ranges or #L anchors from binary asset tokens',
        )
      }
      return undefined
    }),
    onGlobFault: (fault) =>
      Effect.flatMap(base.onGlobFault(fault), (decision) =>
        decision === 'skip'
          ? Effect.succeed('skip')
          : Effect.map(assets.read, (enabled) => (enabled && fault.code === 'binary' ? 'skip' : 'fail')),
      ),
    planAssets: (root, attested, target) =>
      Effect.gen(function* () {
        if (!(yield* assets.read)) return yield* base.planAssets(root, attested, target)
        const occurrences: Array<Occurrence> = []
        const members = new Map<string, Array<Branch>>()
        visit(root, (expanded, branch) => {
          if (branch === undefined || !expanded.enveloped || branch.source.identity === '') return
          occurrences.push(new Occurrence({ identity: branch.source.identity, extent: branch.source.extent }))
          const group = members.get(branch.source.identity)
          if (group !== undefined) group.push(branch)
          else members.set(branch.source.identity, [branch])
        })
        const plan = self.plan(occurrences, attested)
        const claimed = new Set<string>()
        const needed = new Map<string, Source>()
        const rawNeeded = new Set<string>()
        const attestedWhole = new Set(
          attested.filter((item) => mr.subtract(whole, item.extent).length === 0).map((item) => item.identity),
        )
        const collect = (expansion: Expansion): void => {
          for (const expanded of expansion.nodes) {
            for (const branch of expanded.branches) {
              const { source } = branch
              if (source.tag === 'asset') {
                if (!expanded.enveloped) rawNeeded.add(source.identity)
                if (!needed.has(source.identity)) needed.set(source.identity, source)
                continue
              }
              if (!expanded.enveloped || source.identity === '') {
                if (branch.children !== undefined) collect(branch.children)
                continue
              }
              const planned = plan.get(source.identity)
              if (planned === undefined) {
                if (branch.children !== undefined) collect(branch.children)
                continue
              }
              if (claimed.has(source.identity) || planned.length === 0) continue
              claimed.add(source.identity)
              const merged = merge(members.get(source.identity) ?? [branch], source.text, planned)
              if (merged !== undefined) collect(merged)
            }
          }
        }
        collect(root)
        const folder = target === undefined ? undefined : dirname(target)
        const prefix = target === undefined ? 'asset_' : prefixOf(target)
        const used = new Set<string>()
        const planned = new Map<string, AssetFile>()
        const ordered: Array<AssetFile> = []
        for (const [id, source] of needed) {
          if (!rawNeeded.has(id) && attestedWhole.has(id)) continue
          const sourcePath = id.slice('asset:'.length)
          const name = nextName(prefix, sourcePath, used)
          const entry = new AssetFile({
            source: sourcePath,
            path: folder === undefined ? name : join(folder, name),
            name,
            bytes: bytesOf(source),
          })
          planned.set(id, entry)
          ordered.push(entry)
        }
        return {
          assets: ordered,
          provide: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
            Effect.provideService(effect, AssetContext, planned),
        }
      }),
    materializeAssets: (items) =>
      Effect.gen(function* () {
        yield* base.materializeAssets(items)
        if (!(yield* materialize.read) || items.length === 0) return
        const port = yield* requirePort(AssetPort)
        const created: Array<string> = []
        for (const asset of items) {
          const result = yield* Effect.exit(port.symlink(asset.source, asset.path))
          if (Exit.isFailure(result)) {
            for (const prior of created) yield* port.unlink(prior)
            yield* Effect.failCause(result.cause)
          }
          if (Exit.isSuccess(result) && result.value) created.push(asset.path)
        }
      }),
    payload: (source, body) =>
      Effect.gen(function* () {
        if (source.tag !== 'asset') return yield* base.payload(source, body)
        const map = yield* AssetContext
        const planned = map.get(source.identity)
        const name = planned?.name ?? fallbackName(source)
        const bytes = planned?.bytes ?? bytesOf(source)
        return new Payload({
          attrs: [
            ['file', name],
            ['bytes', String(bytes)],
          ],
          body: name,
          hidden: 0,
        })
      }),
    envelope: (source, payload) => {
      if (source.tag !== 'asset') return base.envelope(source, payload)
      return base.envelope(
        new Source({
          ...source,
          attrs: source.attrs.filter(([key]) => key !== 'bytes'),
        }),
        new Payload({
          attrs: payload.attrs.filter(([key]) => key !== 'line-count' && key !== 'char-count'),
          body: '',
          hidden: 0,
        }),
      )
    },
  }),
})
