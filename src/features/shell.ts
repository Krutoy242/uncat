/*
 * Shell substitution tokens that run a command in the best available shell,
 * preferring bash, then PowerShell 7, then the platform command interpreter,
 * while also lending subprocess execution to features that need to call out
 * to the operating system.
 */
import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { platform } from 'node:process'
import { Context, Effect, Layer, Predicate, Schema, SchemaGetter } from 'effect'
import spawn, { SubprocessError } from 'nano-spawn'
import { Ambient } from '../kernel/index.ts'
import { maxBacktickRun } from '../program/grammar.ts'
import { Body, Fault, Source, Spawned, flag, value, verbatim } from '../program/model.ts'
import { Feature, defineFeature, owns, requirePort, whole } from '../program/program.ts'

const NAME = 'shell'

const PATTERN =
  String.raw`(?<ticks>` +
  '`' +
  String.raw`+)(?!` +
  '`' +
  String.raw`)(?:[^` +
  '`' +
  String.raw`\r\n]|(?<!` +
  '`' +
  String.raw`)(?!\k<ticks>(?!` +
  '`' +
  String.raw`))` +
  '`' +
  String.raw`+(?!` +
  '`' +
  String.raw`))+(?<!` +
  '`' +
  String.raw`)\k<ticks>(?!` +
  '`' +
  String.raw`)`

const MARK = '\u001e'

const needsPadding = (command: string): boolean =>
  command.startsWith('`') ||
  command.endsWith('`') ||
  (command.length >= 2 && command.startsWith(' ') && command.endsWith(' ') && /[^ ]/.test(command))

const unwrapCommand = (text: string): string => {
  const fence = /^`+/.exec(text)?.[0].length ?? 1
  const inner = text.slice(fence, text.length - fence)
  return inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)
    ? inner.slice(1, -1)
    : inner
}

const wrapCommand = (command: string): string => {
  const fence = '`'.repeat(maxBacktickRun(command) + 1)
  const body = needsPadding(command) ? ` ${command} ` : command
  return `${fence}${body}${fence}`
}

class ShellToken extends Schema.Class<ShellToken>('uncat/shell/ShellToken')({
  command: Schema.String.check(
    Schema.isPattern(/^[^\r\n]+$/, {
      arbitraryConstraint: {
        patterns: [
          {
            source:
              '^(?:[a-z][a-z0-9 _.-]{0,15}|[a-z]{1,6} `[a-z0-9 _.-]{1,8}`|`[a-z]{1,6}` [a-z]{1,6}|[a-z]{1,6} ``[a-z]{1,6}``)$',
            flags: '',
          },
        ],
      },
    }),
  ),
}) {}

const syntaxCodec = Schema.String.check(Schema.isPattern(new RegExp(`^${PATTERN}$`))).pipe(
  Schema.decodeTo(ShellToken, {
    decode: SchemaGetter.transform((text: string) => ({ command: unwrapCommand(text) })),
    encode: SchemaGetter.transform((token: { readonly command: string }) => wrapCommand(token.command)),
  }),
)

const timeout = value({
  key: 'timeout',
  description: 'Milliseconds a shell token may run before it is stopped',
  placeholder: '<ms>',
  codec: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  fallback: 30_000,
})

const enabled = flag({ key: 'shell', description: 'Run shell tokens (disable with --no-shell)', fallback: true })

const isFile = async (candidate: string): Promise<boolean> => {
  try {
    return (await stat(candidate)).isFile() && (platform === 'win32' || (await access(candidate, constants.X_OK)) === undefined)
  } catch {
    return false
  }
}

const onPath = async (name: string, reject: (candidate: string) => boolean = () => false): Promise<string | undefined> => {
  const dirs = (process.env['PATH'] ?? '')
    .split(delimiter)
    .map((entry) => entry.replace(/^"|"$/g, ''))
    .filter((entry) => entry !== '')
  for (const dir of dirs) {
    const candidate = join(dir, name)
    if (reject(candidate)) continue
    if (await isFile(candidate)) return candidate
  }
  return undefined
}

