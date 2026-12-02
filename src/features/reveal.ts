/*
 * File-manager reveal support that opens the user's native file browser with
 * generated bundle shards and asset symlinks selected.
 */
import { randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { platform } from 'node:process'
import { pathToFileURL } from 'node:url'
import { Context, Effect, Layer } from 'effect'
import spawn, { SubprocessError } from 'nano-spawn'
import { Fault, flag } from '../program/model.ts'
import { Feature, defineFeature, requirePort } from '../program/program.ts'

const NAME = 'reveal'

const revealFlag = flag({
  key: NAME,
  alias: 'r',
  description: 'Open the file manager with generated bundle files selected',
  fallback: false,
})

const winSystemBin = (relativePath: string, fallback: string): string => {
  const root = process.env['SystemRoot']
  return root === undefined || root === '' ? fallback : join(root, relativePath)
}

const WIN_POWERSHELL = winSystemBin(join('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'powershell.exe')

const WIN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'U'), 'Run')",
  "$mb = $ab.DefineDynamicModule('M')",
  "$tb = $mb.DefineType('W', 'Public')",
  "$sig = { param($n,$d,$r,$p) $m = $tb.DefinePInvokeMethod($n,$d,'Public,Static','Standard',$r,$p,'Winapi','Unicode'); $m.SetImplementationFlags([Reflection.MethodImplAttributes]'PreserveSig') }",
  "& $sig 'GetCurrentThreadId' 'kernel32.dll' ([uint32]) @()",
  "& $sig 'GetThreadDesktop' 'user32.dll' ([IntPtr]) @([uint32])",
  "& $sig 'GetUserObjectInformationW' 'user32.dll' ([bool]) @([IntPtr],[int],[IntPtr],[int],[int].MakeByRefType())",
  "& $sig 'IsIconic' 'user32.dll' ([bool]) @([IntPtr])",
  "& $sig 'ShowWindow' 'user32.dll' ([bool]) @([IntPtr],[int])",
  "& $sig 'SetForegroundWindow' 'user32.dll' ([bool]) @([IntPtr])",
  '$w32 = $tb.CreateType()',
  '$ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal(512)',
  '$need = 0',
  '$desktop = "Default"',
  'try {',
  '  $hDesk = $w32::GetThreadDesktop($w32::GetCurrentThreadId())',
  '  if ($w32::GetUserObjectInformationW($hDesk, 2, $ptr, 512, [ref]$need)) {',
  '    $desktop = [Runtime.InteropServices.Marshal]::PtrToStringUni($ptr)',
  '  }',
  '} finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr) }',
  '$isDefault = $desktop.Equals("Default", "OrdinalIgnoreCase")',
  '$rawDir = [IO.Path]::GetFullPath($env:UNCAT_REVEAL_DIR)',
  "$normDir = $rawDir.TrimEnd('\\')",
  '$files = @($env:UNCAT_REVEAL_FILES | ConvertFrom-Json | ForEach-Object { $_ })',
  '$before = @()',
  "if ($env:UNCAT_REVEAL_BEFORE) { $before = @($env:UNCAT_REVEAL_BEFORE | ConvertFrom-Json | ForEach-Object { [string]$_ }) }",
  '$shell = New-Object -ComObject Shell.Application',
  'function Find-Win($s, $target, $exclude) {',
  '  $s.Windows() | Where-Object {',
  '    try {',
  '      if ($exclude -contains [string]$_.HWND) { return $false }',
  "      [IO.Path]::GetFullPath($_.Document.Folder.Self.Path).TrimEnd('\\').Equals($target, 'OrdinalIgnoreCase')",
  '    } catch { $false }',
  '  } | Select-Object -Last 1',
  '}',
  '$win = $null',
  "if ($env:UNCAT_REVEAL_NO_SPAWN -ne '1') {",
  '  if (-not $isDefault) {',
  '    $before = @(',
  '      try {',
  '        $shell.Windows() | ForEach-Object {',
  '          try {',
  "            if ([IO.Path]::GetFullPath($_.Document.Folder.Self.Path).TrimEnd('\\').Equals($normDir, 'OrdinalIgnoreCase')) {",
  '              [string]$_.HWND',
  '            }',
  '          } catch {}',
  '        }',
  '      } catch {}',
  '    )',
  '    $json = ConvertTo-Json -InputObject @($before) -Compress',
  '    [Console]::Out.WriteLine("UNCAT_BEFORE:$json")',
  '    exit 10',
  '  }',
  '  $win = Find-Win $shell $normDir @()',
  '  if ($null -eq $win) {',
  '    $arg = if ($rawDir -match "^[A-Za-z]:\\\\$") { $rawDir } else { "`"$($rawDir.TrimEnd(\'\\\'))`"" }',
  '    Start-Process explorer.exe -ArgumentList @($arg) | Out-Null',
  '    $sw = [Diagnostics.Stopwatch]::StartNew()',
  '    while ($null -eq $win -and $sw.ElapsedMilliseconds -lt 3500) {',
  '      Start-Sleep -Milliseconds 60',
  '      $win = Find-Win $shell $normDir @()',
  '    }',
  '    if ($null -eq $win) { exit 11 }',
  '  }',
  '} else {',
  '  $sw = [Diagnostics.Stopwatch]::StartNew()',
  '  while ($null -eq $win -and $sw.ElapsedMilliseconds -lt 3500) {',
  '    Start-Sleep -Milliseconds 60',
  '    $win = Find-Win $shell $normDir $before',
  '  }',
  '  if ($null -eq $win) { $win = Find-Win $shell $normDir @() }',
  '  if ($null -eq $win) { exit 10 }',
  '}',
  '$sw = [Diagnostics.Stopwatch]::StartNew()',
  '$refreshed = $false',
  'while ($sw.ElapsedMilliseconds -lt 3000) {',
  '  try {',
  '    $folder = $win.Document.Folder',
  '    $ready = $win.ReadyState -eq 4 -and -not $win.Busy',
  '    $items = @($files | ForEach-Object { $folder.ParseName($_) })',
  '    $missing = @($items | Where-Object { $null -eq $_ }).Count',
  '    $populated = $true',
  '    if ($files.Count -gt 0) { $populated = @($folder.Items()).Count -gt 0 }',
  '    if ($ready -and $populated -and $missing -eq 0) { break }',
  '    if ($missing -gt 0 -and -not $refreshed) { try { $win.Refresh() } catch {}; $refreshed = $true }',
  '  } catch {}',
  '  Start-Sleep -Milliseconds 60',
  '}',
  '$selSw = [Diagnostics.Stopwatch]::StartNew()',
  'while ($selSw.ElapsedMilliseconds -lt 2000) {',
  '  $expected = 0',
  '  try {',
  '    $folder = $win.Document.Folder',
  '    $flag = 29',
  '    foreach ($name in $files) {',
  '      $item = $folder.ParseName($name)',
  '      if ($null -ne $item) {',
  '        $win.Document.SelectItem($item, $flag)',
  '        $flag = 1',
  '        $expected++',
  '      }',
  '    }',
  '  } catch {}',
  '  Start-Sleep -Milliseconds 200',
  '  $selected = try { @($win.Document.SelectedItems()).Count } catch { 0 }',
  '  if ($files.Count -eq 0 -or ($expected -eq $files.Count -and $selected -ge $expected)) { break }',
  '  if (-not $refreshed) { try { $win.Refresh() } catch {}; $refreshed = $true }',
  '}',
  'try { $win.Visible = $true } catch {}',
  'if ($isDefault) {',
  '  try { $h = [IntPtr]$win.HWND; $w32::ShowWindow($h, $(if ($w32::IsIconic($h)) { 9 } else { 5 })) | Out-Null } catch {}',
  '  try { $w32::SetForegroundWindow([IntPtr]$win.HWND) | Out-Null } catch {}',
  '}',
].join('\n')

