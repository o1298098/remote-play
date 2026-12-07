export const AXIS_DEADZONE = 0.002
export const SEND_INTERVAL_MS = 8 // 发送间隔
export const MAX_HEARTBEAT_INTERVAL_MS = 32 // 心跳间隔
export const TRIGGER_DEADZONE = 0.01

export const QUICK_HOLD_ACTIVATE = 0.35
export const QUICK_HOLD_RELEASE_THRESHOLD = 0.04
export const QUICK_HOLD_DURATION_MS = 120
export const STICK_RADIAL_DEADZONE = 0.08

// 鼠标 → 右摇杆：把鼠标位移换算成"摇杆偏转 = 鼠标速度 / 满偏速度"。
// 游戏里摇杆偏转对应转向角速度，对时间积分后，转过的角度与鼠标移动的总距离成正比，这样手感才接近 PC 鼠标。
/**
 * 鼠标速度达到该值（像素/秒）时摇杆推满。
 * 日常甩鼠标速度通常在 1000～3000 px/s，之前的 650 会让绝大多数甩动直接顶到上限（"被限速"），
 * 所以这里提高到 2000，让常规甩动落在线性区间内；数值越大越不灵敏。
 */
export const MOUSE_FULL_SPEED_PX_PER_SEC = 2000
/** 滑动测速窗口（ms）：需大于一帧（16.7ms），避免两次事件之间掉回 0 打断游戏摇杆加速 */
export const MOUSE_VELOCITY_WINDOW_MS = 32
/** 补偿游戏自身的摇杆死区：只要鼠标在动，输出至少为该值，否则慢速微调会被游戏吞掉 */
export const MOUSE_OUTPUT_DEADZONE_COMP = 0.15
/**
 * 输出曲线指数：偏转 = 速度^指数。1 为线性，与 PC 鼠标"移动距离 ∝ 转角"的直觉一致。
 * 之前用 0.55 会把慢速放大、快速提前顶满，是"被限速"感觉的另一个来源。
 */
export const MOUSE_RESPONSE_EXPONENT = 1

export const clamp = (value: number, min = -1, max = 1) => Math.max(min, Math.min(max, value))
export const clamp01 = (value: number) => Math.max(0, Math.min(1, value))

export const getTimestamp = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