const firstOf = async (candidates: ReadonlyArray<string>): Promise<string | undefined> => {
  for (const candidate of candidates) {
    if (candidate !== '' && (await isFile(candidate))) return candidate
  }
  return undefined
}

const wslStub = (candidate: string): boolean =>
  /[\\/]windows[\\/](?:system32|syswow64|windowsapps)[\\/]bash\.exe$/i.test(candidate)

const envDir = (raw: string | undefined): string | undefined => {
  const trimmed = raw?.trim()
  return trimmed === '' || trimmed === undefined ? undefined : trimmed
}

const resolveBash = async (): Promise<string | undefined> => {
  const explicit = envDir(process.env['GIT_BASH'])
  if (platform === 'win32' && explicit !== undefined) {
    const hit = await firstOf([explicit, join(explicit, 'bin', 'bash.exe'), join(explicit, 'usr', 'bin', 'bash.exe')])
    if (hit !== undefined) return hit
  }
  const bash = await onPath(platform === 'win32' ? 'bash.exe' : 'bash', wslStub)
  if (bash !== undefined) return bash
  if (platform !== 'win32') return firstOf(['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'])
  const git = await onPath('git.exe')
  const gitRoots = git === undefined ? [] : [dirname(dirname(git)), dirname(git)]
  const homes = [
    envDir(process.env['ProgramFiles']),
    envDir(process.env['ProgramFiles(x86)']),
    envDir(process.env['LocalAppData']) === undefined ? undefined : join(envDir(process.env['LocalAppData']) ?? '', 'Programs'),
  ].filter((entry): entry is string => entry !== undefined)
  const candidates = gitRoots
    .flatMap((root) => [join(root, 'bin', 'bash.exe'), join(root, 'usr', 'bin', 'bash.exe')])
    .concat(homes.flatMap((home) => [join(home, 'Git', 'bin', 'bash.exe'), join(home, 'Git', 'usr', 'bin', 'bash.exe')]))
  return firstOf(candidates)
}

const resolvePwsh = async (): Promise<string | undefined> => {
  const pwsh = await onPath(platform === 'win32' ? 'pwsh.exe' : 'pwsh')
  if (pwsh !== undefined) return pwsh
  if (platform !== 'win32') return firstOf(['/usr/bin/pwsh', '/usr/local/bin/pwsh'])
  const homes = [envDir(process.env['ProgramFiles']), envDir(process.env['ProgramFiles(x86)'])].filter(
    (entry): entry is string => entry !== undefined,
  )
  const local = envDir(process.env['LocalAppData'])
  return firstOf([
    ...homes.map((home) => join(home, 'PowerShell', '7', 'pwsh.exe')),
    ...(local === undefined ? [] : [join(local, 'Microsoft', 'powershell', 'pwsh.exe')]),
  ])
}

type Backend = { readonly kind: 'bash' | 'pwsh' | 'cmd' | 'sh'; readonly file: string }

let cached: { readonly env: string; readonly backend: Backend } | undefined

const resolveShell = async (): Promise<Backend> => {
  const env = [
    process.env['PATH'] ?? '',
    process.env['GIT_BASH'] ?? '',
    process.env['ComSpec'] ?? '',
    process.env['ProgramFiles'] ?? '',
    process.env['ProgramFiles(x86)'] ?? '',
    process.env['LocalAppData'] ?? '',
  ].join('\n')
  if (cached !== undefined && cached.env === env) return cached.backend
  const bash = await resolveBash()
  const pwsh = bash === undefined ? await resolvePwsh() : undefined
  const backend: Backend =
    bash !== undefined
      ? { kind: 'bash', file: bash }
      : pwsh !== undefined
        ? { kind: 'pwsh', file: pwsh }
        : platform === 'win32'
          ? { kind: 'cmd', file: process.env['ComSpec'] ?? 'cmd.exe' }
          : { kind: 'sh', file: 'sh' }
  cached = { env, backend }
  return backend
}

const bashScript = (command: string): string =>
  platform === 'win32'
    ? `trap 'rc=$?; printf "\\n${MARK}%s" "$(pwd -W 2>/dev/null || printf "%s" "$PWD")"; exit $rc' EXIT\n${command}`
    : `trap 'rc=$?; printf "\\n${MARK}%s" "$PWD"; exit $rc' EXIT\n${command}`

