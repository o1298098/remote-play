import * as signalR from '@microsoft/signalr'
import {
  ControllerLightbarEvent,
  ControllerRumbleEvent,
  ControllerRumblePayload,
  ControllerTriggerEffectsEvent,
} from '@/types/controller'
import type { DualSenseMotion, DualSenseTouchSlot } from '@/service/dualsense-hid.service'

// API 基础配置
const DEFAULT_API_BASE_URL = `${window.location.origin}/api`

const resolvedApiBaseUrl = import.meta.env.VITE_API_BASE_URL
  ? new URL(import.meta.env.VITE_API_BASE_URL, window.location.origin)
  : new URL(DEFAULT_API_BASE_URL)

// API 请求使用完整的 /api 前缀
const API_BASE_URL = resolvedApiBaseUrl.toString().replace(/\/$/, '')

// SignalR Hub 使用去掉 /api 的根路径
const hubBaseUrl = new URL(resolvedApiBaseUrl.toString())
if (/\/api\/?$/i.test(hubBaseUrl.pathname)) {
  hubBaseUrl.pathname = hubBaseUrl.pathname.replace(/\/api\/?$/i, '/')
}

const CONTROLLER_HUB_URL = new URL('hubs/controller', hubBaseUrl).toString()

/** 合发送间隔（ms） */
const FLUSH_INTERVAL_MS = 8
/** 无变化时的心跳间隔（ms） */
const HEARTBEAT_INTERVAL_MS = 32
/** 自动重连退避上限（ms） */
const RECONNECT_DELAY_MAX_MS = 3000

/** 与后端 ControllerState 按键位一致（不含 L2/R2） */
const BUTTON_MASK: Record<string, number> = {
  cross: 0x0001,
  circle: 0x0002,
  moon: 0x0002,
  square: 0x0004,
  box: 0x0004,
  triangle: 0x0008,
  pyramid: 0x0008,
  left: 0x0010,
  up: 0x0020,
  right: 0x0040,
  down: 0x0080,
  l1: 0x0100,
  r1: 0x0200,
  options: 0x1000,
  share: 0x2000,
  l3: 0x4000,
  r3: 0x8000,
  ps: 0x10000,
  touchpad: 0x100000,
}

interface LocalControllerSnapshot {
  buttons: number
  leftX: number
  leftY: number
  rightX: number
  rightY: number
  l2: number
  r2: number
  digitalL2: boolean
  digitalR2: boolean
  hasMotion: boolean
  gyroX: number
  gyroY: number
  gyroZ: number
  accelX: number
  accelY: number
  accelZ: number
  orientX: number
  orientY: number
  orientZ: number
  orientW: number
  touches: DualSenseTouchSlot[]
}

function createIdleSnapshot(): LocalControllerSnapshot {
  return {
    buttons: 0,
    leftX: 0,
    leftY: 0,
    rightX: 0,
    rightY: 0,
    l2: 0,
    r2: 0,
    digitalL2: false,
    digitalR2: false,
    hasMotion: false,
    gyroX: 0,
    gyroY: 0,
    gyroZ: 0,
    accelX: 0,
    accelY: 0,
    accelZ: 0,
    orientX: 0,
    orientY: 0,
    orientZ: 0,
    orientW: 1,
    touches: [],
  }
}

// 控制器按钮类型
export type ControllerButtonAction = 'press' | 'release' | 'tap'

// 控制器连接状态
export interface ControllerConnectionState {
  isConnected: boolean
  isConnecting: boolean
  error?: string
}

// SignalR 控制器连接类
export class ControllerService {
  private connection: signalR.HubConnection | null = null
  private isConnecting = false
  private isManualDisconnect = false
  private sessionId: string | null = null
  private connectionStateListeners: Set<(state: ControllerConnectionState) => void> = new Set()
  private rumbleListeners: Set<(event: ControllerRumbleEvent) => void> = new Set()
  private triggerEffectsListeners: Set<(event: ControllerTriggerEffectsEvent) => void> = new Set()
  private lightbarListeners: Set<(event: ControllerLightbarEvent) => void> = new Set()
  private motionResetListeners: Set<() => void> = new Set()

