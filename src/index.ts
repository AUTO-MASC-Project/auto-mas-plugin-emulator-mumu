import { mumuDriver } from './lib/emulator-mumu.ts'
import type { Feature } from '@auto-mas/plugin-sdk/server/features'
import type { Emulators } from '@auto-mas/plugin-sdk/server/targets'

export default function createFeature(): Feature {
  return { id: 'emulator-mumu', name: 'MuMu 多开器', description: '通过 MuMuManager 发现多开实例、动态获取 ADB 地址并启动模拟器',
    component: { inject: ['mas.emulators'], apply(ctx) {
      const emulators = ctx.get('mas.emulators') as Emulators
      if (typeof emulators.registerMumu !== 'function') throw new Error('请先升级通用模拟器插件')
      ctx.effect(() => emulators.registerMumu({ ...mumuDriver, label: 'MuMu 多开器', discovery: { commands: ['MuMuManager.exe', 'nx_main/MuMuManager.exe', 'shell/MuMuManager.exe'], roots: ['MuMuPlayer', 'Netease/MuMuPlayer-12.0'] } }))
    } } }
}
