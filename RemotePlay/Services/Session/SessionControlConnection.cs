using System.Net.Sockets;

namespace RemotePlay.Services.Session
{
    /// <summary>
    /// Session control connection: a TCP connection on the LAN, or a stream of control messages over RUDP when going through PSN remote.
    /// Upper layers only care about "read by bytes, write whole control messages".
    /// </summary>
    internal interface ISessionControlConnection : IDisposable
    {
        bool Connected { get; }

        /// <summary>Whether this goes through PSN (RUDP). The two differ slightly in details such as the heartbeat response payload.</summary>
        bool IsRudp { get; }

        /// <summary>
        /// Reads are a byte stream; each Write must be exactly one whole control message (8-byte message header + payload).
        /// </summary>
        Stream GetStream();

        void Close();
    }

    internal sealed class TcpSessionControlConnection : ISessionControlConnection
    {
        private readonly TcpClient _client;

        public TcpSessionControlConnection(TcpClient client) => _client = client;

        public bool Connected => _client.Connected;
        public bool IsRudp => false;
        public Stream GetStream() => _client.GetStream();
        public void Close() => _client.Close();
        public void Dispose() => _client.Dispose();
    }
}
