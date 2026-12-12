import { apiRequest, type ApiResponse } from './api-client'

/** 后端返回的“需要重新登录 PSN”错误码（与 ErrorCode.PsnLoginRequired 对应） */
export const PSN_LOGIN_REQUIRED_CODE = 5101

/** PSN 账号下可用于异地串流的主机 */
export interface PsnRemoteDevice {
  /** PSN 设备唯一 ID（64 位十六进制），不同于局域网发现得到的 host-id */
  duid: string
  name: string
  platform: string
  /** 主机是否已开启 Remote Play */
  remotePlayEnabled: boolean
}

export interface PsnProbeStep {
  name: string
  success: boolean
  /** 从探测开始到该步结束的耗时（毫秒） */
  elapsedMs: number
  detail?: string | null
}

export interface PsnProbeResult {
  success: boolean
  duid: string
  steps: PsnProbeStep[]
}

/**
 * PSN 异地串流（Remote Connect）服务
 */
export const psnRemoteService = {
  /**
   * 列出 PSN 账号下的 PS5 主机
   * @param username PSN 在线 ID（登录 PSN 后返回的 name）
   */
  listDevices: async (
    username: string,
    platform: string = 'PS5'
  ): Promise<ApiResponse<PsnRemoteDevice[]>> => {
    const params = new URLSearchParams({ username, platform })
    return apiRequest<PsnRemoteDevice[]>(`/psn-remote/devices?${params.toString()}`, {
      method: 'GET',
    })
  },

  /**
   * 信令探测：建立 PSN 会话、让主机加入并完成 OFFER/RESULT 交换。
   * 主机处于待机时会被唤醒；整个过程最长约 2 分钟。
   */
  probe: async (
    username: string,
    duid: string,
    platform: string = 'PS5'
  ): Promise<ApiResponse<PsnProbeResult>> => {
    return apiRequest<PsnProbeResult>('/psn-remote/probe', {
      method: 'POST',
      body: JSON.stringify({ username, duid, platform }),
    })
  },

  /**
   * 把主机绑定为当前用户的设备（连接方式：PSN 异地）。
   * 不需要 PIN，连接时会用 PSN 账号自动向主机注册。
   */
  bind: async (
    username: string,
    duid: string,
    name?: string,
    platform: string = 'PS5'
  ): Promise<ApiResponse<{ deviceId: string; hostName: string; connectionMode: string }>> => {
    return apiRequest<{ deviceId: string; hostName: string; connectionMode: string }>('/psn-remote/bind', {
      method: 'POST',
      body: JSON.stringify({ username, duid, name, platform }),
    })
  },
}
