import type { TFunction } from 'i18next'
import { PSN_LOGIN_REQUIRED_CODE } from '@/service/psn-remote.service'

const PSN_ERROR_CODE_KEYS: Record<number, string> = {
  [PSN_LOGIN_REQUIRED_CODE]: 'streaming.connection.errors.psnLoginRequired',
  5102: 'streaming.connection.errors.psnBusy',
  5103: 'streaming.connection.errors.psnConsoleBusy',
  5104: 'streaming.connection.errors.psnConnectFailed',
  5105: 'streaming.connection.errors.psnCancelled',
  5106: 'streaming.connection.errors.psnUnreachable',
  5107: 'streaming.connection.errors.psnConsoleRpCrashed',
}

/** Prefer business error codes / known backend phrases over raw English exceptions. */
export function resolveStreamingConnectError(
  t: TFunction,
  input: {
    message?: string | null
    errorCode?: number | string | null
  }
): string {
  const code = input.errorCode == null || input.errorCode === '' ? null : Number(input.errorCode)
  if (code != null && !Number.isNaN(code)) {
    const key = PSN_ERROR_CODE_KEYS[code]
    if (key) return t(key)

    // api-client may already have translated common.errorCodes.*
    const commonKey = `common.errorCodes.${code}`
    const common = t(commonKey)
    if (common !== commonKey && code !== 1001) return common
  }

  const message = (input.message || '').trim()
  if (!message) return t('streaming.connection.errors.connectionFailed')

  const lower = message.toLowerCase()

  if (
    lower.includes('json') ||
    lower.includes('响应格式错误') ||
    lower.includes('无法解析') ||
    lower.includes('unexpected token')
  ) {
    return t('streaming.connection.errors.jsonParseFailed')
  }

  if (lower.includes('already in progress') || lower.includes('already in use') || lower.includes('还在清理')) {
    return t('streaming.connection.errors.psnBusy')
  }
  if (
    lower.includes('crashed') ||
    lower.includes('远程游玩服务已崩溃') ||
    lower.includes('遠端遊玩服務已崩潰') ||
    lower.includes('80108b15')
  ) {
    return t('streaming.connection.errors.psnConsoleRpCrashed')
  }
  if (lower.includes('already occupied') || lower.includes('其他远程') || lower.includes('已被远程连接占用')) {
    return t('streaming.connection.errors.psnConsoleBusy')
  }
  if (
    lower.includes('join the session') ||
    lower.includes('rest mode') ||
    lower.includes('stay connected') ||
    lower.includes('无法联系')
  ) {
    return t('streaming.connection.errors.psnUnreachable')
  }
  if (
    lower.includes('sign in to psn') ||
    lower.includes('psn login') ||
    lower.includes('psn 登录') ||
    lower.includes('重新登录')
  ) {
    return t('streaming.connection.errors.psnLoginRequired')
  }
  if (lower.includes('connection cancelled') || lower.includes('已取消')) {
    return t('streaming.connection.errors.psnCancelled')
  }
  if (lower.includes('timeout') || lower.includes('超时')) {
    return t('streaming.connection.errors.connectionTimeout')
  }
  if (lower.includes('offer')) {
    return t('streaming.connection.errors.offerFailed')
  }

  // Keep already-localized / user-facing messages; replace opaque English PSN internals.
  if (/[\u4e00-\u9fff]/.test(message)) return message
  if (lower.includes('psn') || lower.includes('console') || lower.includes('holepunch') || lower.includes('rudp')) {
    return t('streaming.connection.errors.psnConnectFailed')
  }

  return message
}
