/*
 * Human presenter that draws a live heads-up display sized to the terminal,
 * rendering progress and volume while work runs and markdown when finished.
 */
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { styleText } from 'node:util'
import { intro, log, outro } from '@clack/prompts'
import { Context, Effect, Layer } from 'effect'
import { HookableCore } from 'hookable'
import { init, renderToAnsi } from 'md4x/standalone'
import { hasTTY, isCI } from 'std-env'
import { Ambient } from '../kernel/index.ts'
import { Outcome, Presenter, Signal } from '../program/model.ts'
import { Feature, defineFeature, requirePort } from '../program/program.ts'

const NAME = 'hud'

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']

const SPINNER = ['◐', '◓', '◑', '◒']

const GLYPH = { running: '◌', done: '◆', fault: '✖' } as const

const hasColor = (): boolean => !('NO_COLOR' in process.env) && process.env['NODE_DISABLE_COLORS'] !== '1'

const paint = (format: Parameters<typeof styleText>[0], text: string): string =>
  hasColor() ? styleText(format, text, { validateStream: false }) : text

const meter = (ratio: number, width: number): string => {
  const units = Math.round(Math.max(0, Math.min(1, ratio)) * width * 8)
  const full = Math.floor(units / 8)
  return `${'█'.repeat(full)}${EIGHTHS[units % 8] ?? ''}`.padEnd(width, ' ')
}

const volume = (bytes: number): number => Math.min(1, Math.log10(bytes + 1) / 6)

const segments = (ratio: number, width: number, styled = true): string => {
  const filled = Math.round(Math.max(0, Math.min(1, ratio)) * width)
  const full = '█'.repeat(filled)
  const empty = '░'.repeat(width - filled)
  return styled ? `${paint('green', full)}${paint('dim', empty)}` : `${full}${empty}`
}

const singleLine = (text: string): string => text.replace(/[\r\n\t]+/g, ' ')

const fit = (text: string, width: number): string => {
  const clean = singleLine(text)
  return clean.length <= width ? clean.padEnd(width, ' ') : `${clean.slice(0, Math.max(0, width - 1))}…`
}

const compactLabel = (text: string, width: number): string => {
  if (width <= 0) return ''
  const clean = singleLine(text)
  if (clean.length <= width) return clean.padEnd(width, ' ')
  const slash = clean.lastIndexOf('/')
  if (slash <= 0 || width < 10) return `${clean.slice(0, Math.max(0, width - 1))}…`
  const tail = clean.slice(slash)
  if (tail.length + 2 >= width) return `…${clean.slice(-(width - 1))}`
  const headBudget = width - tail.length - 1
  return `${clean.slice(0, headBudget)}…${tail}`
}

const normalizeDisplayPath = (raw: string, root: string): string => {
  const posix = raw.replaceAll('\\', '/')
  if (root === '') return posix
  const rel = relative(root, raw).replaceAll('\\', '/')
  if (rel === '') return '.'
  if (rel.startsWith('../../..') || /^[A-Za-z]:/.test(rel)) return posix
  return rel
}

const normalizeLabel = (raw: string, root: string): string => {
  const quoted = raw.length >= 2 && raw.startsWith('`') && raw.endsWith('`')
  const inner = quoted ? raw.slice(1, -1) : raw
  const wrap = (value: string): string => (quoted ? `\`${value}\`` : value)
  if (inner.startsWith('file:///')) {
    const hash = inner.indexOf('#')
    const base = hash === -1 ? inner : inner.slice(0, hash)
    const frag = hash === -1 ? '' : inner.slice(hash)
    try {
      const decoded = fileURLToPath(base)
      return wrap(`${normalizeDisplayPath(decoded, root)}${frag}`)
    } catch {
      return raw
    }
  }
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(inner) && (quoted || !inner.includes(' '))) {
    const rel = normalizeDisplayPath(inner, root)
    if (rel !== inner || !inner.includes(' ')) return wrap(rel)
  }
  return raw
}