  /** 本地完整手柄快照（最新覆盖） */
  private localState: LocalControllerSnapshot = createIdleSnapshot()
  private dirty = false
  private inFlight = false
  private pendingAfterInFlight = false
  private lastFlushAt = 0
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private tapReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * 连接到控制器 Hub
   */
  async connect(sessionId: string): Promise<void> {
    // 防止并发连接
    if (this.isConnecting) {
      console.warn('SignalR 连接正在进行中，跳过重复连接')
      return
    }

    // 如果已经连接且状态正常，直接返回
    if (
      this.connection &&
      this.connection.state === signalR.HubConnectionState.Connected &&
      this.sessionId === sessionId
    ) {
      console.log('SignalR 已连接，跳过重复连接')
      this.notifyStateChange({ isConnected: true, isConnecting: false })
      return
    }

    this.isConnecting = true
    this.sessionId = sessionId
    this.notifyStateChange({ isConnected: false, isConnecting: true })

    try {
      // 任何残留连接都先彻底 stop，避免僵尸重连
      if (this.connection) {
        try {
          await this.connection.stop()
        } catch {
          // 忽略
        }
        this.connection = null
      }

      console.log('🔌 正在连接 SignalR 控制器...')

      const hubUrl = CONTROLLER_HUB_URL

      this.connection = new signalR.HubConnectionBuilder()
        .withUrl(hubUrl, {
          accessTokenFactory: () => {
            const token = localStorage.getItem('auth_token')
            return token || ''
          },
          transport: signalR.HttpTransportType.WebSockets | signalR.HttpTransportType.LongPolling,
        })
        .withAutomaticReconnect({
          nextRetryDelayInMilliseconds: (retryContext) => {
            if (retryContext.previousRetryCount < 3) {
              return 1000
            }
            return Math.min(RECONNECT_DELAY_MAX_MS, 1000 * Math.pow(2, retryContext.previousRetryCount - 2))
          },
        })
        .build()

      this.registerHubHandlers(sessionId)

      // 启动连接
      await this.connection.start()

      // 等待连接状态变为 Connected（最多等待2秒）
      let waitCount = 0
      while (
        this.connection.state !== signalR.HubConnectionState.Connected &&
        waitCount < 20
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        waitCount++
      }

      const state = this.connection.state
      if (state !== signalR.HubConnectionState.Connected) {
        throw new Error(`SignalR 连接未成功建立，当前状态: ${state}`)
      }

      console.log('✅ SignalR 连接已建立')
      await this.bindSession(sessionId)

      if (this.connection.state === signalR.HubConnectionState.Connected) {
        this.notifyStateChange({ isConnected: true, isConnecting: false })
        this.startFlushLoop()
        this.markDirtyAndFlushSoon()
        console.log('✅ 控制器连接验证成功')
      }
    } catch (error: any) {
      console.error('❌ SignalR 连接失败:', error.message)
      this.stopFlushLoop()
      if (this.connection) {
        try {
          await this.connection.stop()
        } catch (stopError) {
          console.warn('⚠️ 停止 SignalR 连接时出错（可忽略）:', stopError)
        }
      }
      this.connection = null
      this.notifyStateChange({ isConnected: false, isConnecting: false, error: error.message })
      throw error
    } finally {
      this.isConnecting = false
    }
  }

