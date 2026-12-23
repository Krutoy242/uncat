/*
 * Counted skeleton projection and presenter that renders the expansion
 * hierarchy through the active envelope, replacing payloads with line and
 * character counts and revealing prose one level deeper per repetition.
 */
import { Effect } from 'effect'
import { MagicString } from 'magic-string'
import * as mr from 'multi-integer-range'
import { Lines, collapseAll, merge, visit } from '../program/engine.ts'
import {
  Attestation,
  Branch,
  Expansion,
  Occurrence,
  Outcome,
  Payload,
  Presenter,
  Source,
  count,
} from '../program/model.ts'
import { Feature, Program, defineFeature, whole } from '../program/program.ts'

const NAME = 'ghost'

const ghost = count({
  key: NAME,
  alias: 'g',
  description: 'Present the skeleton instead of payloads; repeat (-gg, -ggg) to reveal prose one level deeper',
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

const proseOf = (
  expansion: Expansion,
): { readonly lines: Lines; readonly code: MagicString; readonly lineStartOf: (offset: number) => number } => {
  const lines = new Lines(expansion.text)
  const code = new MagicString(expansion.text)
  const lineStartOf = collapseAll(code, lines, expansion.nodes, expansion.window)
  return { lines, code, lineStartOf }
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
  reveal: number,
): Effect.Effect<string> => {
  const occurrences: Array<Occurrence> = []
  const members = new Map<string, Array<Branch>>()
  visit(root, (expanded, branch) => {
    if (branch === undefined || !expanded.enveloped || branch.source.identity === '') return
    occurrences.push(new Occurrence({ identity: branch.source.identity, extent: branch.source.extent }))
    const group = members.get(branch.source.identity)
    if (group !== undefined) group.push(branch)
    else members.set(branch.source.identity, [branch])
  })
  const plan = program.plan(occurrences, attested)
  const claimed = new Set<string>()

  const textTag = (raw: string, level: number): Effect.Effect<ReadonlyArray<string>> => {
    const trimmed = level === 0 ? raw.replace(/^\n/, '').replace(/\n$/, '') : raw.replace(/^\n+|\n+$/g, '')
    if (trimmed.trim() === '') return Effect.succeed([])
    if (level === 0) return Effect.succeed([trimmed])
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
    return level < reveal
      ? Effect.flatMap(program.payload(source, trimmed), (payload) =>
          payload.hidden === 0
            ? Effect.succeed([payload.body])
            : Effect.map(statsPayload(program, source, trimmed), (stats) => [program.envelope(source, stats)]),
        )
      : Effect.map(statsPayload(program, source, trimmed), (payload) => [program.envelope(source, payload)])
  }

  const project = (
    target: Source,
    children: Expansion | undefined,
    level: number,
  ): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const scrubbed = program.scrub(target)
      if (hasActiveNodes(children) && children !== undefined) {
        const fits = level >= reveal || (yield* program.payload(scrubbed, leafText(scrubbed, children))).hidden === 0
        const nested = yield* itemsOf(new Expansion({ ...children, window: scrubbed.extent }), fits ? level : reveal)
        return [program.envelope(scrubbed, new Payload({ attrs: [], body: indent(nested.join('\n')), hidden: 0 }))]
      }
      const text = leafText(scrubbed, children)
      if (level < reveal && children !== undefined) {
        const payload = yield* program.payload(scrubbed, text)
        if (payload.hidden === 0) {
          const body = indent(payload.body)
          return [program.envelope(scrubbed, new Payload({ ...payload, body }))]
        }
      }
      const payload = yield* statsPayload(program, scrubbed, text)
      return [program.envelope(scrubbed, payload)]
    })

  const renderBranch = (
    branch: Branch,
    enveloped: boolean,
    level: number,
    keepRefs: boolean,
  ): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const { source } = branch
      if (!enveloped) {
        return yield* project(source, branch.children, level)
      }
      const planned = source.identity === '' ? undefined : plan.get(source.identity)
      if (planned !== undefined && (claimed.has(source.identity) || planned.length === 0)) {
        claimed.add(source.identity)
        return keepRefs ? [program.reference(source)] : []
      }
      if (planned !== undefined) claimed.add(source.identity)
      const target = planned === undefined ? source : new Source({ ...source, extent: planned })
      const children =
        planned === undefined ? branch.children : merge(members.get(source.identity) ?? [branch], source.text, planned)
      return yield* project(target, children, level)
    })

  function itemsOf(expansion: Expansion, level: number): Effect.Effect<ReadonlyArray<string>> {
    return Effect.gen(function* () {
      const { lines, code, lineStartOf } = proseOf(expansion)
      const active = expansion.nodes.filter(
        (expanded) => expanded.literal === undefined && expanded.fault === undefined && expanded.branches.length > 0,
      )
      const out: Array<string> = []
      let cursor = 0
      let carry = ''
      for (const expanded of active) {
        const { span, placement } = expanded.node.meta
        const label = program.label(expanded.node, expanded.branches)
        const hoist = level < reveal && placement === 'inline'
        const lineStart = lineStartOf(span.start)
        const sameLine = hoist && carry !== '' && lineStart < cursor
        if (sameLine) {
          carry += `${sliceWindow(lines, code, expansion.window, cursor, span.start)}${label}`
        } else {
          const cut = hoist ? Math.max(cursor, lineStart) : span.start
          out.push(...(yield* textTag(`${carry}${sliceWindow(lines, code, expansion.window, cursor, cut)}`, level)))
          carry = hoist ? `${sliceWindow(lines, code, expansion.window, cut, span.start)}${label}` : ''
        }
        const keepRefs = level === 0 && placement === 'standalone'
        const branchItems = yield* Effect.forEach(expanded.branches, (branch) =>
          renderBranch(branch, expanded.enveloped, level + 1, keepRefs),
        )
        out.push(...branchItems.flat())
        cursor = span.end
      }
      out.push(
        ...(yield* textTag(`${carry}${sliceWindow(lines, code, expansion.window, cursor, expansion.text.length)}`, level)),
      )
      return out
    })
  }

  return Effect.map(itemsOf(root, 0), (items) => items.join('\n'))
}

