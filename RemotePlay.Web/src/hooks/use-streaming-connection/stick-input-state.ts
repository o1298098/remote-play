import { useCallback, useRef } from 'react'
import { GamepadAxis } from '@/service/gamepad.service'
import {
  QUICK_HOLD_ACTIVATE,
  QUICK_HOLD_RELEASE_THRESHOLD,
  QUICK_HOLD_DURATION_MS,
  STICK_RADIAL_DEADZONE,
  MOUSE_FULL_SPEED_PX_PER_SEC,
  MOUSE_VELOCITY_WINDOW_MS,
  MOUSE_OUTPUT_DEADZONE_COMP,
  MOUSE_RESPONSE_EXPONENT,
  clamp,
  clamp01,
  getTimestamp,
} from './constants'
import {
  virtualStickState,
  virtualJoystickActiveState,
  resetVirtualJoystick,
} from './virtual-joystick-state'

// 导出 resetVirtualJoystick 供外部使用
export { resetVirtualJoystick }

interface StickVector {
  x: number
  y: number
}

interface StickState {
  leftStick: StickVector
  rightStick: StickVector
}

interface TriggerState {
  l2: number
  r2: number
}

interface HoldAxisState {
  value: number
  expiry: number
}

interface StickHoldState {
  left: {
    x: HoldAxisState
    y: HoldAxisState
  }
  right: {
    x: HoldAxisState
    y: HoldAxisState
  }
}

interface MouseSample {
  t: number
  dx: number
  dy: number
}

interface MouseState {
  isPointerLocked: boolean
  samples: MouseSample[]
  strokeStartX: number
  strokeStartY: number
}

export interface NormalizedStickState {
  leftX: number
  leftY: number
  rightX: number
  rightY: number
  l2: number
  r2: number
}

const createStickHoldState = (): StickHoldState => ({
  left: {
    x: { value: 0, expiry: 0 },
    y: { value: 0, expiry: 0 },
  },
  right: {
    x: { value: 0, expiry: 0 },
    y: { value: 0, expiry: 0 },
  },
})

