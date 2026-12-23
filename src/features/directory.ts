/*
 * Directory tokens marked by a trailing slash that render the folder as an
 * indented tree of its non-ignored entries, giving an agent the shape of a
 * project without dumping the contents of every file it contains.
 */
import { stat } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import { Context, Effect, Layer, Schema, SchemaGetter } from 'effect'
import { Ambient } from '../kernel/index.ts'
import { Body, Fault, Source, WalkOptions, Warning, identityOf, quoted } from '../program/model.ts'
import { Feature, Program, defineFeature, owns, requirePort, resolved, whole } from '../program/program.ts'

const NAME = 'directory'

const BODY = String.raw`(?:[A-Za-z]:(?=[\\/]))?(?:[\p{L}\p{N}_~+%@-]|\.(?=$|[\p{L}\p{N}_~+%@.\\/-])|[/\\](?=[\p{L}\p{N}_~+%@.-]))+`

const PATTERN = String.raw`(?:(?:${BODY}|[A-Za-z]:)[/\\]|/)(?![\p{L}\p{N}_~+%@\\/-]|\.(?=[\p{L}\p{N}_~+%@.\\/-]))`

const LIMIT = 2_000

const options = (maxDirs: number, timeoutMs: number, limit: number = LIMIT): WalkOptions =>
  new WalkOptions({ limit, maxDirs, maxEntries: 20_000, timeoutMs, breadthFirst: true, respect: true })

class DirectoryToken extends Schema.Class<DirectoryToken>('uncat/directory/DirectoryToken')({
  path: Schema.String.check(
    Schema.isPattern(new RegExp(`^(?:${BODY}|[A-Za-z]:|)$`, 'u'), {
      arbitraryConstraint: {
        patterns: [
          { source: '^\\.?[a-z0-9_-]{1,8}(?:/\\.?[a-z0-9_-]{1,8}){0,2}$', flags: '' },
          { source: '^[a-z]:$', flags: '' },
          { source: '^$', flags: '' },
        ],
      },
    }),
  ),
}) {}

const syntaxCodec = Schema.String.pipe(
  Schema.decodeTo(DirectoryToken, {
    decode: SchemaGetter.transform((text: string) => ({ path: text.slice(0, -1) })),
    encode: SchemaGetter.transform((token: { readonly path: string }) => `${token.path}/`),
  }),
)

class Tree {
  readonly folders: Map<string, Tree> = new Map()
  readonly files: Array<string> = []
  add(parts: ReadonlyArray<string>): void {
    const [head, ...rest] = parts
    if (head === undefined) return
    if (rest.length === 0) {
      this.files.push(head)
      return
    }
    const child = this.folders.get(head) ?? new Tree()
    this.folders.set(head, child)
    child.add(rest)
  }
  addFolder(parts: ReadonlyArray<string>): void {
    const [head, ...rest] = parts
    if (head === undefined) return
    const child = this.folders.get(head) ?? new Tree()
    this.folders.set(head, child)
    child.addFolder(rest)
  }
  lines(indent: string, depth: number = Number.MAX_SAFE_INTEGER): ReadonlyArray<string> {
    const entries = [
      ...[...this.folders.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, tree]) => [`${name}/`, tree] as const),
      ...this.files.toSorted((a, b) => a.localeCompare(b)).map((name) => [name, undefined] as const),
    ]
    return entries.flatMap(([name, tree], index) => {
      const last = index === entries.length - 1
      const line = `${indent}${last ? '└── ' : '├── '}${name}`
      if (tree === undefined) return [line]
      if (depth <= 0) return [line, `${indent}${last ? '    ' : '│   '}…`]
      return [line, ...tree.lines(`${indent}${last ? '    ' : '│   '}`, depth - 1)]
    })
  }
}

const display = (root: string, located: string): string => {
  const raw = relative(root, located).split(sep).join('/').replace(/\/+$/, '')
  return raw === '' || raw === '.' ? './' : `${raw}/`
}

class DirectoryPort extends Context.Service<DirectoryPort>()('uncat/directory/DirectoryPort', {
  make: Effect.sync(() => ({
    isDirectory: (located: string, target: string, subject: string): Effect.Effect<boolean, Fault> =>
      Effect.tryPromise({
        try: async () => (await stat(located)).isDirectory(),
        catch: (cause) =>
          new Fault({ code: 'unreadable', message: `cannot stat ${target}`, subject, hint: String(cause) }),
      }),
  })),
}) {
  static readonly layer: Layer.Layer<DirectoryPort> = Layer.unwrap(
    Effect.sync(() => Layer.effect(DirectoryPort, DirectoryPort.make)),
  )
}

