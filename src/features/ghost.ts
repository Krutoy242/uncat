/*
 * Parallel skeleton projection that renders the recursive expansion hierarchy
 * as a compact XML tree with line and character counts alongside full output.
 */
import { Effect } from 'effect'
import { MagicString } from 'magic-string'
import * as mr from 'multi-integer-range'
import { Lines, collapse, merge, visit } from '../program/engine.ts'
import {
  Attestation,
  Branch,
  Expansion,
  Occurrence,
  Outcome,
  Payload,
  Presenter,
  Source,
  flag,
} from '../program/model.ts'
import { Feature, Program, defineFeature, whole } from '../program/program.ts'

const NAME = 'ghost'

const ghost = flag({
  key: NAME,
  alias: 'g',
  description: 'Present the compact skeleton tree while keeping full expansion',
})

const indent = (text: string): string =>
  text
    .split('\n')
    .map((line) => (line === '' ? '' : `\t${line}`))
    .join('\n')

const hasActiveNodes = (expansion: Expansion | undefined): boolean =>
  expansion !== undefined &&
  expansion.nodes.some(
    (expanded) => expanded.literal === undefined && expanded.fault === undefined && expanded.branches.length > 0,
  )

const proseOf = (expansion: Expansion): { readonly lines: Lines; readonly code: MagicString } => {
  const lines = new Lines(expansion.text)
  const code = new MagicString(expansion.text)
  for (const expanded of expansion.nodes) {
    if (expanded.literal !== undefined) collapse(code, lines, expanded, expanded.literal)
  }
  return { lines, code }
}

const sliceWindow = (lines: Lines, code: MagicString, window: mr.MIR, from: number, to: number): string => {
  if (from >= to) return ''
  if (lines.covers(window)) return code.slice(from, to)
  return lines
    .clip(window)
    .flatMap(([lineFrom, lineTo]) => {
      const start = Math.max(from, lines.start(lineFrom))
      const end = Math.min(to, lines.end(lineTo))
      return start < end ? [code.slice(start, end)] : []
    })
    .join('\n…\n')
}

const leafText = (source: Source, children: Expansion | undefined): string => {
  if (children === undefined) return new Lines(source.text).slice(source.extent, (a, b) => source.text.slice(a, b))
  const { lines, code } = proseOf(children)
  return sliceWindow(lines, code, source.extent, 0, children.text.length)
}

const statsPayload = (program: Program, source: Source, body: string): Effect.Effect<Payload> =>
  Effect.map(
    program.payload(source, ''),
    (payload) =>
      new Payload({
        attrs: [
          ...payload.attrs,
          ['line-count', String(body === '' ? 0 : body.replace(/\n$/, '').split('\n').length)],
          ['char-count', String(body.length)],
        ],
        body: '',
        hidden: body.length,
      }),
  )

const renderGhost = (
  program: Program,
  root: Expansion,
  attested: ReadonlyArray<Attestation>,
): Effect.Effect<string> => {
  const occurrences: Array<Occurrence> = []
  const members = new Map<string, Array<Branch>>()
  visit(root, (expanded, branch) => {
    if (branch === undefined || !expanded.enveloped || branch.source.identity === '') return
    occurrences.push(new Occurrence({ identity: branch.source.identity, extent: branch.source.extent }))
    members.set(branch.source.identity, [...(members.get(branch.source.identity) ?? []), branch])
  })
  const plan = program.plan(occurrences, attested)
  const claimed = new Set<string>()

  const textTag = (raw: string): Effect.Effect<ReadonlyArray<string>> => {
    const trimmed = raw.replace(/^\n+|\n+$/g, '')
    if (trimmed.trim() === '') return Effect.succeed([])
    const source = new Source({
      tag: 'text',
      attrs: [],
      identity: '',
      label: 'text',
      scope: '',
      kind: 'txt',
      text: trimmed,
      extent: whole,
    })
    return Effect.map(statsPayload(program, source, trimmed), (payload) => [program.envelope(source, payload)])
  }

  const renderBranch = (branch: Branch, enveloped: boolean): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const { source } = branch
      if (!enveloped) {
        return hasActiveNodes(branch.children) && branch.children !== undefined
          ? yield* itemsOf(new Expansion({ ...branch.children, window: source.extent }))
          : yield* textTag(leafText(source, branch.children))
      }
      const planned = source.identity === '' ? undefined : plan.get(source.identity)
      if (planned !== undefined && (claimed.has(source.identity) || planned.length === 0)) {
        claimed.add(source.identity)
        return [program.reference(source)]
      }
      if (planned !== undefined) claimed.add(source.identity)
      const target = planned === undefined ? source : new Source({ ...source, extent: planned })
      const children =
        planned === undefined ? branch.children : merge(members.get(source.identity) ?? [branch], source.text, planned)
      if (hasActiveNodes(children) && children !== undefined) {
        const nested = yield* itemsOf(new Expansion({ ...children, window: target.extent }))
        return [program.envelope(target, new Payload({ attrs: [], body: indent(nested.join('\n')), hidden: 0 }))]
      }
      const payload = yield* statsPayload(program, target, leafText(target, children))
      return [program.envelope(target, payload)]
    })

  function itemsOf(expansion: Expansion): Effect.Effect<ReadonlyArray<string>> {
    return Effect.gen(function* () {
      const { lines, code } = proseOf(expansion)
      const active = expansion.nodes.filter(
        (expanded) => expanded.literal === undefined && expanded.fault === undefined && expanded.branches.length > 0,
      )
      const out: Array<string> = []
      let cursor = 0
      for (const expanded of active) {
        out.push(...(yield* textTag(sliceWindow(lines, code, expansion.window, cursor, expanded.node.meta.span.start))))
        const branchItems = yield* Effect.forEach(expanded.branches, (branch) =>
          renderBranch(branch, expanded.enveloped),
        )
        out.push(...branchItems.flat())
        cursor = expanded.node.meta.span.end
      }
      out.push(...(yield* textTag(sliceWindow(lines, code, expansion.window, cursor, expansion.text.length))))
      return out
    })
  }

  return Effect.map(itemsOf(root), (items) => items.join('\n'))
}

const writeLine = (stream: NodeJS.WriteStream, text: string): void => {
  if (text !== '') stream.write(text.endsWith('\n') ? text : `${text}\n`)
}

const presentGhost = (outcome: Outcome): Effect.Effect<void> =>
  Effect.sync(() => {
    if (outcome.toStdout) {
      writeLine(process.stdout, outcome.text)
      writeLine(process.stderr, outcome.skeleton)
    } else {
      writeLine(process.stdout, outcome.skeleton)
    }
    for (const diagnostic of outcome.report.diagnostics) {
      process.stderr.write(`uncat: ${diagnostic.message}${diagnostic.hint === '' ? '' : ` (${diagnostic.hint})`}\n`)
    }
  })

export const feature: Feature = defineFeature({
  name: NAME,
  refine: (self, base) => ({
    settings: [...base.settings, ghost],
    tree: (root, attested) => renderGhost(self, root, attested),
    presenters: [
      new Presenter({
        name: NAME,
        auto: (settings) => settings?.[NAME] === true,
        present: presentGhost,
      }),
      ...base.presenters,
    ],
  }),
})
