import { dirname, isAbsolute, join, win32 } from 'node:path'
import { stat } from 'node:fs/promises'
import type { TargetHost } from '@auto-mas/plugin-sdk/server/targets'

export type ManagerKind = 'ldplayer' | 'modavd'
export type NativeInstance = {
  index: string
  name: string
  running: boolean
  booted: boolean
  pid?: number
  startedAt?: string
  address?: string
  adbPath?: string
  adbServerPort?: number
  version?: string
}

type CommandHost = Pick<TargetHost, 'command' | 'platform' | 'tcpOwner'>

export function nativeManagerKind(kind: unknown): kind is ManagerKind {
  return kind === 'ldplayer' || kind === 'modavd'
}

export function managedEmulator(kind: unknown): boolean {
  return kind === 'mumu' || nativeManagerKind(kind)
}

export function instanceIndex(value: unknown): string | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,10}$/u.test(value))) return
  const number = Number(value)
  if (Number.isSafeInteger(number) && number >= 0 && number <= 2147483647) return String(number)
}

function integer(value: unknown, maximum = 2147483647) {
  const number = Number(value)
  if (Number.isSafeInteger(number) && number > 0 && number <= maximum) return number
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function adbAddress(value: unknown) {
  return typeof value === 'string' && /^(?:emulator-\d+|(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5})$/u.test(value) ? value : undefined
}

async function regularFile(path: string) {
  try { return (await stat(path)).isFile() }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return false
  }
}

export function managerCommand(kind: ManagerKind, command: string | undefined) {
  const names = kind === 'ldplayer' ? ['ldconsole.exe', 'dnconsole.exe'] : ['modavd.exe']
  if (!command || !isAbsolute(command) || !names.includes(win32.basename(command).toLowerCase())) {
    throw new Error(`请选择 ${names.join(' 或 ')} 的绝对路径`)
  }
  return command
}

export function parseLdInstances(stdout: string): NativeInstance[] {
  const rows: NativeInstance[] = []
  for (const line of stdout.replace(/^\uFEFF/u, '').trim().split(/\r?\n/u)) {
    // The instance name may contain a comma. The numeric fields following it are fixed by list2.
    const fields = /^(\d+),(.+?),(-?\d+),(-?\d+),([01]),(-?\d+),(-?\d+)(?:,\d+,\d+,\d+)?$/u.exec(line.trim())
    const index = instanceIndex(fields?.[1])
    if (!fields || index === undefined) continue
    const pid = integer(fields[7])
    rows.push({ index, name: fields[2], running: fields[5] === '1' || !!pid || !!integer(fields[6]), booted: fields[5] === '1', pid })
  }
  if (stdout.trim() && !rows.length) throw new Error('雷电命令行未返回有效的实例列表')
  return rows
}

function modInstance(raw: unknown, connection: Record<string, unknown>): NativeInstance {
  const item = object(raw)
  const index = instanceIndex(item.index)
  if (index === undefined || typeof item.running !== 'boolean') throw new Error('ModAVD 未返回有效的实例信息')
  const adbPath = typeof connection.adb_exe === 'string' && win32.isAbsolute(connection.adb_exe) ? connection.adb_exe : undefined
  return { index, name: typeof item.name === 'string' && item.name ? item.name : `实例 ${index}`,
    running: item.running, booted: item.booted === true, pid: integer(item.pid), startedAt: typeof item.started_at === 'string' ? item.started_at : undefined,
    address: adbAddress(item.serial) ?? adbAddress(item.adb_address), adbPath,
    adbServerPort: integer(connection.script_adb_server_port, 65535) ?? integer(connection.adb_server_port, 65535),
    version: typeof connection.version === 'string' ? connection.version : undefined }
}

export function parseModInstances(raw: unknown) {
  const data = object(raw)
  if (!Array.isArray(data.instances)) throw new Error('ModAVD 未返回实例列表')
  return data.instances.map(item => modInstance(item, data))
}

async function runMod(host: CommandHost, command: string, args: string[], signal: AbortSignal, timeout = 8000) {
  // Passing the root explicitly also prevents MODAVD_ROOT from selecting a different installation.
  const folder = dirname(command)
  const root = win32.basename(folder).toLowerCase() === 'tools' ? dirname(folder) : folder
  const result = await host.command(command, ['--root', root, '--json', ...args], signal, { timeout })
  let envelope: Record<string, unknown>
  try { envelope = object(JSON.parse(result.stdout.replace(/^\uFEFF/u, ''))) }
  catch { throw new Error(`ModAVD ${args[0]} 未返回有效结果，请检查包内版本`) }
  if (result.code || envelope.ok !== true) {
    const error = object(envelope.error)
    throw new Error(`ModAVD ${args[0]} 失败${typeof error.message === 'string' ? `：${error.message.slice(0, 240)}` : ''}`)
  }
  return envelope.data
}

async function runLd(host: CommandHost, command: string, args: string[], signal: AbortSignal) {
  const result = await host.command(command, args, signal)
  if (result.code) throw new Error(`雷电 ${args[0]} 命令失败`)
  return result.stdout
}