const writeLine = (stream: NodeJS.WriteStream, text: string): void => {
  if (text !== '') stream.write(text.endsWith('\n') ? text : `${text}\n`)
}

const presentGhost = (outcome: Outcome): Effect.Effect<void> =>
  Effect.sync(() => {
    writeLine(process.stdout, outcome.skeleton)
    for (const output of outcome.report.outputs) process.stderr.write(`uncat: wrote ${output.path}\n`)
    for (const asset of outcome.report.assets) process.stderr.write(`uncat: linked ${asset.path}\n`)
    for (const warning of outcome.report.warnings) {
      process.stderr.write(`uncat: warning: ${warning.message}${warning.hint === '' ? '' : ` (${warning.hint})`}\n`)
    }
    for (const diagnostic of outcome.report.diagnostics) {
      process.stderr.write(`uncat: ${diagnostic.message}${diagnostic.hint === '' ? '' : ` (${diagnostic.hint})`}\n`)
    }
  })

export const feature: Feature = defineFeature({
  name: NAME,
  refine: (self, base) => ({
    settings: [...base.settings, ghost],
    tree: (root, attested) =>
      Effect.flatMap(ghost.read, (level) => renderGhost(self, root, attested, Math.max(1, level))),
    presenters: [
      new Presenter({
        name: NAME,
        priority: 100,
        skeleton: true,
        auto: Effect.flatMap(ghost.read, (level) => Effect.succeed(level > 0)),
        observe: () => Effect.void,
        present: presentGhost,
      }),
      ...base.presenters,
    ],
  }),
})