const faultOf = (subject: string, cause: unknown): Fault =>
  new Fault({
    code: 'reveal',
    message: `cannot reveal files: ${cause instanceof Error ? (cause.message.split('\n')[0] ?? '') : String(cause)}`,
    subject,
    hint: 'open the output directory manually',
  })

const validateSchtasksDir = (dir: string): void => {
  if (dir.length > 240 || /["\r\n\0]/.test(dir)) {
    throw new Error(`unsafe path for schtasks fallback: ${dir}`)
  }
}

const schtasksTarget = (dir: string): string => {
  validateSchtasksDir(dir)
  return /^[A-Za-z]:\\$/.test(dir) ? `explorer.exe ${dir}` : `explorer.exe "${dir.replace(/\\+$/, '')}"`
}

const runWinScript = async (
  dir: string,
  files: ReadonlyArray<string>,
  before: ReadonlyArray<string> | undefined,
): Promise<{ readonly code: number; readonly before: ReadonlyArray<string> }> => {
  const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')
  try {
    await spawn(WIN_POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      signal: AbortSignal.timeout(12_000),
      env: {
        ...process.env,
        UNCAT_REVEAL_DIR: dir,
        UNCAT_REVEAL_FILES: JSON.stringify(files),
        UNCAT_REVEAL_NO_SPAWN: before === undefined ? '0' : '1',
        UNCAT_REVEAL_BEFORE: before === undefined ? '' : JSON.stringify(before),
      },
    })
    return { code: 0, before: [] }
  } catch (error) {
    if (error instanceof SubprocessError && error.exitCode === 10) {
      const marker = 'UNCAT_BEFORE:'
      const line = error.stdout.split(/\r?\n/).find((entry) => entry.startsWith(marker))
      let parsed: ReadonlyArray<string> = []
      if (line !== undefined) {
        try {
          const raw: unknown = JSON.parse(line.slice(marker.length))
          if (Array.isArray(raw)) parsed = raw.map((item) => String(item))
        } catch {
          parsed = []
        }
      }
      return { code: 10, before: parsed }
    }
    throw error
  }
}

