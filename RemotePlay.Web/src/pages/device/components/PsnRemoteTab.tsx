import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/hooks/use-toast'
import { profileService } from '@/service/profile.service'
import {
  psnRemoteService,
  PSN_LOGIN_REQUIRED_CODE,
  type PsnRemoteDevice,
  type PsnProbeResult,
} from '@/service/psn-remote.service'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Loader2, LogIn, RefreshCw, Cloud, ExternalLink, Activity, CheckCircle2, XCircle, Link2 } from 'lucide-react'
import { PS5Icon } from '@/components/icons/PS5Icon'
import { PS4Icon } from '@/components/icons/PS4Icon'

const STORAGE_KEY = 'psn_remote_username'

type Status = 'idle' | 'loading' | 'needLogin' | 'ready' | 'error'

interface PsnRemoteTabProps {
  /** 标签页是否处于激活状态（激活时才会加载主机列表） */
  active: boolean
  /** 主机绑定成功后调用（用于刷新设备列表并关闭对话框） */
  onBound?: () => void
}

function shortDuid(duid: string): string {
  return duid.length > 16 ? `${duid.slice(0, 8)}…${duid.slice(-6)}` : duid
}

/**
 * PSN 异地连接：先登录 PSN，再从账号下选择主机
 */
export function PsnRemoteTab({ active, onBound }: PsnRemoteTabProps) {
  const { t } = useTranslation()
  const { toast } = useToast()

  const [username, setUsername] = useState<string>(() => localStorage.getItem(STORAGE_KEY) || '')
  const [status, setStatus] = useState<Status>('idle')
  const [errorMessage, setErrorMessage] = useState('')
  const [devices, setDevices] = useState<PsnRemoteDevice[]>([])
  const [selectedDuid, setSelectedDuid] = useState<string | null>(null)
  const [isProbing, setIsProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<PsnProbeResult | null>(null)
  const [isBinding, setIsBinding] = useState(false)

  const [isLoggingIn, setIsLoggingIn] = useState(false)
  const [showPaste, setShowPaste] = useState(false)
  const [callbackUrl, setCallbackUrl] = useState('')
  const popupRef = useRef<Window | null>(null)

  const closePopup = useCallback(() => {
    if (popupRef.current && !popupRef.current.closed) {
      popupRef.current.close()
    }
    popupRef.current = null
  }, [])

  // 组件卸载时关闭登录窗口
  useEffect(() => closePopup, [closePopup])

  // 始终指向最新的回调处理函数，供下面的事件监听器使用
  const callbackHandlerRef = useRef<(url: string) => Promise<void>>(async () => {})
  // 记录已经尝试过的剪贴板内容，避免同一个（已用过的）code 反复提交
  const lastClipboardRef = useRef('')

  // 登录等待期间，尽量自动拿到回调 URL：
  // 1. 回调页若能 postMessage（例如配合用户脚本），直接接收
  // 2. 用户复制地址栏 URL 后切回本页时，自动读取剪贴板
  useEffect(() => {
    if (!showPaste) return

    const isCallbackUrl = (url: string) =>
      url.includes('remoteplay.dl.playstation.net') && url.includes('code=')

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== 'https://remoteplay.dl.playstation.net') return
      const url = event.data?.type === 'PSN_CALLBACK_URL' ? String(event.data.url ?? '') : ''
      if (isCallbackUrl(url)) {
        callbackHandlerRef.current(url)
      }
    }

    const tryClipboard = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const text = (await navigator.clipboard.readText()).trim()
        if (text && text !== lastClipboardRef.current && isCallbackUrl(text)) {
          lastClipboardRef.current = text
          setCallbackUrl(text)
          callbackHandlerRef.current(text)
        }
      } catch {
        // 没有剪贴板权限或页面未聚焦：忽略，用户仍可手动粘贴
      }
    }

    window.addEventListener('message', onMessage)
    window.addEventListener('focus', tryClipboard)
    document.addEventListener('visibilitychange', tryClipboard)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('focus', tryClipboard)
      document.removeEventListener('visibilitychange', tryClipboard)
    }
  }, [showPaste])

  const loadDevices = useCallback(
    async (name: string) => {
      setStatus('loading')
      setErrorMessage('')
      try {
        const response = await psnRemoteService.listDevices(name)
        if (response.success) {
          setDevices(response.result ?? [])
          setStatus('ready')
        } else if (Number(response.errorCode) === PSN_LOGIN_REQUIRED_CODE) {
          setDevices([])
          setStatus('needLogin')
        } else {
          setStatus('error')
          setErrorMessage(response.errorMessage || response.message || t('devices.bindDevice.remote.errors.loadFailed'))
        }
      } catch (error) {
        setStatus('error')
        setErrorMessage(error instanceof Error ? error.message : t('devices.bindDevice.remote.errors.loadFailed'))
      }
    },
    [t]
  )

  // 标签页激活时：有已登录账号就直接拉取主机，否则提示登录
  useEffect(() => {
    if (!active || status !== 'idle') return
    if (username) {
      loadDevices(username)
    } else {
      setStatus('needLogin')
    }
  }, [active, status, username, loadDevices])

  const handleLogin = async () => {
    setIsLoggingIn(true)
    try {
      const loginUrlResponse = await profileService.getLoginUrl()
      if (!loginUrlResponse.success || !loginUrlResponse.result?.loginUrl) {
        toast({
          title: t('devices.bindDevice.errors.getLoginUrlFailed'),
          description: loginUrlResponse.errorMessage || loginUrlResponse.message,
          variant: 'destructive',
        })
        return
      }

      // 用普通标签页而不是精简弹窗：弹窗不显示完整地址栏，用户无法复制回调 URL
      lastClipboardRef.current = ''
      const popup = window.open(loginUrlResponse.result.loginUrl, '_blank')

      if (!popup) {
        toast({
          title: t('devices.bindDevice.errors.cannotOpenWindow'),
          description: t('devices.bindDevice.errors.cannotOpenWindowHint'),
          variant: 'destructive',
        })
        return
      }

      popupRef.current = popup
      // PSN 的回调地址固定在 sony 域名下，无法自动读取，需要用户把地址栏 URL 粘贴回来
      setShowPaste(true)
    } catch (error) {
      toast({
        title: t('devices.bindDevice.errors.loginFailed'),
        description: error instanceof Error ? error.message : t('devices.bindDevice.errors.loginFailedHint'),
        variant: 'destructive',
      })
    } finally {
      setIsLoggingIn(false)
    }
  }

  const handleCallbackUrl = async (rawUrl: string) => {
    const url = rawUrl.trim()
    if (!url) {
      toast({ title: t('devices.bindDevice.errors.callbackUrlRequired'), variant: 'destructive' })
      return
    }

    setIsLoggingIn(true)
    try {
      const response = await profileService.newUser(url)
      if (!response.success || !response.result) {
        toast({
          title: t('devices.bindDevice.errors.loginFailed'),
          description: response.errorMessage || response.message || t('devices.bindDevice.errors.loginFailedHint'),
          variant: 'destructive',
        })
        return
      }

      const { name, remoteReady } = response.result
      if (remoteReady === false) {
        toast({
          title: t('devices.bindDevice.remote.errors.notAuthorized'),
          description: t('devices.bindDevice.remote.errors.notAuthorizedHint'),
          variant: 'destructive',
        })
        return
      }

      localStorage.setItem(STORAGE_KEY, name)
      setUsername(name)
      setShowPaste(false)
      setCallbackUrl('')
      closePopup()
      await loadDevices(name)
    } catch (error) {
      toast({
        title: t('devices.bindDevice.errors.loginFailed'),
        description: error instanceof Error ? error.message : t('devices.bindDevice.errors.loginFailedHint'),
        variant: 'destructive',
      })
    } finally {
      setIsLoggingIn(false)
    }
  }

  callbackHandlerRef.current = async (url: string) => {
    if (isLoggingIn) return
    await handleCallbackUrl(url)
  }

  const handleSwitchAccount = () => {
    localStorage.removeItem(STORAGE_KEY)
    setUsername('')
    setDevices([])
    setSelectedDuid(null)
    setStatus('needLogin')
  }

  const handleReadClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text.includes('remoteplay.dl.playstation.net') && text.includes('code=')) {
        setCallbackUrl(text.trim())
        await handleCallbackUrl(text)
      } else {
        toast({
          title: t('devices.bindDevice.errors.clipboardInvalid'),
          description: t('devices.bindDevice.errors.clipboardInvalidHint'),
          variant: 'destructive',
        })
      }
    } catch {
      toast({
        title: t('devices.bindDevice.errors.clipboardReadFailed'),
        description: t('devices.bindDevice.errors.clipboardReadFailedHint'),
        variant: 'destructive',
      })
    }
  }

  const selectedDevice = devices.find((d) => d.duid === selectedDuid) ?? null

  const handleBind = async () => {
    if (!selectedDevice || isBinding) return
    setIsBinding(true)
    try {
      const response = await psnRemoteService.bind(
        username,
        selectedDevice.duid,
        selectedDevice.name,
        selectedDevice.platform || 'PS5'
      )
      if (response.success) {
        toast({
          title: t('devices.bindDevice.remote.bind.success'),
          description: t('devices.bindDevice.remote.bind.successHint'),
        })
        onBound?.()
      } else if (Number(response.errorCode) === PSN_LOGIN_REQUIRED_CODE) {
        setDevices([])
        setStatus('needLogin')
      } else {
        toast({
          title: t('devices.bindDevice.remote.bind.failed'),
          description: response.errorMessage || response.message,
          variant: 'destructive',
        })
      }
    } catch (error) {
      toast({
        title: t('devices.bindDevice.remote.bind.failed'),
        description: error instanceof Error ? error.message : undefined,
        variant: 'destructive',
      })
    } finally {
      setIsBinding(false)
    }
  }

  const handleProbe = async () => {
    if (!selectedDevice || isProbing) return
    setIsProbing(true)
    setProbeResult(null)
    try {
      const response = await psnRemoteService.probe(username, selectedDevice.duid, selectedDevice.platform || 'PS5')
      if (response.success && response.result) {
        setProbeResult(response.result)
      } else if (Number(response.errorCode) === PSN_LOGIN_REQUIRED_CODE) {
        setDevices([])
        setStatus('needLogin')
      } else {
        toast({
          title: t('devices.bindDevice.remote.probe.failed'),
          description: response.errorMessage || response.message,
          variant: 'destructive',
        })
      }
    } catch (error) {
      toast({
        title: t('devices.bindDevice.remote.probe.failed'),
        description: error instanceof Error ? error.message : undefined,
        variant: 'destructive',
      })
    } finally {
      setIsProbing(false)
    }
  }

  return (
    <div className="space-y-4">
      {/* 登录区域 */}
      {(status === 'needLogin' || showPaste) && (
        <div className="text-center py-6 space-y-4">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-blue-50 dark:bg-blue-900/30">
            <Cloud className="h-8 w-8 text-blue-600 dark:text-blue-400" />
          </div>
          <div className="space-y-1">
            <p className="text-base font-medium text-gray-900 dark:text-white">
              {t('devices.bindDevice.remote.loginTitle')}
            </p>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t('devices.bindDevice.remote.loginHint')}
            </p>
          </div>
          <Button
            onClick={handleLogin}
            disabled={isLoggingIn}
            className="bg-blue-600 hover:bg-blue-700 text-white"
          >
            {isLoggingIn ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <LogIn className="mr-2 h-4 w-4" />
            )}
            {t('devices.bindDevice.remote.loginButton')}
          </Button>
        </div>
      )}

      {/* 回调 URL 粘贴框 */}
      {showPaste && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg space-y-3 text-left">
          <Label className="text-xs font-semibold text-amber-900 block">
            {t('devices.bindDevice.remote.pasteTitle')}
          </Label>
          <div className="flex gap-2">
            <Input
              placeholder={t('devices.bindDevice.oauth.callbackUrlPlaceholder')}
              value={callbackUrl}
              onChange={(e) => setCallbackUrl(e.target.value)}
              onPaste={(e) => {
                const pasted = e.clipboardData.getData('text')
                if (pasted.includes('remoteplay.dl.playstation.net') && pasted.includes('code=')) {
                  e.preventDefault()
                  setCallbackUrl(pasted.trim())
                  setTimeout(() => handleCallbackUrl(pasted), 100)
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && callbackUrl.trim()) handleCallbackUrl(callbackUrl)
              }}
              className="flex-1 text-xs focus:border-amber-500 focus:ring-amber-500"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleReadClipboard}
              disabled={isLoggingIn}
              title={t('devices.bindDevice.oauth.clipboardRead')}
              className="text-amber-700 border-amber-300 hover:bg-amber-100"
            >
              📋
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => handleCallbackUrl(callbackUrl)}
              disabled={!callbackUrl.trim() || isLoggingIn}
              className="bg-amber-600 hover:bg-amber-700 text-white whitespace-nowrap"
            >
              {isLoggingIn ? <Loader2 className="h-3 w-3 animate-spin" /> : t('common.confirm')}
            </Button>
          </div>
          {callbackUrl && !callbackUrl.includes('remoteplay.dl.playstation.net') && (
            <p className="text-xs text-amber-700">⚠️ {t('devices.bindDevice.oauth.callbackUrlInvalid')}</p>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setShowPaste(false)
              setCallbackUrl('')
              closePopup()
            }}
            className="text-xs h-7 px-2 text-amber-700 hover:text-amber-900 hover:bg-amber-100 w-full"
          >
            {t('devices.bindDevice.oauth.cancelGet')}
          </Button>
        </div>
      )}

      {/* 加载中 */}
      {status === 'loading' && (
        <div className="flex flex-col items-center gap-3 py-12">
          <Loader2 className="h-10 w-10 animate-spin text-blue-600 dark:text-blue-400" />
          <p className="text-sm text-gray-600 dark:text-gray-400">{t('devices.bindDevice.remote.loading')}</p>
        </div>
      )}

      {/* 加载失败 */}
      {status === 'error' && (
        <div className="p-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg space-y-3">
          <p className="text-sm font-medium text-red-800 dark:text-red-200">
            {t('devices.bindDevice.remote.errors.loadFailed')}
          </p>
          {errorMessage && <p className="text-xs text-red-700 dark:text-red-300 break-all">{errorMessage}</p>}
          <Button variant="outline" size="sm" onClick={() => loadDevices(username)}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            {t('devices.bindDevice.remote.refresh')}
          </Button>
        </div>
      )}

      {/* 主机列表 */}
      {status === 'ready' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <Label className="text-sm font-medium flex items-center gap-2">
              <div className="h-2 w-2 rounded-full bg-green-500"></div>
              {t('devices.bindDevice.remote.account', { name: username })}
            </Label>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="sm" onClick={() => loadDevices(username)} className="text-xs">
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                {t('devices.bindDevice.remote.refresh')}
              </Button>
              <Button variant="ghost" size="sm" onClick={handleSwitchAccount} className="text-xs">
                <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                {t('devices.bindDevice.remote.switchAccount')}
              </Button>
            </div>
          </div>

          {devices.length === 0 ? (
            <div className="text-center py-10 space-y-1">
              <p className="text-base font-medium text-gray-900 dark:text-white">
                {t('devices.bindDevice.remote.noDevices')}
              </p>
              <p className="text-sm text-gray-500 dark:text-gray-400">
                {t('devices.bindDevice.remote.noDevicesHint')}
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1 pt-1">
              {devices.map((device) => {
                const isPS5 = device.platform?.toUpperCase().includes('5')
                const isSelected = device.duid === selectedDuid
                return (
                  <div
                    key={device.duid}
                    onClick={() => {
                      if (!isProbing && device.duid !== selectedDuid) setProbeResult(null)
                      setSelectedDuid(device.duid)
                    }}
                    className={`group p-4 bg-white dark:bg-gray-800 border-2 rounded-xl cursor-pointer transition-all duration-200 ${
                      isSelected
                        ? 'border-blue-500 dark:border-blue-400 shadow-md'
                        : 'border-gray-200 dark:border-gray-700 hover:border-blue-400'
                    }`}
                  >
                    <div className="flex items-center gap-4">
                      <div className="flex-shrink-0 w-12 h-12 rounded-lg bg-blue-600 flex items-center justify-center text-white shadow-sm">
                        {isPS5 ? <PS5Icon className="h-7 w-7" /> : <PS4Icon className="h-7 w-7" />}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold text-base text-gray-900 dark:text-white truncate">
                          {device.name || device.duid}
                        </div>
                        <div className="text-xs text-gray-500 dark:text-gray-400 mt-1 flex items-center gap-2 flex-wrap">
                          <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 font-medium">
                            {device.platform}
                          </span>
                          {device.remotePlayEnabled ? (
                            <span className="inline-flex items-center gap-1">
                              <span className="h-1.5 w-1.5 rounded-full bg-green-500"></span>
                              {t('devices.bindDevice.remote.remotePlayEnabled')}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-600">
                              <span className="h-1.5 w-1.5 rounded-full bg-amber-500"></span>
                              {t('devices.bindDevice.remote.remotePlayDisabled')}
                            </span>
                          )}
                          <span className="font-mono">{shortDuid(device.duid)}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {selectedDevice && (
            <div className="p-3 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg space-y-1">
              <p className="text-xs font-medium text-blue-900 dark:text-blue-100 break-all">
                DUID: <span className="font-mono">{selectedDevice.duid}</span>
              </p>
              <p className="text-xs text-blue-700 dark:text-blue-300">
                {t('devices.bindDevice.remote.selectedHint')}
              </p>
              <div className="pt-2">
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    onClick={handleBind}
                    disabled={isBinding || isProbing}
                    className="bg-blue-600 hover:bg-blue-700 text-white"
                  >
                    {isBinding ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Link2 className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    {t('devices.bindDevice.remote.bind.button')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleProbe}
                    disabled={isProbing || isBinding}
                  >
                    {isProbing ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Activity className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    {isProbing
                      ? t('devices.bindDevice.remote.probe.running')
                      : t('devices.bindDevice.remote.probe.button')}
                  </Button>
                </div>
                <p className="text-xs text-blue-700/80 dark:text-blue-300/80 mt-1.5">
                  {t('devices.bindDevice.remote.probe.wakeWarning')}
                </p>
              </div>
            </div>
          )}

          {probeResult && (
            <div className="p-3 border rounded-lg space-y-1.5 bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700">
              <p
                className={`text-sm font-medium ${
                  probeResult.success ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'
                }`}
              >
                {probeResult.success
                  ? t('devices.bindDevice.remote.probe.success')
                  : t('devices.bindDevice.remote.probe.failed')}
              </p>
              <ul className="space-y-1">
                {probeResult.steps.map((step, index) => (
                  <li key={index} className="flex items-start gap-2 text-xs">
                    {step.success ? (
                      <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 flex-shrink-0 text-green-500" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 mt-0.5 flex-shrink-0 text-red-500" />
                    )}
                    <div className="min-w-0">
                      <span className="text-gray-900 dark:text-gray-100">{step.name}</span>
                      <span className="text-gray-400 ml-1.5">{(step.elapsedMs / 1000).toFixed(1)}s</span>
                      {step.detail && (
                        <div className="text-gray-500 dark:text-gray-400 break-all">{step.detail}</div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
