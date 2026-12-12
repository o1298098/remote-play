import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { RotateCcw } from 'lucide-react'
import { PS5ControllerLayout } from '@/components/PS5ControllerLayout'
import {
  type ControllerButton,
  type ControllerMappings,
  type StickDirection,
  getDefaultControllerMappings,
  loadControllerMappings,
  saveControllerMappings,
} from '@/types/controller-mapping'

interface StreamingControllerMappingPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const formatKeyDisplay = (code: string, key?: string): string => {
  const keyMap: Record<string, string> = {
    Enter: 'Enter',
    Escape: 'Esc',
    Space: 'Space',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
  }
  return keyMap[code] || (key ? keyMap[key] : undefined) || code.replace(/^Key/, '') || key?.toUpperCase() || code
}

export function StreamingControllerMappingPanel({
  open,
  onOpenChange,
}: StreamingControllerMappingPanelProps) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const [mappings, setMappings] = useState<ControllerMappings>(() => loadControllerMappings())
  const [isListening, setIsListening] = useState<ControllerButton | null>(null)
  const [leftStickListening, setLeftStickListening] = useState<StickDirection | null>(null)

  useEffect(() => {
    if (!open) {
      setIsListening(null)
      setLeftStickListening(null)
      return
    }
    setMappings(loadControllerMappings())
  }, [open])

  useEffect(() => {
    if (!open) return
    const timeoutId = window.setTimeout(() => {
      saveControllerMappings(mappings)
    }, 300)
    return () => window.clearTimeout(timeoutId)
  }, [mappings, open])

  useEffect(() => {
    if (!open || (!isListening && !leftStickListening)) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isListening) {
        e.preventDefault()
        e.stopPropagation()

        setMappings((prev) => ({
          ...prev,
          buttons: {
            ...prev.buttons,
            [isListening]: {
              button: isListening,
              key: e.code,
              isMouse: false,
            },
          },
        }))
        setIsListening(null)

        toast({
          title: t('devices.controllerMapping.mappingSet'),
          description: t('devices.controllerMapping.mappingSetDescription', {
            button: t(`devices.controllerMapping.buttons.${isListening}`),
            key: formatKeyDisplay(e.code, e.key),
          }),
        })
        return
      }

      if (leftStickListening) {
        e.preventDefault()
        e.stopPropagation()

        setMappings((prev) => ({
          ...prev,
          leftStick: {
            ...prev.leftStick,
            [leftStickListening]: e.code,
          },
        }))
        setLeftStickListening(null)

        toast({
          title: t('devices.controllerMapping.leftStick.mappingSet'),
          description: t('devices.controllerMapping.leftStick.mappingSetDescription', {
            direction: t(`devices.controllerMapping.leftStick.directions.${leftStickListening}`),
            key: formatKeyDisplay(e.code, e.key),
          }),
        })
      }
    }

    const handleMouseDown = (e: MouseEvent) => {
      if (!isListening) return
      e.preventDefault()
      e.stopPropagation()

      setMappings((prev) => ({
        ...prev,
        buttons: {
          ...prev.buttons,
          [isListening]: {
            button: isListening,
            mouseButton: e.button,
            isMouse: true,
          },
        },
      }))
      setIsListening(null)

      toast({
        title: t('devices.controllerMapping.mappingSet'),
        description: t('devices.controllerMapping.mappingSetDescription', {
          button: t(`devices.controllerMapping.buttons.${isListening}`),
          key: t(`devices.controllerMapping.mouseButtons.${e.button}`),
        }),
      })
    }

    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('mousedown', handleMouseDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('mousedown', handleMouseDown, true)
    }
  }, [open, isListening, leftStickListening, t, toast])

  const handleStartMapping = (button: ControllerButton) => {
    setIsListening(button)
    setLeftStickListening(null)
    toast({
      title: t('devices.controllerMapping.listening'),
      description: t('devices.controllerMapping.listeningDescription', {
        button: t(`devices.controllerMapping.buttons.${button}`),
      }),
      duration: 3000,
    })
  }

  const handleStartLeftStickMapping = (direction: StickDirection) => {
    setIsListening(null)
    setLeftStickListening(direction)
    toast({
      title: t('devices.controllerMapping.leftStick.listening'),
      description: t('devices.controllerMapping.leftStick.listeningDescription', {
        direction: t(`devices.controllerMapping.leftStick.directions.${direction}`),
      }),
      duration: 3000,
    })
  }

  const handleClearLeftStickMapping = (direction: StickDirection) => {
    setLeftStickListening((current) => (current === direction ? null : current))
    setMappings((prev) => ({
      ...prev,
      leftStick: {
        ...prev.leftStick,
        [direction]: undefined,
      },
    }))
  }

  const handleReset = () => {
    const defaults = getDefaultControllerMappings()
    setMappings(defaults)
    saveControllerMappings(defaults)
    setIsListening(null)
    setLeftStickListening(null)
    toast({
      title: t('devices.controllerMapping.reset'),
      description: t('devices.controllerMapping.resetDescription'),
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName="bg-black/25 backdrop-blur-[1px]"
        className="max-w-3xl gap-2 border-white/20 bg-black/40 p-3 text-white shadow-2xl backdrop-blur-md dark:border-white/20 dark:bg-black/40 sm:rounded-2xl [&>button]:text-white [&>button]:hover:bg-white/10 [&>button]:dark:hover:bg-white/10"
      >
        <DialogHeader className="space-y-0.5 pr-8">
          <DialogTitle className="text-base">
            {t('streaming.controllerMapping.title')}
          </DialogTitle>
          <DialogDescription className="text-xs text-white/60">
            {t('streaming.controllerMapping.description')}
          </DialogDescription>
        </DialogHeader>

        <PS5ControllerLayout
          compact
          mappings={mappings.buttons}
          leftStickMapping={mappings.leftStick}
          onButtonClick={handleStartMapping}
          onLeftStickDirectionClick={handleStartLeftStickMapping}
          onLeftStickDirectionClear={handleClearLeftStickMapping}
          isListening={isListening}
          leftStickListening={leftStickListening}
          compactActions={
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={handleReset}
                className="h-8 border-white/20 bg-white/5 text-white hover:bg-white/10"
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                {t('devices.controllerMapping.reset')}
              </Button>
              <Button
                size="sm"
                onClick={() => onOpenChange(false)}
                className="h-8 bg-blue-600 text-white hover:bg-blue-700"
              >
                {t('streaming.controllerMapping.done')}
              </Button>
            </>
          }
        />
      </DialogContent>
    </Dialog>
  )
}
