import { useEffect, useMemo, useRef, useState } from 'react'

export interface DiagnosticsChartPoint {
  t: number
  values: Record<string, number | null>
}

export interface DiagnosticsChartSeries {
  key: string
  label: string
  color: string
}

interface DiagnosticsLineChartProps {
  series: DiagnosticsChartSeries[]
  points: DiagnosticsChartPoint[]
  emptyLabel: string
  height?: number
  valueFormatter?: (value: number) => string
  timeFormatter?: (timestamp: number) => string
}

const PAD = { top: 16, right: 12, bottom: 28, left: 48 }

function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0]
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1
    min -= pad
    max += pad
  }
  const span = max - min
  const step = span / Math.max(count - 1, 1)
  const magnitude = 10 ** Math.floor(Math.log10(Math.abs(step) || 1))
  const residual = step / magnitude
  const niceResidual =
    residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10
  const niceStep = niceResidual * magnitude
  const niceMin = Math.floor(min / niceStep) * niceStep
  const niceMax = Math.ceil(max / niceStep) * niceStep
  const ticks: number[] = []
  for (let v = niceMin; v <= niceMax + niceStep * 0.5; v += niceStep) {
    ticks.push(Number(v.toPrecision(12)))
  }
  return ticks.length > 0 ? ticks : [min, max]
}

function defaultValueFormatter(value: number): string {
  if (Math.abs(value) >= 100) return value.toFixed(0)
  if (Math.abs(value) >= 10) return value.toFixed(1)
  return value.toFixed(2)
}