const size = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 ** 2).toFixed(2)} MB`

const parentIdOf = (parent: string): string =>
  parent.includes('#') ? parent.slice(0, parent.lastIndexOf('#')) : ''

class Row {
  readonly id: string
  readonly parent: string
  label: string
  readonly depth: number
  state: 'running' | 'done' | 'fault' = 'running'
  bytes = 0
  detail = ''
  extraDone = 0
  extraBytes = 0
  constructor(signal: Signal, root: string) {
    this.id = signal.id
    this.parent = parentIdOf(signal.parent)
    this.label = normalizeLabel(signal.label, root)
    this.depth = signal.depth
  }
}

class DisplayItem {
  readonly key: string
  readonly kind: 'row' | 'summary'
  readonly branch: string
  readonly state: 'running' | 'done' | 'fault'
  readonly label: string
  readonly suffix: string
  readonly bytes: number
  readonly detail: string
  constructor(
    key: string,
    kind: 'row' | 'summary',
    branch: string,
    state: 'running' | 'done' | 'fault',
    label: string,
    bytes: number,
    detail: string,
    suffix = '',
  ) {
    this.key = key
    this.kind = kind
    this.branch = branch
    this.state = state
    this.label = label
    this.suffix = suffix
    this.bytes = bytes
    this.detail = detail
  }
}

class Board {
  readonly rows = new Map<string, Row>()
  readonly shards: Array<string> = []
  readonly notes: Array<string> = []
  root = ''
  orphanDone = 0
  orphanBytes = 0
  started = performance.now()
  finished = 0
  ticks = 0
  apply(signal: Signal, root = ''): void {
    if (root !== '') this.root = root
    if (signal.kind === 'skip') {
      const children = new Map<string, Array<string>>()
      for (const [key, r] of this.rows) {
        const parent = this.resolveParent(r.parent)
        const list = children.get(parent)
        if (list !== undefined) list.push(key)
        else children.set(parent, [key])
      }
      const purge = (id: string) => {
        for (const key of children.get(id) ?? []) {
          purge(key)
          this.rows.delete(key)
        }
      }
      purge(signal.id)
      this.rows.delete(signal.id)
      return
    }
    const row = this.rows.get(signal.id)
    if (signal.kind === 'begin') this.started = performance.now()
    else if (signal.kind === 'open') this.rows.set(signal.id, new Row(signal, this.root))
    else if (signal.kind === 'write') this.shards.push(signal.label)
    else if (signal.kind === 'end') this.finished = performance.now()
    else if (signal.kind === 'fault' && row === undefined) this.notes.push(signal.detail)
    else if (signal.kind === 'close' && row === undefined) {
      const parent = this.rows.get(this.resolveParent(parentIdOf(signal.parent)))
      if (parent !== undefined) {
        parent.extraDone += 1
        parent.extraBytes += signal.bytes
      } else {
        this.orphanDone += 1
        this.orphanBytes += signal.bytes
      }
      return
    }
    if (row === undefined) return
    if (signal.kind === 'close') {
      row.state = 'done'
      row.label = normalizeLabel(signal.label, this.root)
    }
    if (signal.kind === 'fault') row.state = 'fault'
    row.bytes = signal.bytes
    row.detail = signal.detail
  }
  private resolveParent(parent: string): string {
    let current = parent
    while (current !== '' && !this.rows.has(current)) {
      const slash = current.lastIndexOf('/')
      current = slash === -1 ? '' : current.slice(0, slash)
      const hash = current.lastIndexOf('#')
      if (hash !== -1) current = current.slice(0, hash)
    }
    return current
  }
  private childrenMap(): Map<string, Array<Row>> {
    const children = new Map<string, Array<Row>>()
    for (const row of this.rows.values()) {
      const parent = this.resolveParent(row.parent)
      const list = children.get(parent)
      if (list !== undefined) list.push(row)
      else children.set(parent, [row])
    }
    return children
  }
  private buildEntries(
    children: Map<string, Array<Row>>,
    parent: string,
    indent: string,
    maxSettledPerParent: number,
  ): Array<DisplayItem> {
    const siblings = children.get(parent) ?? []
    const parentRow = parent === '' ? undefined : this.rows.get(parent)
    const parentExtra = parent === '' ? this.orphanDone : (parentRow?.extraDone ?? 0)
    if (siblings.length === 0 && parentExtra === 0) return []
    const active: Array<Row> = []
    const doneGroups = new Map<string, { label: string; count: number; bytes: number; sample: Row }>()
    const faultGroups = new Map<string, { label: string; detail: string; count: number; sample: Row }>()
    for (const row of siblings) {
      const hasChildren = (children.get(row.id)?.length ?? 0) > 0 || row.extraDone > 0
      if (row.state === 'fault' && !hasChildren) {
        const key = `${row.label}\0${row.detail}`
        const existing = faultGroups.get(key)
        if (existing !== undefined) existing.count += 1
        else faultGroups.set(key, { label: row.label, detail: row.detail, count: 1, sample: row })
      } else if (row.state !== 'done' || hasChildren) {
        active.push(row)
      } else {
        const existing = doneGroups.get(row.label)
        if (existing !== undefined) {
          existing.count += 1
          existing.bytes += row.bytes
        } else {
          doneGroups.set(row.label, { label: row.label, count: 1, bytes: row.bytes, sample: row })
        }
      }
    }
    const groupedFaults = [...faultGroups.values()]
    const groupedDone = [...doneGroups.values()]
    const overflow = groupedDone.length > maxSettledPerParent ? groupedDone.slice(0, groupedDone.length - maxSettledPerParent) : []
    const shownDone = groupedDone.length > maxSettledPerParent ? groupedDone.slice(groupedDone.length - maxSettledPerParent) : groupedDone
    const overflowCount = overflow.reduce((sum, g) => sum + g.count, 0)
    const overflowBytes = overflow.reduce((sum, g) => sum + g.bytes, 0)
    const extraCount = parentExtra + overflowCount
    const extraBytes = (parent === '' ? this.orphanBytes : (parentRow?.extraBytes ?? 0)) + overflowBytes
    const totalNodes = active.length + groupedFaults.length + shownDone.length + (extraCount > 0 ? 1 : 0)
    const out: Array<DisplayItem> = []
    let cursor = 0
    const nextBranch = (): { readonly branch: string; readonly childIndent: string } => {
      cursor += 1
      const last = cursor === totalNodes
      return {
        branch: parent === '' ? '' : `${indent}${last ? '└─' : '├─'}`,
        childIndent: parent === '' ? '' : `${indent}${last ? '  ' : '│ '}`,
      }
    }
    for (const row of active) {
      const { branch, childIndent } = nextBranch()
      out.push(new DisplayItem(row.id, 'row', branch, row.state, row.label, row.bytes, row.detail))
      out.push(...this.buildEntries(children, row.id, childIndent, maxSettledPerParent))
    }
    for (const group of groupedFaults) {
      const { branch } = nextBranch()
      const suffix = group.count > 1 ? ` ×${group.count}` : ''
      out.push(new DisplayItem(group.sample.id, 'row', branch, 'fault', group.label, 0, group.detail, suffix))
    }
    for (const group of shownDone) {
      const { branch } = nextBranch()
      const suffix = group.count > 1 ? ` ×${group.count}` : ''
      out.push(new DisplayItem(group.sample.id, 'row', branch, 'done', group.label, group.bytes, group.sample.detail, suffix))
    }
    if (extraCount > 0) {
      const { branch } = nextBranch()
      out.push(
        new DisplayItem(
          `${parent}/+extra`,
          'summary',
          branch,
          'done',
          `+${extraCount} done`,
          extraBytes,
          '',
        ),
      )
    }
    return out
  }
  lines(columns: number, height: number, settling = false): ReadonlyArray<string> {
    const children = this.childrenMap()
    let settled = this.orphanDone
    let faults = this.notes.length
    let totalRows = this.orphanDone
    let bytes = this.orphanBytes
    for (const row of this.rows.values()) {
      totalRows += 1 + row.extraDone
      bytes += row.bytes + row.extraBytes
      if (row.state !== 'running') settled += 1
      settled += row.extraDone
      if (row.state === 'fault') faults += 1
    }
    const elapsed = (this.finished || performance.now()) - this.started
    const spin = this.finished === 0 ? (SPINNER[this.ticks++ % SPINNER.length] ?? '') : '◆'
    const progress = totalRows === 0 ? (this.finished === 0 ? 0 : 1) : settled / totalRows
    const width = Math.max(24, Math.min(110, columns - 2))
    const segWidth = 10
    const ruleLen = Math.max(2, width - 9 - segWidth)
    const filledSegs =
      this.finished === 0 && settled < totalRows
        ? Math.min(segWidth - 1, Math.round(progress * segWidth))
        : Math.round(progress * segWidth)
    const bar = `${paint('green', '█'.repeat(filledSegs))}${paint('dim', '░'.repeat(segWidth - filledSegs))}`
    const topBar = `${paint('cyan', spin)} ${paint('bold', 'uncat')} ${paint('dim', '━'.repeat(ruleLen))} ${bar}`
    const maxSettledPerParent = settling ? 8 : Math.max(3, Math.min(6, Math.floor(Math.max(6, height - 4) / 2)))
    let entries = this.buildEntries(children, '', '', maxSettledPerParent)
    const maxBody = settling ? Number.MAX_SAFE_INTEGER : Math.max(3, height - 4)
    if (entries.length > maxBody) {
      const budget = maxBody - 1
      const keep = new Set<number>()
      const ancestorStack: Array<{ readonly depth: number; readonly index: number }> = []
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        if (entry === undefined) continue
        const depth = entry.branch.length / 2
        while (ancestorStack.length > 0 && (ancestorStack[ancestorStack.length - 1]?.depth ?? -1) >= depth) {
          ancestorStack.pop()
        }
        if (entry.state !== 'done' && keep.size < budget) {
          const needed = ancestorStack.filter((a) => !keep.has(a.index)).length + (keep.has(i) ? 0 : 1)
          if (keep.size + needed <= budget) {
            for (const ancestor of ancestorStack) keep.add(ancestor.index)
            keep.add(i)
          } else {
            keep.add(i)
          }
        }
        ancestorStack.push({ depth, index: i })
      }
      for (let i = entries.length - 1; i >= 0 && keep.size < budget; i--) keep.add(i)
      const omitted = entries.length - keep.size
      const clipped = entries.filter((_, i) => keep.has(i))
      if (omitted > 0) {
        clipped.push(new DisplayItem('viewport/+more', 'summary', '', 'done', `+${omitted} more`, 0, ''))
      }
      entries = clipped
    }
    const sizeWidth = 9
    const tailReserve = sizeWidth + 9
    const body = entries.map((entry) => {
      const glyph =
        entry.kind === 'summary'
          ? paint('dim', '·')
          : entry.state === 'done'
            ? paint('green', GLYPH.done)
            : entry.state === 'fault'
              ? paint('red', GLYPH.fault)
              : paint('yellow', GLYPH.running)
      const connector = entry.branch === '' ? '' : paint('dim', entry.branch)
      const maxBranch = Math.max(0, width - 5 - tailReserve - 6)
      const rawBranch = entry.branch.length > maxBranch ? `…` : entry.branch
      const shownConnector = rawBranch === '' ? '' : paint('dim', rawBranch)
      const maxLabelLen = Math.max(4, width - 5 - rawBranch.length - tailReserve)
      const labelWithSuffix =
        entry.suffix === ''
          ? compactLabel(entry.label, maxLabelLen)
          : `${compactLabel(entry.label, Math.max(1, maxLabelLen - entry.suffix.length)).trimEnd()}${entry.suffix}`.padEnd(
              maxLabelLen,
              ' ',
            )
      const labelText = labelWithSuffix.length > maxLabelLen ? labelWithSuffix.slice(0, maxLabelLen) : labelWithSuffix
      const styledLabel =
        entry.kind === 'summary'
          ? paint('dim', labelText)
          : entry.state === 'running'
            ? paint('bold', labelText)
            : labelText
      const sizeText = entry.bytes > 0 ? paint('dim', size(entry.bytes).padStart(sizeWidth, ' ')) : ' '.repeat(sizeWidth)
      const tail =
        entry.state === 'fault'
          ? paint('red', fit(entry.detail, tailReserve - 1))
          : `${sizeText} ▕${paint('cyan', meter(volume(entry.bytes), 6))}▏`
      return `  ${rawBranch === entry.branch ? connector : shownConnector}${glyph} ${styledLabel} ${tail}`
    })
    const plainFooterParts = [
      `◷ ${(elapsed / 1000).toFixed(1)}s`,
      totalRows > 0 ? `${settled}/${totalRows}` : '',
      size(bytes),
      this.shards.length > 0 ? `✂ ${this.shards.length}` : '',
      faults > 0 ? `✖ ${faults}` : '',
    ].filter((part) => part !== '')
    const meterPart = ` ▕${paint('cyan', meter(volume(bytes), 6))}▏`
    const footerParts = [
      `  ${paint('yellow', `◷ ${(elapsed / 1000).toFixed(1)}s`)}`,
      totalRows > 0 ? `${settled}/${totalRows}` : '',
      `${size(bytes)}${meterPart}`,
      this.shards.length > 0 ? `✂ ${paint('magenta', String(this.shards.length))}` : '',
      faults > 0 ? paint('red', `✖ ${faults}`) : '',
    ].filter((part) => part !== '')
    const plainLen = 2 + plainFooterParts.join(' · ').length + 9
    const footer =
      plainLen <= width
        ? footerParts.join(' · ')
        : `  ${fit(plainFooterParts.join(' · '), Math.max(8, width - 2))}`
    return [topBar, ...body, footer]
  }
}

const makeHudPort = () => {
  const board = new Board()
  const bus = new HookableCore<{ signal: (signal: Signal, root: string) => void }>()
  const stream = process.stderr
  let drawn = 0
  let last = -Infinity
  let timer: NodeJS.Timeout | undefined
  const erase = (): void => {
    if (drawn > 0) stream.write(`\u001b[${drawn}F\u001b[J`)
    drawn = 0
  }
  const draw = (force: boolean): void => {
    const now = performance.now()
    if (!stream.isTTY || (!force && now - last < 60)) return
    last = now
    const lines = board.lines(stream.columns || 80, stream.rows || 24, false)
    erase()
    stream.write(`${lines.join('\n')}\n`)
    drawn = lines.length
  }
  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }
  bus.hook('signal', (signal, root) => {
    if (signal.kind === 'begin') {
      board.rows.clear()
      board.shards.length = 0
      board.notes.length = 0
      board.orphanDone = 0
      board.orphanBytes = 0
      board.finished = 0
      board.ticks = 0
      board.root = root
      stopTimer()
      if (stream.isTTY) {
        timer = setInterval(() => {
          draw(true)
        }, 80)
        timer.unref()
      }
    }
    board.apply(signal, root)
    if (signal.kind === 'end') {
      stopTimer()
      draw(true)
    } else if (signal.kind === 'begin') {
      draw(true)
    } else {
      draw(false)
    }
  })
  return {
    push: (signal: Signal, root: string): void => void bus.callHook('signal', signal, root),
    settle: (): ReadonlyArray<string> => {
      stopTimer()
      erase()
      return board.lines(stream.columns || 80, Number.MAX_SAFE_INTEGER, true)
    },
    dispose: (): void => {
      stopTimer()
      erase()
    },
  }
}

class HudPort extends Context.Service<HudPort>()('uncat/hud/HudPort', {
  make: Effect.sync(() => makeHudPort()),
}) {
  static readonly layer: Layer.Layer<HudPort> = Layer.effect(
    HudPort,
    Effect.acquireRelease(
      Effect.sync(() => makeHudPort()),
      (port) => Effect.sync(() => port.dispose()),
    ),
  )
}

let markdownReady: Promise<void> | undefined

class MarkdownPort extends Context.Service<MarkdownPort>()('uncat/hud/MarkdownPort', {
  make: Effect.sync(() => ({
    render: (markdown: string): Effect.Effect<string> =>
      Effect.promise(async () => {
        await (markdownReady ??= init())
        return renderToAnsi(markdown)
      }),
  })),
}) {
  static readonly layer: Layer.Layer<MarkdownPort> = Layer.unwrap(
    Effect.sync(() => Layer.effect(MarkdownPort, MarkdownPort.make)),
  )
}

const summary = (outcome: Outcome, root: string): string => {
  const { report } = outcome
  const headline = `**${report.sources}** sources · **${size(report.bytes)}** · **${report.lines}** lines · **${(report.elapsedMs / 1000).toFixed(2)} s**`
  const outputs = report.outputs.map(
    (output) =>
      `| \`${(relative(root, output.path) || output.path).replaceAll('\\', '/')}\` | ${segments(output.chars / Math.max(1, report.chars), 8, false)} ${size(output.bytes)} | ${output.lines} |`,
  )
  const table = outputs.length === 0 ? [] : ['', '| output | volume | lines |', '| --- | --- | --- |', ...outputs]
  const assets = report.assets.map(
    (asset) =>
      `| \`${(relative(root, asset.path) || asset.path).replaceAll('\\', '/')}\` | ${size(asset.bytes)} | \`${(relative(root, asset.source) || asset.source).replaceAll('\\', '/')}\` |`,
  )
  const assetTable = assets.length === 0 ? [] : ['', '| asset | size | target |', '| --- | --- | --- |', ...assets]
  const chunks =
    report.chunks.length === 0
      ? []
      : ['', `**${report.chunks.length}** located blocks · first at line ${report.chunks[0]?.from.line ?? 1}`]
  return [headline, ...table, ...assetTable, ...chunks].join('\n')
}

