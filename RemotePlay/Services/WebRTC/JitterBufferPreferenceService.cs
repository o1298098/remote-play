using Microsoft.EntityFrameworkCore;
using Newtonsoft.Json;
using RemotePlay.Models.Context;
using RemotePlay.Models.DB.Base;
using RemotePlay.Models.WebRTC;

namespace RemotePlay.Services.WebRTC
{
    public interface IJitterBufferPreferenceService
    {
        JitterBufferPreference Get();
        Task<JitterBufferPreference> GetAsync(CancellationToken cancellationToken = default);
        Task<JitterBufferPreference> SetAsync(JitterBufferPreference preference, CancellationToken cancellationToken = default);
    }

    /// <summary>
    /// 读写 Settings 中的 jitter buffer 偏好，内存缓存供 WebRTC 发送侧快速取用。
    /// </summary>
    public sealed class JitterBufferPreferenceService : IJitterBufferPreferenceService
    {
        private readonly IServiceScopeFactory _scopeFactory;
        private readonly ILogger<JitterBufferPreferenceService> _logger;
        private readonly object _gate = new();
        private JitterBufferPreference _cached = JitterBufferPreference.Default;
        private int _loaded;

        public JitterBufferPreferenceService(
            IServiceScopeFactory scopeFactory,
            ILogger<JitterBufferPreferenceService> logger)
        {
            _scopeFactory = scopeFactory;
            _logger = logger;
        }

        public JitterBufferPreference Get()
        {
            EnsureLoaded();
            lock (_gate)
            {
                return Clone(_cached);
            }
        }

        public async Task<JitterBufferPreference> GetAsync(CancellationToken cancellationToken = default)
        {
            await EnsureLoadedAsync(cancellationToken);
            lock (_gate)
            {
                return Clone(_cached);
            }
        }

        public async Task<JitterBufferPreference> SetAsync(
            JitterBufferPreference preference,
            CancellationToken cancellationToken = default)
        {
            var normalized = (preference ?? JitterBufferPreference.Default).Normalize();
            await using var scope = _scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<RPContext>();
            var setting = await db.Settings.FirstOrDefaultAsync(
                s => s.Key == JitterBufferPreference.SettingsKey,
                cancellationToken);

            var json = JsonConvert.SerializeObject(normalized);
            if (setting == null)
            {
                setting = new Settings
                {
                    Id = Guid.NewGuid().ToString("N"),
                    Key = JitterBufferPreference.SettingsKey,
                    Category = JitterBufferPreference.SettingsCategory,
                    Description = "WebRTC jitter buffer / playout-delay preference",
                    Value = json,
                    CreatedAt = DateTime.UtcNow
                };
                db.Settings.Add(setting);
            }
            else
            {
                setting.Value = json;
                setting.UpdatedAt = DateTime.UtcNow;
            }

            await db.SaveChangesAsync(cancellationToken);
            lock (_gate)
            {
                _cached = normalized;
                _loaded = 1;
            }

            _logger.LogInformation(
                "Jitter buffer preference saved: mode={Mode} fixed={Fixed} min={Min} max={Max}",
                normalized.Mode, normalized.FixedMs, normalized.MinMs, normalized.MaxMs);
            return Clone(normalized);
        }

        private void EnsureLoaded()
        {
            if (Interlocked.CompareExchange(ref _loaded, 1, 1) == 1)
            {
                return;
            }

            try
            {
                EnsureLoadedAsync(CancellationToken.None).GetAwaiter().GetResult();
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to load jitter buffer preference; using defaults");
                lock (_gate)
                {
                    _cached = JitterBufferPreference.Default.Normalize();
                    _loaded = 1;
                }
            }
        }

        private async Task EnsureLoadedAsync(CancellationToken cancellationToken)
        {
            if (Interlocked.CompareExchange(ref _loaded, 1, 1) == 1)
            {
                return;
            }

            await using var scope = _scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<RPContext>();
            var setting = await db.Settings.AsNoTracking()
                .FirstOrDefaultAsync(s => s.Key == JitterBufferPreference.SettingsKey, cancellationToken);

            JitterBufferPreference pref = JitterBufferPreference.Default;
            if (!string.IsNullOrWhiteSpace(setting?.Value))
            {
                try
                {
                    pref = JsonConvert.DeserializeObject<JitterBufferPreference>(setting.Value)
                           ?? JitterBufferPreference.Default;
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Invalid jitter buffer preference JSON; using defaults");
                }
            }

            lock (_gate)
            {
                _cached = pref.Normalize();
                _loaded = 1;
            }
        }

        private static JitterBufferPreference Clone(JitterBufferPreference source) =>
            new()
            {
                Mode = source.Mode,
                FixedMs = source.FixedMs,
                MinMs = source.MinMs,
                MaxMs = source.MaxMs
            };
    }
}
