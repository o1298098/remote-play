import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { LineChart, Save, Settings } from 'lucide-react'
import {
  streamingService,
  type DiagnosticsCaptureStatus,
  type WebRTCConfig,
} from '@/service/streaming.service'
import {
  DEFAULT_JITTER_BUFFER_PREFERENCE,
  normalizeJitterBufferPreference,
  type JitterBufferMode,
  type JitterBufferPreference,
} from '@/utils/jitter-buffer-preference'

export default function WebRTCSettingsTab() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { toast } = useToast()
  const [config, setConfig] = useState<WebRTCConfig>({
    publicIp: '',
    icePortMin: null,
    icePortMax: null,
    turnServers: [],
    forceUseTurn: false,
    enableCanvasPresent: true,
  })
  const [diagnosticsCapture, setDiagnosticsCapture] = useState<DiagnosticsCaptureStatus | null>(null)
  const [jitterBuffer, setJitterBuffer] = useState<JitterBufferPreference>(DEFAULT_JITTER_BUFFER_PREFERENCE)
  const [isDiagnosticsToggling, setIsDiagnosticsToggling] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)

  useEffect(() => {
    loadConfig()
  }, [])

  const loadConfig = async () => {
    try {
      setIsLoading(true)
      const [configResponse, diagnosticsResponse, jitterResponse] = await Promise.all([
        streamingService.getWebRTCConfig(),
        streamingService.getDiagnosticsCaptureStatus(),
        streamingService.getJitterBufferPreference(),
      ])
      if (configResponse.success && configResponse.data) {
        setConfig({
          publicIp: configResponse.data.publicIp || '',
          icePortMin: configResponse.data.icePortMin ?? null,
          icePortMax: configResponse.data.icePortMax ?? null,
          turnServers: configResponse.data.turnServers || [],
          forceUseTurn: configResponse.data.forceUseTurn ?? false,
          enableCanvasPresent: configResponse.data.enableCanvasPresent ?? true,
        })
      }
      if (diagnosticsResponse.success && diagnosticsResponse.data) {
        setDiagnosticsCapture(diagnosticsResponse.data)
      }
      if (jitterResponse.success && jitterResponse.data) {
        setJitterBuffer(normalizeJitterBufferPreference(jitterResponse.data))
      }
    } catch (error) {
      console.error('加载 WebRTC 配置失败:', error)
      toast({
        title: t('devices.settings.webrtc.loadFailed'),
        description: t('devices.settings.webrtc.loadFailedDescription'),
        variant: 'destructive',
      })
    } finally {
      setIsLoading(false)
    }
  }

  const handleDiagnosticsCaptureToggle = async (enabled: boolean) => {
    const previous = diagnosticsCapture
    setDiagnosticsCapture((prev) => (prev ? { ...prev, enabled } : { 
      enabled,
      sampleIntervalSeconds: 5,
      retentionDays: 7,
      bufferedSamples: 0,
      writtenSamples: 0,
    }))
    try {
      setIsDiagnosticsToggling(true)
      const response = await streamingService.setDiagnosticsCaptureEnabled(enabled)
      if (response.success && response.data) {
        setDiagnosticsCapture(response.data)
        toast({
          title: enabled
            ? t('devices.settings.webrtc.diagnosticsCaptureEnabled')
            : t('devices.settings.webrtc.diagnosticsCaptureDisabled'),
          description: t('devices.settings.webrtc.diagnosticsCaptureHint'),
        })
      } else {
        throw new Error(response.errorMessage || t('devices.settings.webrtc.diagnosticsCaptureFailed'))
      }
    } catch (error) {
      setDiagnosticsCapture(previous)
      console.error('切换诊断采集失败:', error)
      toast({
        title: t('devices.settings.webrtc.diagnosticsCaptureFailed'),
        description:
          error instanceof Error
            ? error.message
            : t('devices.settings.webrtc.diagnosticsCaptureFailedDescription'),
        variant: 'destructive',
      })
    } finally {
      setIsDiagnosticsToggling(false)
    }
  }

  const handleSave = async () => {
    try {
      setIsSaving(true)

      // 验证配置
      const icePortMin = config.icePortMin
      const icePortMax = config.icePortMax
      
      if (icePortMin !== null && icePortMin !== undefined) {
        if (icePortMin < 1024 || icePortMin > 65535) {
          toast({
            title: t('devices.settings.webrtc.saveFailed'),
            description: t('devices.settings.webrtc.invalidPortRange'),
            variant: 'destructive',
          })
          return
        }
      }
      
      if (icePortMax !== null && icePortMax !== undefined) {
        if (icePortMax < 1024 || icePortMax > 65535) {
          toast({
            title: t('devices.settings.webrtc.saveFailed'),
            description: t('devices.settings.webrtc.invalidPortRange'),
            variant: 'destructive',
          })
          return
        }
      }
      
      if (icePortMin !== null && icePortMin !== undefined && 
          icePortMax !== null && icePortMax !== undefined) {
        if (icePortMin > icePortMax) {
          toast({
            title: t('devices.settings.webrtc.saveFailed'),
            description: t('devices.settings.webrtc.portMinGreaterThanMax'),
            variant: 'destructive',
          })
          return
        }
      }

      const normalizedJitter = normalizeJitterBufferPreference(jitterBuffer)
      if (
        (normalizedJitter.mode === 'range' || normalizedJitter.mode === 'adaptive') &&
        normalizedJitter.minMs > normalizedJitter.maxMs
      ) {
        toast({
          title: t('devices.settings.webrtc.saveFailed'),
          description: t('devices.settings.webrtc.jitterBufferInvalidRange'),
          variant: 'destructive',
        })
        return
      }

      const [response, jitterSave] = await Promise.all([
        streamingService.saveWebRTCConfig(config),
        streamingService.setJitterBufferPreference(normalizedJitter),
      ])

      if (response.success && jitterSave.success) {
        if (jitterSave.data) {
          setJitterBuffer(normalizeJitterBufferPreference(jitterSave.data))
        }
        toast({
          title: t('devices.settings.webrtc.saveSuccess'),
          description: t('devices.settings.webrtc.saveSuccessDescription'),
        })
      } else {
        throw new Error(
          response.errorMessage ||
            jitterSave.errorMessage ||
            t('devices.settings.webrtc.saveFailed')
        )
      }
    } catch (error) {
      console.error('保存 WebRTC 配置失败:', error)
      toast({
        title: t('devices.settings.webrtc.saveFailed'),
        description: error instanceof Error ? error.message : t('devices.settings.webrtc.saveFailedDescription'),
        variant: 'destructive',
      })
    } finally {
      setIsSaving(false)
    }
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 dark:border-blue-400 mx-auto mb-4"></div>
          <p className="text-gray-600 dark:text-gray-400">{t('devices.settings.webrtc.loading')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5" />
            {t('devices.settings.webrtc.title')}
          </CardTitle>
          <CardDescription>
            {t('devices.settings.webrtc.description')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label htmlFor="publicIp">{t('devices.settings.webrtc.publicIp')}</Label>
            <Input
              id="publicIp"
              placeholder={t('devices.settings.webrtc.publicIpPlaceholder')}
              value={config.publicIp || ''}
              onChange={(e) => setConfig({ ...config, publicIp: e.target.value })}
              className="mt-1"
            />
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              {t('devices.settings.webrtc.publicIpHint')}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="icePortMin">{t('devices.settings.webrtc.icePortMin')}</Label>
              <Input
                id="icePortMin"
                type="number"
                placeholder={t('devices.settings.webrtc.icePortMinPlaceholder')}
                value={config.icePortMin ?? ''}
                onChange={(e) => {
                  const value = e.target.value === '' ? null : parseInt(e.target.value, 10)
                  setConfig({ ...config, icePortMin: isNaN(value as number) ? null : value })
                }}
                className="mt-1"
                min={1024}
                max={65535}
              />
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {t('devices.settings.webrtc.icePortMinHint')}
              </p>
            </div>

            <div>
              <Label htmlFor="icePortMax">{t('devices.settings.webrtc.icePortMax')}</Label>
              <Input
                id="icePortMax"
                type="number"
                placeholder={t('devices.settings.webrtc.icePortMaxPlaceholder')}
                value={config.icePortMax ?? ''}
                onChange={(e) => {
                  const value = e.target.value === '' ? null : parseInt(e.target.value, 10)
                  setConfig({ ...config, icePortMax: isNaN(value as number) ? null : value })
                }}
                className="mt-1"
                min={1024}
                max={65535}
              />
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {t('devices.settings.webrtc.icePortMaxHint')}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between pt-4 border-t">
            <div className="space-y-0.5">
              <Label htmlFor="forceUseTurn" className="text-base">
                {t('devices.settings.webrtc.forceUseTurn')}
              </Label>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t('devices.settings.webrtc.forceUseTurnHint')}
              </p>
            </div>
            <input
              id="forceUseTurn"
              type="checkbox"
              checked={config.forceUseTurn ?? false}
              onChange={(e) => setConfig({ ...config, forceUseTurn: e.target.checked })}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
          </div>

          <div className="flex items-center justify-between pt-4 border-t">
            <div className="space-y-0.5 pr-4">
              <Label htmlFor="enableCanvasPresent" className="text-base">
                {t('devices.settings.webrtc.enableCanvasPresent')}
              </Label>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t('devices.settings.webrtc.enableCanvasPresentHint')}
              </p>
            </div>
            <input
              id="enableCanvasPresent"
              type="checkbox"
              checked={config.enableCanvasPresent ?? true}
              onChange={(e) => setConfig({ ...config, enableCanvasPresent: e.target.checked })}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
          </div>

          <div className="flex items-center justify-between pt-4 border-t gap-3">
            <div className="space-y-0.5 pr-4 min-w-0 flex-1">
              <Label htmlFor="diagnosticsCapture" className="text-base">
                {t('devices.settings.webrtc.diagnosticsCapture')}
              </Label>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t('devices.settings.webrtc.diagnosticsCaptureHint')}
              </p>
              {diagnosticsCapture?.enabled && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400 mt-1">
                  {t('devices.settings.webrtc.diagnosticsCaptureStatus', {
                    written: diagnosticsCapture.writtenSamples ?? 0,
                    retention: diagnosticsCapture.retentionDays ?? 7,
                  })}
                </p>
              )}
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto px-0 mt-1 text-xs"
                onClick={() => navigate('/settings?tab=diagnostics')}
              >
                <LineChart className="mr-1 h-3.5 w-3.5" />
                {t('devices.settings.webrtc.viewDiagnosticsCharts')}
              </Button>
            </div>
            <input
              id="diagnosticsCapture"
              type="checkbox"
              checked={diagnosticsCapture?.enabled ?? false}
              disabled={isDiagnosticsToggling || isSaving}
              onChange={(e) => void handleDiagnosticsCaptureToggle(e.target.checked)}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 disabled:opacity-50 flex-shrink-0"
            />
          </div>

          <div className="pt-4 border-t space-y-3">
            <div>
              <Label className="text-base">{t('devices.settings.webrtc.jitterBufferTitle')}</Label>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {t('devices.settings.webrtc.jitterBufferHint')}
              </p>
            </div>

            <div className="flex flex-wrap gap-4">
              {(['browser', 'fixed', 'range', 'adaptive'] as JitterBufferMode[]).map((mode) => (
                <label key={mode} className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="radio"
                    name="jitterBufferMode"
                    value={mode}
                    checked={jitterBuffer.mode === mode}
                    onChange={() => setJitterBuffer((prev) => ({ ...prev, mode }))}
                    className="h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                  {t(`devices.settings.webrtc.jitterBufferMode.${mode}`)}
                </label>
              ))}
            </div>

            {jitterBuffer.mode === 'fixed' ? (
              <div className="max-w-xs">
                <Label htmlFor="jitterFixedMs">{t('devices.settings.webrtc.jitterBufferFixedMs')}</Label>
                <Input
                  id="jitterFixedMs"
                  type="number"
                  min={20}
                  max={500}
                  value={jitterBuffer.fixedMs}
                  onChange={(e) => {
                    const value = parseInt(e.target.value, 10)
                    setJitterBuffer((prev) => ({
                      ...prev,
                      fixedMs: Number.isFinite(value) ? value : prev.fixedMs,
                    }))
                  }}
                  className="mt-1"
                />
              </div>
            ) : jitterBuffer.mode === 'range' || jitterBuffer.mode === 'adaptive' ? (
              <div className="grid grid-cols-2 gap-4 max-w-md">
                <div>
                  <Label htmlFor="jitterMinMs">{t('devices.settings.webrtc.jitterBufferMinMs')}</Label>
                  <Input
                    id="jitterMinMs"
                    type="number"
                    min={0}
                    max={500}
                    value={jitterBuffer.minMs}
                    onChange={(e) => {
                      const value = parseInt(e.target.value, 10)
                      setJitterBuffer((prev) => ({
                        ...prev,
                        minMs: Number.isFinite(value) ? value : prev.minMs,
                      }))
                    }}
                    className="mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="jitterMaxMs">{t('devices.settings.webrtc.jitterBufferMaxMs')}</Label>
                  <Input
                    id="jitterMaxMs"
                    type="number"
                    min={20}
                    max={500}
                    value={jitterBuffer.maxMs}
                    onChange={(e) => {
                      const value = parseInt(e.target.value, 10)
                      setJitterBuffer((prev) => ({
                        ...prev,
                        maxMs: Number.isFinite(value) ? value : prev.maxMs,
                      }))
                    }}
                    className="mt-1"
                  />
                </div>
              </div>
            ) : null}
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t(`devices.settings.webrtc.jitterBufferModeHint.${jitterBuffer.mode}`)}
            </p>
          </div>

          <div className="flex gap-2 pt-4">
            <Button
              onClick={handleSave}
              disabled={isSaving}
              className="flex-1"
            >
              <Save className="mr-2 h-4 w-4" />
              {isSaving ? t('devices.settings.webrtc.saving') : t('devices.settings.webrtc.save')}
            </Button>
            <Button
              variant="outline"
              onClick={loadConfig}
              disabled={isSaving}
            >
              {t('devices.settings.webrtc.reset')}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{t('devices.settings.webrtc.instructions.title')}</CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-gray-600 dark:text-gray-400 space-y-2">
          <p>• {t('devices.settings.webrtc.instructions.point1')}</p>
          <p>• {t('devices.settings.webrtc.instructions.point2')}</p>
          <p>• {t('devices.settings.webrtc.instructions.point3')}</p>
        </CardContent>
      </Card>
    </div>
  )
}

