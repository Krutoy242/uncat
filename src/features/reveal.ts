/*
 * File-manager reveal support that opens the user's native file browser with
 * generated bundle shards and asset symlinks selected.
 */
import { randomBytes } from 'node:crypto'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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
  "& $sig 'IsWindowVisible' 'user32.dll' ([bool]) @([IntPtr])",
  "& $sig 'IsIconic' 'user32.dll' ([bool]) @([IntPtr])",
  "& $sig 'ShowWindow' 'user32.dll' ([bool]) @([IntPtr],[int])",
  "& $sig 'SetForegroundWindow' 'user32.dll' ([bool]) @([IntPtr])",
  "& $sig 'AllowSetForegroundWindow' 'user32.dll' ([bool]) @([uint32])",
  "& $sig 'ILCreateFromPathW' 'shell32.dll' ([IntPtr]) @([string])",
  "& $sig 'ILFindLastID' 'shell32.dll' ([IntPtr]) @([IntPtr])",
  "& $sig 'ILFree' 'shell32.dll' ([void]) @([IntPtr])",
  "& $sig 'SHChangeNotify' 'shell32.dll' ([void]) @([int],[uint32],[string],[IntPtr])",
  "& $sig 'SHOpenFolderAndSelectItems' 'shell32.dll' ([int]) @([IntPtr],[uint32],[IntPtr[]],[uint32])",
  '$w32 = $tb.CreateType()',
  "if ($env:UNCAT_REVEAL_DIRECT -ne '1') {",
  '  $ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal(512)',
  '  $need = 0',
  '  $desktop = "Default"',
  '  try {',
  '    $hDesk = $w32::GetThreadDesktop($w32::GetCurrentThreadId())',
  '    if ($w32::GetUserObjectInformationW($hDesk, 2, $ptr, 512, [ref]$need)) {',
  '      $desktop = [Runtime.InteropServices.Marshal]::PtrToStringUni($ptr)',
  '    }',
  '  } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr) }',
  '  if (-not $desktop.Equals("Default", "OrdinalIgnoreCase")) { exit 10 }',
  '}',
  '$payload = $env:UNCAT_REVEAL_PAYLOAD | ConvertFrom-Json',
  '$dir = [IO.Path]::GetFullPath([string]$payload.dir)',
  "$normDir = $dir.TrimEnd('\\')",
  '$paths = @($payload.files | ForEach-Object { [IO.Path]::GetFullPath([string]$_) })',
  '$names = @($paths | ForEach-Object { [IO.Path]::GetFileName($_) })',
  '$shell = New-Object -ComObject Shell.Application',
  'function Find-Win($s, $target, $skip = [IntPtr]::Zero) {',
  '  $hidden = $null',
  '  foreach ($w in @($s.Windows())) {',
  '    try {',
  '      $h = [IntPtr]$w.HWND',
  '      if ($skip -ne [IntPtr]::Zero -and $h -eq $skip) { continue }',
  '      $p = [string]$w.Document.Folder.Self.Path',
  "      if ($p -notmatch '^[A-Za-z]:\\\\|^\\\\\\\\') { continue }",
  "      if (-not [IO.Path]::GetFullPath($p).TrimEnd('\\').Equals($target, 'OrdinalIgnoreCase')) { continue }",
  '      if ($w32::IsWindowVisible($h)) { return $w }',
  '      $hidden = $w',
  '    } catch {}',
  '  }',
  '  return $hidden',
  '}',
  'function Focus-Win($w) {',
  '  if ($null -eq $w) { return }',
  '  $w.Visible = $true',
  '  $h = [IntPtr]$w.HWND',
  '  if ($w32::IsIconic($h)) { $w32::ShowWindow($h, 9) | Out-Null }',
  '  $w32::SetForegroundWindow($h) | Out-Null',
  '}',
  'function Select-InWin($w, $names) {',
  '  $sw = [Diagnostics.Stopwatch]::StartNew()',
  '  $refreshed = $false',
  '  $want = @($names | ForEach-Object { $_.ToLowerInvariant() })',
  '  while ($sw.ElapsedMilliseconds -lt 2000) {',
  '    $ready = $false',
  '    try {',
  '      $ready = $w.ReadyState -eq 4 -and -not $w.Busy',
  '      $folder = $w.Document.Folder',
  '      $items = @($names | ForEach-Object { $folder.ParseName($_) } | Where-Object { $null -ne $_ })',
  '      if ($ready -and $items.Count -eq $names.Count) {',
  '        $flag = 29',
  '        foreach ($item in $items) { $w.Document.SelectItem($item, $flag); $flag = 1 }',
  '        Start-Sleep -Milliseconds 120',
  '        $sel = $w.Document.SelectedItems()',
  '        $got = @(if ($null -ne $sel) { $sel | ForEach-Object { [IO.Path]::GetFileName([string]$_.Path).ToLowerInvariant() } })',
  '        if ($got.Count -eq $want.Count -and (@($want | Where-Object { $got -notcontains $_ }).Count -eq 0)) {',
  '          Focus-Win $w',
  '          return',
  '        }',
  '      }',
  '      if (-not $refreshed -and ($ready -or $sw.ElapsedMilliseconds -ge 250)) { $w.Refresh(); $refreshed = $true }',
  '    } catch {}',
  '    Start-Sleep -Milliseconds 80',
  '  }',
  '  throw "cannot select all items in Explorer window"',
  '}',
  '$folderPidl = [IntPtr]::Zero',
  "$itemPidls = New-Object 'Collections.Generic.List[IntPtr]'",
  "$childPidls = New-Object 'Collections.Generic.List[IntPtr]'",
  '$keepOpen = $false',
  'try {',
  '  $folderPidl = $w32::ILCreateFromPathW($dir)',
  '  if ($folderPidl -eq [IntPtr]::Zero) { throw "cannot resolve folder PIDL: $dir" }',
  '  foreach ($path in $paths) {',
  '    $pidl = $w32::ILCreateFromPathW($path)',
  '    if ($pidl -eq [IntPtr]::Zero) { throw "cannot resolve path PIDL: $path" }',
  '    $itemPidls.Add($pidl)',
  '    $childPidls.Add($w32::ILFindLastID($pidl))',
  '  }',
  '  if ($childPidls.Count -eq 0) { throw "cannot resolve file PIDLs in $dir" }',
  '  $w32::SHChangeNotify(0x00001000, 0x2005, $dir, [IntPtr]::Zero)',
  '  $w32::AllowSetForegroundWindow([uint32]::MaxValue) | Out-Null',
  '  $existing = Find-Win $shell $normDir',
  '  $dead = [IntPtr]::Zero',
  '  if ($null -ne $existing) {',
  '    $wasVis = $false',
  '    try { $wasVis = $w32::IsWindowVisible([IntPtr]$existing.HWND) } catch {}',
  '    if ($wasVis) {',
  '      Select-InWin $existing $names',
  '    } else {',
  '      try {',
  '        Select-InWin $existing $names',
  '      } catch {',
  '        try { $dead = [IntPtr]$existing.HWND } catch {}',
  '        try { $existing.Quit() } catch {}',
  '        $existing = $null',
  '      }',
  '    }',
  '  }',
  '  if ($null -eq $existing) {',
  '    $rs = [Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()',
  "    $rs.ApartmentState = 'STA'",
  "    $rs.ThreadOptions = 'ReuseThread'",
  '    $rs.Open()',
  '    $ps = [PowerShell]::Create()',
  '    $ps.Runspace = $rs',
  '    $null = $ps.AddScript({ param($t, $fp, $cp) $t::SHOpenFolderAndSelectItems($fp, [uint32]$cp.Length, $cp, [uint32]0) }).AddArgument($w32).AddArgument($folderPidl).AddArgument($childPidls.ToArray())',
  '    $async = $ps.BeginInvoke()',
  '    if ($async.AsyncWaitHandle.WaitOne(2500)) {',
  '      try { $res = $ps.EndInvoke($async); $hadErr = $ps.HadErrors } finally { $ps.Dispose(); $rs.Dispose() }',
  '      if ($hadErr -or $null -eq $res -or $res.Count -eq 0) { throw "SHOpenFolderAndSelectItems invocation failed" }',
  '      $hr = [int]$res[0]',
  '      if ($hr -lt 0) { throw ("SHOpenFolderAndSelectItems failed: 0x{0:X8}" -f $hr) }',
  '      $sw = [Diagnostics.Stopwatch]::StartNew()',
  '      $opened = $null',
  '      while ($null -eq $opened -and $sw.ElapsedMilliseconds -lt 1500) {',
  '        $opened = Find-Win $shell $normDir $dead',
  '        if ($null -eq $opened) { Start-Sleep -Milliseconds 50 }',
  '      }',
  '      if ($null -eq $opened) { throw "Explorer window did not appear for $dir" }',
  '      try { $opened.Visible = $true } catch {}',
  '      try { Select-InWin $opened $names } catch { Focus-Win $opened; throw }',
  '    } else {',
  '      $keepOpen = $true',
  '      Start-Process explorer.exe -WindowStyle Normal -ArgumentList @("/select,`"$($paths[0])`"") | Out-Null',
  '      $sw = [Diagnostics.Stopwatch]::StartNew()',
  '      $opened = $null',
  '      while ($null -eq $opened -and $sw.ElapsedMilliseconds -lt 3500) {',
  '        $opened = Find-Win $shell $normDir $dead',
  '        if ($null -eq $opened) { Start-Sleep -Milliseconds 60 }',
  '      }',
  '      if ($null -eq $opened) { throw "Explorer window did not appear for $dir" }',
  '      try { $opened.Visible = $true } catch {}',
  '      try { Select-InWin $opened $names } catch { Focus-Win $opened; throw }',
  '    }',
  '  }',
  '} finally {',
  '  if (-not $keepOpen) {',
  '    foreach ($pidl in $itemPidls) { $w32::ILFree($pidl) }',
  '    if ($folderPidl -ne [IntPtr]::Zero) { $w32::ILFree($folderPidl) }',
  '  }',
  '}',
].join('\n')

