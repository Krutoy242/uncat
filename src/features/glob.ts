/*
 * Glob tokens that fan out into one source per matching file, honouring
 * ignore rules unless the pattern is anchored explicitly, and lending a time,
 * directory and entry budgeted filesystem walk to every feature that needs to
 * enumerate files, breadth-first so drive roots stay useful when truncated.
 */
import { Dirent, readdir } from 'node:fs'
import { readdir as list, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context, Effect, Layer, Predicate, Schema, SchemaGetter } from 'effect'
import ignore from 'ignore'
import { glob } from 'tinyglobby'
import { Ambient } from '../kernel/index.ts'
import { Body, Fault, quoted, WalkOptions, WalkResult } from '../program/model.ts'
import { Feature, defineFeature, owns, requirePort } from '../program/program.ts'

const NAME = 'glob'

const CHAR = String.raw`[\p{L}\p{N}_~+%@*?\[\]-]`

const ATOM = String.raw`(?:${CHAR}|\{[^{}\s]*\}|\.(?=[\p{L}\p{N}_~+%@*?\[{./-])|/(?=[\p{L}\p{N}_~+%@*?\[{.-]))`

const PATTERN = String.raw`(?!\[)(?=(?:[A-Za-z]:(?=[\\/]))?${ATOM}*?[*?{\[])(?:[A-Za-z]:(?=[\\/]))?${ATOM}+`

const LIMIT = 5_000

const DRIVE = /^[A-Za-z]:[\\/]/

const HARD: ReadonlySet<string> = new Set(['.git', 'node_modules'])

const ignoredBy = (pattern: string): ReadonlySet<string> => {
  const segments = pattern.split(/[\\/]/)
  return new Set([...HARD].filter((name) => !segments.includes(name)))
}

const isInside = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

type Matcher = ReturnType<typeof ignore>

/*
 * Ignore knowledge for one walk: ancestor .gitignore matchers loaded once at
 * start plus per-directory matchers loaded only when readdir actually reports
 * a .gitignore entry, so huge trees never pay for rules that do not exist.
 */
class Rules {
  private readonly matchers: Array<[string, Matcher]> = []
  private readonly seen = new Map<string, Promise<Matcher | null>>()

  private load(directory: string): Promise<Matcher | null> {
    const pending = this.seen.get(directory)
    if (pending !== undefined) return pending
    const started = readFile(join(directory, '.gitignore'), 'utf8')
      .then((text) => {
        const matcher = ignore().add(text)
        this.matchers.push([directory, matcher])
        return matcher
      })
      .catch(() => null)
    this.seen.set(directory, started)
    return started
  }

  static async create(root: string, from: string, respect: boolean): Promise<Rules> {
    const rules = new Rules()
    if (!respect) return rules
    for (let current = resolve(from); ; current = dirname(current)) {
      await rules.load(current)
      if (current === root || dirname(current) === current || !isInside(root, current)) break
    }
    return rules
  }

  async adopt(directory: string, entries: ReadonlyArray<Dirent>): Promise<void> {
    if (!entries.some((entry) => entry.isFile() && entry.name === '.gitignore')) return
    await this.load(directory)
  }

  keeps(directory: string, name: string, folder: boolean): boolean {
    const full = join(directory, name)
    return this.matchers.every(([base, matcher]) => {
      const rel = relative(base, full).split(sep).join('/')
      return rel.startsWith('..') || isAbsolute(rel) || rel === '' || !matcher.ignores(folder ? `${rel}/` : rel)
    })
  }
}

type Budget = {
  readonly deadline: number
  visited: number
  entries: number
  truncated: boolean
}

/*
 * Level-by-level enumeration for whole-tree patterns, bounded on files,
 * directories, entries and wall-clock time, that still records every folder
 * it sees so a truncated drive root renders its full top-level shape.
 */
const breadth = async (options: WalkOptions, cwd: string, root: string, respect: boolean): Promise<WalkResult> => {
  const rules = await Rules.create(root, cwd, respect)
  const files: Array<string> = []
  const directories: Array<string> = []
  const budget: Budget = { deadline: performance.now() + options.timeoutMs, visited: 0, entries: 0, truncated: false }
  let frontier: ReadonlyArray<string> = [resolve(cwd)]
  while (frontier.length > 0 && !budget.truncated) {
    const wave = frontier
    const next: Array<string> = []
    for (let index = 0; index < wave.length; index += 1) {
      if (budget.truncated || budget.visited >= options.maxDirs || performance.now() >= budget.deadline) {
        budget.truncated = true
        break
      }
      const dir = wave[index] ?? ''
      budget.visited += 1
      let entries: ReadonlyArray<Dirent> = []
      try {
        entries = await list(dir, { withFileTypes: true })
      } catch {
        continue
      }
      if (respect) await rules.adopt(dir, entries)
      for (const entry of entries) {
        budget.entries += 1
        if (budget.entries > options.maxEntries || performance.now() >= budget.deadline) {
          budget.truncated = true
          break
        }
        if (entry.isSymbolicLink()) continue
        if (HARD.has(entry.name)) continue
        if (respect && !rules.keeps(dir, entry.name, entry.isDirectory())) continue
        if (entry.isDirectory()) {
          directories.push(join(dir, entry.name))
          next.push(join(dir, entry.name))
        } else if (entry.isFile()) {
          if (files.length >= options.limit) {
            budget.truncated = true
            break
          }
          files.push(join(dir, entry.name))
        }
      }
    }
    if (budget.truncated) directories.push(...wave)
    frontier = next
  }
  return new WalkResult({ files: files.toSorted(), directories: directories.toSorted(), truncated: budget.truncated })
}

