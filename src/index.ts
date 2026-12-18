import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import type { Feature } from '@auto-mas/plugin-sdk/server/features'
import { mumuDriver } from './lib/emulator-mumu.ts'

export default function createFeature(): Feature {
  return { id: 'emulator-mumu', name: mumuDriver.label, description: '通过 MuMuManager 发现多开实例、动态获取 ADB 地址并启动模拟器',
    component: { inject: ['mas.environment'], apply(ctx) {
      const environment = ctx.get('mas.environment') as Environment
      ctx.effect(() => environment.emulators.registerDriver('mumu', mumuDriver))
    } } }
}
