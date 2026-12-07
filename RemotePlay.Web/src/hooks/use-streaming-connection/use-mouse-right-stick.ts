import { useCallback, useRef } from 'react'

interface UseMouseRightStickOptions {
  videoRef: React.RefObject<HTMLVideoElement>
  onPointerLockChange: (isLocked: boolean) => void
  /** 参数为本次鼠标移动的像素位移 */
  onMouseMove: (deltaX: number, deltaY: number) => void
}

export const useMouseRightStick = ({ videoRef, onPointerLockChange, onMouseMove }: UseMouseRightStickOptions) => {
  const cleanupRef = useRef<(() => void) | null>(null)

  const tearDown = useCallback(() => {
    if (cleanupRef.current) {
      cleanupRef.current()
      cleanupRef.current = null
    }
  }, [])

  const setup = useCallback(() => {
    tearDown()

    const videoElement = videoRef.current
    if (!videoElement) {
      console.warn('⚠️ 未找到视频元素，无法启用鼠标控制')
      onPointerLockChange(false)
      return
    }

    // Canvas 低延迟呈现开启时 <video> 为 pointer-events: none，需绑定在外层容器上才能收到点击并锁定指针
    const lockTarget: HTMLElement = videoElement.parentElement ?? videoElement
    const supportsRawUpdate = typeof window !== 'undefined' && 'onpointerrawupdate' in window

    const handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return
      // 不拦截容器内按钮（如未连接时的"开始"按钮）的点击
      if ((event.target as HTMLElement | null)?.closest('button')) return

      event.preventDefault()
      lockTarget.focus?.()
      if (document.pointerLockElement !== lockTarget) {
        const request = lockTarget.requestPointerLock as unknown as
          | ((options?: { unadjustedMovement?: boolean }) => Promise<void> | void)
          | undefined
        try {
          const result = request?.call(lockTarget, { unadjustedMovement: true })
          if (result && typeof (result as Promise<void>).catch === 'function') {
            ;(result as Promise<void>).catch(() => {
              if (document.pointerLockElement !== lockTarget) {
                lockTarget.requestPointerLock?.()
              }
            })
          }
        } catch {
          lockTarget.requestPointerLock?.()
        }
      }
    }

    const handleContextMenu = (event: MouseEvent) => {
      if (document.pointerLockElement === lockTarget) {
        event.preventDefault()
      }
    }

    const handlePointerLockChange = () => {
      onPointerLockChange(document.pointerLockElement === lockTarget)
    }

    const handlePointerLockError = (event: Event) => {
      console.warn('⚠️ Pointer Lock 启用失败:', event)
      onPointerLockChange(false)
    }

    const handlePointerDelta = (event: MouseEvent | PointerEvent) => {
      if (document.pointerLockElement !== lockTarget) {
        return
      }
      if (event.movementX === 0 && event.movementY === 0) {
        return
      }
      onMouseMove(event.movementX, event.movementY)
    }

    const handleWindowBlur = () => {
      if (document.pointerLockElement === lockTarget) {
        document.exitPointerLock?.()
      } else {
        onPointerLockChange(false)
      }
    }

    lockTarget.addEventListener('mousedown', handleMouseDown)
    lockTarget.addEventListener('contextmenu', handleContextMenu)
    document.addEventListener('pointerlockchange', handlePointerLockChange)
    document.addEventListener('pointerlockerror', handlePointerLockError)
    // pointerrawupdate 在硬件回报到达时立即触发，比等帧同步的 mousemove 少 8~16ms 延迟
    const moveEventName = supportsRawUpdate ? 'pointerrawupdate' : 'mousemove'
    document.addEventListener(moveEventName, handlePointerDelta as EventListener)
    window.addEventListener('blur', handleWindowBlur)

    cleanupRef.current = () => {
      lockTarget.removeEventListener('mousedown', handleMouseDown)
      lockTarget.removeEventListener('contextmenu', handleContextMenu)
      document.removeEventListener('pointerlockchange', handlePointerLockChange)
      document.removeEventListener('pointerlockerror', handlePointerLockError)
      document.removeEventListener(moveEventName, handlePointerDelta as EventListener)
      window.removeEventListener('blur', handleWindowBlur)

      if (document.pointerLockElement === lockTarget) {
        document.exitPointerLock?.()
      }

      onPointerLockChange(false)
    }

    onPointerLockChange(false)
    console.log('✅ 鼠标控制已启用（右摇杆模拟）')
  }, [onPointerLockChange, onMouseMove, tearDown, videoRef])

  return {
    setup,
    tearDown,
  }
}
