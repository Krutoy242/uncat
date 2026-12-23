/*
 * System clipboard as an expandable source, reading it through the platform's
 * own paste utility via the shared subprocess capability, so copied snippets
 * can be referenced like any other document and expanded recursively.
 */
import { platform } from 'node:process'
import { Effect, Schema, SchemaGetter } from 'effect'
import { Ambient } from '../kernel/index.ts'
import { Body, Fault, Source, identityOf } from '../program/model.ts'
import { Feature, defineFeature, owns, resolved, whole } from '../program/program.ts'

const NAME = 'clipboard'

const PATTERN = ':clipboard'

class ClipboardToken extends Schema.Class<ClipboardToken>('uncat/clipboard/ClipboardToken')({}) {}

const syntaxCodec = Schema.Literal(PATTERN).pipe(
  Schema.decodeTo(ClipboardToken, {
    decode: SchemaGetter.transform(() => ({})),
    encode: SchemaGetter.transform(() => PATTERN),
  }),
)

const pasteCandidates = (): ReadonlyArray<string> => {
  if (platform === 'darwin') return ['pbpaste']
  if (platform !== 'win32')
    return process.env['WAYLAND_DISPLAY'] === undefined
      ? ['xclip -selection clipboard -o', 'xsel --clipboard --output']
      : ['wl-paste --no-newline']
  const script =
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);Get-Clipboard -Raw 2>$null;if(-not $?){Get-Clipboard}'
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return [`pwsh -NoProfile -EncodedCommand ${encoded}`, `powershell -NoProfile -EncodedCommand ${encoded}`]
}

export const feature: Feature = defineFeature({
  name: NAME,
  requires: ['shell'],
  syntaxCodec,
  refine: (self, base) => ({
    bodies: [
      ...base.bodies,
      new Body({
        feature: NAME,
        sigil: '@',
        pattern: PATTERN,
        accepts: ['lead', 'prefix'],
        priority: 40,
        label: () => '`clipboard`',
        codec: syntaxCodec,
        description: 'System clipboard content',
        samples: [new ClipboardToken({})],
      }),
    ],
    interpret: (node) =>
      owns(NAME)(node) && Schema.is(ClipboardToken)(node.payload)
        ? Effect.gen(function* () {
            const frame = yield* Ambient.Current
            let result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string } | undefined
            const problems: Array<string> = []
            for (const candidate of pasteCandidates()) {
              const attempt = yield* self.spawn(candidate).pipe(Effect.catch(() => Effect.succeed(undefined)))
              if (attempt !== undefined && attempt.exitCode === 0) {
                result = attempt
                break
              }
              if (attempt !== undefined && attempt.stderr !== '') problems.push(attempt.stderr)
            }
            if (result === undefined) {
              return yield* new Fault({
                code: 'clipboard',
                message: 'cannot read the clipboard',
                subject: NAME,
                hint: problems[0] ?? 'install a paste utility',
              })
            }
            return resolved(
              new Source({
                tag: 'clipboard',
                attrs: [['from', 'system']],
                identity: identityOf('clipboard', ''),
                label: NAME,
                scope: frame.scope,
                kind: 'txt',
                text: result.stdout,
                extent: whole,
              }),
            )
          })
        : base.interpret(node),
  }),
})
