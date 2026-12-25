using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.AspNetCore.SignalR;
using RemotePlay.Contracts.Services;
using RemotePlay.Models.Context;
using RemotePlay.Models.DB.PlayStation;
using RemotePlay.Models.PlayStation;
using RemotePlay.Hubs;
using System.Diagnostics;

namespace RemotePlay.Services.Device
{
    /// <summary>
    /// 设备状态更新服务
    /// 定期扫描数据库中的设备并更新其状态信息
    /// </summary>
    public class DeviceStatusUpdateService : BackgroundService
    {
        private readonly ILogger<DeviceStatusUpdateService> _logger;
        private readonly IServiceProvider _serviceProvider;
        private readonly DeviceStatusRefreshSignal _refreshSignal;
        private readonly TimeSpan _updateInterval;
        private readonly TimeSpan _activeUpdateInterval;
        private readonly TimeSpan _minRefreshGap;
        private readonly int _discoveryTimeoutMs;
        private readonly int _batchSize;
        private readonly int _maxMissedScans;
        private readonly int _retryAttempts;
        private readonly int _retryDelayMs;
        
        // 记录设备连续未发现的次数：Dictionary<DeviceId, MissedCount>
        private readonly Dictionary<string, int> _missedScans = new();
        private readonly object _missedScansLock = new();

        public DeviceStatusUpdateService(
            ILogger<DeviceStatusUpdateService> logger,
            IServiceProvider serviceProvider,
            DeviceStatusRefreshSignal refreshSignal,
            IOptions<DeviceStatusUpdateConfig> config)
        {
            _logger = logger;
            _serviceProvider = serviceProvider;
            _refreshSignal = refreshSignal;
            _updateInterval = TimeSpan.FromSeconds(config.Value.UpdateIntervalSeconds);
            _activeUpdateInterval = TimeSpan.FromSeconds(Math.Max(1, config.Value.ActiveUpdateIntervalSeconds));
            _minRefreshGap = TimeSpan.FromMilliseconds(Math.Max(0, config.Value.MinRefreshGapMs));
            _discoveryTimeoutMs = config.Value.DiscoveryTimeoutMs;
            _batchSize = config.Value.BatchSize;
            _maxMissedScans = config.Value.MaxMissedScansBeforeOffline;
            _retryAttempts = config.Value.RetryAttempts;
            _retryDelayMs = config.Value.RetryDelayMs;
        }