const revealWindows = async (groups: ReadonlyMap<string, ReadonlyArray<string>>): Promise<void> => {
  const schtasks = winSystemBin(join('System32', 'schtasks.exe'), 'schtasks.exe')
  for (const [dir, paths] of groups) {
    const names = paths.map((item) => basename(item))
    const first = await runWinScript(dir, names, undefined)
    if (first.code === 10) {
      const task = `uncat-reveal-${process.pid}-${randomBytes(3).toString('hex')}`
      try {
        await spawn(
          schtasks,
          ['/create', '/tn', task, '/tr', schtasksTarget(dir), '/sc', 'daily', '/st', '23:59', '/it', '/f'],
          { windowsHide: true, signal: AbortSignal.timeout(5_000) },
        )
        await spawn(schtasks, ['/run', '/tn', task], { windowsHide: true, signal: AbortSignal.timeout(5_000) })
        const retry = await runWinScript(dir, names, first.before)
        if (retry.code !== 0) throw new Error(`Explorer window did not appear for ${dir}`)
      } finally {
        await spawn(schtasks, ['/delete', '/tn', task, '/f'], {
          windowsHide: true,
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined)
      }
    }
  }
}

const revealDarwin = async (paths: ReadonlyArray<string>): Promise<void> => {
  await spawn('open', ['-R', ...paths], { signal: AbortSignal.timeout(5_000) })
}

const gvariantUris = (paths: ReadonlyArray<string>): string =>
  `[${paths.map((item) => `'${pathToFileURL(item).href.replaceAll("'", "\\'")}'`).join(', ')}]`

const revealLinux = async (paths: ReadonlyArray<string>, groups: ReadonlyMap<string, ReadonlyArray<string>>): Promise<void> => {
  try {
    await spawn(
      'gdbus',
      [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.FileManager1',
        '--object-path',
        '/org/freedesktop/FileManager1',
        '--method',
        'org.freedesktop.FileManager1.ShowItems',
        gvariantUris(paths),
        '',
      ],
      { signal: AbortSignal.timeout(5_000) },
    )
  } catch {
    for (const dir of groups.keys()) await spawn('xdg-open', [dir], { signal: AbortSignal.timeout(5_000) })
  }
}

const groupByDir = async (paths: ReadonlyArray<string>): Promise<{
  readonly unique: ReadonlyArray<string>
  readonly groups: ReadonlyMap<string, ReadonlyArray<string>>
}> => {
  const seen = new Set<string>()
  const unique: Array<string> = []
  const groups = new Map<string, Array<string>>()
  for (const raw of paths) {
    const folder = await realpath(dirname(raw)).catch(() => resolve(dirname(raw)))
    const full = join(folder, basename(raw))
    const key = platform === 'win32' ? full.toLowerCase() : full
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(full)
    groups.set(folder, [...(groups.get(folder) ?? []), full])
  }
  return { unique, groups }
}

class RevealPort extends Context.Service<RevealPort>()('uncat/reveal/RevealPort', {
  make: Effect.sync(() => ({
    show: (paths: ReadonlyArray<string>): Effect.Effect<void, Fault> =>
      Effect.tryPromise({
        try: async () => {
          if (paths.length === 0) return
          const { unique, groups } = await groupByDir(paths)
          if (platform === 'win32') await revealWindows(groups)
          else if (platform === 'darwin') await revealDarwin(unique)
          else await revealLinux(unique, groups)
        },
        catch: (cause) => faultOf(paths[0] ?? '', cause),
      }),
  })),
}) {
  static readonly layer: Layer.Layer<RevealPort> = Layer.unwrap(
    Effect.sync(() => Layer.effect(RevealPort, RevealPort.make)),
  )
}

export const feature: Feature = defineFeature({
  name: NAME,
  refine: (_, base) => ({
    layers: [...base.layers, RevealPort.layer],
    settings: [...base.settings, revealFlag],
    reveal: (paths) =>
      Effect.gen(function* () {
        yield* base.reveal(paths)
        const port = yield* requirePort(RevealPort)
        yield* port.show(paths)
      }),
    afterRun: (active, outcome) =>
      Effect.gen(function* () {
        yield* base.afterRun(active, outcome)
        if (!(yield* revealFlag.read)) return
        const paths = [
          ...outcome.report.outputs.map((output) => output.path),
          ...outcome.report.assets.map((asset) => asset.path),
        ]
        if (paths.length === 0) {
          process.stderr.write('uncat: nothing to reveal (no output files written)\n')
          return
        }
        yield* active.reveal(paths).pipe(
          Effect.catch((fault) =>
            Effect.sync(() => {
              process.stderr.write(`uncat: ${fault.message}${fault.hint === '' ? '' : ` (${fault.hint})`}\n`)
            }),
          ),
        )
      }),
  }),
})