  private registerHubHandlers(sessionId: string): void {
    if (!this.connection) return

    this.connection.on('ControllerConnected', (success: boolean) => {
      if (success) {
        console.log('✅ 控制器已通过 SignalR 连接')
        this.notifyStateChange({ isConnected: true, isConnecting: false })
      } else {
        console.warn('⚠️ 控制器连接返回失败')
      }
    })

    this.connection.on('ControllerStarted', (success: boolean) => {
      if (success) {
        console.log('✅ 控制器已启动:', success)
        this.notifyStateChange({ isConnected: true, isConnecting: false })
      } else {
        console.warn('⚠️ 控制器启动失败:', success)
      }
    })

    this.connection.on('Error', (message: string) => {
      if (message && message.includes('已连接')) {
        console.log('ℹ️ SignalR 提示:', message)
        this.notifyStateChange({ isConnected: true, isConnecting: false })
      } else {
        console.error('❌ SignalR 错误:', message)
        this.notifyStateChange({ isConnected: false, isConnecting: false, error: message })
      }
    })

    this.connection.on('ControllerRumble', (payload: ControllerRumblePayload) => {
      const event = this.normalizeRumblePayload(payload)
      if (event) {
        this.notifyRumble(event)
      }
    })

    this.connection.on('ControllerTriggerEffects', (payload: Partial<ControllerTriggerEffectsEvent>) => {
      if (!payload || !Array.isArray(payload.left) || !Array.isArray(payload.right)) {
        return
      }
      const event: ControllerTriggerEffectsEvent = {
        typeLeft: Number(payload.typeLeft) || 0,
        left: payload.left.map(Number),
        typeRight: Number(payload.typeRight) || 0,
        right: payload.right.map(Number),
        intensity: Number(payload.intensity) || 0,
      }
      this.notifyListeners(this.triggerEffectsListeners, event)
    })

    this.connection.on('ControllerLightbar', (payload: Partial<ControllerLightbarEvent>) => {
      if (!payload) {
        return
      }
      const event: ControllerLightbarEvent = {
        red: Number(payload.red) || 0,
        green: Number(payload.green) || 0,
        blue: Number(payload.blue) || 0,
        playerIndex: Number(payload.playerIndex) || 0,
      }
      this.notifyListeners(this.lightbarListeners, event)
    })

    this.connection.on('ControllerMotionReset', () => {
      this.motionResetListeners.forEach((listener) => {
        try {
          listener()
        } catch (error) {
          console.warn('⚠️ 体感重置处理失败:', error)
        }
      })
    })

    this.connection.onreconnecting((error) => {
      console.warn('⚠️ SignalR 正在重连...', error?.message)
      this.notifyStateChange({ isConnected: false, isConnecting: true })
    })

    this.connection.onreconnected(async () => {
      console.log('🔄 SignalR 已重连，重新绑定会话...')
      const sid = this.sessionId || sessionId
      try {
        await this.bindSession(sid)
        this.notifyStateChange({ isConnected: true, isConnecting: false })
        this.startFlushLoop()
        this.markDirtyAndFlushSoon()
      } catch (err) {
        console.error('❌ 重连后绑定会话失败:', err)
        this.notifyStateChange({ isConnected: false, isConnecting: false })
      }
    })

    this.connection.onclose((error) => {
      if (error) {
        console.warn('⚠️ SignalR 连接已关闭（错误:', error.message, '）')
      } else {
        console.log('⚠️ SignalR 连接已关闭')
      }
      this.notifyStateChange({ isConnected: false, isConnecting: false })

      // withAutomaticReconnect 未放弃前不会走到这里；放弃后做一次有限重连
      if (!this.isManualDisconnect && this.sessionId) {
        setTimeout(async () => {
          if (
            !this.isManualDisconnect &&
            this.sessionId &&
            (!this.connection ||
              this.connection.state === signalR.HubConnectionState.Disconnected)
          ) {
            console.log('🔄 SignalR 连接意外断开，尝试自动重连...')
            try {
              await this.connect(this.sessionId)
            } catch (reconnectError) {
              console.error('❌ 自动重连失败:', reconnectError)
            }
          }
        }, 2000)
      }
    })
  }

