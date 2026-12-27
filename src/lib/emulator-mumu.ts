import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import {
  instanceIndex as mumuIndex, isTcp, sameAdbEndpoint, waitReady,
  type EmulatorDriver, type EmulatorPrepareContext, type EnvironmentHost as TargetHost,
} from '@auto-mas/plugin-sdk/server/environment'
import type { Input } from '@auto-mas/plugin-sdk/server/ui'

function record(value: unknown): Input {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Input : {}
}

function mumuText(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

async function mumuAdbOwner(runtime: TargetHost, address: string, signal: AbortSignal) {
  const endpoint = /^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/u.exec(address)
  if (runtime.platform !== 'win32' || !endpoint) return undefined
  const result = await runtime.command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    '$owners = @(Get-NetTCPConnection -State Listen -LocalAddress $env:MAS_TARGET_VM_HOST -LocalPort ([int]$env:MAS_TARGET_VM_PORT) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)',
    'if ($owners.Count -eq 1) {',
    '  $vm = Get-Process -Id $owners[0] -ErrorAction SilentlyContinue',
    '  if ($vm.ProcessName -ieq "MuMuVMMHeadless") { $vm.Id }',
    '}',
  ].join('\n')], signal, { env: { ...process.env, MAS_TARGET_VM_HOST: endpoint[1].replace(/^\[|\]$/gu, ''), MAS_TARGET_VM_PORT: endpoint[2] } }).catch(() => {
    signal.throwIfAborted()
    return undefined
  })
  const pid = Number(result?.stdout.trim())
  if (result?.code === 0 && Number.isSafeInteger(pid) && pid > 0) return pid
}

function mumuCommand(command: string | undefined) {
  if (!command || !isAbsolute(command) || win32.basename(command).toLowerCase() !== 'mumumanager.exe') throw new Error('请选择 MuMuManager.exe 的绝对路径')
  return command
}

async function mumuAdbPath(command: string) {
  const path = join(dirname(command), 'adb.exe')
  const info = await stat(path).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
  return info?.isFile() ? path : 'adb'
}

function* mumuJson(stdout: string): Generator<unknown> {
  const output = stdout.replace(/^\uFEFF/, '').trim()
  // The CLI can print diagnostic lines beside its JSON result.
  const candidates = [output, ...Array.from(output.matchAll(/^[ \t]*(?:\{[^\r\n]*\}|\{[ \t]*\r?\n[\s\S]*?^\})[ \t]*\r?$/gm), match => match[0])]
  for (const candidate of candidates) {
    let value: unknown
    try { value = JSON.parse(candidate) } catch { continue }
    yield value
  }
}

async function mumuInfo(runtime: TargetHost, command: string, index: string, signal: AbortSignal): Promise<Input[]> {
  if (runtime.platform !== 'win32') throw new Error('MuMu 模拟器管理仅适用于 Windows')
  const response = await runtime.command(command, ['info', '-v', index], signal)
  if (response.code) throw new Error('无法查询 MuMu 实例，请核对多开器路径和实例')
  for (const value of mumuJson(response.stdout)) {
    if (!value || typeof value !== 'object') continue
    const data = record(value)
    const entries = Array.isArray(value) ? value : mumuIndex(data.index) !== undefined ? [data] : Object.values(data)
    const rows = entries.map(record).filter(row => mumuIndex(row.index) !== undefined)
    if (index === 'all' && (rows.length || !entries.length)) return rows
    const selected = rows.find(row => mumuIndex(row.index) === index && typeof row.is_process_started === 'boolean' && typeof row.is_android_started === 'boolean')
    if (selected) return [selected]
  }
  throw new Error(index === 'all' ? 'MuMu 管理程序未返回有效的实例列表' : 'MuMu 管理程序未返回所选实例的状态')
}

function mumuVmPid(info: Input): number | undefined {
  // `pid` is the player window, which can appear before the VM or change independently.
  const pid = Number(info.headless_pid)
  if (Number.isSafeInteger(pid) && pid > 0) return pid
}

