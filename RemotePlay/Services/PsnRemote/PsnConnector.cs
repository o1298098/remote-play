using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Newtonsoft.Json.Linq;
using RemotePlay.Contracts.Services;
using RemotePlay.Models.Configuration;
using RemotePlay.Models.Context;
using System.Net;
using System.Text;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>
    /// An established PSN remote connection to a console: the PSN session, the control channel (RUDP handshake done and registered), and the session init result.
    /// While it is held, no other PSN connection can be created in this process; disposing it cleans up the PSN session and closes the sockets.
    /// </summary>
    internal sealed class PsnLiveConnection : IAsyncDisposable
    {
        private readonly SemaphoreSlim _lock;
        private bool _disposed;

        public PsnLiveConnection(
            PsnRemoteSessionClient client, PsnHolepunch holepunch, PsnPunchedChannel ctrlChannel, PsnRudp rudp,
            PsnRegistResult regist, string registKeyHex, byte[] rpNonce, string duid, string platform, SemaphoreSlim connectionLock)
        {
            Client = client;
            Holepunch = holepunch;
            CtrlChannel = ctrlChannel;
            Rudp = rudp;
            Regist = regist;
            RegistKeyHex = registKeyHex;
            RpNonce = rpNonce;
            Duid = duid;
            Platform = platform;
            _lock = connectionLock;
        }

        public PsnRemoteSessionClient Client { get; }
        public PsnHolepunch Holepunch { get; }
        public PsnPunchedChannel CtrlChannel { get; }
        public PsnPunchedChannel? DataChannel { get; private set; }
        public PsnRudp Rudp { get; }
        public PsnRegistResult Regist { get; }
        /// <summary>Registration key (hex) normalized the way the console expects</summary>
        public string RegistKeyHex { get; }
        /// <summary>RP-Nonce from the session init response; empty if the console rejected the request</summary>
        public byte[] RpNonce { get; }
        public string Duid { get; }
        public string Platform { get; }
        public IPEndPoint Peer => CtrlChannel.Peer;

        /// <summary>Negotiates and punches the data channel with the console (used for streaming)</summary>
        public async Task<PsnPunchedChannel> PunchDataChannelAsync(Action<string, bool, string?> report, CancellationToken ct)
        {
            var channel = await Holepunch.PunchAsync(report, ct, dataChannel: true);
            DataChannel = channel;
            return channel;
        }

        public async ValueTask DisposeAsync()
        {
            if (_disposed) return;
            _disposed = true;
            try { DataChannel?.Dispose(); } catch { }
            try { CtrlChannel.Dispose(); } catch { }
            try { await Client.DisposeAsync(); } catch { }
            _lock.Release();
        }
    }

    internal interface IPsnConnector
    {
        /// <summary>
        /// Establishes a PSN remote connection to a console: PSN session → wake/join console → signaling exchange and UDP hole punching →
        /// RUDP handshake → PSN registration → session init. On failure, the failed step has already been reported via <paramref name="report"/> and an exception is thrown.
        /// </summary>
        Task<PsnLiveConnection> ConnectAsync(
            string userId, string username, string duid, string platform, Action<string, bool, string?> report, CancellationToken ct);
    }

    internal sealed class PsnConnector : IPsnConnector
    {
        // Only one connection at a time, to avoid creating multiple concurrent sessions for the same account
        private static readonly SemaphoreSlim ConnectionLock = new(1, 1);
        private static readonly object InFlightGate = new();
        private static CancellationTokenSource? InFlightCts;

        private static readonly TimeSpan SessionCreateTimeout = TimeSpan.FromSeconds(30);
        private static readonly TimeSpan ConsoleJoinTimeout = TimeSpan.FromSeconds(90);
        private static readonly TimeSpan LockWaitTimeout = TimeSpan.FromSeconds(20);

        private const string WebRTCConfigKey = "webrtc.config";

        private readonly ILogger<PsnConnector> _logger;
        private readonly IServiceScopeFactory _scopeFactory;
        private readonly IHttpClientFactory _httpClientFactory;
        private readonly WebRTCConfig _webrtcDefaults;

        public PsnConnector(
            ILogger<PsnConnector> logger,
            IServiceScopeFactory scopeFactory,
            IHttpClientFactory httpClientFactory,
            IOptions<WebRTCConfig> webrtcOptions)
        {
            _logger = logger;
            _scopeFactory = scopeFactory;
            _httpClientFactory = httpClientFactory;
            _webrtcDefaults = webrtcOptions.Value ?? new WebRTCConfig();
        }

        public async Task<PsnLiveConnection> ConnectAsync(
            string userId, string username, string duid, string platform, Action<string, bool, string?> report, CancellationToken ct)
        {
            if (string.IsNullOrWhiteSpace(duid) || duid.Length != 64 || !duid.All(Uri.IsHexDigit))
                throw new ArgumentException("duid must be a 64-character hex string", nameof(duid));
            if (!string.Equals(platform, "PS5", StringComparison.OrdinalIgnoreCase))
                throw new NotSupportedException("Only PS5 is supported for now");
            duid = duid.ToLowerInvariant();

            // Cancel any connect still running after the client left mid-handshake, so the lock can be reclaimed
            CancellationTokenSource myCts;
            lock (InFlightGate)
            {
                try { InFlightCts?.Cancel(); } catch { }
                try { InFlightCts?.Dispose(); } catch { }
                myCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                InFlightCts = myCts;
            }
            var connectCt = myCts.Token;

            // Token problems must reach the caller so it can prompt the user to sign in again, so don't swallow them here
            string accessToken;
            try
            {
                using var scope = _scopeFactory.CreateScope();
                var psnRemoteService = scope.ServiceProvider.GetRequiredService<IPsnRemoteService>();
                accessToken = await psnRemoteService.GetValidAccessTokenAsync(userId, username, connectCt);
                report("Get PSN token", true, null);
            }
            catch
            {
                ClearInFlight(myCts);
                throw;
            }

            PsnRemoteSessionClient? client = null;
            PsnPunchedChannel? channel = null;
            var acquired = false;
            var handedOver = false;
            try
            {
                acquired = await ConnectionLock.WaitAsync(LockWaitTimeout, connectCt);
                if (!acquired)
                    throw new InvalidOperationException("A PSN connection is already in progress or in use. Please try again later");

                client = new PsnRemoteSessionClient(_httpClientFactory.CreateClient(), _logger, accessToken);

                var fqdn = await client.GetWebSocketFqdnAsync(connectCt);
                report("Get push server address", true, fqdn);

                await client.ConnectWebSocketAsync(fqdn, connectCt);
                report("Connect push channel", true, null);

                await client.CreateSessionAsync(connectCt);
                report("Create PSN session", true, $"sessionId={client.SessionId}");

                // A successful session creation yields two notifications: session created (with the online ID) and client joined
                var created = await client.WaitForNotificationAsync(
                    n => n.Type == PsnNotificationType.SessionCreated, SessionCreateTimeout, "session created notification", connectCt);
                client.OnlineId = created.Json?["to"]?["onlineId"]?.GetValue<string>();
                await client.WaitForNotificationAsync(
                    n => n.Type == PsnNotificationType.MemberCreated, SessionCreateTimeout, "client joined notification", connectCt);
                report("Session ready", true, $"onlineId={client.OnlineId}");

                await client.StartSessionAsync(duid, platform, connectCt);
                report("Request console to join session", true, "A console in standby will be woken up");

                // Console joined: members/created carries the console's deviceUniqueId
                await client.WaitForNotificationAsync(
                    n => n.Type == PsnNotificationType.MemberCreated
                         && string.Equals(
                             n.Json?["body"]?["data"]?["members"]?[0]?["deviceUniqueId"]?.GetValue<string>(),
                             duid, StringComparison.OrdinalIgnoreCase),
                    ConsoleJoinTimeout, "console to join the session (make sure the console is on, or in rest mode with 'Stay Connected to the Internet' and 'Enable Turning On PS5 from Network' enabled, and that Remote Play is enabled)", connectCt);
                report("Console joined session", true, null);

                var customDataNotif = await client.WaitForNotificationAsync(
                    n => n.Type == PsnNotificationType.CustomData1Updated, ConsoleJoinTimeout, "console customData1", connectCt);
                var customData1 = customDataNotif.Json?["body"]?["data"]?["customData1"]?.GetValue<string>();
                var decoded = customData1 == null ? null : PsnRemoteSessionClient.DecodeCustomData1(customData1);
                report("Received console customData1", decoded != null,
                    decoded != null ? "Decoded (16 bytes)" : $"Decode failed: {customData1}");
                if (decoded == null)
                    throw new PsnRemoteException("Unable to decode the console's customData1");

                // Exchange OFFER/ACCEPT with the console, probe candidate addresses, and establish the control channel (UDP)
                // Reuse WebRTC public IP / UDP port range so container-published ports stay reachable
                var network = await ResolveHolepunchNetworkAsync(connectCt);
                var holepunch = new PsnHolepunch(client, _logger, duid, platform, network);
                channel = await holepunch.PunchAsync(report, connectCt);

                var rudp = new PsnRudp(channel.Socket, _logger);

                // PSN registration: use the PSN account to obtain this connection's registration key from the console (no PIN needed)
                PsnRegistResult regist;
                try
                {
                    regist = await PsnRegist.RunAsync(
                        rudp, client.AccountId, channel.ClientLocalIp, decoded, client.Data1, client.Data2, connectCt);
                }
                catch (PsnRemoteException ex)
                {
                    report("PSN registration failed", false, ex.Message);
                    throw;
                }
                report("PSN registration succeeded", true,
                    $"Console {regist.Nickname}, MAC {regist.HostMac}, RP-KeyType {regist.RpKeyType}");

                // Send a session init request with the registration key just obtained, to get the RP-Nonce needed for later encryption
                var registKeyHex = NormalizeRegistKey(regist.RegistKey);
                var remoteCounter = await rudp.HandshakeAsync(connectCt);
                var request = BuildSessionInitRequest(channel.Peer, registKeyHex);
                var (header, _, responseCounter) = await rudp.SendHttpRequestAsync(remoteCounter, request, connectCt);
                var statusLine = header.Split("\r\n", 2)[0];
                var ok = statusLine.Contains(" 200", StringComparison.Ordinal);
                report("Console responded to session request", ok, DescribeHttpHeader(header));

                var finished = await rudp.FinishAsync(responseCounter, connectCt);
                report("RUDP session close", finished, finished ? null : "FINISH not received (does not affect the result)");

                if (!ok)
                {
                    if (RpApplicationReason.TryParse(header, out var reason))
                        throw new PsnRemoteException(RpApplicationReason.ToUserMessage(reason));
                    throw new PsnRemoteException($"Console rejected the session request: {statusLine}");
                }

                var rpNonce = ParseNonce(header);

                var live = new PsnLiveConnection(
                    client, holepunch, channel, rudp, regist, registKeyHex, rpNonce, duid, platform, ConnectionLock);
                handedOver = true;
                return live;
            }
            finally
            {
                if (acquired && !handedOver)
                {
                    channel?.Dispose();
                    if (client != null)
                    {
                        try { await client.DisposeAsync(); } catch { }
                        report("PSN session cleaned up", true, null);
                    }
                    try { ConnectionLock.Release(); } catch (SemaphoreFullException) { }
                }
                ClearInFlight(myCts);
            }
        }

        private static void ClearInFlight(CancellationTokenSource myCts)
        {
            lock (InFlightGate)
            {
                if (ReferenceEquals(InFlightCts, myCts))
                    InFlightCts = null;
            }
            try { myCts.Dispose(); } catch { }
        }

        private async Task<PsnHolepunchNetworkOptions> ResolveHolepunchNetworkAsync(CancellationToken ct)
        {
            var publicIp = _webrtcDefaults.PublicIp;
            var portMin = _webrtcDefaults.IcePortMin;
            var portMax = _webrtcDefaults.IcePortMax;

            try
            {
                using var scope = _scopeFactory.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<RPContext>();
                var setting = await db.Settings
                    .AsNoTracking()
                    .FirstOrDefaultAsync(s => s.Key == WebRTCConfigKey, ct);

                JObject? json = null;
                if (setting?.ValueJson != null)
                    json = setting.ValueJson;
                else if (!string.IsNullOrWhiteSpace(setting?.Value))
                    json = JObject.Parse(setting.Value!);

                if (json != null)
                {
                    var ip = json["publicIp"]?.ToString() ?? json["PublicIp"]?.ToString();
                    if (!string.IsNullOrWhiteSpace(ip))
                        publicIp = ip;

                    var minToken = json["icePortMin"] ?? json["IcePortMin"];
                    if (minToken != null && minToken.Type == JTokenType.Integer)
                        portMin = minToken.Value<int>();

                    var maxToken = json["icePortMax"] ?? json["IcePortMax"];
                    if (maxToken != null && maxToken.Type == JTokenType.Integer)
                        portMax = maxToken.Value<int>();
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Failed to load WebRTC settings for PSN holepunch; using defaults");
            }

            if (portMin.HasValue || portMax.HasValue || !string.IsNullOrWhiteSpace(publicIp))
            {
                _logger.LogInformation(
                    "PSN holepunch network: publicIp={PublicIp}, udpPorts={Min}-{Max}",
                    string.IsNullOrWhiteSpace(publicIp) ? "(none)" : publicIp,
                    portMin?.ToString() ?? "*",
                    portMax?.ToString() ?? "*");
            }

            return new PsnHolepunchNetworkOptions
            {
                PublicIp = publicIp,
                UdpPortMin = portMin,
                UdpPortMax = portMax
            };
        }

        private static byte[] ParseNonce(string header)
        {
            foreach (var line in header.Split("\r\n", StringSplitOptions.RemoveEmptyEntries))
            {
                var idx = line.IndexOf(':');
                if (idx <= 0) continue;
                if (!line[..idx].Trim().Equals("RP-Nonce", StringComparison.OrdinalIgnoreCase)) continue;
                try { return Convert.FromBase64String(line[(idx + 1)..].Trim()); }
                catch (FormatException) { return Array.Empty<byte>(); }
            }
            return Array.Empty<byte>();
        }

        /// <summary>Parses the registration key as bytes, truncates at the first 0 byte, then converts back to hex (the console's convention)</summary>
        private static string NormalizeRegistKey(string registKey)
        {
            var bytes = Convert.FromHexString(registKey);
            var length = Array.IndexOf(bytes, (byte)0);
            if (length < 0) length = bytes.Length;
            return Convert.ToHexString(bytes, 0, length).ToLowerInvariant();
        }

        private static byte[] BuildSessionInitRequest(IPEndPoint peer, string registKeyHex)
        {
            var text = "GET /sie/ps5/rp/sess/init HTTP/1.1\r\n"
                       + $"Host: {peer.Address}:{peer.Port}\r\n"
                       + "User-Agent: remoteplay Windows\r\n"
                       + "Connection: close\r\n"
                       + "Content-Length: 0\r\n"
                       + $"RP-Registkey: {registKeyHex}\r\n"
                       + "RP-Version: 1.0\r\n\r\n";
            return Encoding.ASCII.GetBytes(text);
        }

        private static string DescribeHttpHeader(string header)
        {
            var lines = header.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
            var statusLine = lines.Length > 0 ? lines[0] : "(empty)";
            // Only show headers relevant to diagnostics; never show headers that may contain key material
            var interesting = lines.Skip(1)
                .Where(l => l.StartsWith("RP-Application-Reason", StringComparison.OrdinalIgnoreCase)
                            || l.StartsWith("RP-Version", StringComparison.OrdinalIgnoreCase)
                            || l.StartsWith("Content-Length", StringComparison.OrdinalIgnoreCase));
            return string.Join("; ", new[] { statusLine }.Concat(interesting));
        }
    }
}