const errorSummary = (cause: unknown): string => {
  if (cause instanceof SubprocessError) {
    const raw = cause.stderr.trim()
    if (raw.startsWith('#< CLIXML')) {
      const match = /<S S="Error">([\s\S]*?)<\/S>/.exec(raw)
      if (match?.[1] !== undefined) {
        const cleaned = match[1].replaceAll('_x000D__x000A_', ' ').trim()
        if (cleaned !== '') return cleaned
      }
    }
    const stderrLine = cause.stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== '' && !line.startsWith('#< CLIXML'))
    if (stderrLine !== undefined) return stderrLine
    return cause.exitCode === undefined
      ? (cause.message.split('\n')[0] ?? '')
      : `exit code ${cause.exitCode}`
  }
  return cause instanceof Error ? (cause.message.split('\n')[0] ?? '') : String(cause)
}

const faultOf = (subject: string, cause: unknown): Fault =>
  new Fault({
    code: 'reveal',
    message: `cannot reveal files: ${errorSummary(cause)}`,
    subject,
    hint: 'open the output directory manually',
  })

const runWinScript = async (dir: string, files: ReadonlyArray<string>, signal: AbortSignal): Promise<number> => {
  const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')
  try {
    await spawn(
      WIN_POWERSHELL,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        env: {
          ...process.env,
          UNCAT_REVEAL_DIRECT: '0',
          UNCAT_REVEAL_PAYLOAD: JSON.stringify({ dir, files }),
        },
      },
    )
    return 0
  } catch (error) {
    if (error instanceof SubprocessError && error.exitCode === 10) return 10
    throw error
  }
}