  private async bindSession(sessionId: string): Promise<void> {
    if (!this.connection || this.connection.state !== signalR.HubConnectionState.Connected) {
      return
    }

    try {
      await this.connection.invoke('ConnectController', sessionId)
    } catch (connectError: any) {
      console.warn('⚠️ ConnectController 调用异常:', connectError.message, '，继续尝试启动')
    }

    try {
      await this.connection.invoke('StartController', sessionId)
    } catch (startError: any) {
      console.warn('⚠️ StartController 调用失败:', startError.message)
    }
  }

  /**
   * 断开控制器连接
   */
  async disconnect(): Promise<void> {
    this.isManualDisconnect = true
    this.stopFlushLoop()
    this.clearTapReleaseTimers()
    this.localState = createIdleSnapshot()
    this.dirty = false
    this.inFlight = false
    this.pendingAfterInFlight = false

    if (this.connection) {
      try {
        if (this.connection.state === signalR.HubConnectionState.Connected && this.sessionId) {
          try {
            await this.connection.invoke('DisconnectController', this.sessionId)
          } catch (invokeError: any) {
            const errorMessage = invokeError?.message || String(invokeError)
            if (
              !errorMessage.includes('connection being closed') &&
              !errorMessage.includes('连接已关闭') &&
              !errorMessage.includes('Invocation canceled')
            ) {
              console.warn('⚠️ DisconnectController 调用失败（可忽略）:', invokeError)
            }
          }
        }

        // 任何状态都 stop，避免僵尸自动重连
        try {
          await this.connection.stop()
        } catch {
          // 忽略
        }
        console.log('✅ SignalR 连接已断开')
      } catch (error: any) {
        console.warn('⚠️ 断开 SignalR 连接时出错:', error.message)
      } finally {
        this.connection = null
        this.notifyStateChange({ isConnected: false, isConnecting: false })
        setTimeout(() => {
          this.isManualDisconnect = false
        }, 1000)
      }
    } else {
      this.notifyStateChange({ isConnected: false, isConnecting: false })
      setTimeout(() => {
        this.isManualDisconnect = false
      }, 1000)
    }
    this.sessionId = null
  }

  private startFlushLoop(): void {
    if (this.flushTimer != null) {
      return
    }
    this.flushTimer = setInterval(() => {
      this.tickFlush()
    }, FLUSH_INTERVAL_MS)
  }

  private stopFlushLoop(): void {
    if (this.flushTimer != null) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
  }

  private markDirtyAndFlushSoon(): void {
    this.dirty = true
    this.tickFlush(true)
  }

  private tickFlush(force = false): void {
    if (!this.sessionId) {
      return
    }
    if (!this.connection || this.connection.state !== signalR.HubConnectionState.Connected) {
      return
    }

    const now = performance.now()
    const dueHeartbeat = now - this.lastFlushAt >= HEARTBEAT_INTERVAL_MS
    if (!force && !this.dirty && !dueHeartbeat && !this.pendingAfterInFlight) {
      return
    }

    if (this.inFlight) {
      this.pendingAfterInFlight = true
      return
    }

    this.flushNow()
  }

  private flushNow(): void {
    if (!this.connection || this.connection.state !== signalR.HubConnectionState.Connected || !this.sessionId) {
      return
    }

    const snapshot = this.cloneSnapshot()
    this.dirty = false
    this.pendingAfterInFlight = false
    this.inFlight = true
    this.lastFlushAt = performance.now()

    const payload = {
      buttons: snapshot.buttons,
      leftX: snapshot.leftX,
      leftY: snapshot.leftY,
      rightX: snapshot.rightX,
      rightY: snapshot.rightY,
      l2: snapshot.l2,
      r2: snapshot.r2,
      digitalL2: snapshot.digitalL2,
      digitalR2: snapshot.digitalR2,
      hasMotion: snapshot.hasMotion,
      gyroX: snapshot.gyroX,
      gyroY: snapshot.gyroY,
      gyroZ: snapshot.gyroZ,
      accelX: snapshot.accelX,
      accelY: snapshot.accelY,
      accelZ: snapshot.accelZ,
      orientX: snapshot.orientX,
      orientY: snapshot.orientY,
      orientZ: snapshot.orientZ,
      orientW: snapshot.orientW,
      touches: snapshot.touches.map((t) => ({
        down: t.down,
        contact: t.contact,
        x: t.x,
        y: t.y,
      })),
    }

    this.connection
      .send('ApplyControllerState', this.sessionId, payload)
      .catch(() => undefined)
      .finally(() => {
        this.inFlight = false
        if (this.dirty || this.pendingAfterInFlight) {
          this.tickFlush(true)
        }
      })
  }

