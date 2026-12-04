export type JitterBufferMode = 'browser' | 'fixed' | 'range' | 'adaptive'

export interface JitterBufferPreference {
  mode: JitterBufferMode
  /** fixed 模式目标（ms） */
  fixedMs: number
  /** range / adaptive 下限（ms） */
  minMs: number
  /** range / adaptive 上限；range 模式也作为客户端 target */
  maxMs: number
}

/** LAN 优先默认：adaptive 40–80ms，比 browser 更可控且仍低延迟 */
export const DEFAULT_JITTER_BUFFER_PREFERENCE: JitterBufferPreference = {
  mode: 'adaptive',
  fixedMs: 60,
  minMs: 40,
  maxMs: 80,
}

/** API / 表单原始入参（mode 可能是任意 string；兼容 PascalCase） */
export type JitterBufferPreferenceInput = {
  mode?: string | null
  Mode?: string | null
  fixedMs?: number | null
  FixedMs?: number | null
  minMs?: number | null
  MinMs?: number | null
  maxMs?: number | null
  MaxMs?: number | null
}

export function normalizeJitterBufferPreference(
  input?: JitterBufferPreferenceInput | null
): JitterBufferPreference {
  const modeRaw = (input?.mode ?? input?.Mode ?? 'browser').toString().trim().toLowerCase()
  const mode: JitterBufferMode =
    modeRaw === 'browser' ||
    modeRaw === 'range' ||
    modeRaw === 'adaptive' ||
    modeRaw === 'fixed'
      ? modeRaw
      : 'browser'

  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
  let fixedMs = clamp(Number(input?.fixedMs ?? input?.FixedMs ?? 120) || 120, 20, 500)
  let minMs = clamp(Number(input?.minMs ?? input?.MinMs ?? 40) || 0, 0, 500)
  let maxMs = clamp(Number(input?.maxMs ?? input?.MaxMs ?? 180) || 180, 20, 500)
  if (maxMs < minMs) {
    const tmp = minMs
    minMs = maxMs
    maxMs = tmp
  }

  if (mode === 'fixed') {
    minMs = Math.max(0, Math.floor(fixedMs / 2))
    maxMs = Math.max(fixedMs, minMs + 20)
  }

  return { mode, fixedMs, minMs, maxMs }
}

/** 是否由浏览器自行管理缓冲（不写 client hint / 不发 playout-delay） */
export function isBrowserManagedJitterBuffer(pref: JitterBufferPreference): boolean {
  return normalizeJitterBufferPreference(pref).mode === 'browser'
}

/** 非自适应、非 browser 模式下的客户端 jitterBufferTarget */
export function resolveFixedClientTargetMs(pref: JitterBufferPreference): number | null {
  const n = normalizeJitterBufferPreference(pref)
  if (n.mode === 'browser') return null
  if (n.mode === 'fixed') return n.fixedMs
  if (n.mode === 'range') return n.maxMs
  return Math.round((n.minMs + n.maxMs) / 2)
}