export const useStickInputState = () => {
  const stickStateRef = useRef<StickState>({
    leftStick: { x: 0, y: 0 },
    rightStick: { x: 0, y: 0 },
  })

  const keyboardLeftStickRef = useRef<StickVector>({ x: 0, y: 0 })
  const stickHoldRef = useRef<StickHoldState>(createStickHoldState())
  const triggerStateRef = useRef<TriggerState>({
    l2: 0,
    r2: 0,
  })
  const mouseStateRef = useRef<MouseState>({
    isPointerLocked: false,
    samples: [],
    strokeStartX: 0,
    strokeStartY: 0,
  })

  const clearMouseState = useCallback(() => {
    const mouseState = mouseStateRef.current
    mouseState.samples.length = 0
    mouseState.strokeStartX = 0
    mouseState.strokeStartY = 0
  }, [])

  /**
   * 滑动窗口测速（类似 Steam Input 的 Mouse Joystick）：
   * - 持续移动时窗口内始终有样本，输出连续稳定，不会在帧间掉回 0 打断游戏的摇杆加速；
   * - 起步阶段按实际已经过的时间（下限 8ms）折算，第一包即满响应，不慢半拍；
   * - 停手超过窗口时长（32ms）后样本自然过期，干净归零。
   */
  const computeMouseStick = useCallback((): StickVector => {
    const mouseState = mouseStateRef.current
    if (!mouseState.isPointerLocked || mouseState.samples.length === 0) {
      return { x: 0, y: 0 }
    }

    const now = getTimestamp()
    const cutoff = now - MOUSE_VELOCITY_WINDOW_MS
    const samples = mouseState.samples
    while (samples.length > 0 && samples[0].t < cutoff) {
      samples.shift()
    }
    if (samples.length === 0) {
      mouseState.strokeStartX = 0
      mouseState.strokeStartY = 0
      return { x: 0, y: 0 }
    }

    let sumX = 0
    let sumY = 0
    for (let i = 0; i < samples.length; i++) {
      sumX += samples[i].dx
      sumY += samples[i].dy
    }

    const spanX = Math.min(MOUSE_VELOCITY_WINDOW_MS, Math.max(8, now - mouseState.strokeStartX))
    const spanY = Math.min(MOUSE_VELOCITY_WINDOW_MS, Math.max(8, now - mouseState.strokeStartY))
    const vx = (sumX * 1000) / spanX
    const vy = (sumY * 1000) / spanY

    const normX = vx / MOUSE_FULL_SPEED_PX_PER_SEC
    const normY = vy / MOUSE_FULL_SPEED_PX_PER_SEC
    const magnitude = Math.hypot(normX, normY)
    if (magnitude === 0) {
      return { x: 0, y: 0 }
    }

    const curved = Math.pow(Math.min(1, magnitude), MOUSE_RESPONSE_EXPONENT)
    const scaled = MOUSE_OUTPUT_DEADZONE_COMP + (1 - MOUSE_OUTPUT_DEADZONE_COMP) * curved
    const ratio = scaled / magnitude
    return { x: normX * ratio, y: normY * ratio }
  }, [])

  const applyHold = useCallback((stick: 'left' | 'right', axis: 'x' | 'y', value: number, now: number) => {
    const hold = stickHoldRef.current[stick][axis]
    const absValue = Math.abs(value)
    const absHold = Math.abs(hold.value)

    if (absValue >= QUICK_HOLD_ACTIVATE) {
      hold.value = value
      hold.expiry = now + QUICK_HOLD_DURATION_MS
      return value
    }

    if (absValue <= QUICK_HOLD_RELEASE_THRESHOLD) {
      if (hold.expiry > now && absHold >= QUICK_HOLD_ACTIVATE) {
        return hold.value
      }
      hold.value = value
      hold.expiry = now
      return value
    }

    hold.value = value
    hold.expiry = now + QUICK_HOLD_DURATION_MS
    return value
  }, [])

  const applyRadialDeadzone = useCallback((x: number, y: number) => {
    const magnitude = Math.hypot(x, y)
    if (magnitude <= STICK_RADIAL_DEADZONE || magnitude === 0) {
      return { x: 0, y: 0 }
    }

    const scaledMagnitude = Math.min(1, (magnitude - STICK_RADIAL_DEADZONE) / (1 - STICK_RADIAL_DEADZONE))
    const scale = scaledMagnitude / magnitude
    return {
      x: x * scale,
      y: y * scale,
    }
  }, [])

  const getNormalizedState = useCallback((): NormalizedStickState => {
    const { leftStick, rightStick } = stickStateRef.current
    const triggerState = triggerStateRef.current
    const keyboardLeftStick = keyboardLeftStickRef.current
    const now = getTimestamp()

    const hasKeyboardLeftInput = keyboardLeftStick.x !== 0 || keyboardLeftStick.y !== 0

    // 选择左摇杆输入源：键盘 > 虚拟摇杆 > 真实手柄
    const useVirtualLeft = virtualJoystickActiveState.left
    const leftBase = useVirtualLeft ? virtualStickState.leftStick : leftStick
    const leftSource = hasKeyboardLeftInput ? keyboardLeftStick : leftBase

    const leftRaw = {
      x: clamp(leftSource.x),
      y: clamp(leftSource.y),
    }

    // 选择右摇杆输入源：虚拟摇杆 > 真实手柄(+鼠标)
    const useVirtualRight = virtualJoystickActiveState.right
    const rightGamepadRawBase = useVirtualRight ? virtualStickState.rightStick : rightStick
    const rightGamepadRaw = {
      x: clamp(rightGamepadRawBase.x),
      y: clamp(rightGamepadRawBase.y),
    }

    const mouseStick = computeMouseStick()

    const leftDeadzone = applyRadialDeadzone(leftRaw.x, leftRaw.y)
    const rightDeadzone = applyRadialDeadzone(rightGamepadRaw.x, rightGamepadRaw.y)

    return {
      leftX: applyHold('left', 'x', leftDeadzone.x, now),
      leftY: applyHold('left', 'y', leftDeadzone.y, now),
      rightX: clamp(applyHold('right', 'x', rightDeadzone.x, now) + mouseStick.x),
      rightY: clamp(applyHold('right', 'y', rightDeadzone.y, now) + mouseStick.y),
      l2: clamp01(triggerState.l2),
      r2: clamp01(triggerState.r2),
    }
  }, [applyHold, applyRadialDeadzone, computeMouseStick])

  const snapshotGamepadAxes = useCallback((gamepad: Gamepad) => {
    if (gamepad.axes.length >= 2) {
      stickStateRef.current.leftStick.x = clamp(gamepad.axes[GamepadAxis.LeftStickX] ?? 0)
      stickStateRef.current.leftStick.y = clamp(gamepad.axes[GamepadAxis.LeftStickY] ?? 0)
    }

    if (gamepad.axes.length >= 4) {
      stickStateRef.current.rightStick.x = clamp(gamepad.axes[GamepadAxis.RightStickX] ?? 0)
      stickStateRef.current.rightStick.y = clamp(gamepad.axes[GamepadAxis.RightStickY] ?? 0)
    }
  }, [])

  const handleGamepadAxis = useCallback((axisIndex: number, axisValue: number) => {
    const value = clamp(axisValue)
    if (axisIndex === GamepadAxis.LeftStickX) {
      stickStateRef.current.leftStick.x = value
    } else if (axisIndex === GamepadAxis.LeftStickY) {
      stickStateRef.current.leftStick.y = value
    } else if (axisIndex === GamepadAxis.RightStickX) {
      stickStateRef.current.rightStick.x = value
    } else if (axisIndex === GamepadAxis.RightStickY) {
      stickStateRef.current.rightStick.y = value
    }
  }, [])

  const setPointerLock = useCallback((isLocked: boolean) => {
    mouseStateRef.current.isPointerLocked = isLocked
    clearMouseState()
  }, [clearMouseState])

  /** 记录鼠标位移样本；若某轴反向则清掉该轴旧样本，让急停变向零延迟 */
  const addMouseDelta = useCallback((deltaX: number, deltaY: number): boolean => {
    const mouseState = mouseStateRef.current
    const now = getTimestamp()
    const cutoff = now - MOUSE_VELOCITY_WINDOW_MS
    const samples = mouseState.samples

    while (samples.length > 0 && samples[0].t < cutoff) {
      samples.shift()
    }

    const wasIdle = samples.length === 0
    let sumX = 0
    let sumY = 0
    for (let i = 0; i < samples.length; i++) {
      sumX += samples[i].dx
      sumY += samples[i].dy
    }

    if (deltaX !== 0) {
      if (sumX === 0 || deltaX * sumX < 0) {
        for (let i = 0; i < samples.length; i++) samples[i].dx = 0
        mouseState.strokeStartX = now
      } else if (mouseState.strokeStartX === 0) {
        mouseState.strokeStartX = now
      }
    }

    if (deltaY !== 0) {
      if (sumY === 0 || deltaY * sumY < 0) {
        for (let i = 0; i < samples.length; i++) samples[i].dy = 0
        mouseState.strokeStartY = now
      } else if (mouseState.strokeStartY === 0) {
        mouseState.strokeStartY = now
      }
    }

    samples.push({ t: now, dx: deltaX, dy: deltaY })
    return wasIdle
  }, [])

  const setKeyboardLeftStick = useCallback((x: number, y: number) => {
    const keyboardStick = keyboardLeftStickRef.current
    keyboardStick.x = clamp(x)
    keyboardStick.y = clamp(y)
  }, [])

  const setTriggerPressure = useCallback((trigger: 'l2' | 'r2', value: number) => {
    const clamped = clamp01(value)
    const triggerState = triggerStateRef.current
    triggerState[trigger] = clamped
  }, [])

  const isPointerLocked = useCallback(() => mouseStateRef.current.isPointerLocked, [])

  const reset = useCallback(() => {
    stickStateRef.current.leftStick.x = 0
    stickStateRef.current.leftStick.y = 0
    stickStateRef.current.rightStick.x = 0
    stickStateRef.current.rightStick.y = 0

    stickHoldRef.current = createStickHoldState()

    mouseStateRef.current.isPointerLocked = false
    clearMouseState()

    const keyboardStick = keyboardLeftStickRef.current
    keyboardStick.x = 0
    keyboardStick.y = 0

    triggerStateRef.current.l2 = 0
    triggerStateRef.current.r2 = 0
  }, [clearMouseState])

  return {
    stickStateRef,
    getNormalizedState,
    snapshotGamepadAxes,
    handleGamepadAxis,
    setPointerLock,
    addMouseDelta,
    setKeyboardLeftStick,
    setTriggerPressure,
    isPointerLocked,
    reset,
  }
}
