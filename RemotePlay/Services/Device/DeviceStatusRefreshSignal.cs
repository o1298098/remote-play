using System.Collections.Concurrent;

namespace RemotePlay.Services.Device
{
    /// <summary>
    /// 设备状态刷新信号
    /// 记录正在查看设备状态的连接数，并允许其他组件请求立即扫描
    /// </summary>
    public class DeviceStatusRefreshSignal
    {
        private readonly SemaphoreSlim _signal = new(0, 1);
        private readonly ConcurrentDictionary<string, byte> _watchers = new();

        public bool HasWatchers => !_watchers.IsEmpty;

        public void AddWatcher(string connectionId) => _watchers.TryAdd(connectionId, 0);

        public void RemoveWatcher(string connectionId) => _watchers.TryRemove(connectionId, out _);

        /// <summary>
        /// 请求尽快执行一次扫描（多次请求会合并为一次）
        /// </summary>
        public void RequestRefresh()
        {
            try
            {
                if (_signal.CurrentCount == 0)
                {
                    _signal.Release();
                }
            }
            catch (SemaphoreFullException)
            {
            }
        }

        /// <summary>
        /// 等待刷新请求或超时，返回 true 表示被请求唤醒
        /// </summary>
        public Task<bool> WaitAsync(TimeSpan timeout, CancellationToken cancellationToken)
            => _signal.WaitAsync(timeout, cancellationToken);
    }
}