  private cloneSnapshot(): LocalControllerSnapshot {
    return {
      ...this.localState,
      touches: this.localState.touches.map((t) => ({ ...t })),
    }
  }

  private clearTapReleaseTimers(): void {
    this.tapReleaseTimers.forEach((timer) => clearTimeout(timer))
    this.tapReleaseTimers.clear()
  }

  /**
   * 更新按键到本地快照（合发送），不直接 invoke
   */
  async sendButton(
    buttonName: string,
    action: ControllerButtonAction = 'tap',
    delayMs: number = 0
  ): Promise<void> {
    const key = buttonName.toLowerCase()
    const existingTap = this.tapReleaseTimers.get(key)
    if (existingTap) {
      clearTimeout(existingTap)
      this.tapReleaseTimers.delete(key)
    }

    if (action === 'tap') {
      this.applyButton(key, true)
      const releaseDelay = delayMs || 100
      const timer = setTimeout(() => {
        this.tapReleaseTimers.delete(key)
        this.applyButton(key, false)
      }, releaseDelay)
      this.tapReleaseTimers.set(key, timer)
      return
    }

    this.applyButton(key, action === 'press')
  }

  private applyButton(buttonName: string, pressed: boolean): void {
    const key = buttonName.toLowerCase()
    if (key === 'l2') {
      this.localState.digitalL2 = pressed
      this.markDirtyAndFlushSoon()
      return
    }
    if (key === 'r2') {
      this.localState.digitalR2 = pressed
      this.markDirtyAndFlushSoon()
      return
    }

    const mask = BUTTON_MASK[key]
    if (!mask) {
      console.warn('⚠️ 未知按键:', buttonName)
      return
    }

    if (pressed) {
      this.localState.buttons |= mask
    } else {
      this.localState.buttons &= ~mask
    }
    this.markDirtyAndFlushSoon()
  }

  /**
   * 发送单摇杆（写入本地快照）
   */
  async sendStick(stickType: 'left' | 'right', x: number, y: number): Promise<void> {
    const clampedX = Math.max(-1, Math.min(1, x))
    const clampedY = Math.max(-1, Math.min(1, y))
    if (stickType === 'left') {
      this.localState.leftX = clampedX
      this.localState.leftY = clampedY
    } else {
      this.localState.rightX = clampedX
      this.localState.rightY = clampedY
    }
    this.markDirtyAndFlushSoon()
  }

  /**
   * 同时更新左右摇杆到本地快照
   */
  async sendSticks(
    leftX: number,
    leftY: number,
    rightX: number,
    rightY: number
  ): Promise<void> {
    this.localState.leftX = Math.max(-1, Math.min(1, leftX))
    this.localState.leftY = Math.max(-1, Math.min(1, leftY))
    this.localState.rightX = Math.max(-1, Math.min(1, rightX))
    this.localState.rightY = Math.max(-1, Math.min(1, rightY))
    this.markDirtyAndFlushSoon()
  }

  /**
   * 更新扳机压力到本地快照
   */
  async sendTriggers(l2: number, r2: number): Promise<void> {
    this.localState.l2 = Math.max(0, Math.min(1, l2))
    this.localState.r2 = Math.max(0, Math.min(1, r2))
    this.markDirtyAndFlushSoon()
  }

