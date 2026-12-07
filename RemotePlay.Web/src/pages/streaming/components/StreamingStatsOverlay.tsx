import type { StreamingMonitorStats } from '@/hooks/use-streaming-connection'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useDevice } from '@/hooks/use-device'
import { formatStreamingDuration } from '@/utils/format-duration'
import { FrameCountChart } from './FrameCountChart'

interface StreamingStatsOverlayProps {
  stats: StreamingMonitorStats | null
}

const formatRate = (t: TFunction, value: number | null) => {
  if (value === null || Number.isNaN(value)) {
    return '--'
  }
  if (value >= 1000) {
    return t('streaming.monitor.units.mbps', {
      value: (value / 1000).toFixed(2),
    })
  }
  return t('streaming.monitor.units.kbps', {
    value: value.toFixed(0),
  })
}

const formatResolution = (t: TFunction, stats: StreamingMonitorStats | null) => {
  if (!stats?.resolution) {
    return '--'
  }
  const { width, height } = stats.resolution
  if (!width || !height) {
    return '--'
  }
  return t('streaming.monitor.units.resolution', { width, height })
}

const formatLatency = (t: TFunction, value: number | null) => {
  if (value === null || Number.isNaN(value)) {
    return '--'
  }
  return t('streaming.monitor.units.ms', {
    value: value.toFixed(0),
  })
}

const formatFps = (t: TFunction, value: number | null) => {
  if (value === null || Number.isNaN(value)) {
    return '--'
  }
  return t('streaming.monitor.units.fps', {
    value: value.toFixed(0),
  })
}

export function StreamingStatsOverlay({ stats }: StreamingStatsOverlayProps) {
  const { t } = useTranslation()
  const { isMobile } = useDevice()

  return (
    <div 
      className="fixed right-6 z-[9998] rounded-xl border border-white/20 bg-black/60 p-4 text-xs text-white shadow-lg backdrop-blur-md"
      style={{
        top: isMobile ? '60px' : '80px', // 移动端调整位置，避免与顶部统计栏重叠
        width: isMobile ? 'calc(100% - 24px)' : '240px', // 移动端全宽（减去左右padding）
        maxWidth: isMobile ? 'none' : '240px',
      }}
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-sm font-semibold text-white/90">{t('streaming.monitor.title')}</span>
        <span className="rounded-full border border-white/20 px-2 py-0.5 text-[10px] uppercase tracking-wide text-white/70">
          {t('streaming.monitor.webrtc')}
        </span>
      </div>
      <div className="space-y-2 text-white/80">
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.duration')}</span>
          <span>{formatStreamingDuration(stats?.streamingDurationMs ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.download')}</span>
          <span>{formatRate(t, stats?.downloadKbps ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.upload')}</span>
          <span>{formatRate(t, stats?.uploadKbps ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.videoBitrate')}</span>
          <span>{formatRate(t, stats?.videoBitrateKbps ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.resolution')}</span>
          <span>{formatResolution(t, stats)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.latency')}</span>
          <span>{formatLatency(t, stats?.latencyMs ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.jitterBuffer')}</span>
          <span>{formatLatency(t, stats?.jitterBufferMs ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.rtpJitter')}</span>
          <span>{formatLatency(t, stats?.rtpJitterMs ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.fps')}</span>
          <span>{formatFps(t, stats?.fps ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">{t('streaming.monitor.labels.presentFps')}</span>
          <span>{formatFps(t, stats?.presentFps ?? null)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">PS5 Loss</span>
          <span
            className={
              (stats?.upstreamLossPct ?? 0) >= 5
                ? 'font-medium text-red-400'
                : (stats?.upstreamLossPct ?? 0) >= 1
                  ? 'text-amber-300'
                  : undefined
            }
          >
            {stats?.upstreamLossPct == null
              ? '--'
              : stats.upstreamLostPackets && stats.upstreamLostPackets > 0
                ? `${stats.upstreamLossPct.toFixed(1)}% (${stats.upstreamLostPackets})`
                : `${stats.upstreamLossPct.toFixed(1)}%`}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">WebRTC Loss</span>
          <span
            className={
              (stats?.packetLossPct ?? 0) >= 5
                ? 'font-medium text-red-400'
                : (stats?.packetLossPct ?? 0) >= 1
                  ? 'text-amber-300'
                  : undefined
            }
          >
            {stats?.packetLossPct == null ? '--' : `${stats.packetLossPct.toFixed(1)}%`}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">NACK/PLI</span>
          <span>
            {(stats?.nackCountDelta ?? '--')}/{(stats?.pliCountDelta ?? '--')}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">Freeze/Drop</span>
          <span>
            {(stats?.freezeCountDelta ?? '--')}/{(stats?.framesDroppedDelta ?? '--')}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">Path</span>
          <span>
            {[stats?.selectedCandidateType, stats?.selectedCandidateProtocol]
              .filter(Boolean)
              .join('/') || '--'}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-white/60">Codec</span>
          <span className="truncate max-w-[120px]" title={stats?.codec ?? undefined}>
            {stats?.codec?.replace(/^video\//i, '') ?? '--'}
          </span>
        </div>
        <div className="w-full overflow-hidden">
          <FrameCountChart
            data={stats?.frameCountHistory ?? []}
            width={isMobile ? undefined : 212}
            height={40}
          />
        </div>
      </div>
    </div>
  )
}

