using RemotePlay.Services.Session;
using System.Buffers.Binary;
using System.Net.Sockets;
using System.Threading.Channels;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>
    /// Session control connection for remote play via PSN: reassembles control messages received over RUDP into a byte stream,
    /// and handles acknowledgements, retransmission and heartbeat keep-alive.
    /// </summary>
    internal sealed class PsnRudpCtrlConnection : ISessionControlConnection
    {
        /// <summary>The console ends the session if it gets no heartbeat reply within 30 seconds; after receiving one heartbeat request, resend proactively at this interval</summary>
        private const int HeartbeatIntervalMs = 4950;
        /// <summary>Give up after this long without receiving a valid packet</summary>
        private const int ReceiveErrorLimitMs = 10_000;
        private const ushort HeartbeatReplyType = 0x01FE;

        private readonly PsnRudp _rudp;
        private readonly ILogger _logger;
        private readonly Channel<byte[]> _incoming = Channel.CreateUnbounded<byte[]>();
        private readonly CancellationTokenSource _cts = new();
        private readonly CtrlStream _stream;
        private Task? _receiveTask;
        private Task? _maintenanceTask;
        private long _lastHeartbeatMs;
        private volatile bool _closed;

        public PsnRudpCtrlConnection(PsnRudp rudp, ILogger logger)
        {
            _rudp = rudp;
            _logger = logger;
            _stream = new CtrlStream(this);
        }

        public bool Connected => !_closed;
        public bool IsRudp => true;
        public Stream GetStream() => _stream;

        /// <summary>Starts background send/receive. Call after the control request's response has been fully read and acknowledged.</summary>
        public void Start()
        {
            _receiveTask = Task.Run(() => ReceiveLoopAsync(_cts.Token));
            _maintenanceTask = Task.Run(() => MaintenanceLoopAsync(_cts.Token));
        }

        public void Close()
        {
            if (_closed) return;
            _closed = true;
            try { _cts.Cancel(); } catch (ObjectDisposedException) { }
            _incoming.Writer.TryComplete();
        }

        public void Dispose()
        {
            Close();
            _cts.Dispose();
        }

        // ------------------------------------------------------------------
        // Receive
        // ------------------------------------------------------------------

        private async Task ReceiveLoopAsync(CancellationToken ct)
        {
            long errorSinceMs = 0;
            try
            {
                while (!ct.IsCancellationRequested)
                {
                    PsnRudpMessage? message;
                    try
                    {
                        message = await _rudp.ReceiveBlockingAsync(ct);
                        if (message == null) throw new SocketException((int)SocketError.MessageSize);
                        errorSinceMs = 0;
                    }
                    catch (SocketException ex)
                    {
                        var now = Environment.TickCount64;
                        if (errorSinceMs == 0)
                        {
                            _logger.LogWarning("PSN ctrl: receive failed, skipping ({Message})", ex.Message);
                            errorSinceMs = now;
                        }
                        else if (now - errorSinceMs >= ReceiveErrorLimitMs)
                        {
                            _logger.LogError("PSN ctrl: no valid data received for {Ms} ms, giving up", ReceiveErrorLimitMs);
                            break;
                        }
                        await Task.Delay(50, ct);
                        continue;
                    }

                    if (!await HandleAsync(message, ct))
                        break;
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                _logger.LogError(ex, "PSN ctrl: receive loop error");
            }
            finally
            {
                Close();
            }
        }

        /// <summary>Handles all messages in one datagram; returns false if the peer has ended the connection</summary>
        private async Task<bool> HandleAsync(PsnRudpMessage datagram, CancellationToken ct)
        {
            var remoteCounter = datagram.RemoteCounter;
            for (var m = datagram; m != null; m = m.SubMessage)
            {
                if (m.Data.Length < 4 && m.Subtype != 0xC0)
                {
                    _logger.LogDebug("PSN ctrl: message too short, skipping (subtype 0x{Subtype:X2})", m.Subtype);
                    continue;
                }

                switch (m.Subtype)
                {
                    case 0x12:
                    case 0x26:
                    case 0x36:
                    case 0x02:
                        // the first three also carry an acknowledgement of our messages ahead of the control message
                        if (m.Subtype != 0x02)
                            _rudp.AcknowledgeUpTo(BinaryPrimitives.ReadUInt16BigEndian(m.Data.AsSpan(2)));
                        await _rudp.SendAckAsync(remoteCounter, ct);
                        Enqueue(m.Data, DataOffset(m.Subtype));
                        break;

                    case 0x24:
                        _rudp.AcknowledgeUpTo(BinaryPrimitives.ReadUInt16BigEndian(m.Data.AsSpan(2)));
                        break;

                    case 0xC0:
                        _logger.LogInformation("PSN ctrl: received FINISH, the console ended the control connection");
                        return false;

                    default:
                        _logger.LogDebug("PSN ctrl: unknown message type 0x{Type:X4}", m.Type);
                        await _rudp.SendAckAsync(remoteCounter, ct);
                        Enqueue(m.Data, 4);
                        break;
                }
            }
            return true;
        }

        private static int DataOffset(byte subtype) => subtype switch
        {
            0x12 => 8,
            0x26 => 6,
            _ => 2
        };

        /// <summary>After offset the data should be exactly one control message (8-byte header + payload); accept it only if it matches</summary>
        private void Enqueue(byte[] data, int offset)
        {
            if (data.Length < offset + 8) return;
            var payloadSize = BinaryPrimitives.ReadUInt32BigEndian(data.AsSpan(offset));
            if (data.Length - offset - 8 != payloadSize) return;
            _incoming.Writer.TryWrite(data.AsSpan(offset).ToArray());
        }

        // ------------------------------------------------------------------
        // Retransmission and heartbeat
        // ------------------------------------------------------------------

        private async Task MaintenanceLoopAsync(CancellationToken ct)
        {
            try
            {
                while (!ct.IsCancellationRequested)
                {
                    await Task.Delay(100, ct);

                    if (!await _rudp.ResendPendingAsync(ct))
                    {
                        _logger.LogError("PSN ctrl: a message was resent many times without acknowledgement, connection is unusable");
                        Close();
                        return;
                    }

                    var last = Interlocked.Read(ref _lastHeartbeatMs);
                    if (last != 0 && Environment.TickCount64 - last >= HeartbeatIntervalMs)
                    {
                        await WriteMessageAsync(BuildEmptyMessage(HeartbeatReplyType), ct);
                    }
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                _logger.LogError(ex, "PSN ctrl: maintenance loop error");
                Close();
            }
        }

        private static byte[] BuildEmptyMessage(ushort type)
        {
            var buffer = new byte[8];
            BinaryPrimitives.WriteUInt16BigEndian(buffer.AsSpan(4), type);
            return buffer;
        }

        // ------------------------------------------------------------------
        // Send
        // ------------------------------------------------------------------

        private async Task WriteMessageAsync(byte[] message, CancellationToken ct)
        {
            if (_closed) throw new IOException("PSN control connection is closed");
            if (message.Length >= 6
                && BinaryPrimitives.ReadUInt16BigEndian(message.AsSpan(4)) == HeartbeatReplyType)
                Interlocked.Exchange(ref _lastHeartbeatMs, Environment.TickCount64);
            await _rudp.SendCtrlMessageAsync(message, ct);
        }

        // ------------------------------------------------------------------
        // Wrap the message queue as a Stream
        // ------------------------------------------------------------------

        private sealed class CtrlStream : Stream
        {
            private readonly PsnRudpCtrlConnection _owner;
            private byte[] _current = Array.Empty<byte>();
            private int _position;

            public CtrlStream(PsnRudpCtrlConnection owner) => _owner = owner;

            public override bool CanRead => true;
            public override bool CanSeek => false;
            public override bool CanWrite => true;
            public override long Length => throw new NotSupportedException();
            public override long Position
            {
                get => throw new NotSupportedException();
                set => throw new NotSupportedException();
            }

            public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
            {
                if (buffer.Length == 0) return 0;
                if (_position >= _current.Length)
                {
                    try
                    {
                        _current = await _owner._incoming.Reader.ReadAsync(cancellationToken);
                        _position = 0;
                    }
                    catch (ChannelClosedException)
                    {
                        return 0;
                    }
                }

                var count = Math.Min(buffer.Length, _current.Length - _position);
                _current.AsMemory(_position, count).CopyTo(buffer);
                _position += count;
                return count;
            }

            public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
                ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

            public override int Read(byte[] buffer, int offset, int count) =>
                ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();

            public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
                _owner.WriteMessageAsync(buffer.AsSpan(offset, count).ToArray(), cancellationToken);

            public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) =>
                new(_owner.WriteMessageAsync(buffer.ToArray(), cancellationToken));

            public override void Write(byte[] buffer, int offset, int count) =>
                _owner.WriteMessageAsync(buffer.AsSpan(offset, count).ToArray(), CancellationToken.None).GetAwaiter().GetResult();

            public override void Flush() { }
            public override Task FlushAsync(CancellationToken cancellationToken) => Task.CompletedTask;
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
        }
    }
}
