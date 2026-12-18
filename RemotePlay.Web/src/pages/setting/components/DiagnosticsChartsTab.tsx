import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Download, LineChart, RefreshCw } from 'lucide-react'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  streamingService,
  type DiagnosticsCaptureStatus,
  type DiagnosticsSample,
} from '@/service/streaming.service'
import {
  DiagnosticsLineChart,
  type DiagnosticsChartPoint,
  type DiagnosticsChartSeries,
} from './DiagnosticsLineChart'

type RangeMinutes = 15 | 60 | 360 | 1440
type SourceFilter = 'all' | 'client' | 'server'

const AUTO_REFRESH_MS = 30_000

function toIso(date: Date): string {
  return date.toISOString()
}

function sampleTime(sample: DiagnosticsSample): number {
  return new Date(sample.capturedAt).getTime()
}

function readSampleNumber(sample: DiagnosticsSample, key: string): number | null {
  const raw = sample[key as keyof DiagnosticsSample]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

function buildPoints(
  samples: DiagnosticsSample[],
  keys: string[]
): DiagnosticsChartPoint[] {
  const byTime = new Map<number, DiagnosticsChartPoint>()
  for (const sample of samples) {
    const t = sampleTime(sample)
    let point = byTime.get(t)
    if (!point) {
      point = { t, values: {} }
      byTime.set(t, point)
    }
    for (const key of keys) {
      const raw = readSampleNumber(sample, key)
      if (raw != null) {
        point.values[key] = raw
      } else if (point.values[key] == null) {
        point.values[key] = null
      }
    }
  }
  return Array.from(byTime.values()).sort((a, b) => a.t - b.t)
}

function formatWindow(from: string, to: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }
  return `${new Date(from).toLocaleString(undefined, opts)} → ${new Date(to).toLocaleString(undefined, opts)}`
}

const EXPORT_COLUMNS: Array<keyof DiagnosticsSample> = [
  'id',
  'sessionId',
  'source',
  'capturedAt',
  'queueAgeAvgMs',
  'queueAgeMaxMs',
  'queueDepth',
  'queueDepthMax',
  'sendVideoMaxMs',
  'framesWindow',
  'bitrateKbps',
  'droppedTotal',
  'waitingForIdr',
  'rtpClockMs',
  'wallClockMs',
  'timelineDriftMs',
  'jitterBufferMs',
  'rtpJitterMs',
  'decodeFps',
  'presentFps',
  'jitterBufferTargetMs',
  'playoutDelayHintMs',
  'videoWaiting',
  'waitingEventCount',
  'documentHidden',
  'videoReadyState',
  'videoPaused',
  'packetsLost',
  'framesDropped',
  'freezeCount',
  'nackCount',
  'frameWidth',
  'frameHeight',
  'decoder',
  'codec',
  'connectionState',
]

