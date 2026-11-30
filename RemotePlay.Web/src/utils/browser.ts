/**
 * 浏览器兼容性判断（串流低延迟路径用）
 */

export function isAppleWebKit(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }
  const ua = navigator.userAgent
  // Safari / iOS WebView / macOS Safari（排除 Chrome/Chromium/Edge/Firefox）
  const isWebKit = /AppleWebKit/i.test(ua)
  const isOtherEngine = /Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|OPR|Opera/i.test(ua)
  return isWebKit && !isOtherEngine
}

export function isSafariLike(): boolean {
  return isAppleWebKit()
}

/** Chrome / Edge / Opera 等 Chromium 内核 */
export function isChromiumLike(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }
  const ua = navigator.userAgent
  return /Chrome|Chromium|CriOS|Edg|OPR|Opera/i.test(ua) && !/FxiOS/i.test(ua)
}