const escapeXml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

const taskXml = (scriptPath: string): string => {
  if (/["\r\n\0]/.test(scriptPath)) throw new Error(`unsafe script path for schtasks fallback: ${scriptPath}`)
  const args = `-NoLogo -NoProfile -NonInteractive -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "${scriptPath}"`
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <Triggers />',
    '  <Principals>',
    '    <Principal id="Author"><LogonType>InteractiveToken</LogonType></Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <ExecutionTimeLimit>PT20S</ExecutionTimeLimit>',
    '    <Hidden>true</Hidden>',
    '  </Settings>',
    '  <Actions Context="Author">',
    `    <Exec><Command>${escapeXml(WIN_POWERSHELL)}</Command><Arguments>${escapeXml(args)}</Arguments></Exec>`,
    '  </Actions>',
    '</Task>',
  ].join('\r\n')
}

const runWinTask = async (
  schtasks: string,
  dir: string,
  files: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<void> => {
  const id = `${process.pid}-${randomBytes(3).toString('hex')}`
  const task = `uncat-reveal-${id}`
  const scriptPath = join(tmpdir(), `ur-${id}.ps1`)
  const xmlPath = join(tmpdir(), `ur-${id}.xml`)
  const donePath = join(tmpdir(), `ur-${id}.done`)
  const payloadB64 = Buffer.from(JSON.stringify({ dir, files }), 'utf8').toString('base64')
  const doneB64 = Buffer.from(donePath, 'utf8').toString('base64')
  const wrapper = [
    "$env:UNCAT_REVEAL_DIRECT = '1'",
    `$env:UNCAT_REVEAL_PAYLOAD = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}'))`,
    `$done = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${doneB64}'))`,
    '$tmp = "$done.tmp"',
    'try {',
    WIN_SCRIPT,
    "  [IO.File]::WriteAllText($tmp, 'ok')",
    '  [IO.File]::Move($tmp, $done)',
    '} catch {',
    '  [IO.File]::WriteAllText($tmp, "err:$($_.Exception.Message)")',
    '  [IO.File]::Move($tmp, $done)',
    '  exit 1',
    '}',
  ].join('\n')
  const xml = `\uFEFF${taskXml(scriptPath)}`
  let finished = false
  try {
    await writeFile(scriptPath, wrapper, 'utf8')
    await writeFile(xmlPath, xml, 'utf16le')
    const stepSignal = () => AbortSignal.any([signal, AbortSignal.timeout(5_000)])
    await spawn(schtasks, ['/create', '/tn', task, '/xml', xmlPath, '/f'], { windowsHide: true, signal: stepSignal() })
    await spawn(schtasks, ['/run', '/tn', task], { windowsHide: true, signal: stepSignal() })
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      if (signal.aborted) throw signal.reason ?? new Error('aborted')
      const status = await readFile(donePath, 'utf8').catch(() => undefined)
      if (status !== undefined) {
        finished = true
        if (status === 'ok') return
        throw new Error(status.slice(4) || `reveal task failed for ${dir}`)
      }
      await new Promise((done) => setTimeout(done, 80))
    }
    throw new Error(`reveal task timed out for ${dir}`)
  } finally {
    if (!finished) {
      await spawn(schtasks, ['/end', '/tn', task], {
        windowsHide: true,
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined)
    }
    await spawn(schtasks, ['/delete', '/tn', task, '/f'], {
      windowsHide: true,
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined)
    await rm(scriptPath, { force: true }).catch(() => undefined)
    await rm(xmlPath, { force: true }).catch(() => undefined)
    await rm(donePath, { force: true }).catch(() => undefined)
    await rm(`${donePath}.tmp`, { force: true }).catch(() => undefined)
  }
}

const revealWindows = async (
  groups: ReadonlyMap<string, { readonly dir: string; readonly files: ReadonlyArray<string> }>,
  signal: AbortSignal,
): Promise<void> => {
  const schtasks = winSystemBin(join('System32', 'schtasks.exe'), 'schtasks.exe')
  for (const { dir, files } of groups.values()) {
    const code = await runWinScript(dir, files, signal)
    if (code === 10) await runWinTask(schtasks, dir, files, signal)
  }
}

const revealDarwin = async (paths: ReadonlyArray<string>, signal: AbortSignal): Promise<void> => {
  await spawn('open', ['-R', ...paths], { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) })
}

const gvariantUris = (paths: ReadonlyArray<string>): string =>
  `[${paths.map((item) => `'${pathToFileURL(item).href.replaceAll("'", "\\'")}'`).join(', ')}]`

const revealLinux = async (
  paths: ReadonlyArray<string>,
  groups: ReadonlyMap<string, { readonly dir: string; readonly files: ReadonlyArray<string> }>,
  signal: AbortSignal,
): Promise<void> => {
  const stepSignal = () => AbortSignal.any([signal, AbortSignal.timeout(5_000)])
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
      { signal: stepSignal() },
    )
  } catch (error) {
    if (signal.aborted) throw error
    for (const { dir } of groups.values()) await spawn('xdg-open', [dir], { signal: stepSignal() })
  }
}