function mumuAdbAddress(info: Input): string | undefined {
  const host = mumuText(info.adb_host_ip) || mumuText(info.adb_host)
  const port = Number(info.adb_port)
  if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
    const address = `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
    if (address.length <= 256 && !address.startsWith('-') && isTcp(address)) return address
  }
}

function mumuRunning(info: Input) {
  return info.is_process_started === true || info.is_android_started === true
}

function mumuAndroidReady(info: Input) {
  return info.is_android_started === true || info.is_process_started === true && info.player_state === 'start_finished'
}

async function prepareMumu(context: EmulatorPrepareContext) {
  const { profile: emulator, index, command, host: runtime, signal, undo, options, close, probeAdb } = context
  if (runtime.platform !== 'win32') throw new Error('MuMu 模拟器管理仅适用于 Windows')
  const { log, claimAdb } = options
  const adbPath = emulator.adbPath || await mumuAdbPath(command)
  async function inspect(request: AbortSignal) {
    const [info] = await mumuInfo(runtime, command, index, request)
    return info
  }

  async function adbAddress(info: Input, request: AbortSignal) {
    const address = mumuAdbAddress(info)
    if (address) return address
    if (!mumuAndroidReady(info)) return undefined
    const response = await runtime.command(command, ['adb', '-v', index], request)
    if (response.code) return undefined
    for (const value of mumuJson(response.stdout)) {
      const data = record(value)
      if (data.index !== undefined && mumuIndex(data.index) !== index) continue
      const reported = mumuAdbAddress(data)
      if (reported) return reported
    }
  }

  async function vmPid(info: Input, request: AbortSignal, address?: string | null) {
    const managerPid = mumuVmPid(info)
    if (managerPid !== undefined) return managerPid
    if (!mumuAndroidReady(info)) return undefined
    const reported = address === undefined ? await adbAddress(info, request) : address
    if (reported) return mumuAdbOwner(runtime, reported, request)
  }

  const initial = await inspect(signal)
  const borrowed = mumuRunning(initial)
  let ownedPid: number | undefined
  /** Closes the instance after the run. Unless the policy is `always`, only the one this run started. */
  async function shutdown() {
    const cleanup = AbortSignal.timeout(15000)
    const current = await inspect(cleanup)
    if (!mumuRunning(current)) return
    const pid = await vmPid(current, cleanup)
    if (close !== 'always' && (!ownedPid || pid !== ownedPid)) {
      log(`未确认 MuMu 实例 ${index} 属于本轮运行，已保留现有实例`)
      return
    }
    const stopped = await runtime.command(command, ['control', '-v', index, 'shutdown'], cleanup)
    if (stopped.code) throw new Error(`无法关闭 MuMu 实例 ${index}`)
    await waitReady(async () => {
      const state = await inspect(cleanup)
      const next = await vmPid(state, cleanup)
      return !mumuRunning(state) || pid !== undefined && next !== undefined && next !== pid ? true : undefined
    }, cleanup, runtime)
    log(`已关闭${borrowed ? '' : '本轮启动的'} MuMu 实例 ${index} · ${emulator.name}`)
  }
  if (borrowed) {
    log(`正在使用现有 MuMu 实例 ${index} · ${emulator.name}`)
    if (close === 'always') undo.push(shutdown)
  } else {
    signal.throwIfAborted()
    // Launch is acknowledged by the manager, which exits separately from the VM.
    const launched = await runtime.command(command, ['control', '-v', index, 'launch'], AbortSignal.timeout(8000))
    if (launched.code) throw new Error(`MuMu 实例 ${index} 启动命令失败`)
    if (close !== 'never') undo.push(shutdown)
    const acknowledged = await inspect(AbortSignal.timeout(4500))
    if (mumuRunning(acknowledged)) ownedPid = mumuVmPid(acknowledged)
    log(`已请求启动 MuMu 实例 ${index} · ${emulator.name}`)
  }

  const address = await waitReady(async () => {
    const current = await inspect(signal)
    if (!mumuRunning(current)) return undefined
    if (Number(current.launch_err_code)) throw new Error(`MuMu 实例 ${index} 启动失败`)
    const ready = mumuAndroidReady(current)
    const reported = ready ? await adbAddress(current, signal) : undefined
    const pid = borrowed ? undefined : await vmPid(current, signal, reported ?? null)
    if (!borrowed && ownedPid !== undefined && pid !== undefined && pid !== ownedPid) {
      throw new Error(`本轮启动的 MuMu 实例 ${index} 已退出或被替换`)
    }
    if (!borrowed) ownedPid ??= pid
    if (!reported || !borrowed && ownedPid !== undefined && pid === undefined) return undefined
    if (emulator.address && !sameAdbEndpoint(emulator.address, reported)) {
      throw new Error('MuMu 实例报告的 ADB 地址与配置不一致，请核对实例编号和端口')
    }
    claimAdb?.(reported)
    return await probeAdb({ address: reported, adbPath }, signal) ? reported : undefined
  }, signal, runtime)
  return { address, adbPath }
}

export const mumuDriver: EmulatorDriver = {
  label: 'MuMu 多开器',
  commandField: { label: 'MuMuManager.exe', hint: '选择 MuMu 多开器程序。' },
  // The player executable beside the manager tells the MuMu version; older layouts fall back to the manager.
  async versionFile(command) {
    for (const name of ['MuMuPlayer.exe', 'MuMuNxMain.exe']) {
      const candidate = join(dirname(command), name)
      if ((await stat(candidate).catch(() => undefined))?.isFile()) return candidate
    }
    return command
  },
  command: mumuCommand,
  discovery: { commands: ['MuMuManager.exe', 'nx_main/MuMuManager.exe', 'shell/MuMuManager.exe'], roots: ['MuMuPlayer', 'Netease/MuMuPlayer-12.0'], keywords: ['MuMu'] },
  async list(command, runtime, signal) {
    return (await mumuInfo(runtime, command, 'all', signal)).map(row => ({
      index: mumuIndex(row.index)!,
      name: mumuText(row.name) || `MuMu 实例 ${row.index}`,
      running: mumuRunning(row),
      booted: mumuAndroidReady(row),
      address: mumuAdbAddress(row),
      version: mumuText(row.version) || undefined,
    }))
  },
  prepare: prepareMumu,
}