        protected override async Task ExecuteAsync(CancellationToken stoppingToken)
        {
            _logger.LogInformation(
                "Device status update service started, interval: {Interval}s (active: {ActiveInterval}s)",
                _updateInterval.TotalSeconds, _activeUpdateInterval.TotalSeconds);

            try
            {
                // 等待应用完全启动后再开始第一次更新（有客户端连接时提前开始）
                await _refreshSignal.WaitAsync(TimeSpan.FromSeconds(10), stoppingToken);
            }
            catch (OperationCanceledException)
            {
                return;
            }

            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    await UpdateDeviceStatusesAsync(stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Failed to update device status");
                }

                // 有客户端在看设备状态时用较短间隔；收到刷新请求时立即扫描
                try
                {
                    var interval = _refreshSignal.HasWatchers ? _activeUpdateInterval : _updateInterval;
                    var waitStopwatch = Stopwatch.StartNew();
                    var requested = await _refreshSignal.WaitAsync(interval, stoppingToken);
                    var remainingGap = _minRefreshGap - waitStopwatch.Elapsed;
                    if (requested && remainingGap > TimeSpan.Zero)
                    {
                        // 两次扫描之间保持最小间隔，避免频繁刷新请求导致连续扫描
                        await Task.Delay(remainingGap, stoppingToken);
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
            }

            _logger.LogInformation("Device status update service stopped");
        }

        /// <summary>
        /// 更新所有设备的状态
        /// </summary>
        private async Task UpdateDeviceStatusesAsync(CancellationToken cancellationToken)
        {
            var stopwatch = Stopwatch.StartNew();
            var updatedCount = 0;
            // 按状态统计
            var statusCounts = new Dictionary<string, int>
            {
                { "OK", 0 },
                { "STANDBY", 0 },
                { "OFFLINE", 0 },
                { "ERROR", 0 }
            };

            try
            {
                using var scope = _serviceProvider.CreateScope();
                var context = scope.ServiceProvider.GetRequiredService<RPContext>();
                var discoveryService = scope.ServiceProvider.GetRequiredService<IDeviceDiscoveryService>();

                // 获取所有已注册且有HostId的设备
                var devices = await context.PSDevices
                    // PSN remote devices are not on the local network, so their status can't be updated through LAN discovery
                    .Where(d => !string.IsNullOrEmpty(d.HostId) && d.IsRegistered == true
                                && d.ConnectionMode != Models.DB.PlayStation.DeviceConnectionModes.Psn)
                    .ToListAsync(cancellationToken);

                if (devices.Count == 0)
                {
                    return;
                }

                _logger.LogDebug("Updating status of {Count} devices", devices.Count);

                var previousStates = devices.ToDictionary(d => d.Id, DeviceSnapshot.From);

                // 发现网络中的所有在线设备（已登记的设备全部响应后提前结束）
                var discoveredDevices = await discoveryService.DiscoverDevicesAsync(
                    devices.Select(d => d.HostId!).ToList(),
                    _discoveryTimeoutMs,
                    cancellationToken);

                // 创建 hostid 到 ConsoleInfo 的映射字典
                var discoveredDevicesMap = discoveredDevices
                    .Where(d => !string.IsNullOrEmpty(d.Uuid))
                    .GroupBy(d => d.Uuid, StringComparer.OrdinalIgnoreCase)
                    .ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);

                // 广播未发现的设备按已知IP并行单独探测
                var probeTargets = devices
                    .Where(d => !discoveredDevicesMap.ContainsKey(d.HostId!) && !string.IsNullOrEmpty(d.IpAddress))
                    .ToList();
                if (probeTargets.Count > 0 && _retryAttempts > 0)
                {
                    var probeResults = await Task.WhenAll(
                        probeTargets.Select(d => ProbeDeviceAsync(d, discoveryService, cancellationToken)));
                    foreach (var consoleInfo in probeResults.Where(r => r != null))
                    {
                        discoveredDevicesMap[consoleInfo!.Uuid] = consoleInfo;
                    }
                }

                // 通过 hostid 匹配并更新设备
                foreach (var device in devices)
                {
                    try
                    {
                        var result = UpdateDeviceStatusByHostId(device, discoveredDevicesMap);

                        updatedCount++;
                        
                        // 按设备状态统计
                        var status = device.Status ?? "OFFLINE";
                        var normalizedStatus = NormalizeStatusForCount(status);
                        if (statusCounts.ContainsKey(normalizedStatus))
                        {
                            statusCounts[normalizedStatus]++;
                        }
                        else
                        {
                            // 如果状态不在预定义列表中，添加到字典中
                            if (!statusCounts.ContainsKey(status))
                            {
                                statusCounts[status] = 0;
                            }
                            statusCounts[status]++;
                        }
                    }
                    catch (Exception ex)
                    {
                        _logger.LogWarning(ex, "Failed to update status of device {DeviceId} (HostId: {HostId})", device.Id, device.HostId);
                        device.Status = "ERROR";
                        statusCounts["ERROR"]++;
                        updatedCount++;
                    }
                }

                // 批量保存更改
                try
                {
                    await context.SaveChangesAsync(cancellationToken);

                    // 只推送本轮状态有变化的设备（客户端连接时已收到完整列表）
                    var deviceIds = devices
                        .Where(d => previousStates[d.Id] != DeviceSnapshot.From(d))
                        .Select(d => d.Id)
                        .ToList();

                    if (deviceIds.Count > 0)
                    {
                        await PushStatusChangesAsync(scope.ServiceProvider, context, deviceIds, cancellationToken);
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Failed to save device status updates");
                }

                stopwatch.Stop();
                
                // 构建状态统计日志
                var statusSummary = string.Join(", ", statusCounts
                    .Where(kvp => kvp.Value > 0)
                    .Select(kvp => $"{kvp.Key}: {kvp.Value}"));
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Device status update cycle failed");
            }
        }

        /// <summary>
        /// 通过SignalR推送设备状态更新通知
        /// 只推送通过UserDevice关联的已注册设备
        /// </summary>
        private async Task PushStatusChangesAsync(
            IServiceProvider services,
            RPContext context,
            List<string> deviceIds,
            CancellationToken cancellationToken)
        {
            try
            {
                var hubContext = services.GetRequiredService<IHubContext<DeviceStatusHub>>();

                // 通过UserDevice查询所有已更新的已注册设备（只查询用户绑定的设备）
                var updatedUserDevices = await context.UserDevices
                    .Where(ud => deviceIds.Contains(ud.DeviceId)
                        && ud.IsActive
                        && ud.Device != null
                        && ud.Device.IsRegistered == true
                        && !string.IsNullOrEmpty(ud.Device.HostId))
                    .Include(ud => ud.Device)
                    .Select(ud => new
                    {
                        UserId = ud.UserId,
                        UserDeviceId = ud.Id,
                        DeviceId = ud.Device!.Id,
                        HostId = ud.Device.HostId,
                        HostName = ud.DeviceName ?? ud.Device.HostName,
                        HostType = ud.DeviceType ?? ud.Device.HostType,
                        IpAddress = ud.Device.IpAddress,
                        SystemVersion = ud.Device.SystemVersion,
                        IsRegistered = ud.Device.IsRegistered ?? false,
                        Status = ud.Device.Status ?? "OFFLINE",
                        LastUsedAt = ud.LastUsedAt,
                        CreatedAt = ud.CreatedAt
                    })
                    .ToListAsync(cancellationToken);

                var userGroups = updatedUserDevices
                    .Where(ud => !string.IsNullOrEmpty(ud.UserId))
                    .GroupBy(ud => ud.UserId!);

                foreach (var userGroup in userGroups)
                {
                    var payload = userGroup.Select(ud => new
                    {
                        ud.UserDeviceId,
                        ud.DeviceId,
                        ud.HostId,
                        ud.HostName,
                        ud.HostType,
                        ud.IpAddress,
                        ud.SystemVersion,
                        ud.IsRegistered,
                        ud.Status,
                        ud.LastUsedAt,
                        ud.CreatedAt
                    }).ToList();

                    var groupName = DeviceStatusHub.GetUserGroupName(userGroup.Key);
                    await hubContext.Clients.Group(groupName)
                        .SendAsync("DeviceStatusUpdated", payload, cancellationToken);
                }
            }
            catch (Exception hubEx)
            {
                _logger.LogWarning(hubEx, "Failed to push device status notification (non-fatal)");
            }
        }

        /// <summary>
        /// 对广播未发现的设备按已知IP单独探测，只返回 HostId 匹配的结果
        /// </summary>
        private async Task<ConsoleInfo?> ProbeDeviceAsync(
            Models.DB.PlayStation.Device device,
            IDeviceDiscoveryService discoveryService,
            CancellationToken cancellationToken)
        {
            _logger.LogDebug(
                "Device {DeviceId} (HostId: {HostId}, IP: {IpAddress}) not found by broadcast, probing directly",
                device.Id, device.HostId, device.IpAddress);

            for (int attempt = 1; attempt <= _retryAttempts; attempt++)
            {
                try
                {
                    if (attempt > 1 && _retryDelayMs > 0)
                    {
                        await Task.Delay(_retryDelayMs, cancellationToken);
                    }

                    var consoleInfo = await discoveryService.DiscoverDeviceAsync(
                        device.IpAddress!,
                        _discoveryTimeoutMs,
                        cancellationToken);

                    if (consoleInfo != null && string.Equals(consoleInfo.Uuid, device.HostId, StringComparison.OrdinalIgnoreCase))
                    {
                        _logger.LogDebug(
                            "Device {DeviceId} (HostId: {HostId}) found on direct probe attempt {Attempt}",
                            device.Id, device.HostId, attempt);
                        return consoleInfo;
                    }
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception retryEx)
                {
                    _logger.LogDebug(retryEx,
                        "Device {DeviceId} (HostId: {HostId}) direct probe attempt {Attempt} failed",
                        device.Id, device.HostId, attempt);
                }
            }

            return null;
        }

        /// <summary>
        /// 通过 hostid 匹配并更新单个设备的状态
        /// </summary>
        private UpdateResult UpdateDeviceStatusByHostId(
            Models.DB.PlayStation.Device device,
            Dictionary<string, ConsoleInfo> discoveredDevicesMap)
        {
            try
            {
                if (string.IsNullOrEmpty(device.HostId))
                {
                    _logger.LogWarning("Device {DeviceId} has no HostId, skipping", device.Id);
                    return new UpdateResult { HasError = true };
                }

                discoveredDevicesMap.TryGetValue(device.HostId, out var consoleInfo);

                // 处理发现结果
                if (consoleInfo != null)
                {
                    // 设备在线，重置错过计数
                    lock (_missedScansLock)
                    {
                        _missedScans[device.Id] = 0;
                    }

                    // 更新设备信息
                    device.Status = NormalizeDeviceStatus(consoleInfo.status);
                    device.HostName = consoleInfo.Name;
                    device.HostType = consoleInfo.HostType ?? device.HostType;
                    device.SystemVersion = consoleInfo.SystemVerion ?? device.SystemVersion;
                    device.DiscoverProtocolVersion = consoleInfo.DeviceDiscoverPotocolVersion ?? device.DiscoverProtocolVersion;
                    device.LastSeenAt = DateTime.UtcNow;

                    // 更新IP地址（IP地址可能已变化）
                    if (consoleInfo.Ip != device.IpAddress)
                    {
                        _logger.LogInformation(
                            "Device {DeviceId} (HostId: {HostId}) IP changed from {OldIp} to {NewIp}",
                            device.Id, device.HostId, device.IpAddress, consoleInfo.Ip);
                        device.IpAddress = consoleInfo.Ip;
                    }

                    return new UpdateResult { IsOnline = true };
                }
                else
                {
                    // 设备未发现，增加错过计数
                    int missedCount;
                    lock (_missedScansLock)
                    {
                        if (!_missedScans.ContainsKey(device.Id))
                        {
                            _missedScans[device.Id] = 0;
                        }
                        _missedScans[device.Id]++;
                        missedCount = _missedScans[device.Id];
                    }

                    // 只有连续错过次数超过阈值才标记为离线
                    if (missedCount >= _maxMissedScans)
                    {
                        if (device.Status != "OFFLINE")
                        {
                            _logger.LogWarning(
                                "Device {DeviceId} (HostId: {HostId}, IP: {IpAddress}) missed {MissedCount} consecutive scans, marking offline",
                                device.Id, device.HostId, device.IpAddress, missedCount);
                            device.Status = "OFFLINE";
                        }
                    }
                    else
                    {
                        _logger.LogDebug(
                            "Device {DeviceId} (HostId: {HostId}) not found this scan ({MissedCount}/{MaxMissed}), keeping status {Status}",
                            device.Id, device.HostId, missedCount, _maxMissedScans, device.Status);
                    }

                    return new UpdateResult { IsOnline = false };
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to update status of device {DeviceId} (HostId: {HostId})", device.Id, device.HostId);
                device.Status = "ERROR";
                return new UpdateResult { HasError = true };
            }
        }

        /// <summary>
        /// 标准化设备状态值
        /// 将设备返回的状态值映射为：OK、STANDBY、OFFLINE
        /// </summary>
        private string NormalizeDeviceStatus(string? status)
        {
            if (string.IsNullOrWhiteSpace(status))
            {
                return "OFFLINE"; // 默认状态为离线
            }

            var statusUpper = status.ToUpperInvariant();

            // 检查是否包含 STANDBY 相关关键词
            if (statusUpper.Contains("STANDBY"))
            {
                return "STANDBY";
            }

            // 检查是否包含 OK 相关关键词（如 "200 OK"）
            if (statusUpper.Contains("OK"))
            {
                return "OK";
            }

            // 默认返回原值（如果无法识别，返回原值）
            return status;
        }

        /// <summary>
        /// 标准化状态用于统计
        /// 将各种状态值统一为统计用的标准状态
        /// </summary>
        private string NormalizeStatusForCount(string? status)
        {
            if (string.IsNullOrWhiteSpace(status))
            {
                return "OFFLINE";
            }

            var statusUpper = status.ToUpperInvariant();

            // 检查是否包含 STANDBY 相关关键词
            if (statusUpper.Contains("STANDBY"))
            {
                return "STANDBY";
            }

            // 检查是否包含 OK 相关关键词（如 "200 OK"）
            if (statusUpper.Contains("OK"))
            {
                return "OK";
            }

            // 检查是否包含 ERROR 相关关键词
            if (statusUpper.Contains("ERROR") || statusUpper.Contains("ERR"))
            {
                return "ERROR";
            }

            // 检查是否包含 OFFLINE 相关关键词
            if (statusUpper.Contains("OFFLINE") || statusUpper.Contains("OFF"))
            {
                return "OFFLINE";
            }

            // 如果无法识别，返回原值（大写）
            return statusUpper;
        }

        /// <summary>
        /// 更新结果
        /// </summary>
        private class UpdateResult
        {
            public bool IsOnline { get; set; }
            public bool HasError { get; set; }
        }

        /// <summary>
        /// 推送给客户端的设备字段快照，用于判断本轮是否有变化
        /// </summary>
        private sealed record DeviceSnapshot(string? Status, string? IpAddress, string? HostName, string? HostType, string? SystemVersion)
        {
            public static DeviceSnapshot From(Models.DB.PlayStation.Device device)
                => new(device.Status, device.IpAddress, device.HostName, device.HostType, device.SystemVersion);
        }

        public override void Dispose()
        {
            base.Dispose();
        }
    }

    /// <summary>
    /// 设备状态更新配置
    /// </summary>
    public class DeviceStatusUpdateConfig
    {
        /// <summary>
        /// 更新间隔（秒）
        /// </summary>
        public int UpdateIntervalSeconds { get; set; } = 300; // 默认5分钟

        /// <summary>
        /// 有客户端正在查看设备状态时的更新间隔（秒）
        /// </summary>
        public int ActiveUpdateIntervalSeconds { get; set; } = 10;

        /// <summary>
        /// 按需刷新（客户端连接、唤醒等）与上一次扫描之间的最小间隔（毫秒）
        /// </summary>
        public int MinRefreshGapMs { get; set; } = 1000;

        /// <summary>
        /// 设备发现超时时间（毫秒）
        /// </summary>
        public int DiscoveryTimeoutMs { get; set; } = 2000;

        /// <summary>
        /// 批处理大小
        /// </summary>
        public int BatchSize { get; set; } = 10;

        /// <summary>
        /// 连续多少次扫描未发现设备后才标记为离线
        /// 这提供了一个"宽限期"，避免因网络波动导致的误判
        /// </summary>
        public int MaxMissedScansBeforeOffline { get; set; } = 3; // 默认连续3次未发现才离线

        /// <summary>
        /// 对未在广播扫描中发现的设备进行单独重试的次数
        /// </summary>
        public int RetryAttempts { get; set; } = 2; // 默认重试2次

        /// <summary>
        /// 重试之间的延迟时间（毫秒）
        /// </summary>
        public int RetryDelayMs { get; set; } = 500; // 默认500ms
    }
}