export const feature: Feature = defineFeature({
  name: NAME,
  refine: (_, base) => ({
    layers: [...base.layers, HudPort.layer, MarkdownPort.layer],
    presenters: [
      ...base.presenters,
      new Presenter({
        name: NAME,
        priority: 50,
        skeleton: false,
        auto: Effect.succeed(hasTTY && (process.stderr.isTTY ?? false) && !isCI),
        observe: (signal) =>
          Effect.gen(function* () {
            const frame = yield* Ambient.Current
            const port = yield* requirePort(HudPort)
            port.push(signal, frame.root)
          }),
        present: (outcome) =>
          Effect.gen(function* () {
            const frame = yield* Ambient.Current
            const hud = yield* requirePort(HudPort)
            const markdown = yield* requirePort(MarkdownPort)
            const rendered = yield* markdown.render(summary(outcome, frame.root))
            const tree = hud.settle()
            if (outcome.toStdout) process.stdout.write(outcome.text.endsWith('\n') ? outcome.text : `${outcome.text}\n`)
            const output = outcome.toStdout ? process.stderr : process.stdout
            intro(paint(['bgCyan', 'black', 'bold'], ' uncat '), { output })
            log.message(tree.join('\n'), { output, symbol: paint('cyan', '◇') })
            log.message(rendered.trimEnd(), { output })
            const groupedDiagnostics = new Map<string, { message: string; hint: string; count: number }>()
            for (const diagnostic of outcome.report.diagnostics) {
              const key = `${diagnostic.message}\0${diagnostic.hint}`
              const existing = groupedDiagnostics.get(key)
              if (existing !== undefined) existing.count += 1
              else groupedDiagnostics.set(key, { message: diagnostic.message, hint: diagnostic.hint, count: 1 })
            }
            for (const diagnostic of groupedDiagnostics.values()) {
              const suffix = diagnostic.count > 1 ? ` (×${diagnostic.count})` : ''
              log.error(`${diagnostic.message}${suffix}${diagnostic.hint === '' ? '' : `\n${diagnostic.hint}`}`, {
                output,
              })
            }
            outro(
              outcome.report.diagnostics.length === 0
                ? paint('green', '◆ done')
                : paint('red', `✖ ${outcome.report.diagnostics.length} unresolved`),
              { output },
            )
          }),
      }),
    ],
  }),
})
