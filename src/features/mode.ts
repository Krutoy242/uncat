/*
 * Presentation mode selection and raw fallback presenter that chooses the
 * active output format by name or by priority-ordered auto-detection.
 */
import { Effect, Schema } from 'effect'
import { Fault, Presenter, value } from '../program/model.ts'
import { Feature, defineFeature } from '../program/program.ts'

const mode = value({
  key: 'mode',
  description: 'Presentation: auto, raw, or any registered presenter',
  placeholder: '<mode>',
  codec: Schema.String,
  fallback: 'auto',
})

const raw = new Presenter({
  name: 'raw',
  priority: 0,
  skeleton: false,
  auto: Effect.succeed(true),
  observe: () => Effect.void,
  present: (outcome) =>
    Effect.sync(() => {
      if (outcome.toStdout) process.stdout.write(outcome.text.endsWith('\n') ? outcome.text : `${outcome.text}\n`)
      else {
        for (const output of outcome.report.outputs) process.stdout.write(`${output.path}\n`)
        for (const asset of outcome.report.assets) process.stdout.write(`${asset.path}\n`)
      }
      for (const warning of outcome.report.warnings) {
        process.stderr.write(`uncat: warning: ${warning.message}${warning.hint === '' ? '' : ` (${warning.hint})`}\n`)
      }
      for (const diagnostic of outcome.report.diagnostics) {
        process.stderr.write(`uncat: ${diagnostic.message}${diagnostic.hint === '' ? '' : ` (${diagnostic.hint})`}\n`)
      }
    }),
})

export const feature: Feature = defineFeature({
  name: 'mode',
  refine: (self, base) => ({
    settings: [...base.settings, mode],
    presenters: [...base.presenters, raw],
    selectPresenter: () =>
      Effect.gen(function* () {
        const wanted = yield* mode.read
        const ordered = [...self.presenters].toSorted((a, b) => b.priority - a.priority)
        if (wanted === 'auto') {
          for (const presenter of ordered) {
            if (yield* presenter.auto) return presenter
          }
          return yield* base.selectPresenter()
        }
        const chosen = ordered.find((presenter) => presenter.name === wanted)
        if (chosen !== undefined) return chosen
        return yield* new Fault({
          code: 'unknown-mode',
          message: `unknown mode "${wanted}"`,
          subject: wanted,
          hint: `use auto, ${ordered.map((presenter) => presenter.name).join(', ')}`,
        })
      }),
  }),
})