const pwshScript = (command: string): string =>
  '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);' +
  '$global:LASTEXITCODE=0;try{\n' +
  command +
  '\n}finally{[Console]::Out.Write("`n' +
  MARK +
  '$((Get-Location).ProviderPath)")};' +
  'if($LASTEXITCODE -ne 0){exit $LASTEXITCODE};if(-not $?){exit 1}'

const invocation = (backend: Backend, command: string): readonly [string, ReadonlyArray<string>] => {
  if (backend.kind === 'bash' || backend.kind === 'sh') return [backend.file, ['-c', bashScript(command)]]
  if (backend.kind === 'pwsh')
    return [
      backend.file,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(pwshScript(command), 'utf16le').toString('base64'),
      ],
    ]
  return [backend.file, ['/d', '/s', '/c', `"${command}"`]]
}

const clean = (text: string): string => text.replace(/\r\n?/g, '\n')

const msysToWindows = (path: string): string => {
  if (platform !== 'win32') return path
  const drive = /^\/([A-Za-z])(?:\/(.*))?$/.exec(path)
  return drive === null ? path : `${(drive[1] ?? '').toUpperCase()}:/${drive[2] ?? ''}`
}

const sameCwd = (left: string, right: string): boolean =>
  platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right)

const settle = (stdout: string, stderr: string, exitCode: number, durationMs: number, cwd: string): Spawned => {
  const cleanOut = clean(stdout)
  const cut = cleanOut.lastIndexOf(`\n${MARK}`)
  if (cut === -1) return new Spawned({ stdout: cleanOut, stderr: clean(stderr), exitCode, durationMs, cwd })
  return new Spawned({
    stdout: cleanOut.slice(0, cut).replace(/\n$/, ''),
    stderr: clean(stderr),
    exitCode,
    durationMs,
    cwd: sameCwd(msysToWindows(cleanOut.slice(cut + 2)), cwd) ? cwd : msysToWindows(cleanOut.slice(cut + 2)),
  })
}

const killTree = (pid: number): void => {
  if (pid <= 0) return
  if (platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      // process already exited
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // process group already exited
  }
}

class ShellPort extends Context.Service<ShellPort>()('uncat/shell/ShellPort', {
  make: Effect.sync(() => ({
    run: (command: string, cwd: string, ms: number): Effect.Effect<Spawned, Fault> =>
      Effect.tryPromise({
        try: async (effectSignal) => {
          const backend = await resolveShell()
          const [file, args] = invocation(backend, command)
          const controller = new AbortController()
          let timedOut = false
          let pid: number | undefined
          const timer = setTimeout(() => {
            timedOut = true
            if (pid !== undefined && pid > 0) killTree(pid)
            controller.abort()
          }, ms)
          const onInterrupt = (): void => {
            if (pid !== undefined && pid > 0) killTree(pid)
            controller.abort()
          }
          if (effectSignal.aborted) {
            onInterrupt()
          } else {
            effectSignal.addEventListener('abort', onInterrupt, { once: true })
          }
          try {
            const subprocess = spawn(file, args, {
              cwd,
              signal: controller.signal,
              detached: platform !== 'win32',
              ...(platform === 'win32' && backend.kind === 'cmd' ? { windowsVerbatimArguments: true } : {}),
            })
            void subprocess.nodeChildProcess.then(
              (child) => {
                pid = child.pid
                if (controller.signal.aborted && pid !== undefined && pid > 0) killTree(pid)
              },
              () => {},
            )
            const result = await subprocess
            return settle(result.stdout, result.stderr, 0, result.durationMs, cwd)
          } catch (error) {
            if (!timedOut && error instanceof SubprocessError && error.exitCode !== undefined) {
              return settle(error.stdout, error.stderr, error.exitCode, error.durationMs, cwd)
            }
            throw { cause: error, timedOut }
          } finally {
            clearTimeout(timer)
            effectSignal.removeEventListener('abort', onInterrupt)
          }
        },
        catch: (thrown) => {
          const timedOut = Predicate.isObject(thrown) && 'timedOut' in thrown && thrown.timedOut === true
          const cause = Predicate.isObject(thrown) && 'cause' in thrown ? thrown.cause : thrown
          const partial =
            timedOut && cause instanceof SubprocessError
              ? settle(cause.stdout, cause.stderr, 124, cause.durationMs, cwd)
              : undefined
          return new Fault({
            code: timedOut ? 'timeout' : 'spawn',
            message: `\`${command}\` failed: ${cause instanceof Error ? (cause.message.split('\n')[0] ?? '') : String(cause)}`,
            subject: command,
            hint: timedOut ? `raise --timeout above ${ms}` : 'check that the command exists',
            ...(partial === undefined
              ? {}
              : { details: { stdout: partial.stdout, stderr: partial.stderr, durationMs: partial.durationMs } }),
          })
        },
      }),
  })),
}) {
  static readonly layer: Layer.Layer<ShellPort> = Layer.unwrap(
    Effect.sync(() => Layer.effect(ShellPort, ShellPort.make)),
  )
}