  /**
   * 检查连接状态
   */
  isConnected(): boolean {
    return (
      !!this.connection &&
      this.connection.state === signalR.HubConnectionState.Connected &&
      !!this.sessionId
    )
  }

  /**
   * 注册震动事件监听
   */
  onRumble(listener: (event: ControllerRumbleEvent) => void): () => void {
    this.rumbleListeners.add(listener)
    return () => {
      this.rumbleListeners.delete(listener)
    }
  }

  /**
   * 注册主机下发的 DualSense 自适应扳机效果监听
   */
  onTriggerEffects(listener: (event: ControllerTriggerEffectsEvent) => void): () => void {
    this.triggerEffectsListeners.add(listener)
    return () => {
      this.triggerEffectsListeners.delete(listener)
    }
  }

  /**
   * 注册主机下发的光条颜色/玩家灯监听
   */
  onLightbar(listener: (event: ControllerLightbarEvent) => void): () => void {
    this.lightbarListeners.add(listener)
    return () => {
      this.lightbarListeners.delete(listener)
    }
  }

  /**
   * 注册主机的体感原点重置请求
   */
  onMotionReset(listener: () => void): () => void {
    this.motionResetListeners.add(listener)
    return () => {
      this.motionResetListeners.delete(listener)
    }
  }

  /**
   * 更新体感到本地快照
   */
  sendMotion(motion: DualSenseMotion): void {
    this.localState.hasMotion = true
    this.localState.gyroX = motion.gyroX
    this.localState.gyroY = motion.gyroY
    this.localState.gyroZ = motion.gyroZ
    this.localState.accelX = motion.accelX
    this.localState.accelY = motion.accelY
    this.localState.accelZ = motion.accelZ
    this.localState.orientX = motion.orientX
    this.localState.orientY = motion.orientY
    this.localState.orientZ = motion.orientZ
    this.localState.orientW = motion.orientW
    this.markDirtyAndFlushSoon()
  }

  /**
   * 更新触摸板到本地快照
   */
  sendTouchpad(slots: DualSenseTouchSlot[]): void {
    this.localState.touches = slots.map((s) => ({ ...s }))
    this.markDirtyAndFlushSoon()
  }

  /**
   * 请求服务端重新推送最近的扳机效果和光条状态
   */
  async requestDualSenseState(): Promise<void> {
    if (!this.isConnected() || !this.connection) {
      return
    }
    try {
      await this.connection.invoke('GetDualSenseState', this.sessionId)
    } catch (error) {
      console.warn('⚠️ 获取 DualSense 状态失败:', error)
    }
  }

  private notifyListeners<T>(set: Set<(event: T) => void>, event: T): void {
    set.forEach((listener) => {
      try {
        listener(event)
      } catch (error) {
        console.warn('⚠️ DualSense 事件处理失败:', error)
      }
    })
  }

  /**
   * 添加连接状态监听器
   */
  onStateChange(listener: (state: ControllerConnectionState) => void): () => void {
    this.connectionStateListeners.add(listener)
    return () => {
      this.connectionStateListeners.delete(listener)
    }
  }

  /**
   * 通知状态变化
   */
  private notifyStateChange(state: ControllerConnectionState): void {
    this.connectionStateListeners.forEach((listener) => listener(state))
  }

