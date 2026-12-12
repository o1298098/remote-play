import { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/hooks/use-toast'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Settings, Monitor, Gauge, Network, Cpu, Loader2, Trash2 } from 'lucide-react'
import {
  playStationService,
  type DeviceStreamingSettings,
  type DeviceStreamingOptions,
} from '@/service/playstation.service'
import { cn } from '@/lib/utils'

export interface DeviceSettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  deviceId: string
  deviceName: string
  defaultSettings?: DeviceStreamingSettings
  onSave?: (settings: DeviceStreamingSettings) => void
  onDelete?: () => void | Promise<void>
}

const DEFAULT_SETTINGS: DeviceStreamingSettings = {
  resolution: '720p',
  frameRate: '30',
  quality: 'default',
  streamType: 'H264',
}

const STREAM_TYPE_PREFERENCE = ['HEVC_HDR', 'HEVC', 'H265', 'H264']

const resolveStreamType = (
  incoming: string | undefined,
  optionList?: DeviceStreamingOptions['streamTypes']
) => {
  if (incoming && optionList?.some((option) => option.value === incoming)) {
    return incoming
  }

  if (optionList && optionList.length > 0) {
    for (const desired of STREAM_TYPE_PREFERENCE) {
      const matched =
        optionList.find((option) => option.value?.toUpperCase?.() === desired) ??
        optionList.find((option) => option.code?.toUpperCase?.() === desired)
      if (matched) {
        return matched.value
      }
    }
  }

  return optionList?.[0]?.value ?? incoming ?? DEFAULT_SETTINGS.streamType
}

const ensureStreamType = (
  incoming: DeviceStreamingSettings,
  availableOptions?: DeviceStreamingOptions | null
) => ({
  ...incoming,
  streamType: resolveStreamType(incoming.streamType, availableOptions?.streamTypes),
})