type ReaddirCallback = (error: NodeJS.ErrnoException | null, entries: ReadonlyArray<Dirent>) => void

const isCallback = (value: unknown): value is ReaddirCallback => Predicate.isFunction(value)

const passthrough = (args: ReadonlyArray<unknown>): unknown => {
  const callback = [args[2], args[1], args[0]].find(isCallback)
  if (isCallback(callback)) callback(null, [])
  return undefined
}

/*
 * Pattern-matched enumeration through tinyglobby, with the callback readdir
 * proxied so entry, directory and time budgets abort the crawl even while a
 * slow drive read is in flight, and ignored folders pruned before tinyglobby
 * descends into them, keeping drive-sized globs instant and bounded.
 */
const patterned = async (options: WalkOptions, pattern: string, cwd: string, root: string): Promise<WalkResult> => {
  const rules = await Rules.create(root, cwd, options.respect)
  const ignored = ignoredBy(pattern)
  const controller = new AbortController()
  const budget: Budget = { deadline: performance.now() + options.timeoutMs, visited: 0, entries: 0, truncated: false }
  const budgeted: typeof readdir = new Proxy(readdir, {
    apply(_target, _thisArg, rawArgs: ReadonlyArray<unknown>) {
      const args: ReadonlyArray<unknown> = rawArgs
      const callback = args[2] ?? args[1]
      if (!isCallback(callback)) return passthrough(args)
      const deliver: ReaddirCallback = (error, entries) => callback(error, entries)
      const dir = Predicate.isString(args[0]) ? args[0] : '.'
      if (controller.signal.aborted) {
        deliver(null, [])
        return undefined
      }
      budget.visited += 1
      if (budget.visited > options.maxDirs || performance.now() >= budget.deadline) {
        budget.truncated = true
        controller.abort()
        deliver(null, [])
        return undefined
      }
      void (async () => {
        let entries: ReadonlyArray<Dirent> = []
        try {
          entries = await list(dir, { withFileTypes: true })
        } catch {
          deliver(null, [])
          return
        }
        if (options.respect) await rules.adopt(dir, entries)
        const kept: Array<Dirent> = []
        for (const entry of entries) {
          budget.entries += 1
          if (budget.entries > options.maxEntries || performance.now() >= budget.deadline) {
            budget.truncated = true
            controller.abort()
            break
          }
          if (entry.isSymbolicLink()) continue
          if (ignored.has(entry.name)) continue
          if (options.respect && !rules.keeps(dir, entry.name, entry.isDirectory())) continue
          kept.push(entry)
        }
        deliver(null, budget.truncated ? [] : kept)
      })()
      return undefined
    },
  })
  let matched: ReadonlyArray<string> = []
  try {
    matched = await glob(pattern, {
      cwd,
      absolute: true,
      dot: true,
      expandDirectories: false,
      followSymbolicLinks: false,
      ignore: [...ignored].map((name) => `**/${name}/**`),
      signal: controller.signal,
      fs: { readdir: budgeted },
    })
  } catch (error) {
    if (!controller.signal.aborted && !budget.truncated) throw error
    budget.truncated = true
  }
  return new WalkResult({
    files: matched.slice(0, options.limit).toSorted(),
    directories: [],
    truncated: budget.truncated || matched.length > options.limit,
  })
}

class GlobToken extends Schema.Class<GlobToken>('uncat/glob/GlobToken')({
  pattern: Schema.String.check(
    Schema.isPattern(new RegExp(`^${PATTERN}$`, 'u'), {
      arbitraryConstraint: {
        patterns: [{ source: '^\\.?[a-z0-9_-]{1,8}/(?:\\*\\*/)?\\*\\.[a-z]{1,3}$', flags: '' }],
      },
    }),
  ),
}) {}

