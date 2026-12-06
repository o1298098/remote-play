import { forwardRef, useRef, useEffect, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useDevice } from '@/hooks/use-device'

interface StreamingVideoPlayerProps {
  isConnected: boolean
  isConnecting: boolean
  onConnect: () => void
  /** 自管低延迟呈现用 canvas */
  canvasRef?: RefObject<HTMLCanvasElement>
}

export const StreamingVideoPlayer = forwardRef<HTMLVideoElement, StreamingVideoPlayerProps>(
  ({ isConnected, isConnecting, onConnect, canvasRef }, ref) => {
    const { t } = useTranslation()
    const { isMobile } = useDevice()
    const containerRef = useRef<HTMLDivElement>(null)
    const videoElementRef = useRef<HTMLVideoElement | null>(null)

    // 合并 video ref
    useEffect(() => {
      const node = videoElementRef.current
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref) {
        ref.current = node
      }
    }, [ref])

    // 在移动端完全禁止全屏功能
    useEffect(() => {
      if (!isMobile) return

      const videoElement = videoElementRef.current
      if (!videoElement) return

      const exitFullscreen = () => {
        const fullscreenElement =
          document.fullscreenElement ||
          (document as any).webkitFullscreenElement ||
          (document as any).mozFullScreenElement ||
          (document as any).msFullscreenElement

        if (fullscreenElement === videoElement || fullscreenElement === containerRef.current) {
          if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {})
          } else if ((document as any).webkitFullscreenElement) {
            ;(document as any).webkitExitFullscreen?.()
          } else if ((document as any).mozFullScreenElement) {
            ;(document as any).mozCancelFullScreen?.()
          } else if ((document as any).msFullscreenElement) {
            ;(document as any).msExitFullscreen?.()
          }
        }
      }

      const checkAndExitFullscreen = () => {
        const fullscreenElement =
          document.fullscreenElement ||
          (document as any).webkitFullscreenElement ||
          (document as any).mozFullScreenElement ||
          (document as any).msFullscreenElement

        if (fullscreenElement === videoElement || fullscreenElement === containerRef.current) {
          exitFullscreen()
        }
      }

      const fullscreenChangeHandler = () => {
        checkAndExitFullscreen()
      }

      const events = [
        'fullscreenchange',
        'webkitfullscreenchange',
        'mozfullscreenchange',
        'MSFullscreenChange',
      ]

      events.forEach((event) => {
        document.addEventListener(event, fullscreenChangeHandler)
      })

      const preventFullscreen = (e: Event) => {
        e.preventDefault()
        e.stopPropagation()
        exitFullscreen()
        return false
      }

      const preventDoubleClick = (e: MouseEvent) => {
        if (e.detail === 2) {
          e.preventDefault()
          e.stopPropagation()
        }
      }

      videoElement.addEventListener('dblclick', preventDoubleClick)
      videoElement.addEventListener('webkitbeginfullscreen', preventFullscreen as EventListener)
      videoElement.addEventListener('webkitendfullscreen', preventFullscreen as EventListener)

      const originalRequestFullscreen = videoElement.requestFullscreen
      const originalWebkitRequestFullscreen = (videoElement as any).webkitRequestFullscreen
      const originalMozRequestFullScreen = (videoElement as any).mozRequestFullScreen
      const originalMsRequestFullscreen = (videoElement as any).msRequestFullscreen

      videoElement.requestFullscreen = function () {
        return Promise.reject(new Error('Fullscreen is disabled on mobile'))
      }
      ;(videoElement as any).webkitRequestFullscreen = function () {
        return Promise.reject(new Error('Fullscreen is disabled on mobile'))
      }
      ;(videoElement as any).mozRequestFullScreen = function () {
        return Promise.reject(new Error('Fullscreen is disabled on mobile'))
      }
      ;(videoElement as any).msRequestFullscreen = function () {
        return Promise.reject(new Error('Fullscreen is disabled on mobile'))
      }

      const checkInterval = setInterval(() => {
        checkAndExitFullscreen()
      }, 500)

      return () => {
        events.forEach((event) => {
          document.removeEventListener(event, fullscreenChangeHandler)
        })
        videoElement.removeEventListener('dblclick', preventDoubleClick)
        videoElement.removeEventListener('webkitbeginfullscreen', preventFullscreen as EventListener)
        videoElement.removeEventListener('webkitendfullscreen', preventFullscreen as EventListener)
        clearInterval(checkInterval)

        videoElement.requestFullscreen = originalRequestFullscreen
        ;(videoElement as any).webkitRequestFullscreen = originalWebkitRequestFullscreen
        ;(videoElement as any).mozRequestFullScreen = originalMozRequestFullScreen
        ;(videoElement as any).msRequestFullscreen = originalMsRequestFullscreen
      }
    }, [isMobile])

    return (
      <div
        ref={containerRef}
        className="w-full h-full bg-black flex items-center justify-center fullscreen-container relative"
        style={{
          width: '100%',
          height: '100%',
          ...(isMobile && {
            position: 'relative',
            overflow: 'hidden',
          }),
        }}
        onDoubleClick={(e) => {
          if (isMobile) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
      >
        {/* 自管呈现 canvas：只画最新帧；video 隐藏供 WebRTC 解码 / Safari 回退 */}
        <canvas
          ref={canvasRef}
          className="w-full h-full object-contain bg-black no-select"
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            backgroundColor: '#000000',
            touchAction: 'none',
            WebkitTouchCallout: 'none',
          }}
        />
        <video
          ref={videoElementRef}
          autoPlay
          playsInline
          muted={false}
          preload="auto"
          controls={false}
          disablePictureInPicture
          className="absolute inset-0 w-full h-full object-contain bg-black no-select"
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            backgroundColor: '#000000',
            background: '#000000',
            touchAction: 'none',
            WebkitTouchCallout: 'none',
            opacity: 0,
            pointerEvents: 'none',
            ...(isMobile && {
              WebkitPlaysinline: 'true',
            }),
          } as React.CSSProperties}
          tabIndex={-1}
          onTouchStart={(e) => {
            if (isMobile && e.touches.length > 1) {
              e.preventDefault()
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault()
          }}
          onDoubleClick={(e) => {
            if (isMobile) {
              e.preventDefault()
              e.stopPropagation()
            }
          }}
          onClick={(e) => {
            if (isMobile) {
              e.stopPropagation()
            }
          }}
        />
        {!isConnected && (
          <div className="absolute inset-0 flex items-center justify-center bg-black z-10 pointer-events-none">
            <div className="text-center px-4">
              <p className="text-gray-400 mb-4 text-sm sm:text-base">
                {isConnecting ? t('streaming.videoPlayer.connecting') : t('streaming.videoPlayer.waiting')}
              </p>
              {!isConnecting && (
                <div className="pointer-events-auto">
                  <Button
                    onClick={onConnect}
                    className="bg-blue-600 hover:bg-blue-700 min-h-[44px] px-6"
                  >
                    {t('streaming.videoPlayer.start')}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    )
  }
)

StreamingVideoPlayer.displayName = 'StreamingVideoPlayer'
