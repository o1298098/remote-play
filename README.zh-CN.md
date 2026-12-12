# Remote Play
中文 | [EN](README.md)
## 项目简介
PSRP 是一个自托管解决方案，允许您直接在网页浏览器中串流和游玩 PlayStation 游戏。它将您的 PlayStation 主机桥接到任何支持现代浏览器的设备，提供低延迟串流和完整的手柄支持。

## 功能

| 功能 | 描述 |
|------|------|
| **手柄支持** | 支持物理手柄/摇杆、移动端触摸虚拟控制器，以及可自定义的键盘到控制器按键映射 |
| **主机注册** | 使用 PIN 码轻松注册 PlayStation 主机，支持自动设备发现 |
| **PSN 异地串流** | 通过 PSN 在互联网上串流 PS5（无需与主机同一局域网）；PSN 令牌按用户加密存入数据库 |
| **移动端适配** | 针对移动设备优化的体验，包含触摸虚拟控制器和响应式 UI 设计 |

## 界面预览

### 设备总览
![设备总览](./RemotePlay.Web/docs/images/devices-overview.png)

### 串流界面
![串流演示](./RemotePlay.Web/docs/images/streaming-demo.png)

### 视频演示
https://github.com/user-attachments/assets/0a8f075f-7577-4fbc-bdd2-e6741669eb2d


## 快速开始

推荐使用 Docker Compose 进行部署（见下方）。如需手动安装，您需要：
- Docker 和 Docker Compose
- PostgreSQL 数据库（或使用包含的 PostgreSQL 容器）
- 基本的 Docker 和网络知识

## Docker Compose 部署

推荐使用 Docker Compose 部署 PSRP。以下配置将设置所有必需的服务：

```yaml
version: "3.9"

services:
  postgres:
    image: postgres:16
    container_name: postgres
    restart: unless-stopped
    environment:
      - POSTGRES_DB=remoteplay
      - POSTGRES_USER=remoteplay
      - POSTGRES_PASSWORD=remoteplay
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U remoteplay -d remoteplay"]
      interval: 5s
      timeout: 5s
      retries: 5
    volumes:
      - postgres-data:/var/lib/postgresql/data

  frontend:
    image: ghcr.io/o1298098/remoteplay-web
    container_name: web
    restart: unless-stopped
    environment:
      - API_PROXY_URL=http://backend:8080
    ports:
      - "10110:80"
    networks:
      - default

  backend:
    image: ghcr.io/o1298098/remoteplay-server
    container_name: server
    restart: unless-stopped
    environment:
      - ASPNETCORE_ENVIRONMENT=Production
      - Database__HOST=postgres
      - Database__PORT=5432
      - Database__NAME=remoteplay
      - Database__USER=remoteplay
      - Database__PASSWORD=remoteplay
      # - JWT__Secret=change-me-to-a-strong-secret
      # - TZ=Asia/Shanghai
    ports:
      - "10111:8080"
      - "40200-40400:40200-40400/udp"
    depends_on:
      postgres:
        condition: service_healthy
      dbtool:
        condition: service_completed_successfully
    networks:
      lan:
        ipv4_address: 192.168.50.33
      default:

  dbtool:
    image: ghcr.io/o1298098/remoteplay-dbtool
    container_name: dbtool
    restart: "no"
    environment:
      - Database__HOST=postgres
      - Database__PORT=5432
      - Database__NAME=remoteplay
      - Database__USER=remoteplay
      - Database__PASSWORD=remoteplay
    healthcheck:
      test: ["CMD-SHELL", "exit 0"]
      interval: 1s
      retries: 1
    networks:
      - default
    depends_on:
      postgres:
        condition: service_healthy

networks:
  default:
    driver: bridge
  lan:
    driver: macvlan
    driver_opts:
      #请把eth0替换为实际与Playstaion同一网络的网口
      parent: eth0
    ipam:
      config:
        - subnet: 192.168.50.0/24
          gateway: 192.168.50.1
volumes:
   postgres-data:
```

### 部署步骤

