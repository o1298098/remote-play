using RemotePlay.Models.PlayStation;

namespace RemotePlay.Contracts.Services
{
    public interface IDeviceDiscoveryService
    {
        Task<List<ConsoleInfo>> DiscoverDevicesAsync(
            int timeoutMs = 2000,
            CancellationToken cancellationToken = default);
        /// <summary>
        /// 广播扫描，expectedHostIds 全部响应后提前结束
        /// </summary>
        Task<List<ConsoleInfo>> DiscoverDevicesAsync(
            IReadOnlyCollection<string> expectedHostIds,
            int timeoutMs = 2000,
            CancellationToken cancellationToken = default);
        Task<ConsoleInfo?> DiscoverDeviceAsync(
            string hostIp,
            int timeoutMs = 2000,
            CancellationToken cancellationToken = default);
        Task<bool> WakeUpDeviceAsync(
           string host,
           string credential,
           string hostType,
           CancellationToken cancellationToken = default);


    }
}