const syntaxCodec = Schema.String.pipe(
  Schema.decodeTo(GlobToken, {
    decode: SchemaGetter.transform((pattern: string) => ({ pattern })),
    encode: SchemaGetter.transform((token: { readonly pattern: string }) => token.pattern),
  }),
)

class GlobPort extends Context.Service<GlobPort>()('uncat/glob/GlobPort', {
  make: Effect.sync(() => ({
    walk: (pattern: string, cwd: string, root: string, options: WalkOptions): Effect.Effect<WalkResult, Fault> =>
      Effect.tryPromise({
        try: async () =>
          pattern === '**/*' && options.breadthFirst
            ? await breadth(options, cwd, root, options.respect)
            : await patterned(options, pattern, cwd, root),
        catch: (cause) =>
          new Fault({ code: 'glob', message: `cannot walk ${pattern}`, subject: pattern, hint: String(cause) }),
      }),
  })),
}) {
  static readonly layer: Layer.Layer<GlobPort> = Layer.unwrap(Effect.sync(() => Layer.effect(GlobPort, GlobPort.make)))
}

const anchored = (pattern: string): boolean => pattern.startsWith('./')

const splitAbsolute = (pattern: string): readonly [string, string] | undefined => {
  if (DRIVE.test(pattern)) {
    const tail = pattern.slice(3).replaceAll('\\', '/').replace(/^\/+/, '')
    return [`${pattern.slice(0, 2)}/`, tail === '' ? '**/*' : tail]
  }
  if (isAbsolute(pattern)) {
    const tail = pattern.replace(/^\/+/, '')
    return ['/', tail === '' ? '**/*' : tail]
  }
  return undefined
}

export const feature: Feature = defineFeature({
  name: NAME,
  requires: ['file'],
  syntaxCodec,
  refine: (self, base) => ({
    layers: [...base.layers, GlobPort.layer],
    bodies: [
      ...base.bodies,
      new Body({
        feature: NAME,
        sigil: '@',
        pattern: PATTERN,
        accepts: ['lead', 'prefix'],
        priority: 15,
        label: quoted,
        codec: syntaxCodec,
        description: 'Glob respecting .gitignore (anchored ./ skips ignore)',
        samples: [new GlobToken({ pattern: 'path/**/*' }), new GlobToken({ pattern: './*' })],
      }),
    ],
    walk: (pattern, cwd, options) =>
      Effect.gen(function* () {
        const frame = yield* Ambient.Current
        const port = yield* requirePort(GlobPort)
        return yield* port.walk(pattern, cwd, frame.root, options)
      }),
    interpret: (node) => {
      const token = node.payload
      return owns(NAME)(node) && Schema.is(GlobToken)(token)
        ? Effect.gen(function* () {
            const frame = yield* Ambient.Current
            const { pattern } = token
            const options = new WalkOptions({
              limit: LIMIT + 1,
              maxDirs: 5_000,
              maxEntries: 50_000,
              timeoutMs: 5_000,
              breadthFirst: false,
              respect: !anchored(pattern),
            })
            const absolute = splitAbsolute(pattern)
            let result: WalkResult | undefined
            if (absolute === undefined && frame.scope !== frame.root) {
              result = yield* self.walk(pattern, frame.scope, options)
            }
            if (result === undefined || (result.files.length === 0 && !result.truncated)) {
              const [walkCwd, walkPattern] = absolute ?? [frame.root, pattern]
              result = yield* self.walk(walkPattern, walkCwd, options)
            }
            if (result.truncated || result.files.length > LIMIT) {
              return yield* new Fault({
                code: 'too-many',
                message:
                  result.files.length > LIMIT
                    ? `${pattern} matched more than ${LIMIT} files`
                    : `${pattern} exceeded the traversal budget`,
                subject: pattern,
                hint:
                  result.files.length > LIMIT
                    ? `narrow it below ${LIMIT} files`
                    : 'narrow the pattern or the directory it walks',
              })
            }
            if (result.files.length === 0) {
              return yield* new Fault({
                code: 'no-match',
                message: `${pattern} matched no files`,
                subject: pattern,
                hint: 'check the pattern or your ignore rules',
              })
            }
            const opened = yield* Effect.forEach(
              result.files,
              (file) =>
                self.open(resolve(file)).pipe(
                  Effect.map((source) => [source] as const),
                  Effect.catch((fault) =>
                    Effect.flatMap(self.onGlobFault(fault), (decision) =>
                      decision === 'skip' ? Effect.succeed([] as const) : Effect.fail(fault),
                    ),
                  ),
                ),
              { concurrency: 16 },
            )
            const kept = opened.flat()
            if (kept.length === 0) {
              return yield* new Fault({
                code: 'no-match',
                message: `${pattern} matched no supported files`,
                subject: pattern,
                hint: 'check the pattern or your ignore rules',
              })
            }
            return kept
          })
        : base.interpret(node)
    },
  }),
})