  private normalizeRumblePayload(payload: ControllerRumblePayload | null | undefined): ControllerRumbleEvent | null {
    if (!payload || typeof payload !== 'object') {
      return null
    }

    const ensureNumber = (value: unknown, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : fallback

    const clampToByte = (value: number): number => {
      if (!Number.isFinite(value)) {
        return 0
      }
      if (value <= 0) return 0
      if (value >= 255) return 255
      return Math.round(value)
    }

    const rawLeft = clampToByte(ensureNumber(payload.rawLeft ?? payload.left, 0))
    const rawRight = clampToByte(ensureNumber(payload.rawRight ?? payload.right, 0))
    const adjustedLeft = clampToByte(ensureNumber(payload.left ?? payload.rawLeft, rawLeft))
    const adjustedRight = clampToByte(ensureNumber(payload.right ?? payload.rawRight, rawRight))

    return {
      unknown: clampToByte(ensureNumber(payload.unknown, 0)),
      rawLeft,
      rawRight,
      left: adjustedLeft,
      right: adjustedRight,
      multiplier: ensureNumber(payload.multiplier, 1),
      ps5RumbleIntensity: ensureNumber(payload.ps5RumbleIntensity, 0),
      ps5TriggerIntensity: ensureNumber(payload.ps5TriggerIntensity, 0),
      timestamp: typeof payload.timestamp === 'string' ? payload.timestamp : null,
    }
  }

  private notifyRumble(event: ControllerRumbleEvent): void {
    this.rumbleListeners.forEach((listener) => {
      try {
        listener(event)
      } catch (error) {
        console.warn('⚠️ 震动事件处理失败:', error)
      }
    })
  }
}

// 单例实例
export const controllerService = new ControllerService()

/**
 * HTTP API 备用方案：发送控制器按钮命令
 */
export async function sendControllerButtonHTTP(
  sessionId: string,
  buttonName: string,
  action: ControllerButtonAction = 'tap',
  delayMs: number = 0
): Promise<void> {
  const actualDelay = action === 'tap' ? delayMs || 200 : delayMs || 0

  const token = localStorage.getItem('auth_token')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const response = await fetch(`${API_BASE_URL}/playstation/controller/button`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sessionId,
      button: buttonName,
      action,
      delayMs: actualDelay,
    }),
  })

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }

  const result = await response.json()
  if (!result.success) {
    throw new Error(result.errorMessage || result.message || '未知错误')
  }
}

/**
 * HTTP API 备用方案：发送摇杆输入
 */
export async function sendControllerStickHTTP(
  sessionId: string,
  stickType: 'left' | 'right',
  x: number,
  y: number
): Promise<void> {
  const token = localStorage.getItem('auth_token')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const clampedX = Math.max(-1, Math.min(1, x))
  const clampedY = Math.max(-1, Math.min(1, y))

  const endpoints = [
    `${API_BASE_URL}/playstation/controller/stick`,
    `${API_BASE_URL}/playstation/controller/analog`,
    `${API_BASE_URL}/playstation/controller/joystick`,
  ]

  let lastError: Error | null = null

  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId,
          stickType,
          x: clampedX,
          y: clampedY,
        }),
      })

      if (response.ok) {
        const result = await response.json()
        if (result.success) {
          return
        } else {
          throw new Error(result.errorMessage || result.message || '未知错误')
        }
      } else {
        throw new Error(`HTTP ${response.status}`)
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      continue
    }
  }

  throw lastError || new Error('所有 HTTP Stick API 端点都失败')
}

/**
 * HTTP API 备用方案：发送扳机压力
 */
export async function sendControllerTriggersHTTP(
  sessionId: string,
  l2?: number,
  r2?: number
): Promise<void> {
  if (typeof l2 !== 'number' && typeof r2 !== 'number') {
    return
  }

  const token = localStorage.getItem('auth_token')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const payload: Record<string, unknown> = {
    sessionId,
  }
  if (typeof l2 === 'number') {
    payload.l2 = Math.max(0, Math.min(1, l2))
  }
  if (typeof r2 === 'number') {
    payload.r2 = Math.max(0, Math.min(1, r2))
  }

  const response = await fetch(`${API_BASE_URL}/playstation/controller/trigger`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }

  const result = await response.json()
  if (!result.success) {
    throw new Error(result.errorMessage || result.message || '未知错误')
  }
}