function defaultTimeFormatter(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function DiagnosticsLineChart({
  series,
  points,
  emptyLabel,
  height = 220,
  valueFormatter = defaultValueFormatter,
  timeFormatter = defaultTimeFormatter,
}: DiagnosticsLineChartProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [width, setWidth] = useState(640)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const next = el.clientWidth || 640
      setWidth((prev) => (prev === next ? prev : next))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const layout = useMemo(() => {
    const chartW = Math.max(width - PAD.left - PAD.right, 1)
    const chartH = Math.max(height - PAD.top - PAD.bottom, 1)
    const times = points.map((p) => p.t)
    const tMin = times.length ? Math.min(...times) : 0
    const tMax = times.length ? Math.max(...times) : 1
    const tSpan = Math.max(tMax - tMin, 1)

    const numericValues: number[] = []
    for (const point of points) {
      for (const s of series) {
        const v = point.values[s.key]
        if (typeof v === 'number' && Number.isFinite(v)) numericValues.push(v)
      }
    }
    const yMin = numericValues.length ? Math.min(...numericValues) : 0
    const yMax = numericValues.length ? Math.max(...numericValues) : 1
    const yTicks = niceTicks(yMin, yMax, 4)
    const yLo = yTicks[0]
    const yHi = yTicks[yTicks.length - 1]
    const ySpan = Math.max(yHi - yLo, 1e-9)

    const xOf = (t: number) => PAD.left + ((t - tMin) / tSpan) * chartW
    const yOf = (v: number) => PAD.top + chartH - ((v - yLo) / ySpan) * chartH

    const paths = series.map((s) => {
      const segments: string[] = []
      let drawing = false
      for (const point of points) {
        const v = point.values[s.key]
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          drawing = false
          continue
        }
        const x = xOf(point.t)
        const y = yOf(v)
        if (!drawing) {
          segments.push(`M ${x} ${y}`)
          drawing = true
        } else {
          segments.push(`L ${x} ${y}`)
        }
      }
      return { key: s.key, color: s.color, d: segments.join(' ') }
    })

    return { chartW, chartH, tMin, tMax, yTicks, yLo, yHi, xOf, yOf, paths }
  }, [width, height, points, series])

  const onPointer = (clientX: number) => {
    const el = containerRef.current
    if (!el || points.length === 0) return
    const rect = el.getBoundingClientRect()
    const x = clientX - rect.left
    const ratio = (x - PAD.left) / Math.max(layout.chartW, 1)
    const targetT = layout.tMin + Math.min(1, Math.max(0, ratio)) * (layout.tMax - layout.tMin)
    let best = 0
    let bestDist = Infinity
    for (let i = 0; i < points.length; i++) {
      const dist = Math.abs(points[i].t - targetT)
      if (dist < bestDist) {
        bestDist = dist
        best = i
      }
    }
    setHoverIndex(best)
  }

  if (points.length === 0) {
    return (
      <div
        className="flex items-center justify-center rounded-md border border-dashed border-gray-200 dark:border-gray-700 text-sm text-gray-400 dark:text-gray-500"
        style={{ height }}
      >
        {emptyLabel}
      </div>
    )
  }

  const hoverPoint = hoverIndex != null ? points[hoverIndex] : null
  const hoverX = hoverPoint ? layout.xOf(hoverPoint.t) : null

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-600 dark:text-gray-300">
        {series.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
            {s.label}
          </span>
        ))}
      </div>

      <div
        ref={containerRef}
        className="relative w-full"
        style={{ height }}
        onMouseLeave={() => setHoverIndex(null)}
        onMouseMove={(e) => onPointer(e.clientX)}
        onTouchStart={(e) => {
          if (e.touches[0]) onPointer(e.touches[0].clientX)
        }}
        onTouchMove={(e) => {
          if (e.touches[0]) onPointer(e.touches[0].clientX)
        }}
      >
      <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} className="block overflow-visible">
        {layout.yTicks.map((tick) => {
          const y = layout.yOf(tick)
          return (
            <g key={tick}>
              <line
                x1={PAD.left}
                x2={width - PAD.right}
                y1={y}
                y2={y}
                stroke="currentColor"
                className="text-gray-200 dark:text-gray-700"
                strokeWidth={1}
              />
              <text
                x={PAD.left - 8}
                y={y + 3}
                textAnchor="end"
                className="fill-gray-400 dark:fill-gray-500"
                fontSize={10}
              >
                {valueFormatter(tick)}
              </text>
            </g>
          )
        })}

        <text
          x={PAD.left}
          y={height - 8}
          className="fill-gray-400 dark:fill-gray-500"
          fontSize={10}
        >
          {timeFormatter(layout.tMin)}
        </text>
        <text
          x={width - PAD.right}
          y={height - 8}
          textAnchor="end"
          className="fill-gray-400 dark:fill-gray-500"
          fontSize={10}
        >
          {timeFormatter(layout.tMax)}
        </text>

        {layout.paths.map((path) =>
          path.d ? (
            <path
              key={path.key}
              d={path.d}
              fill="none"
              stroke={path.color}
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ) : null
        )}

        {hoverX != null && (
          <line
            x1={hoverX}
            x2={hoverX}
            y1={PAD.top}
            y2={height - PAD.bottom}
            stroke="currentColor"
            className="text-gray-400 dark:text-gray-500"
            strokeDasharray="3 3"
            strokeWidth={1}
          />
        )}

        {hoverPoint &&
          series.map((s) => {
            const v = hoverPoint.values[s.key]
            if (typeof v !== 'number' || !Number.isFinite(v)) return null
            return (
              <circle
                key={s.key}
                cx={layout.xOf(hoverPoint.t)}
                cy={layout.yOf(v)}
                r={3.5}
                fill={s.color}
                stroke="white"
                strokeWidth={1.5}
              />
            )
          })}
      </svg>

      {hoverPoint && hoverX != null && (
        <div
          className="pointer-events-none absolute z-20 rounded-md border border-gray-200 dark:border-gray-700 bg-white/95 dark:bg-gray-900/95 px-2.5 py-1.5 text-xs shadow-sm"
          style={{
            top: PAD.top + 4,
            left: Math.min(Math.max(hoverX + 8, 8), width - 160),
          }}
        >
          <div className="mb-1 font-medium text-gray-700 dark:text-gray-200">
            {timeFormatter(hoverPoint.t)}
          </div>
          <div className="space-y-0.5">
            {series.map((s) => {
              const v = hoverPoint.values[s.key]
              return (
                <div key={s.key} className="flex items-center gap-2 text-gray-600 dark:text-gray-300">
                  <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
                  <span>{s.label}</span>
                  <span className="ml-auto tabular-nums">
                    {typeof v === 'number' && Number.isFinite(v) ? valueFormatter(v) : '—'}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
      </div>
    </div>
  )
}
