/*
 * Recognizes plain path references and owns reading files from disk, turning
 * a located path into a loaded source so that every other path-shaped syntax
 * can reuse a single reader instead of touching the filesystem itself.
 */
import { open as openFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Context, Deferred, Effect, Layer, Schema, SchemaGetter, Semaphore } from 'effect'
import * as mr from 'multi-integer-range'
import { Ambient } from '../kernel/index.ts'
import { Body, Fault, Source, identityOf, quoted } from '../program/model.ts'
import { Feature, UnrestrictedRead, defineFeature, owns, requirePort, resolved, whole } from '../program/program.ts'

const NAME = 'file'

const CHAR = String.raw`[\p{L}\p{N}_~+%@-]`

const LEAF = String.raw`\.?${CHAR}+(?:\.${CHAR}+)*`

const SEG = String.raw`(?:\.{1,2}|${LEAF})`

const DOTTED = String.raw`(?:\.${CHAR}+(?:\.${CHAR}+)*|${CHAR}+(?:\.${CHAR}+)+)`

const ANCHORED = String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|/)`

const PATH = String.raw`(?:${ANCHORED}(?:${SEG}[\\/])*${LEAF}|(?:${SEG}[\\/])*${DOTTED}(?:(?:[\\/]${SEG})*[\\/]${LEAF})?)(?![\p{L}\p{N}_~+%@\\/-]|\.${CHAR})`

class FileToken extends Schema.Class<FileToken>('uncat/file/FileToken')({
  path: Schema.String.check(
    Schema.isPattern(new RegExp(`^${PATH}$`, 'u'), {
      arbitraryConstraint: {
        patterns: [
          {
            source: '^\\.?[a-z0-9_-]{1,8}(?:/\\.?[a-z0-9_-]{1,8}){0,2}(?:\\.[a-z0-9]{1,4}){1,3}$',
            flags: '',
          },
          {
            source: '^[a-z0-9_-]{1,8}(?:\\.[a-z0-9]{1,4}){2,3}$',
            flags: '',
          },
          {
            source: '^\\.[a-z0-9_-]{1,8}(?:/\\.[a-z0-9_-]{1,8}){0,2}$',
            flags: '',
          },
          {
            source: '^\\.[a-z0-9_-]{1,8}(?:/[a-z0-9_-]{1,8}){0,2}(?:\\.[a-z0-9]{1,4})?$',
            flags: '',
          },
          {
            source: '^\\./[a-z0-9_-]{1,8}(?:/[a-z0-9_-]{1,8}){0,2}$',
            flags: '',
          },
          {
            source: '^\\./\\.?[a-z0-9_-]{1,8}(?:/[a-z0-9_-]{1,8}){0,2}(?:\\.[a-z0-9]{1,4})?$',
            flags: '',
          },
          {
            source: '^\\.\\./[a-z0-9_-]{1,8}(?:\\.[a-z0-9]{1,4}){1,2}$',
            flags: '',
          },
          {
            source: '^\\.\\./\\.\\./[a-z0-9_-]{1,8}(?:\\.[a-z0-9]{1,4}){1,2}$',
            flags: '',
          },
          {
            source: '^[a-z0-9_-]{1,8}/\\.\\./[a-z0-9_-]{1,8}\\.[a-z0-9]{1,4}$',
            flags: '',
          },
        ],
      },
    }),
  ),
}) {}

const syntaxCodec = Schema.String.pipe(
  Schema.decodeTo(FileToken, {
    decode: SchemaGetter.transform((path: string) => ({ path })),
    encode: SchemaGetter.transform((token: { readonly path: string }) => token.path),
  }),
)

const normalizeLf = (raw: string): string => (raw.includes('\r') ? raw.replace(/\r\n?/g, '\n') : raw)

const SNIFF_BYTES = 8_192

const MAX_OPEN_READS = 32

class ReadContent {
  readonly text: string
  readonly skipped: number
  readonly skippedAt: number
  constructor(text: string, skipped: number, skippedAt = 0) {
    this.text = text
    this.skipped = skipped
    this.skippedAt = skippedAt
  }
}

class CachedRead {
  readonly ok: boolean
  readonly text: string
  readonly skipped: number
  readonly skippedAt: number
  readonly code: string
  readonly cause: string
  constructor(ok: boolean, text: string, skipped: number, skippedAt: number, code: string, cause: string) {
    this.ok = ok
    this.text = text
    this.skipped = skipped
    this.skippedAt = skippedAt
    this.code = code
    this.cause = cause
  }
}

const ReadCache: Context.Reference<Map<string, Deferred.Deferred<CachedRead | undefined>> | undefined> =
  Context.Reference<Map<string, Deferred.Deferred<CachedRead | undefined>> | undefined>('uncat/file/ReadCache', {
    defaultValue: () => undefined,
  })

const failure = (code: string, path: string, message: string, hint: string): Fault =>
  new Fault({ code, message, subject: path, hint })

const faultFromCached = (entry: CachedRead, subject: string): Fault =>
  entry.code === 'is-directory'
    ? failure('is-directory', subject, `${subject} is a directory`, 'add a trailing slash to include its tree')
    : entry.code === 'binary'
      ? failure('binary', subject, `${subject} looks binary`, 'only text files can be expanded')
      : failure('unreadable', subject, `cannot read ${subject}`, entry.cause)

class FilePort extends Context.Service<FilePort>()('uncat/file/FilePort', {
  make: Effect.map(Semaphore.make(MAX_OPEN_READS), (semaphore) => ({
    canonical: (path: string): Effect.Effect<string> => Effect.promise(() => realpath(path).catch(() => path)),
    exists: (path: string): Effect.Effect<boolean> =>
      Effect.promise(() =>
        stat(path).then(
          () => true,
          () => false,
        ),
      ),
    read: (path: string, subject: string, maxBytes: number): Effect.Effect<ReadContent, Fault> =>
      semaphore.withPermits(1)(
        Effect.tryPromise({
          try: async () => {
            const handle = await openFile(path, 'r')
            try {
              const info = await handle.stat()
              if (info.isDirectory()) {
                throw failure(
                  'is-directory',
                  subject,
                  `${subject} is a directory`,
                  'add a trailing slash to include its tree',
                )
              }
              if (info.size === 0) return new ReadContent('', 0, 0)
              const probeLen = Math.min(info.size, SNIFF_BYTES)
              const probe = Buffer.allocUnsafe(probeLen)
              const { bytesRead } = await handle.read(probe, 0, probeLen, 0)
              if (probe.subarray(0, bytesRead).includes(0)) {
                throw failure('binary', subject, `${subject} looks binary`, 'only text files can be expanded')
              }
              if (info.size <= maxBytes) {
                if (bytesRead === info.size) {
                  return new ReadContent(normalizeLf(probe.subarray(0, bytesRead).toString('utf8')), 0, 0)
                }
                const full = Buffer.allocUnsafe(info.size)
                probe.copy(full, 0, 0, bytesRead)
                let offset = bytesRead
                while (offset < info.size) {
                  const chunk = await handle.read(full, offset, info.size - offset, offset)
                  if (chunk.bytesRead === 0) break
                  offset += chunk.bytesRead
                }
                return new ReadContent(normalizeLf(full.subarray(0, offset).toString('utf8')), 0, 0)
              }
              const half = Math.max(SNIFF_BYTES, Math.floor(maxBytes / 2))
              const head = Buffer.allocUnsafe(half)
              const headInit = Math.min(bytesRead, half)
              probe.copy(head, 0, 0, headInit)
              let headRead = headInit
              while (headRead < half) {
                const chunk = await handle.read(head, headRead, half - headRead, headRead)
                if (chunk.bytesRead === 0) break
                headRead += chunk.bytesRead
              }
              const tailStart = Math.max(headRead, info.size - half)
              const tailLen = info.size - tailStart
              const tail = Buffer.allocUnsafe(tailLen)
              let tailRead = 0
              while (tailRead < tailLen) {
                const chunk = await handle.read(tail, tailRead, tailLen - tailRead, tailStart + tailRead)
                if (chunk.bytesRead === 0) break
                tailRead += chunk.bytesRead
              }
              const omitted = tailStart - headRead
              if (omitted <= 0) {
                return new ReadContent(
                  normalizeLf(
                    Buffer.concat([head.subarray(0, headRead), tail.subarray(0, tailRead)]).toString('utf8'),
                  ),
                  0,
                  0,
                )
              }
              const headText = normalizeLf(head.subarray(0, headRead).toString('utf8').replace(/\uFFFD+$/, ''))
              const tailText = normalizeLf(tail.subarray(0, tailRead).toString('utf8').replace(/^\uFFFD+/, ''))
              return new ReadContent(`${headText}\n${tailText}`, omitted, headText.length + 1)
            } finally {
              await handle.close()
            }
          },
          catch: (cause) =>
            cause instanceof Fault
              ? cause
              : String(cause).includes('EISDIR')
                ? failure(
                    'is-directory',
                    subject,
                    `${subject} is a directory`,
                    'add a trailing slash to include its tree',
                  )
                : failure('unreadable', subject, `cannot read ${subject}`, String(cause)),
        }),
      ),
  })),
}) {
  static readonly layer: Layer.Layer<FilePort> = Layer.unwrap(Effect.sync(() => Layer.effect(FilePort, FilePort.make)))
}

const expandHome = (path: string): string =>
  path === '~' || path.startsWith('~/') || path.startsWith('~\\') ? join(homedir(), path.slice(1)) : path

const display = (root: string, path: string): string => {
  const shown = relative(root, path)
  return (shown === '' ? '.' : shown).split(sep).join('/')
}

const readCached = Effect.fnUntraced(function* (
  port: Context.Service.Shape<typeof FilePort>,
  located: string,
  subject: string,
  maxBytes: number,
): Effect.fn.Return<ReadContent, Fault> {
  const cache = yield* ReadCache
  const load = port.read(located, subject, maxBytes)
  if (cache === undefined) return yield* load
  const key = `${located}\0${maxBytes}`
  const unwrap = (entry: CachedRead): Effect.Effect<ReadContent, Fault> =>
    entry.ok
      ? Effect.succeed(new ReadContent(entry.text, entry.skipped, entry.skippedAt))
      : Effect.fail(faultFromCached(entry, subject))
  while (true) {
    const existing = cache.get(key)
    if (existing !== undefined) {
      const entry = yield* Deferred.await(existing)
      if (entry === undefined) continue
      return yield* unwrap(entry)
    }
    const deferred = yield* Deferred.make<CachedRead | undefined>()
    if (cache.has(key)) continue
    cache.set(key, deferred)
    const settled = yield* Effect.uninterruptibleMask((restore) =>
      restore(load).pipe(
        Effect.match({
          onSuccess: (content) => new CachedRead(true, content.text, content.skipped, content.skippedAt, '', ''),
          onFailure: (err) => new CachedRead(false, '', 0, 0, err.code, err.hint),
        }),
        Effect.onExit((exit) =>
          exit._tag === 'Success'
            ? Deferred.succeed(deferred, exit.value)
            : Effect.sync(() => {
                if (cache.get(key) === deferred) cache.delete(key)
              }).pipe(Effect.andThen(Deferred.succeed(deferred, undefined))),
        ),
      ),
    )
    return yield* unwrap(settled)
  }
})

export const feature: Feature = defineFeature({
  name: NAME,
  syntaxCodec,
  refine: (self, base) => ({
    layers: [...base.layers, FilePort.layer],
    wrapRun: (effect) =>
      Effect.suspend(() => base.wrapRun(effect).pipe(Effect.provideService(ReadCache, new Map()))),
    validate: Effect.fnUntraced(function* (node, source, requested): Effect.fn.Return<void, Fault> {
      yield* base.validate(node, source, requested)
      if ((source.skipped ?? 0) > 0 && !mr.equals(requested, whole)) {
        return yield* failure(
          'read-truncated',
          source.label,
          `cannot slice ${source.label}: ${source.skipped} bytes were skipped on read`,
          'raise --total-limit above the file size to slice line ranges accurately',
        )
      }
      return undefined
    }),
    bodies: [
      ...base.bodies,
      new Body({
        feature: NAME,
        sigil: '@',
        pattern: PATH,
        accepts: ['lead', 'prefix', 'suffix'],
        priority: 10,
        label: quoted,
        codec: syntaxCodec,
        description: 'File content',
        samples: [new FileToken({ path: 'file.txt' })],
      }),
    ],
    locate: (path) =>
      Effect.gen(function* () {
        const frame = yield* Ambient.Current
        const port = yield* requirePort(FilePort)
        const target = expandHome(path)
        const candidate = isAbsolute(target) ? target : resolve(frame.root, target)
        return (yield* port.exists(candidate)) ? yield* port.canonical(candidate) : yield* base.locate(path)
      }),
    open: Effect.fnUntraced(function* (path: string): Effect.fn.Return<Source, Fault> {
      const frame = yield* Ambient.Current
      const port = yield* requirePort(FilePort)
      const located = yield* self.locate(path)
      if (located === undefined)
        return yield* new Fault({ code: 'not-found', message: `cannot find ${path}`, subject: path, hint: '', miss: true })
      const maxBytes = (yield* UnrestrictedRead) ? Infinity : yield* self.readLimit()
      const content = yield* readCached(port, located, path, maxBytes)
      if (content.text.includes('\u0000'))
        return yield* failure('binary', path, `${path} looks binary`, 'only text files can be expanded')
      return new Source({
        tag: 'file',
        attrs: [['path', display(frame.root, located)]],
        identity: identityOf('file', located),
        label: path,
        scope: dirname(located),
        kind: extname(located).slice(1).toLowerCase(),
        text: content.text,
        extent: whole,
        ...(content.skipped > 0 ? { skipped: content.skipped, skippedAt: content.skippedAt } : {}),
      })
    }),
    openTarget: (target) => Effect.map(self.open(target), (source) => [source]),
    interpret: (node) =>
      owns(NAME)(node) && Schema.is(FileToken)(node.payload)
        ? Effect.map(self.open(node.payload.path), resolved)
        : base.interpret(node),
  }),
})