const scrubStderr = (source: Source): Source => {
  if (source.tag !== 'shell') return source
  const stderr = source.attrs.find(([key]) => key === 'stderr')?.[1]
  if (stderr === undefined) return source
  const stderrLines = stderr === '' ? 0 : stderr.replace(/\n$/, '').split('\n').length
  return new Source({
    ...source,
    attrs: [
      ...source.attrs.filter(([key]) => key !== 'stderr'),
      ['stderr-lines', String(stderrLines)],
      ['stderr-chars', String(stderr.length)],
    ],
  })
}

export const feature: Feature = defineFeature({
  name: NAME,
  concurrency: 'sequential',
  syntaxCodec,
  refine: (self, base) => ({
    layers: [...base.layers, ShellPort.layer],
    settings: [...base.settings, timeout, enabled],
    bodies: [
      ...base.bodies,
      new Body({
        feature: NAME,
        sigil: '!',
        pattern: PATTERN,
        accepts: ['lead', 'prefix'],
        priority: 10,
        label: verbatim,
        codec: syntaxCodec,
        description: 'Shell command output',
        samples: [new ShellToken({ command: 'ls -la' }), new ShellToken({ command: 'echo `date`' })],
      }),
    ],
    spawn: (command) =>
      Effect.gen(function* () {
        const frame = yield* Ambient.Current
        const port = yield* requirePort(ShellPort)
        return yield* port.run(command, frame.root, yield* timeout.read)
      }),
    scrub: (source) => scrubStderr(base.scrub(source)),
    interpret: (node) => {
      const token = node.payload
      return owns(NAME)(node) && Schema.is(ShellToken)(token)
        ? Effect.gen(function* () {
            const { command } = token
            if (!(yield* enabled.read)) {
              return yield* new Fault({
                code: 'disabled',
                message: `shell token \`${command}\` skipped`,
                subject: command,
                hint: 'drop --no-shell to run it',
              })
            }
            const frame = yield* Ambient.Current
            const result = yield* self.spawn(command)
            const attrs: Array<readonly [string, string]> = [
              ['cmd', command],
              ['exit', String(result.exitCode)],
              ['ms', String(Math.round(result.durationMs))],
            ]
            if (result.cwd !== frame.root) attrs.push(['cwd', result.cwd])
            if (result.stderr !== '') {
              const errPayload = yield* self.payload(
                new Source({
                  tag: 'stderr',
                  attrs: [],
                  identity: '',
                  label: command,
                  scope: frame.scope,
                  kind: 'stderr',
                  text: result.stderr,
                  extent: whole,
                }),
                result.stderr,
              )
              attrs.push(['stderr', errPayload.body])
            }
            return [
              new Source({
                tag: 'shell',
                attrs,
                identity: '',
                label: command,
                scope: frame.scope,
                kind: 'stdout',
                text: result.stdout,
                extent: whole,
              }),
            ]
          })
        : base.interpret(node)
    },
  }),
})