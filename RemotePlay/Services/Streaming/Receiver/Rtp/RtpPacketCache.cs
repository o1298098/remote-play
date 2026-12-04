using System;
using System.Threading;

namespace RemotePlay.Services.Streaming.Receiver.Rtp
{
    /// <summary>
    /// 近期已发送 RTP 包的环形缓存，供 generic NACK / RTX 重传使用。
    /// </summary>
    internal sealed class RtpPacketCache
    {
        private readonly object _lock = new();
        private readonly Entry[] _entries;
        private readonly long _ttlTicks;
        private int _writeIndex;

        public RtpPacketCache(int capacity, TimeSpan ttl)
        {
            if (capacity < 8)
            {
                capacity = 8;
            }

            _entries = new Entry[capacity];
            _ttlTicks = (long)(ttl.TotalSeconds * System.Diagnostics.Stopwatch.Frequency);
        }

        public void Store(ushort sequenceNumber, uint timestamp, int payloadType, bool marker, byte[] payload)
        {
            if (payload == null || payload.Length == 0)
            {
                return;
            }

            var copy = new byte[payload.Length];
            System.Buffer.BlockCopy(payload, 0, copy, 0, payload.Length);
            long now = System.Diagnostics.Stopwatch.GetTimestamp();

            lock (_lock)
            {
                _entries[_writeIndex] = new Entry(sequenceNumber, timestamp, payloadType, marker, copy, now);
                _writeIndex = (_writeIndex + 1) % _entries.Length;
            }
        }

        public bool TryGet(ushort sequenceNumber, out CachedPacket packet)
        {
            long now = System.Diagnostics.Stopwatch.GetTimestamp();
            lock (_lock)
            {
                for (int i = 0; i < _entries.Length; i++)
                {
                    var entry = _entries[i];
                    if (entry.Payload == null || entry.SequenceNumber != sequenceNumber)
                    {
                        continue;
                    }

                    if (now - entry.StoredTicks > _ttlTicks)
                    {
                        packet = default;
                        return false;
                    }

                    packet = new CachedPacket(
                        entry.SequenceNumber,
                        entry.Timestamp,
                        entry.PayloadType,
                        entry.Marker,
                        entry.Payload);
                    return true;
                }
            }

            packet = default;
            return false;
        }

        private readonly struct Entry
        {
            public readonly ushort SequenceNumber;
            public readonly uint Timestamp;
            public readonly int PayloadType;
            public readonly bool Marker;
            public readonly byte[]? Payload;
            public readonly long StoredTicks;

            public Entry(ushort sequenceNumber, uint timestamp, int payloadType, bool marker, byte[] payload, long storedTicks)
            {
                SequenceNumber = sequenceNumber;
                Timestamp = timestamp;
                PayloadType = payloadType;
                Marker = marker;
                Payload = payload;
                StoredTicks = storedTicks;
            }
        }

        internal readonly struct CachedPacket
        {
            public readonly ushort SequenceNumber;
            public readonly uint Timestamp;
            public readonly int PayloadType;
            public readonly bool Marker;
            public readonly byte[] Payload;

            public CachedPacket(ushort sequenceNumber, uint timestamp, int payloadType, bool marker, byte[] payload)
            {
                SequenceNumber = sequenceNumber;
                Timestamp = timestamp;
                PayloadType = payloadType;
                Marker = marker;
                Payload = payload;
            }
        }
    }
}