1. **调整配置** 在 `docker-compose.yml` 文件中：
   - 修改 `lan` 网络设置以匹配您的网络接口（将 `eth0` 替换为实际网络接口）
   - 根据需要更新子网和网关
   - （可选）为生产环境设置 JWT 密钥
   - **容器部署特别说明**：服务启动后，请通过 Web 界面进入 **设置 → WebRTC 设置**，将 **公网 IP / Public IP** 配置为**浏览器可以访问到的 IP**，通常为宿主机的局域网 IP（家庭/局域网环境）或服务器的公网 IP（对外提供服务时）。
   - **注意**：WebRTC 和 TURN 服务器的其他参数也可以在部署后通过 Web 界面配置（设置 → WebRTC 设置 / TURN 服务器设置）

2. **启动服务**：
   ```bash
   docker compose up -d
   ```

3. **访问 Web 界面**：
   - 前端：`http://您的服务器IP:10110`
   - 后端 API：`http://您的服务器IP:10111`

4. **配置 WebRTC 和 TURN 服务器**（可选）：
   - 打开 Web 界面并导航到设置页面
   - 根据需要配置 WebRTC 设置（公网 IP、ICE 端口范围）
   - 配置 TURN 服务器以改善复杂网络环境下的连接质量

5. **注册 PlayStation 主机**（局域网）：
   - 打开 Web 界面
   - 点击「添加设备」→ **本地网络**
   - 发现主机并输入 PlayStation 屏幕上显示的 PIN 码
   - 后端需与主机处于同一局域网（compose 示例中的 macvlan）

6. **或通过 PSN 异地绑定 PS5**（互联网）：
   - 点击「添加设备」→ **PSN 异地**
   - 在打开的标签页登录 PSN，再将回调 URL 粘贴回 PSRP（或允许读取剪贴板）
   - 选择一台 PS5 并绑定——无需 PIN，也无需服务器与主机同网
   - 在设备列表中直接开始串流；待机唤醒大约需要一到两分钟

### PSN 异地串流

适合服务器和 PS5 **不在同一局域网** 的情况（例如服务器在云上，主机在家里）。目前仅支持 PS5。

**使用前请确认**
- 主机已登录对应的 PSN 账号，并开启了远程游玩
- 若主机常待机：在系统设置里保持联网，并允许从网络开机
- 在 **设置 → WebRTC 设置** 里填写可从外网访问的公网 IP，并按上方 compose 示例开放 UDP `40200-40400`（端口号内外保持一致）
- 登录过期后重新登录一次 PSN 即可；同一时间只能进行一路 PSN 串流

### 重要提示

- 确保 `lan` 网络接口与您的物理网络适配器匹配（局域网发现 / PIN 注册需要）
- 局域网串流时，后端需要与 PlayStation 主机在同一网络中
- 容器环境下部署时，**必须正确设置 `PublicIp` 为浏览器可访问的地址**（本地使用可为宿主机局域网 IP，对外提供服务时为服务器公网 IP）。**PSN 异地串流请使用公网 IPv4**。
- WebRTC 和 TURN 服务器设置可通过 Web 界面配置（设置页面）
- 如需远程浏览器访问，请通过 Web 界面配置端口转发和 TURN 服务器
- 在生产环境部署前，请更改默认 JWT 密钥（未单独配置 `Security:TokenEncryptionKey` 时，也会作为 PSN 令牌加密的回退密钥）
- 使用 20Mbps 以上码率时，需要在 **Linux 宿主机** 上调大 UDP 缓冲区上限（容器内设置无效），否则高码率关键帧容易丢包：
  ```bash
  sudo sysctl -w net.core.rmem_max=8388608 net.core.wmem_max=8388608
  # 永久生效：写入 /etc/sysctl.d/99-psrp.conf
  ```
  后端日志若出现"UDP 接收缓冲区仅 … 字节"或"RTP 发送缓冲区仅 … 字节"的警告，说明该设置尚未生效

## 贡献指南
欢迎通过 Issue、Pull Request 或 Discussions 参与共建。提交前建议：
- 关联对应的问题描述或架构背景。
- 为新增或修改的功能补充文档与配置示例。
- 说明手动或自动化测试结果，确保行为可复现。

## 许可协议
本项目以 MIT License 授权发布，详情请参阅仓库根目录下的 `LICENSE` 文件。

---

> PlayStation 主机握手与认证流程在实现时参考了社区项目 [pyremoteplay](https://github.com/ktnrg45/pyremoteplay) 提供的协议分析。

> 文档最后更新：2026-12-12。如有疑问或改进建议，欢迎提交 Issue。