const openDirectory = Effect.fnUntraced(function* (
  self: Program,
  rawPath: string,
): Effect.fn.Return<Source, Fault> {
  const frame = yield* Ambient.Current
  const port = yield* requirePort(DirectoryPort)
  const cleanPath = rawPath.replace(/[\\/]+$/, '').replaceAll('\\', '/')
  const target = cleanPath === '' ? '/' : /^[A-Za-z]:$/.test(cleanPath) ? `${cleanPath}/` : cleanPath
  const located = yield* self.locate(target)
  if (located === undefined) {
    return yield* new Fault({
      code: 'not-found',
      message: `cannot find ${target}`,
      subject: cleanPath,
      hint: '',
      miss: true,
    })
  }
  if (!(yield* port.isDirectory(located, target, cleanPath))) {
    return yield* new Fault({
      code: 'not-directory',
      message: `${target} is not a directory`,
      subject: cleanPath,
      hint: 'drop the trailing slash to read it as a file',
    })
  }
  const deep = yield* self.walk('**/*', located, options(250, 1_000, LIMIT))
  const tree = new Tree()
  let footer = ''
  if (deep.truncated && (deep.files.length > 0 || deep.directories.length > 0)) {
    for (const dir of deep.directories) {
      const rel = relative(located, dir).split(sep)
      if (rel[0] !== undefined && rel[0] !== '' && !rel[0].startsWith('..')) tree.addFolder([rel[0]])
    }
    const roots = deep.files
      .map((file) => relative(located, file).split(sep))
      .filter((parts) => parts[0] !== undefined && !parts[0].startsWith('..'))
    for (const parts of roots.slice(0, LIMIT)) tree.add(parts)
    footer = '… directory too large for a recursive tree (top level shown)'
  } else if (deep.truncated) {
    const shallow = yield* self.walk('**/*', located, options(1, 250))
    for (const dir of shallow.directories) {
      const rel = relative(located, dir).split(sep)
      if (rel[0] !== undefined && rel[0] !== '' && !rel[0].startsWith('..')) tree.addFolder([rel[0]])
    }
    for (const file of shallow.files) tree.add(relative(located, file).split(sep))
    footer = '… directory too large for a recursive tree (top level shown)'
  } else {
    for (const file of deep.files.slice(0, LIMIT)) tree.add(relative(located, file).split(sep))
    if (deep.files.length > LIMIT) footer = `… ${deep.files.length - LIMIT} more`
  }
  const shown = display(frame.root, located)
  const renderDepth = footer === '' ? Number.MAX_SAFE_INTEGER : 1
  return new Source({
    tag: 'dir',
    attrs: [['path', shown]],
    identity: identityOf('dir', located),
    label: cleanPath === '' ? '/' : `${cleanPath}/`,
    scope: located,
    kind: 'tree',
    text: [shown, ...tree.lines('', renderDepth), ...[footer].filter((line) => line !== '')].join('\n'),
    extent: whole,
  })
})

export const feature: Feature = defineFeature({
  name: NAME,
  requires: ['glob'],
  syntaxCodec,
  refine: (self, base) => ({
    layers: [...base.layers, DirectoryPort.layer],
    bodies: [
      ...base.bodies,
      new Body({
        feature: NAME,
        sigil: '@',
        pattern: PATTERN,
        accepts: ['lead', 'prefix'],
        priority: 12,
        label: quoted,
        codec: syntaxCodec,
        description: 'Directory tree',
        samples: [new DirectoryToken({ path: 'path' })],
      }),
    ],
    openDir: (path) => openDirectory(self, path),
    openTarget: (target) =>
      target.endsWith('/') || target.endsWith('\\')
        ? Effect.map(self.openDir(target), (source) => [source])
        : base.openTarget(target),
    payload: (source, body) =>
      Effect.gen(function* () {
        const payload = yield* base.payload(source, body)
        if (source.tag === 'dir' && body !== '') {
          const lastLine = source.text.slice(source.text.lastIndexOf('\n') + 1)
          if (lastLine.startsWith('… ')) {
            const shown = source.attrs.find(([key]) => key === 'path')?.[1] ?? source.label
            yield* self.warn(
              new Warning({
                code: 'dir-truncated',
                message: `${shown}: ${lastLine.slice(2)}`,
                subject: shown,
                hint: 'target a narrower subdirectory',
              }),
            )
          }
        }
        return payload
      }),
    interpret: (node) => {
      const token = node.payload
      return owns(NAME)(node) && Schema.is(DirectoryToken)(token)
        ? Effect.map(openDirectory(self, `${token.path}/`), resolved)
        : base.interpret(node)
    },
  }),
})