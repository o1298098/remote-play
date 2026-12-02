export type JitterBufferMode = 'fixed' | 'range' | 'adaptive'

export interface JitterBufferPreference {
  mode: JitterBufferMode
  /** fixed 模式目标（ms） */
  fixedMs: number
  /** range / adaptive 下限（ms） */
  minMs: number
  /** range / adaptive 上限；range 模式也作为客户端 target */
  maxMs: number
}

export const DEFAULT_JITTER_BUFFER_PREFERENCE: JitterBufferPreference = {
  mode: 'fixed',
  fixedMs: 120,
  minMs: 40,
  maxMs: 180,
}

/** API / 表单原始入参（mode 可能是任意 string） */
export type JitterBufferPreferenceInput = {
  mode?: string | null
  fixedMs?: number | null
  minMs?: number | null
  maxMs?: number | null
}

export function normalizeJitterBufferPreference(
  input?: JitterBufferPreferenceInput | null
): JitterBufferPreference {
  const modeRaw = (input?.mode ?? 'fixed').toString().trim().toLowerCase()
  const mode: JitterBufferMode =
    modeRaw === 'range' || modeRaw === 'adaptive' || modeRaw === 'fixed' ? modeRaw : 'fixed'

  const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
  let fixedMs = clamp(Number(input?.fixedMs ?? 120) || 120, 20, 500)
  let minMs = clamp(Number(input?.minMs ?? 40) || 0, 0, 500)
  let maxMs = clamp(Number(input?.maxMs ?? 180) || 180, 20, 500)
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

/** 非自适应模式下的客户端 jitterBufferTarget */
export function resolveFixedClientTargetMs(pref: JitterBufferPreference): number {
  const n = normalizeJitterBufferPreference(pref)
  if (n.mode === 'fixed') return n.fixedMs
  if (n.mode === 'range') return n.maxMs
  return Math.round((n.minMs + n.maxMs) / 2)
}