const groupByDir = async (paths: ReadonlyArray<string>): Promise<{
  readonly unique: ReadonlyArray<string>
  readonly groups: ReadonlyMap<string, { readonly dir: string; readonly files: ReadonlyArray<string> }>
}> => {
  const seen = new Set<string>()
  const unique: Array<string> = []
  const groups = new Map<string, { readonly dir: string; readonly files: Array<string> }>()
  for (const raw of paths) {
    const folder = await realpath(dirname(raw)).catch(() => resolve(dirname(raw)))
    const full = join(folder, basename(raw))
    const key = platform === 'win32' ? full.toLowerCase() : full
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(full)
    const dirKey = platform === 'win32' ? folder.toLowerCase() : folder
    const entry = groups.get(dirKey) ?? { dir: folder, files: [] }
    entry.files.push(full)
    groups.set(dirKey, entry)
  }
  return { unique, groups }
}

class RevealPort extends Context.Service<RevealPort>()('uncat/reveal/RevealPort', {
  make: Effect.sync(() => ({
    show: (paths: ReadonlyArray<string>): Effect.Effect<void, Fault> =>
      Effect.tryPromise({
        try: async (signal) => {
          if (paths.length === 0) return
          const { unique, groups } = await groupByDir(paths)
          if (platform === 'win32') await revealWindows(groups, signal)
          else if (platform === 'darwin') await revealDarwin(unique, signal)
          else await revealLinux(unique, groups, signal)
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
