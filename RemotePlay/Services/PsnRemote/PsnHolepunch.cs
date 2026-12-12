using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>
    /// Optional network settings for PSN holepunch in container/NAT deployments.
    /// Reuses the WebRTC public IP and UDP port range that the host already publishes.
    /// </summary>
    internal sealed class PsnHolepunchNetworkOptions
    {
        public string? PublicIp { get; init; }
        public int? UdpPortMin { get; init; }
        public int? UdpPortMax { get; init; }
    }

    /// <summary>A network candidate address advertised by the console or by us</summary>
    internal sealed class PsnCandidate
    {
        public string Type { get; set; } = "LOCAL";
        public string Addr { get; set; } = "0.0.0.0";
        public int Port { get; set; }
        public string MappedAddr { get; set; } = "0.0.0.0";
        public int MappedPort { get; set; }

        public JsonObject ToJson() => new()
        {
            ["type"] = Type,
            ["addr"] = Addr,
            ["mappedAddr"] = MappedAddr,
            ["port"] = Port,
            ["mappedPort"] = MappedPort
        };

        public static PsnCandidate? FromJson(JsonNode? node)
        {
            if (node is not JsonObject obj) return null;
            try
            {
                return new PsnCandidate
                {
                    Type = (string?)obj["type"] ?? "",
                    Addr = (string?)obj["addr"] ?? "",
                    Port = (int?)obj["port"] ?? 0,
                    MappedAddr = (string?)obj["mappedAddr"] ?? "0.0.0.0",
                    MappedPort = (int?)obj["mappedPort"] ?? 0
                };
            }
            catch (Exception ex) when (ex is FormatException or InvalidOperationException)
            {
                return null;
            }
        }

        public bool TryGetEndPoint(out IPEndPoint endPoint)
        {
            endPoint = null!;
            if (Port <= 0 || Port > 65535) return false;
            if (!IPAddress.TryParse(Addr, out var ip) || ip.AddressFamily != AddressFamily.InterNetwork) return false;
            endPoint = new IPEndPoint(ip, Port);
            return true;
        }

        public override string ToString() => $"{Type} {Addr}:{Port}";
    }

    /// <summary>
    /// Channel obtained after successful hole punching: a UDP socket already connected to the console, plus both sides' identifiers.
    /// </summary>
    internal sealed class PsnPunchedChannel : IDisposable
    {
        public required Socket Socket { get; init; }
        public required IPEndPoint Peer { get; init; }
        public required PsnCandidate Selected { get; init; }
        /// <summary>The local LAN address used to reach the console</summary>
        public required string ClientLocalIp { get; init; }
        public required ushort SidLocal { get; init; }
        public required ushort SidConsole { get; init; }
        public required byte[] HashedIdLocal { get; init; }
        public required byte[] HashedIdConsole { get; init; }

        public void Dispose() => Socket.Dispose();

        /// <summary>
        /// Discards probe packets the console is still sending after hole punching, so the later protocol doesn't mistake them for its own data.
        /// Stops after 200 ms of silence or once <paramref name="max"/> has elapsed in total.
        /// </summary>
        public async Task DrainAsync(TimeSpan max, CancellationToken ct)
        {
            var buffer = new byte[1500];
            using var totalCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            totalCts.CancelAfter(max);
            while (true)
            {
                using var quietCts = CancellationTokenSource.CreateLinkedTokenSource(totalCts.Token);
                quietCts.CancelAfter(200);
                try
                {
                    await Socket.ReceiveAsync(buffer, SocketFlags.None, quietCts.Token);
                }
                catch (OperationCanceledException)
                {
                    ct.ThrowIfCancellationRequested();
                    return;
                }
                catch (SocketException)
                {
                    return;
                }
            }
        }
    }

    /// <summary>
    /// Negotiates and establishes a UDP channel with the console: exchanges OFFER/ACCEPT signaling and probes candidate addresses until both sides can receive each other's data.
    /// Signaling goes over PSN session messages; probe packets go over UDP.
    /// </summary>
    internal sealed class PsnHolepunch
    {
        private const uint MsgTypeReq = 0x06000000;
        private const uint MsgTypeResp = 0x07000000;
        private const int PacketSize = 88;
        private const int MaxExtraCandidates = 3;
        private const int MaxResendTries = 20;

        private static readonly TimeSpan OfferTimeout = TimeSpan.FromSeconds(60);
        private static readonly TimeSpan MessageTimeout = TimeSpan.FromSeconds(60);
        // Console ACCEPT can lag after wake/join or on slow networks; keep this longer than the OFFER wait
        private static readonly TimeSpan AcceptTimeout = TimeSpan.FromSeconds(90);

        private static readonly JsonSerializerOptions JsonOptions = new()
        {
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        };

        private readonly PsnRemoteSessionClient _client;
        private readonly ILogger _logger;
        private readonly string _duid;
        private readonly string _platform;
        private readonly PsnHolepunchNetworkOptions _network;

        private readonly ushort _sidLocal = (ushort)RandomNumberGenerator.GetInt32(0x10000);
        private readonly byte[] _hashedIdLocal = RandomNumberGenerator.GetBytes(20);
        private ushort _sidConsole;
        private byte[] _hashedIdConsole = new byte[20];
        private int _localReqId = 2; // 1 is used internally in the official flow; OFFER starts at 2
        private int _previousOfferReqId = -1;
        private string? _previousOfferHashedId;

        private bool IsSameOfferAsPrevious(PsnSessionMessage m) =>
            m.ReqId == _previousOfferReqId
            && string.Equals((string?)m.ConnRequest?["localHashedId"], _previousOfferHashedId, StringComparison.Ordinal);

        public PsnHolepunch(
            PsnRemoteSessionClient client, ILogger logger, string duid, string platform,
            PsnHolepunchNetworkOptions? network = null)
        {
            _client = client;
            _logger = logger;
            _duid = duid;
            _platform = platform;
            _network = network ?? new PsnHolepunchNetworkOptions();
        }

        /// <summary>
        /// Establishes the channel. <paramref name="report"/> informs the caller of each stage's result.
        /// </summary>
        public async Task<PsnPunchedChannel> PunchAsync(
            Action<string, bool, string?> report, CancellationToken ct, bool dataChannel = false)
        {
            var label = dataChannel ? "data" : "control";

            // The peerSid in our own OFFER is the console sid known when the OFFER is prepared:
            // unknown (0) for the control channel; for the data channel it is the value negotiated on the control channel (later overwritten by the new value in the data channel OFFER)
            var offerPeerSid = _sidConsole;
            // in the official flow, the data channel OFFER takes a request ID first
            if (dataChannel) _localReqId++;

            // 1. Wait for the console's OFFER
            // For the data channel we wait for a brand-new OFFER; notifications may be delivered more than once, so a message identical to the control channel OFFER must be skipped
            var consoleOffer = await _client.WaitForSessionMessageAsync(
                m => m.Action == "OFFER" && !(dataChannel && IsSameOfferAsPrevious(m)),
                OfferTimeout, $"console {label} channel OFFER signal", ct);
            var consoleCandidates = ParseConsoleOffer(consoleOffer);
            _previousOfferReqId = consoleOffer.ReqId;
            _previousOfferHashedId = (string?)consoleOffer.ConnRequest?["localHashedId"];
            report($"Received console {label} channel OFFER", true,
                DescribeCandidates(consoleOffer, consoleCandidates)
                + $"; sid={_sidConsole}, hashedId={Convert.ToHexString(_hashedIdConsole)[..8]}");

            // acknowledge receipt immediately
            await _client.SendSessionMessageAsync(_duid, _platform, "RESULT", consoleOffer.ReqId, 0, "{}", ct);

            Socket? socket = null;
            try
            {
                // 2. Prepare the local socket and candidate addresses
                // In container/NAT deployments only specific UDP ports are published; bind into that range when configured
                socket = CreateUdpSocket();
                var localPort = ((IPEndPoint)socket.LocalEndPoint!).Port;

                var lanIp = DetectLanAddress(consoleCandidates);
                var stun = await QueryStunAsync(socket, ct);
                var ourCandidates = BuildOurCandidates(lanIp, localPort, stun);
                report("Prepared local candidate addresses", true,
                    $"local port {localPort}"
                    + (!string.IsNullOrWhiteSpace(_network.PublicIp) ? $"; publicIp={_network.PublicIp}" : "")
                    + "; " + string.Join(", ", ourCandidates.Select(c => c.ToString()))
                    + (stun == null ? " (STUN unavailable, LAN only)" : ""));

                // 3. Send our own OFFER and wait for the console to acknowledge it
                var offerReqId = _localReqId++;
                var offerJson = BuildConnRequest(
                    _sidLocal, offerPeerSid, natType: 2, Convert.ToBase64String(_hashedIdLocal), ourCandidates);
                await _client.SendSessionMessageAsync(_duid, _platform, "OFFER", offerReqId, 0, offerJson, ct);
                await _client.WaitForSessionMessageAsync(
                    m => m.Action == "RESULT" && m.ReqId == offerReqId, MessageTimeout, "console acknowledgement of our OFFER", ct);
                report("OFFER acknowledged by console", true, $"reqId={offerReqId}");

                // 4. Probe candidate addresses until one works in both directions
                var (selected, peer) = await CheckCandidatesAsync(socket, consoleCandidates, ct);
                report("UDP candidate probing succeeded", true, $"{selected} (actual peer {peer})");

                // 5. Tell the console which one we selected
                var acceptCandidate = new PsnCandidate
                {
                    Type = selected.Type,
                    Addr = selected.Addr,
                    Port = selected.Port,
                    MappedAddr = "0.0.0.0",
                    MappedPort = 0
                };
                var mapped = selected.Type == "LOCAL" || IsPrivateAddress(selected.Addr)
                    ? ourCandidates.First(c => c.Type == "LOCAL")
                    : ourCandidates[0];
                acceptCandidate.MappedAddr = mapped.Addr;
                acceptCandidate.MappedPort = mapped.Port;

                var acceptReqId = _localReqId++;
                var acceptJson = BuildConnRequest(_sidLocal, _sidConsole, natType: 0, string.Empty, new[] { acceptCandidate });
                await _client.SendSessionMessageAsync(_duid, _platform, "ACCEPT", acceptReqId, 0, acceptJson, ct);

                var consoleAccept = await _client.WaitForSessionMessageAsync(
                    m => m.Action == "ACCEPT", AcceptTimeout, "console ACCEPT signal", ct);
                await _client.SendSessionMessageAsync(_duid, _platform, "RESULT", consoleAccept.ReqId, 0, "{}", ct);

                // 6. The console may keep probing for a while; answer all of those
                await AnswerRequestsAsync(socket, peer, TimeSpan.FromSeconds(1), ct);
                report($"{label} channel established", true, $"peer {peer}");

                var channel = new PsnPunchedChannel
                {
                    Socket = socket,
                    Peer = peer,
                    Selected = selected,
                    ClientLocalIp = lanIp,
                    SidLocal = _sidLocal,
                    SidConsole = _sidConsole,
                    HashedIdLocal = _hashedIdLocal,
                    HashedIdConsole = _hashedIdConsole
                };
                socket = null; // ownership transferred to the caller
                return channel;
            }
            finally
            {
                socket?.Dispose();
            }
        }

        // ------------------------------------------------------------------
        // Signaling content
        // ------------------------------------------------------------------

        private List<PsnCandidate> ParseConsoleOffer(PsnSessionMessage offer)
        {
            var req = offer.ConnRequest ?? throw new PsnRemoteException("The console OFFER does not contain connRequest");

            var sid = (int?)req["sid"];
            if (sid is null or < 0 or > 0xFFFF)
                throw new PsnRemoteException("The sid in the console OFFER is invalid");
            _sidConsole = (ushort)sid.Value;

            var hashed = (string?)req["localHashedId"];
            byte[] hashedBytes;
            try { hashedBytes = Convert.FromBase64String(hashed ?? ""); }
            catch (FormatException) { hashedBytes = Array.Empty<byte>(); }
            if (hashedBytes.Length != 20)
                throw new PsnRemoteException("The localHashedId in the console OFFER is invalid");
            _hashedIdConsole = hashedBytes;

            var candidates = (req["candidate"] as JsonArray)?
                .Select(PsnCandidate.FromJson)
                .Where(c => c != null)
                .Cast<PsnCandidate>()
                .ToList() ?? new List<PsnCandidate>();
            if (candidates.Count == 0)
                throw new PsnRemoteException("The console OFFER contains no candidate addresses");
            return candidates;
        }

        private string BuildConnRequest(ushort sid, ushort peerSid, int natType, string hashedId, IEnumerable<PsnCandidate> candidates)
        {
            var candidateArray = new JsonArray();
            foreach (var c in candidates) candidateArray.Add(c.ToJson());

            var request = new JsonObject
            {
                ["sid"] = sid,
                ["peerSid"] = peerSid,
                ["skey"] = Convert.ToBase64String(new byte[16]),
                ["natType"] = natType,
                ["candidate"] = candidateArray,
                ["defaultRouteMacAddr"] = "",
                ["localPeerAddr"] = new JsonObject
                {
                    ["accountId"] = _client.AccountId.ToString(),
                    ["platform"] = "REMOTE_PLAY"
                },
                ["localHashedId"] = hashedId
            };
            return request.ToJsonString(JsonOptions);
        }

        private static string DescribeCandidates(PsnSessionMessage offer, List<PsnCandidate> candidates) =>
            $"reqId={offer.ReqId}, candidates: " + string.Join(", ", candidates.Select(c => c.ToString()));

        // ------------------------------------------------------------------
        // Local network
        // ------------------------------------------------------------------

        private Socket CreateUdpSocket()
        {
            var ports = EnumerateBindPorts();
            SocketException? lastBindError = null;

            foreach (var port in ports)
            {
                var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
                try
                {
                    socket.Bind(new IPEndPoint(IPAddress.Any, port));
                    if (OperatingSystem.IsWindows())
                    {
                        // On Windows, an unreachable peer makes later receives throw ConnectionReset; disable that here
                        const int SioUdpConnReset = -1744830452;
                        socket.IOControl(SioUdpConnReset, new byte[] { 0 }, null);
                    }
                    if (port != 0)
                        _logger.LogInformation("PSN holepunch UDP bound to port {Port}", port);
                    return socket;
                }
                catch (SocketException ex) when (port != 0)
                {
                    lastBindError = ex;
                    socket.Dispose();
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            }

            throw new PsnRemoteException(
                lastBindError == null
                    ? "Unable to bind a UDP socket for PSN holepunch"
                    : $"Unable to bind a UDP port in the configured range for PSN holepunch: {lastBindError.Message}",
                lastBindError);
        }

        private IEnumerable<int> EnumerateBindPorts()
        {
            var min = _network.UdpPortMin;
            var max = _network.UdpPortMax;
            if (!min.HasValue || !max.HasValue || min.Value <= 0 || max.Value < min.Value)
            {
                yield return 0; // OS ephemeral port
                yield break;
            }

            var start = Math.Clamp(min.Value, 1, 65535);
            var end = Math.Clamp(max.Value, start, 65535);
            var count = end - start + 1;
            var offset = RandomNumberGenerator.GetInt32(count);
            for (var i = 0; i < count; i++)
                yield return start + ((offset + i) % count);
        }

        /// <summary>
        /// Determines the outgoing IP the system would use by connecting a temporary UDP socket to the console's LAN address.
        /// </summary>
        private string DetectLanAddress(List<PsnCandidate> consoleCandidates)
        {
            var target = consoleCandidates.FirstOrDefault(c => c.Type == "LOCAL" && c.TryGetEndPoint(out _))
                         ?? consoleCandidates.FirstOrDefault(c => c.TryGetEndPoint(out _));
            if (target == null || !target.TryGetEndPoint(out var endPoint))
                throw new PsnRemoteException("The console's candidate addresses contain no usable IPv4 address");

            try
            {
                using var probe = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
                probe.Connect(endPoint);
                return ((IPEndPoint)probe.LocalEndPoint!).Address.ToString();
            }
            catch (SocketException ex)
            {
                throw new PsnRemoteException($"Unable to determine the local IP used to reach the console: {ex.Message}", ex);
            }
        }

        private async Task<IPEndPoint?> QueryStunAsync(Socket socket, CancellationToken ct)
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(6));
            try
            {
                return await PsnStun.TryGetMappedAddressAsync(socket, _logger, cts.Token);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return null;
            }
        }

        private List<PsnCandidate> BuildOurCandidates(string lanIp, int localPort, IPEndPoint? stun)
        {
            var local = new PsnCandidate { Type = "LOCAL", Addr = lanIp, Port = localPort };
            var publicIp = _network.PublicIp?.Trim();
            var hasPublicIp = !string.IsNullOrWhiteSpace(publicIp)
                              && IPAddress.TryParse(publicIp, out var parsed)
                              && parsed.AddressFamily == AddressFamily.InterNetwork
                              && !IsPrivateAddress(publicIp);

            // Container/NAT: advertise the published public IP + bound port. The STUN mapped port is often
            // an unpublished host/Docker NAT port and is unreachable from the console.
            if (hasPublicIp)
            {
                var list = new List<PsnCandidate>
                {
                    new() { Type = "STATIC", Addr = publicIp!, Port = localPort },
                    local
                };
                if (stun != null
                    && stun.Port == localPort
                    && !string.Equals(stun.Address.ToString(), publicIp, StringComparison.OrdinalIgnoreCase))
                {
                    list.Insert(0, new PsnCandidate { Type = "STUN", Addr = stun.Address.ToString(), Port = stun.Port });
                }
                else if (stun != null && stun.Port != localPort)
                {
                    _logger.LogInformation(
                        "Ignoring STUN mapped port {MappedPort} (bound {LocalPort}); using configured public IP {PublicEndpoint}",
                        stun.Port, localPort, $"{publicIp}:{localPort}");
                }
                return list;
            }

            if (stun == null)
                return new List<PsnCandidate> { new() { Type = "STATIC", Addr = lanIp, Port = localPort }, local };

            var fallback = new List<PsnCandidate>();
            if (stun.Port != localPort)
                fallback.Add(new PsnCandidate { Type = "STUN", Addr = stun.Address.ToString(), Port = stun.Port });
            fallback.Add(new PsnCandidate { Type = "STATIC", Addr = stun.Address.ToString(), Port = localPort });
            fallback.Add(local);
            return fallback;
        }

        private static bool IsPrivateAddress(string addr)
        {
            if (!IPAddress.TryParse(addr, out var ip) || ip.AddressFamily != AddressFamily.InterNetwork) return false;
            var b = ip.GetAddressBytes();
            return b[0] == 10
                   || (b[0] == 172 && b[1] >= 16 && b[1] <= 31)
                   || (b[0] == 192 && b[1] == 168);
        }

        // ------------------------------------------------------------------
        // UDP probe packets
        // ------------------------------------------------------------------

        private byte[] BuildRequest(byte[] requestId)
        {
            var buf = new byte[PacketSize];
            BinaryPrimitives.WriteUInt32BigEndian(buf, MsgTypeReq);
            _hashedIdLocal.CopyTo(buf, 0x04);
            _hashedIdConsole.CopyTo(buf, 0x24);
            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x44), _sidLocal);
            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x46), _sidConsole);
            requestId.CopyTo(buf, 0x4b);
            return buf;
        }

        /// <summary>Answers a probe request from the console: echoes the request ID and appends identifiers XORed with the peer address</summary>
        private byte[] BuildResponse(byte[] request, IPEndPoint peer)
        {
            var buf = new byte[PacketSize];
            BinaryPrimitives.WriteUInt32BigEndian(buf, MsgTypeResp);
            _hashedIdLocal.CopyTo(buf, 0x04);
            _hashedIdConsole.CopyTo(buf, 0x24);
            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x44), _sidLocal);
            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x46), _sidConsole);
            Array.Copy(request, 0x4b, buf, 0x4b, 5);

            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x50), _sidLocal);
            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x52), _sidConsole);
            BinaryPrimitives.WriteUInt16BigEndian(buf.AsSpan(0x54), _sidLocal);

            var addr = peer.Address.GetAddressBytes();
            for (var i = 0; i < 4; i++) buf[0x50 + i] ^= addr[i];
            var port = new byte[2];
            BinaryPrimitives.WriteUInt16BigEndian(port, (ushort)peer.Port);
            for (var i = 0; i < 2; i++) buf[0x54 + i] ^= port[i];
            return buf;
        }

        private async Task<(PsnCandidate Selected, IPEndPoint Peer)> CheckCandidatesAsync(
            Socket socket, List<PsnCandidate> consoleCandidates, CancellationToken ct)
        {
            var requestId = RandomNumberGenerator.GetBytes(5);
            var request = BuildRequest(requestId);

            var targets = new List<(PsnCandidate Candidate, IPEndPoint EndPoint)>();
            foreach (var c in consoleCandidates)
                if (c.TryGetEndPoint(out var ep))
                    targets.Add((c, ep));
            if (targets.Count == 0)
                throw new PsnRemoteException("The console's candidate addresses contain no usable IPv4 address");

            var extra = 0;

            async Task SendToAllAsync()
            {
                foreach (var (candidate, ep) in targets)
                {
                    try { await socket.SendToAsync(request, SocketFlags.None, ep, ct); }
                    catch (SocketException ex)
                    {
                        _logger.LogDebug(ex, "Sending probe to {Candidate} failed", candidate);
                    }
                }
            }

            await SendToAllAsync();

            var buffer = new byte[1500];
            EndPoint any = new IPEndPoint(IPAddress.Any, 0);
            var tries = 0;

            while (true)
            {
                using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeoutCts.CancelAfter(500);

                SocketReceiveFromResult received;
                try
                {
                    received = await socket.ReceiveFromAsync(buffer, SocketFlags.None, any, timeoutCts.Token);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                {
                    if (++tries > MaxResendTries)
                        throw new PsnRemoteException(
                            "Candidate probing timed out: the console did not respond on any candidate address (network unreachable or UDP blocked by a firewall)");
                    _logger.LogDebug("Resending probes to all candidates, try {Try}", tries);
                    await SendToAllAsync();
                    continue;
                }

                if (received.RemoteEndPoint is not IPEndPoint remote || received.ReceivedBytes != PacketSize)
                    continue;

                var packet = buffer.AsSpan(0, PacketSize).ToArray();
                var type = BinaryPrimitives.ReadUInt32BigEndian(packet);

                // find the candidate matching this source; if none, treat it as a newly discovered address
                var index = targets.FindIndex(t => t.EndPoint.Equals(remote));
                if (index < 0)
                {
                    if (extra >= MaxExtraCandidates) continue;
                    extra++;
                    var derived = new PsnCandidate { Type = "DERIVED", Addr = remote.Address.ToString(), Port = remote.Port };
                    targets.Add((derived, remote));
                    index = targets.Count - 1;
                    _logger.LogInformation("Discovered new candidate {Candidate}", derived);
                }
                var (source, sourceEndPoint) = targets[index];

                if (type == MsgTypeReq)
                {
                    // the console is probing us: respond, and also send it a request
                    await socket.SendToAsync(BuildResponse(packet, remote), SocketFlags.None, remote, ct);
                    if (source.Type == "DERIVED")
                        await socket.SendToAsync(request, SocketFlags.None, remote, ct);
                    continue;
                }

                if (type != MsgTypeResp) continue;
                if (!packet.AsSpan(0x4b, 5).SequenceEqual(requestId))
                {
                    _logger.LogDebug("Ignoring response with unexpected request id from {Candidate}", source);
                    continue;
                }

                // both directions work; pin the socket to this peer
                await socket.ConnectAsync(sourceEndPoint, ct);
                return (source, sourceEndPoint);
            }
        }

        /// <summary>Keeps answering the console's probe requests for a period of time; the socket is already connected to the peer at this point.</summary>
        private async Task AnswerRequestsAsync(Socket socket, IPEndPoint peer, TimeSpan duration, CancellationToken ct)
        {
            var buffer = new byte[1500];
            using var windowCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            windowCts.CancelAfter(duration);
            try
            {
                while (true)
                {
                    var length = await socket.ReceiveAsync(buffer, SocketFlags.None, windowCts.Token);
                    if (length != PacketSize) continue;
                    if (BinaryPrimitives.ReadUInt32BigEndian(buffer) != MsgTypeReq) continue;
                    await socket.SendAsync(BuildResponse(buffer.AsSpan(0, PacketSize).ToArray(), peer), SocketFlags.None, ct);
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                // time window ended
            }
        }
    }
}