export function adbEnvironment(port: number | undefined) {
  if (port === undefined) return undefined
  return { ADB_SERVER_SOCKET: `tcp:127.0.0.1:${port}`, ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1', ANDROID_ADB_SERVER_PORT: String(port) }
}

export class NativeEmulator {
  readonly kind: ManagerKind
  readonly command: string
  private readonly host: CommandHost

  constructor(kind: ManagerKind, command: string, host: CommandHost) {
    if (host.platform !== 'win32') throw new Error('此模拟器管理方式仅适用于 Windows')
    managerCommand(kind, command)
    this.kind = kind
    this.command = command
    this.host = host
  }

  async list(signal: AbortSignal): Promise<NativeInstance[]> {
    if (this.kind === 'ldplayer') return parseLdInstances(await runLd(this.host, this.command, ['list2'], signal))
    return parseModInstances(await runMod(this.host, this.command, ['list'], signal))
  }

  async status(index: string, signal: AbortSignal) {
    const instance = (await this.list(signal)).find(item => item.index === index)
    if (!instance) throw new Error(`模拟器实例 ${index} 不存在`)
    return instance
  }

  async connection(instance: NativeInstance, adbPath: string | undefined, signal: AbortSignal) {
    if (this.kind === 'modavd') {
      if (!instance.adbServerPort || !instance.adbPath) throw new Error('ModAVD 未报告私有 ADB 服务，请检查组件与 CLI 版本')
      if (instance.address) return { address: instance.address, adbPath: instance.adbPath, adbServerPort: instance.adbServerPort }
      return undefined
    }
    const bundled = join(dirname(this.command), 'adb.exe')
    const adb = adbPath || (await regularFile(bundled) ? bundled : 'adb')
    const output = await runLd(this.host, this.command, ['adb', '--index', instance.index, '--command', 'get-serialno'], signal)
    const serials = [...new Set(output.trim().split(/\r?\n/u).map(line => adbAddress(line.trim())).filter(Boolean))]
    if (serials.length === 1 && serials[0]) return { address: serials[0], adbPath: adb }
    const port = 5555 + Number(instance.index) * 2
    if (port <= 65535 && instance.pid && await this.host.tcpOwner?.(`127.0.0.1:${port}`, signal) === instance.pid) {
      return { address: `emulator-${port - 1}`, adbPath: adb }
    }
    return undefined
  }

  async start(index: string, window: boolean, seconds: number, signal: AbortSignal) {
    if (this.kind === 'ldplayer') return runLd(this.host, this.command, ['launch', '--index', index], signal)
    return runMod(this.host, this.command, ['start', index, window ? '--window' : '--headless', '--timeout', String(seconds)],
      signal, (seconds + 10) * 1000)
  }

  async stop(index: string, signal: AbortSignal) {
    if (this.kind === 'ldplayer') return runLd(this.host, this.command, ['quit', '--index', index], signal)
    return runMod(this.host, this.command, ['stop', index], signal, 35000)
  }

  async operation(action: string, index: string | undefined, input: Record<string, unknown>, signal: AbortSignal) {
    if (this.kind === 'ldplayer') {
      if (index === undefined) throw new Error('请选择雷电实例')
      if (action === 'install' && typeof input.apk === 'string' && isAbsolute(input.apk) && /\.apk$/iu.test(input.apk)) {
        return runLd(this.host, this.command, ['installapp', '--index', index, '--filename', input.apk], signal)
      }
      if (action !== 'set') throw new Error('当前操作需要 ModAVD')
      if ((await this.status(index, signal)).running) throw new Error('请先关闭雷电实例再修改性能设置')
      const cpu = String(input.cpu)
      const memory = String(input.memory)
      const resolution = String(input.resolution)
      if (!['1', '2', '3', '4'].includes(cpu) || !['512', '1024', '2048', '4096', '8192'].includes(memory)
        || !['1280,720,240', '1920,1080,320'].includes(resolution)) throw new Error('请选择雷电支持的分辨率、内存与核数')
      return runLd(this.host, this.command, ['modify', '--index', index, '--resolution', resolution, '--cpu', cpu, '--memory', memory], signal)
    }
    if (action === 'check') return runMod(this.host, this.command, ['check'], signal)
    if (action === 'components') return runMod(this.host, this.command, ['components', 'status'], signal)
    if (action === 'hide' || action === 'show') {
      if (index === undefined) throw new Error('请选择带窗口启动的 ModAVD 实例')
      return runMod(this.host, this.command, ['window', index, action], signal)
    }
    if (action === 'install') {
      if (index === undefined || typeof input.apk !== 'string' || !isAbsolute(input.apk) || !/\.apk$/iu.test(input.apk)) {
        throw new Error('请选择实例和 APK 文件的绝对路径')
      }
      return runMod(this.host, this.command, ['install', index, input.apk], signal, 120000)
    }
    if (action === 'delete') {
      if (index === undefined || input.confirmed !== true) throw new Error('请确认删除该 ModAVD 实例及其数据')
      if ((await this.status(index, signal)).running) throw new Error('请先关闭 ModAVD 实例')
      return runMod(this.host, this.command, ['delete', index, '--yes'], signal, 120000)
    }
    if (action !== 'create' && action !== 'set') throw new Error('不支持的实例管理操作')
    if (action === 'set' && index === undefined) throw new Error('请选择要配置的实例')
    const args = action === 'set' ? ['set', index!] : ['create', ...(index === undefined ? [] : ['--index', index])]
    if (typeof input.title === 'string' && input.title.trim()) args.push('--title', input.title.trim())
    const settings = [['memory', '--memory', ['3G', '4G', '5G', '6G']], ['cpu', '--cpu', ['2', '4', '6']],
      ['fps', '--fps', ['30', '60']], ['resolution', '--resolution', ['720', '1080']]] as const
    for (const [key, flag, choices] of settings) {
      if (input[key] === undefined || input[key] === '') continue
      const value = String(input[key])
      if (!(choices as readonly string[]).includes(value)) throw new Error(`ModAVD 设置 ${key} 无效`)
      args.push(flag, value)
    }
    return runMod(this.host, this.command, args, signal, action === 'create' ? 1220000 : 30000)
  }
}