export function DeviceSettingsDialog({
  open,
  onOpenChange,
  deviceId,
  deviceName,
  defaultSettings,
  onSave,
  onDelete,
}: DeviceSettingsDialogProps) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [settings, setSettings] = useState<DeviceStreamingSettings>(
    ensureStreamType(defaultSettings ?? DEFAULT_SETTINGS)
  )
  const [options, setOptions] = useState<DeviceStreamingOptions | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)

  useEffect(() => {
    if (!open || !deviceId) {
      return
    }

    let cancelled = false

    const fetchSettings = async () => {
      setIsLoading(true)
      try {
        const response = await playStationService.getDeviceSettings(deviceId)
        if (!cancelled) {
          if (response.success && response.data) {
            setOptions(response.data.options)
            setSettings(ensureStreamType(response.data.settings, response.data.options))
          } else {
            toast({
              title: t('devices.deviceSettings.loadFailed'),
              description:
                response.errorMessage ?? t('devices.deviceSettings.loadFailedDescription'),
              variant: 'destructive',
            })
          }
        }
      } catch (error) {
        if (!cancelled) {
          console.error('加载设备设置失败:', error)
          toast({
            title: t('devices.settings.loadFailed'),
            description:
              error instanceof Error
                ? error.message
                : t('devices.deviceSettings.loadFailedDescription'),
            variant: 'destructive',
          })
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false)
        }
      }
    }

    fetchSettings()

    return () => {
      cancelled = true
    }
  }, [open, deviceId, t, toast])

  useEffect(() => {
    if (!open && defaultSettings) {
      setSettings(ensureStreamType(defaultSettings, options))
    }
  }, [open, defaultSettings, options])

  const handleSave = async () => {
    setIsSaving(true)
    try {
      const response = await playStationService.updateDeviceSettings(deviceId, settings)
      if (response.success && response.data) {
        setOptions(response.data.options)
        const nextSettings = ensureStreamType(response.data.settings, response.data.options)
        setSettings(nextSettings)
        onSave?.(nextSettings)

        toast({
          title: t('devices.deviceSettings.saveSuccess'),
          description: t('devices.deviceSettings.saveSuccessDescription'),
        })

        onOpenChange(false)
      } else {
        toast({
          title: t('devices.deviceSettings.saveFailed'),
          description:
            response.errorMessage ?? t('devices.deviceSettings.saveFailedDescription'),
          variant: 'destructive',
        })
      }
    } catch (error) {
      console.error('保存设置失败:', error)
      toast({
        title: t('devices.deviceSettings.saveFailed'),
        description: error instanceof Error ? error.message : t('devices.deviceSettings.saveFailedDescription'),
        variant: 'destructive',
      })
    } finally {
      setIsSaving(false)
    }
  }

  const handleReset = () => {
    let nextSettings: DeviceStreamingSettings

    if (options) {
      const defaultResolution = options.resolutions[0]?.key ?? DEFAULT_SETTINGS.resolution
      const defaultFrameRate = options.frameRates[0]?.value ?? DEFAULT_SETTINGS.frameRate
      const defaultBitrate = options.bitrates[0]
      const defaultStreamType = resolveStreamType(undefined, options.streamTypes)

      nextSettings = {
        resolution: defaultResolution,
        frameRate: defaultFrameRate,
        bitrate: defaultBitrate?.bitrate,
        quality: defaultBitrate?.quality ?? DEFAULT_SETTINGS.quality,
        streamType: defaultStreamType,
      }
    } else if (defaultSettings) {
      nextSettings = ensureStreamType(defaultSettings)
    } else {
      nextSettings = DEFAULT_SETTINGS
    }

    setSettings(nextSettings)
    toast({
      title: t('devices.deviceSettings.reset'),
      description: t('devices.deviceSettings.resetDescription'),
    })
  }

  const selectTriggerClass =
    'h-9 bg-background/60 dark:bg-white/5 border-border/80 dark:border-white/10 hover:border-blue-400/70 focus:ring-2 focus:ring-blue-500/40'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName="bg-black/40 backdrop-blur-[2px]"
        className="w-[calc(100vw-1.5rem)] max-w-[560px] gap-0 border-border/60 bg-background/95 p-0 shadow-2xl backdrop-blur-md dark:border-white/10 dark:bg-slate-950/75 sm:rounded-2xl"
      >
        <DialogHeader className="space-y-1 px-4 pb-3 pt-4 sm:px-5 sm:pt-5">
          <DialogTitle className="flex items-center gap-2 text-base font-semibold sm:text-lg">
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-500/15">
              <Settings className="h-3.5 w-3.5 text-blue-500" />
            </span>
            {t('devices.deviceSettings.title')}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground sm:text-sm">
            {t('devices.deviceSettings.description', { name: deviceName })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 px-4 pb-3 sm:px-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="resolution" className="flex items-center gap-1.5 text-xs font-medium">
                <Monitor className="h-3.5 w-3.5 text-muted-foreground" />
                {t('devices.deviceSettings.resolution')}
              </Label>
              <Select
                value={settings.resolution ?? ''}
                onValueChange={(value) =>
                  setSettings((prev) => ({
                    ...prev,
                    resolution: value,
                  }))
                }
                disabled={isLoading || !options}
              >
                <SelectTrigger id="resolution" className={selectTriggerClass}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options?.resolutions.map((option) => (
                    <SelectItem key={option.key} value={option.key}>
                      {t(`devices.deviceSettings.options.resolution.${option.labelKey || option.key}`, {
                        defaultValue: option.label,
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="frameRate" className="flex items-center gap-1.5 text-xs font-medium">
                <Gauge className="h-3.5 w-3.5 text-muted-foreground" />
                {t('devices.deviceSettings.frameRate')}
              </Label>
              <Select
                value={settings.frameRate ?? ''}
                onValueChange={(value) =>
                  setSettings((prev) => ({
                    ...prev,
                    frameRate: value,
                  }))
                }
                disabled={isLoading || !options}
              >
                <SelectTrigger id="frameRate" className={selectTriggerClass}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options?.frameRates.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(`devices.deviceSettings.options.frameRate.${option.labelKey || option.value}`, {
                        defaultValue: option.label,
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bitrate" className="flex items-center gap-1.5 text-xs font-medium">
                <Network className="h-3.5 w-3.5 text-muted-foreground" />
                {t('devices.deviceSettings.bitrate')}
              </Label>
              <Select
                value={settings.bitrate ?? ''}
                onValueChange={(value) => {
                  if (!options) return
                  const matched = options.bitrates.find((item) => item.bitrate === value)
                  setSettings((prev) => ({
                    ...prev,
                    bitrate: value,
                    quality: matched?.quality ?? prev.quality,
                  }))
                }}
                disabled={isLoading || !options}
              >
                <SelectTrigger id="bitrate" className={selectTriggerClass}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options?.bitrates.map((option) => (
                    <SelectItem key={option.bitrate} value={option.bitrate}>
                      {t(`devices.deviceSettings.options.bitrate.${option.labelKey || option.quality}`, {
                        defaultValue: option.label,
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="streamType" className="flex items-center gap-1.5 text-xs font-medium">
                <Cpu className="h-3.5 w-3.5 text-muted-foreground" />
                {t('devices.deviceSettings.streamType')}
              </Label>
              <Select
                value={settings.streamType ?? ''}
                onValueChange={(value) =>
                  setSettings((prev) => ({
                    ...prev,
                    streamType: value,
                  }))
                }
                disabled={isLoading || !options}
              >
                <SelectTrigger id="streamType" className={selectTriggerClass}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options?.streamTypes.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(`devices.deviceSettings.options.streamType.${option.labelKey || option.value}`, {
                        defaultValue: option.label,
                      })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {onDelete && (
            <div className="flex justify-start border-t border-border/50 pt-3 dark:border-white/10">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={async () => {
                  if (isDeleting || !onDelete) return
                  try {
                    setIsDeleting(true)
                    await onDelete()
                  } finally {
                    setIsDeleting(false)
                  }
                }}
                disabled={isDeleting}
                className={cn(
                  'h-8 px-2 text-xs text-red-600 hover:bg-red-500/10 hover:text-red-500',
                  'dark:text-red-400 dark:hover:bg-red-500/10 dark:hover:text-red-300'
                )}
              >
                {isDeleting ? (
                  <>
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    {t('devices.deviceSettings.deleteSection.loading')}
                  </>
                ) : (
                  <>
                    <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    {t('devices.deviceSettings.deleteSection.action')}
                  </>
                )}
              </Button>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 border-t border-border/50 px-4 py-3 dark:border-white/10 sm:gap-2 sm:px-5 sm:py-3.5">
          <Button
            variant="outline"
            size="sm"
            onClick={handleReset}
            disabled={isSaving || isLoading || !options}
            className="flex-1 sm:flex-initial"
          >
            {t('devices.deviceSettings.reset')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
            className="flex-1 sm:flex-initial"
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            onClick={handleSave}
            disabled={isSaving || isLoading || !options}
            className="flex-1 bg-blue-600 text-white hover:bg-blue-700 sm:flex-initial"
          >
            {isSaving ? t('common.loading') : t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