function csvEscape(value: unknown): string {
  if (value == null) return ''
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function samplesToCsv(samples: DiagnosticsSample[]): string {
  const header = EXPORT_COLUMNS.join(',')
  const rows = samples.map((sample) =>
    EXPORT_COLUMNS.map((key) => csvEscape(sample[key])).join(',')
  )
  return `\uFEFF${[header, ...rows].join('\n')}`
}

function downloadBlob(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

function exportTimestamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export default function DiagnosticsChartsTab() {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [rangeMinutes, setRangeMinutes] = useState<RangeMinutes>(15)
  const [source, setSource] = useState<SourceFilter>('all')
  const [sessionId, setSessionId] = useState<string>('all')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [isLoading, setIsLoading] = useState(true)
  const [samples, setSamples] = useState<DiagnosticsSample[]>([])
  const [windowFrom, setWindowFrom] = useState<string | null>(null)
  const [windowTo, setWindowTo] = useState<string | null>(null)
  const [captureStatus, setCaptureStatus] = useState<DiagnosticsCaptureStatus | null>(null)

  const loadData = useCallback(async (silent = false) => {
    try {
      if (!silent) setIsLoading(true)
      const to = new Date()
      const from = new Date(to.getTime() - rangeMinutes * 60_000)
      const [samplesRes, statusRes] = await Promise.all([
        streamingService.getDiagnosticsSamples({
          from: toIso(from),
          to: toIso(to),
          take: 5000,
          source: source === 'all' ? undefined : source,
          sessionId: sessionId === 'all' ? undefined : sessionId,
        }),
        streamingService.getDiagnosticsCaptureStatus(),
      ])

      if (!samplesRes.success || !samplesRes.data) {
        throw new Error(samplesRes.errorMessage || t('devices.settings.diagnosticsCharts.loadFailed'))
      }

      setSamples(samplesRes.data.samples ?? [])
      setWindowFrom(samplesRes.data.from)
      setWindowTo(samplesRes.data.to)
      if (statusRes.success && statusRes.data) {
        setCaptureStatus(statusRes.data)
      }
    } catch (error) {
      console.error('加载诊断采样失败:', error)
      if (!silent) {
        toast({
          title: t('devices.settings.diagnosticsCharts.loadFailed'),
          description:
            error instanceof Error
              ? error.message
              : t('devices.settings.diagnosticsCharts.loadFailedDescription'),
          variant: 'destructive',
        })
      }
    } finally {
      if (!silent) setIsLoading(false)
    }
  }, [rangeMinutes, source, sessionId, t, toast])

  useEffect(() => {
    void loadData()
  }, [loadData])

  useEffect(() => {
    if (!autoRefresh) return
    const id = window.setInterval(() => {
      void loadData(true)
    }, AUTO_REFRESH_MS)
    return () => window.clearInterval(id)
  }, [autoRefresh, loadData])

  const sessionOptions = useMemo(() => {
    const ids = new Set<string>()
    for (const sample of samples) {
      if (sample.sessionId) ids.add(sample.sessionId)
    }
    return Array.from(ids).sort()
  }, [samples])

  useEffect(() => {
    if (sessionId !== 'all' && !sessionOptions.includes(sessionId) && samples.length > 0) {
      setSessionId('all')
    }
  }, [sessionId, sessionOptions, samples.length])

  const filteredSamples = useMemo(() => {
    if (sessionId === 'all') return samples
    return samples.filter((s) => s.sessionId === sessionId)
  }, [samples, sessionId])

  const clientSamples = useMemo(
    () => filteredSamples.filter((s) => s.source?.toLowerCase() === 'client'),
    [filteredSamples]
  )
  const serverSamples = useMemo(
    () => filteredSamples.filter((s) => s.source?.toLowerCase() === 'server'),
    [filteredSamples]
  )

  const jitterSeries: DiagnosticsChartSeries[] = [
    { key: 'jitterBufferMs', label: t('devices.settings.diagnosticsCharts.metrics.jitterBufferMs'), color: '#2563eb' },
    { key: 'jitterBufferTargetMs', label: t('devices.settings.diagnosticsCharts.metrics.jitterBufferTargetMs'), color: '#7c3aed' },
    { key: 'rtpJitterMs', label: t('devices.settings.diagnosticsCharts.metrics.rtpJitterMs'), color: '#db2777' },
  ]
  const fpsSeries: DiagnosticsChartSeries[] = [
    { key: 'decodeFps', label: t('devices.settings.diagnosticsCharts.metrics.decodeFps'), color: '#059669' },
    { key: 'presentFps', label: t('devices.settings.diagnosticsCharts.metrics.presentFps'), color: '#0d9488' },
  ]
  const queueSeries: DiagnosticsChartSeries[] = [
    { key: 'queueAgeAvgMs', label: t('devices.settings.diagnosticsCharts.metrics.queueAgeAvgMs'), color: '#ea580c' },
    { key: 'queueAgeMaxMs', label: t('devices.settings.diagnosticsCharts.metrics.queueAgeMaxMs'), color: '#dc2626' },
    { key: 'queueDepth', label: t('devices.settings.diagnosticsCharts.metrics.queueDepth'), color: '#ca8a04' },
  ]
  const bitrateSeries: DiagnosticsChartSeries[] = [
    { key: 'bitrateKbps', label: t('devices.settings.diagnosticsCharts.metrics.bitrateKbps'), color: '#0284c7' },
    { key: 'droppedTotal', label: t('devices.settings.diagnosticsCharts.metrics.droppedTotal'), color: '#e11d48' },
    { key: 'framesDropped', label: t('devices.settings.diagnosticsCharts.metrics.framesDropped'), color: '#c026d3' },
    { key: 'packetsLost', label: t('devices.settings.diagnosticsCharts.metrics.packetsLost'), color: '#4f46e5' },
  ]

  const jitterPoints = useMemo(
    () => buildPoints(clientSamples, ['jitterBufferMs', 'jitterBufferTargetMs', 'rtpJitterMs']),
    [clientSamples]
  )
  const fpsPoints = useMemo(
    () => buildPoints(clientSamples, ['decodeFps', 'presentFps']),
    [clientSamples]
  )
  const queuePoints = useMemo(
    () => buildPoints(serverSamples, ['queueAgeAvgMs', 'queueAgeMaxMs', 'queueDepth']),
    [serverSamples]
  )
  const bitratePoints = useMemo(() => {
    const merged = [...serverSamples, ...clientSamples]
    return buildPoints(merged, ['bitrateKbps', 'droppedTotal', 'framesDropped', 'packetsLost'])
  }, [serverSamples, clientSamples])

  const uniqueSessions = useMemo(() => {
    const ids = new Set(filteredSamples.map((s) => s.sessionId).filter(Boolean))
    return ids.size
  }, [filteredSamples])

  const handleExport = (format: 'csv' | 'json') => {
    if (filteredSamples.length === 0) {
      toast({
        title: t('devices.settings.diagnosticsCharts.exportEmpty'),
        description: t('devices.settings.diagnosticsCharts.exportEmptyDescription'),
        variant: 'destructive',
      })
      return
    }

    const stamp = exportTimestamp()
    if (format === 'csv') {
      downloadBlob(
        `streaming-diagnostics-${stamp}.csv`,
        samplesToCsv(filteredSamples),
        'text/csv;charset=utf-8'
      )
    } else {
      downloadBlob(
        `streaming-diagnostics-${stamp}.json`,
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            from: windowFrom,
            to: windowTo,
            count: filteredSamples.length,
            samples: filteredSamples,
          },
          null,
          2
        ),
        'application/json;charset=utf-8'
      )
    }

    toast({
      title: t('devices.settings.diagnosticsCharts.exportSuccess'),
      description: t('devices.settings.diagnosticsCharts.exportSuccessDescription', {
        count: filteredSamples.length,
        format: format.toUpperCase(),
      }),
    })
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1">
              <CardTitle className="flex items-center gap-2">
                <LineChart className="h-5 w-5 shrink-0" />
                {t('devices.settings.diagnosticsCharts.title')}
              </CardTitle>
              <CardDescription>
                {t('devices.settings.diagnosticsCharts.description')}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <label className="inline-flex items-center gap-2 rounded-md border border-gray-200 dark:border-gray-700 px-2.5 h-9 text-sm text-gray-700 dark:text-gray-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                {t('devices.settings.diagnosticsCharts.autoRefresh')}
              </label>
              <Button
                variant="outline"
                size="sm"
                className="h-9"
                onClick={() => void loadData()}
                disabled={isLoading}
              >
                <RefreshCw className={`mr-2 h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
                {t('devices.settings.diagnosticsCharts.refresh')}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9"
                    disabled={isLoading || filteredSamples.length === 0}
                  >
                    <Download className="mr-2 h-4 w-4" />
                    {t('devices.settings.diagnosticsCharts.export')}
                    <ChevronDown className="ml-1 h-4 w-4 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => handleExport('csv')}>
                    {t('devices.settings.diagnosticsCharts.exportCsv')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => handleExport('json')}>
                    {t('devices.settings.diagnosticsCharts.exportJson')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <Label className="text-xs">{t('devices.settings.diagnosticsCharts.range')}</Label>
              <Select
                value={String(rangeMinutes)}
                onValueChange={(v) => setRangeMinutes(Number(v) as RangeMinutes)}
              >
                <SelectTrigger className="mt-1 h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="15">{t('devices.settings.diagnosticsCharts.range15m')}</SelectItem>
                  <SelectItem value="60">{t('devices.settings.diagnosticsCharts.range1h')}</SelectItem>
                  <SelectItem value="360">{t('devices.settings.diagnosticsCharts.range6h')}</SelectItem>
                  <SelectItem value="1440">{t('devices.settings.diagnosticsCharts.range24h')}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label className="text-xs">{t('devices.settings.diagnosticsCharts.source')}</Label>
              <Select value={source} onValueChange={(v) => setSource(v as SourceFilter)}>
                <SelectTrigger className="mt-1 h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('devices.settings.diagnosticsCharts.sourceAll')}</SelectItem>
                  <SelectItem value="client">{t('devices.settings.diagnosticsCharts.sourceClient')}</SelectItem>
                  <SelectItem value="server">{t('devices.settings.diagnosticsCharts.sourceServer')}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              <Label className="text-xs">{t('devices.settings.diagnosticsCharts.session')}</Label>
              <Select value={sessionId} onValueChange={setSessionId}>
                <SelectTrigger className="mt-1 h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('devices.settings.diagnosticsCharts.sessionAll')}</SelectItem>
                  {sessionOptions.map((id) => (
                    <SelectItem key={id} value={id}>
                      {id.length > 24 ? `${id.slice(0, 12)}…${id.slice(-8)}` : id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-gray-50 dark:bg-gray-800/60 px-3 py-2 text-sm">
            <div className="flex items-baseline gap-1.5">
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {t('devices.settings.diagnosticsCharts.summaryCount')}
              </span>
              <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                {filteredSamples.length}
              </span>
            </div>
            <div className="hidden sm:block h-3 w-px bg-gray-200 dark:bg-gray-700" />
            <div className="flex items-baseline gap-1.5">
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {t('devices.settings.diagnosticsCharts.summarySessions')}
              </span>
              <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">
                {uniqueSessions}
              </span>
            </div>
            <div className="hidden sm:block h-3 w-px bg-gray-200 dark:bg-gray-700" />
            <div className="flex min-w-0 items-baseline gap-1.5">
              <span className="text-xs text-gray-500 dark:text-gray-400 shrink-0">
                {t('devices.settings.diagnosticsCharts.summaryWindow')}
              </span>
              <span className="font-medium text-xs text-gray-900 dark:text-gray-100 truncate">
                {windowFrom && windowTo ? formatWindow(windowFrom, windowTo) : '—'}
              </span>
            </div>
            {captureStatus && (
              <>
                <div className="hidden md:block h-3 w-px bg-gray-200 dark:bg-gray-700" />
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {captureStatus.enabled
                    ? t('devices.settings.diagnosticsCharts.captureOn', {
                        written: captureStatus.writtenSamples ?? 0,
                        retention: captureStatus.retentionDays ?? 7,
                      })
                    : t('devices.settings.diagnosticsCharts.captureOff')}
                </span>
              </>
            )}
          </div>
        </CardContent>
      </Card>

      {isLoading && samples.length === 0 ? (
        <div className="flex items-center justify-center min-h-[240px]">
          <div className="text-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 dark:border-blue-400 mx-auto mb-4" />
            <p className="text-gray-600 dark:text-gray-400">
              {t('devices.settings.diagnosticsCharts.loading')}
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {(source === 'all' || source === 'client') && (
            <>
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">
                    {t('devices.settings.diagnosticsCharts.charts.jitter')}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <DiagnosticsLineChart
                    series={jitterSeries}
                    points={jitterPoints}
                    emptyLabel={t('devices.settings.diagnosticsCharts.empty')}
                  />
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">
                    {t('devices.settings.diagnosticsCharts.charts.fps')}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <DiagnosticsLineChart
                    series={fpsSeries}
                    points={fpsPoints}
                    emptyLabel={t('devices.settings.diagnosticsCharts.empty')}
                  />
                </CardContent>
              </Card>
            </>
          )}

          {(source === 'all' || source === 'server') && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">
                  {t('devices.settings.diagnosticsCharts.charts.queue')}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <DiagnosticsLineChart
                  series={queueSeries}
                  points={queuePoints}
                  emptyLabel={t('devices.settings.diagnosticsCharts.empty')}
                />
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                {t('devices.settings.diagnosticsCharts.charts.bitrate')}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <DiagnosticsLineChart
                series={
                  source === 'client'
                    ? bitrateSeries.filter((s) => s.key !== 'bitrateKbps' && s.key !== 'droppedTotal')
                    : source === 'server'
                      ? bitrateSeries.filter((s) => s.key === 'bitrateKbps' || s.key === 'droppedTotal')
                      : bitrateSeries
                }
                points={bitratePoints}
                emptyLabel={t('devices.settings.diagnosticsCharts.empty')}
              />
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  )
}
