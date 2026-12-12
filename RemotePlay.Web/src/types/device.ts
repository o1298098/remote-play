import type { DeviceStreamingSettings } from '@/service/playstation.service'

export interface Console {
  id: string
  userDeviceId: string
  name: string
  type: 'PS4' | 'PS5'
  status: 'available' | 'standby' | 'offline'
  statusText: string
  readyText: string
  ipAddress?: string
  macAddress?: string
  hostId?: string
  isRegistered: boolean
  /** LAN：局域网直连；PSN：经 PSN 异地连接（不需要主机 IP，也无法预先探测在线状态） */
  connectionMode?: 'LAN' | 'PSN'
  settings?: DeviceStreamingSettings
}

export type DeviceStatus = 'available' | 'standby' | 'offline'

