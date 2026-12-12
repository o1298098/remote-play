using RemotePlay.Contracts.Services;
using System.Diagnostics;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>
    /// Result of one probe step
    /// </summary>
    public sealed class PsnProbeStep
    {
        public string Name { get; init; } = string.Empty;
        public bool Success { get; init; }
        /// <summary>Time elapsed from the start of the probe to the end of this step (milliseconds)</summary>
        public long ElapsedMs { get; init; }
        public string? Detail { get; init; }
    }

    public sealed class PsnProbeResult
    {
        public bool Success { get; set; }
        public string Duid { get; set; } = string.Empty;
        public List<PsnProbeStep> Steps { get; } = new();
    }

    public interface IPsnRemoteProbeService
    {
        /// <summary>
        /// Probes the connection to the given console: create PSN session → wake/join console → exchange signaling and punch UDP holes → RUDP handshake, register, and send one session request.
        /// Does not actually start streaming. The PSN session is deleted when finished.
        /// </summary>
        Task<PsnProbeResult> ProbeAsync(
            string userId, string username, string duid, string platform, CancellationToken cancellationToken);
    }

    internal sealed class PsnRemoteProbeService : IPsnRemoteProbeService
    {
        private readonly ILogger<PsnRemoteProbeService> _logger;
        private readonly IPsnConnector _connector;

        public PsnRemoteProbeService(ILogger<PsnRemoteProbeService> logger, IPsnConnector connector)
        {
            _logger = logger;
            _connector = connector;
        }

        public async Task<PsnProbeResult> ProbeAsync(
            string userId, string username, string duid, string platform, CancellationToken ct)
        {
            var result = new PsnProbeResult { Duid = (duid ?? string.Empty).ToLowerInvariant() };
            var clock = Stopwatch.StartNew();

            void Step(string name, bool success, string? detail = null)
            {
                result.Steps.Add(new PsnProbeStep { Name = name, Success = success, ElapsedMs = clock.ElapsedMilliseconds, Detail = detail });
                _logger.LogInformation("PSN probe [{Step}] {Result} {Detail}", name, success ? "OK" : "FAILED", detail);
            }

            PsnLiveConnection? live = null;
            try
            {
                live = await _connector.ConnectAsync(userId, username, duid!, platform, Step, ct);
                result.Success = true;
                return result;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex) when (ex is ArgumentException or NotSupportedException or InvalidOperationException or PsnRemoteAuthException)
            {
                // Argument or token problems must reach the caller so it can guide the user, so don't swallow them here
                throw;
            }
            catch (Exception ex)
            {
                if (ex is not PsnRemoteException)
                    _logger.LogError(ex, "PSN probe failed unexpectedly");
                Step("Failed", false, ex.Message);
                return result;
            }
            finally
            {
                if (live != null)
                {
                    await live.DisposeAsync();
                    Step("PSN session cleaned up", true);
                }
            }
        }
    }
}
