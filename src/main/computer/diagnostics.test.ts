import { beforeEach, describe, expect, it, vi } from 'vitest'

// 可控的 globalShortcut 桩：register(acc) 按 occupy 列表决定成功与否
const registerMock = vi.fn((acc: string) => !occupy.includes(acc))
const isRegisteredMock = vi.fn((acc: string) => registered.has(acc))
const unregisterMock = vi.fn((acc: string) => registered.delete(acc))
let occupy: string[] = []
let registered = new Set<string>()

vi.mock('electron', () => ({
  globalShortcut: {
    register: (acc: string) => {
      const ok = registerMock(acc)
      if (ok) registered.add(acc)
      return ok
    },
    isRegistered: (acc: string) => isRegisteredMock(acc),
    unregister: (acc: string) => unregisterMock(acc)
  }
}))

vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import {
  EMERGENCY_STOP_ACCELERATOR,
  FALLBACK_EMERGENCY_STOP_ACCELERATOR,
  getEmergencyStopState,
  registerEmergencyStop,
  unregisterEmergencyStop
} from './diagnostics'

describe('全局急停注册降级', () => {
  beforeEach(() => {
    occupy = []
    registered = new Set()
    registerMock.mockClear()
    isRegisteredMock.mockClear()
    unregisterMock.mockClear()
    unregisterEmergencyStop()
    registerMock.mockClear()
    isRegisteredMock.mockClear()
  })

  it('主键可用时只注册主键', () => {
    expect(registerEmergencyStop(() => undefined)).toBe(true)
    expect(registerMock).toHaveBeenCalledTimes(1)
    expect(registerMock).toHaveBeenCalledWith(EMERGENCY_STOP_ACCELERATOR)
    expect(getEmergencyStopState().accelerator).toBe(EMERGENCY_STOP_ACCELERATOR)
    expect(getEmergencyStopState().registered).toBe(true)
  })

  it('主键被占用时降级备用键，并如实上报实际生效的键', () => {
    occupy = [EMERGENCY_STOP_ACCELERATOR]
    expect(registerEmergencyStop(() => undefined)).toBe(true)
    expect(registerMock).toHaveBeenCalledWith(EMERGENCY_STOP_ACCELERATOR)
    expect(registerMock).toHaveBeenCalledWith(FALLBACK_EMERGENCY_STOP_ACCELERATOR)
    const state = getEmergencyStopState()
    expect(state.accelerator).toBe(FALLBACK_EMERGENCY_STOP_ACCELERATOR)
    expect(state.registered).toBe(true)
  })

  it('两个键都被占用时如实上报未注册', () => {
    occupy = [EMERGENCY_STOP_ACCELERATOR, FALLBACK_EMERGENCY_STOP_ACCELERATOR]
    expect(registerEmergencyStop(() => undefined)).toBe(false)
    expect(getEmergencyStopState().registered).toBe(false)
  })

  it('注销会清掉两个键的注册态', () => {
    registerEmergencyStop(() => undefined)
    unregisterEmergencyStop()
    expect(unregisterMock).toHaveBeenCalledWith(EMERGENCY_STOP_ACCELERATOR)
    expect(unregisterMock).toHaveBeenCalledWith(FALLBACK_EMERGENCY_STOP_ACCELERATOR)
    expect(getEmergencyStopState().registered).toBe(false)
  })
})
