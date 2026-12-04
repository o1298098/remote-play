# WebRTC 实时流媒体推送指南

## 概述

本项目通过双跳桥接将 PlayStation Remote Play 推送到浏览器：

`PS (Takion/UDP + FEC) → RemotePlay 服务端解密/组帧 → WebRTC (SRTP) → 浏览器`

音频源已是 Opus，通常直接转发；视频支持 H.264 / H.265（由客户端能力与主机设置协商）。

## 当前能力（2026-03 优化后）

| 能力 | 状态 |
|------|------|
| 媒体路径 | MediaStreamTrack → HTMLVideoElement（无 MSE） |
| RTCP | PLI / FIR / generic NACK + RTX 缓存（约 150ms） |
| BWE | TWCC + `TWCCBitrateController` → CongestionReport |
| 队列 | 组帧后 1–3 帧 deadline 队列 + packet pacing |
| ICE | Trickle ICE（Offer 立即返回）；`restartIce()` + pending pull |
| Jitter | 默认 LAN adaptive 40–80ms；playout-delay 扩展 |
| 诊断 | ClientVideoStats 驱动质量控制器，不再仅打日志 |

## 关键组件

1. **WebRTCReceiver**（`Services/Streaming/Receiver/WebRTCReceiver*.cs`）  
   发送管道、RTCP/NACK/TWCC、静音时钟、ICE 宽限期。
2. **VideoRtpPacketizer / RtpPacketCache**（`Receiver/Rtp/`）  
   Annex-B 分包与 RTX 重传缓存。
3. **StreamQualityController**（`Services/Streaming/Quality/`）  
   聚合 TWCC / RR / 浏览器 stats，输出下游丢包率。
4. **WebRTCSignalingService**（`Services/WebRTC/`）  
   Offer/Answer、trickle ICE、SDP（NACK/TWCC/RTX）。
5. **前端**（`RemotePlay.Web/src/hooks/use-streaming-connection.ts`）  
   协商、JB 策略、统计 overlay、HEVC 能力探测。

## 使用流程

### 1. 启动 Remote Play 会话

```bash
POST /api/PlayStation/start-session
```

### 2. 浏览器创建 WebRTC

主路径由 `RemotePlay.Web` 串流页完成：`/webrtc/offer` → Answer → trickle ICE → `/webrtc/connect/{webrtcSessionId}/{remotePlaySessionId}`。

遗留页面 `wwwroot/webrtc-player.html` 仍可用于手工调试，但不含完整优化。

## API 要点

- `POST /api/webrtc/offer`  
  Body 可含 `preferredVideoCodec`（`h264`/`h265`）、`preferLanCandidates`。
- `GET /api/webrtc/ice/{sessionId}`  
  拉取 pending trickle candidates（Offer 不再阻塞 gathering）。
- SignalR `ReportClientStats`  
  写入诊断并更新 `StreamQualityController`。
- SignalR `HandleIceRestart` / `GetIceRestartOffer`  
  单一 pending-offer 拉取路径（配合 `restartIce()`）。

## 调参建议（LAN）

- Jitter：adaptive 40–80ms  
- RTX 窗口：100–150ms  
- 视频发送队列：≤3 帧  
- 人为 5–15% 丢包时应优先看到 NACK 重传，PLI 次数下降  

## 多观看者说明

当前 `RPStreamV2` 仅持有一个 `_receiver`；`AddReceiver` 是切换而非 fan-out。文档旧版“多用户同时观看”描述已过时。

## 故障排查

1. **无画面**：检查是否绑定 Remote Play session；查看是否卡在 wait-IDR。  
2. **HEVC 卡死**：客户端会探测能力并优先回退 H.264；仍楔死会无缝重建 PC。  
3. **公网差**：确认 TURN trickle candidates；启用 Force TURN 仅用于排障。  
4. **码率不降**：确认 PacketStats 已接通、浏览器 stats 在上报、TWCC 扩展已协商。
