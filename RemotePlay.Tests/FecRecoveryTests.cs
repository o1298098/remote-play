using RemotePlay.Utils;
using Xunit;
using Microsoft.Extensions.Logging.Abstractions;

namespace RemotePlay.Tests
{
    public class FecRecoveryTests
    {
        [Fact]
        public void TryRecover_WritesFixedLengthShardWithoutRstrip()
        {
            const int unitSize = 32;
            var source0 = new byte[unitSize];
            var source1 = new byte[unitSize];
            var fec0 = new byte[unitSize];

            for (int i = 0; i < unitSize; i++)
            {
                source0[i] = (byte)(i + 1);
                source1[i] = (byte)(100 + i);
            }
            // 合法压缩尾零：末尾几个字节为 0，rstrip 会错误截断
            source0[^3] = 0;
            source0[^2] = 0;
            source0[^1] = 0;

            var codec = ReedSolomon.NET.ReedSolomon.Create(2, 1);
            var shards = new[] { source0, source1, fec0 };
            codec.EncodeParity(shards, 0, unitSize);

            // 缺失 source1，用 FEC 恢复
            var packets = new List<byte[]>
            {
                (byte[])source0.Clone(),
                Array.Empty<byte>(),
                (byte[])fec0.Clone()
            };
            var missing = new List<int> { 1 };

            bool ok = FecRecovery.TryRecover(
                packets,
                missing,
                unitsSrc: 2,
                unitsFec: 1,
                NullLogger.Instance,
                unitSize);

            Assert.True(ok);
            Assert.Equal(unitSize, packets[1].Length);
            Assert.Equal(source1, packets[1]);
        }
    }
}
