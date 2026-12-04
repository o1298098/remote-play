using Microsoft.Extensions.Logging;

namespace RemotePlay.Utils
{
    /// <summary>
    /// FEC 恢复工具 - 基于固定长度 Reed-Solomon shard
    /// </summary>
    public static class FecRecovery
    {
        /// <summary>
        /// 计算对齐大小（模拟 pyjerasure.align_size）
        /// 采用 8 字节对齐（w=8）
        /// </summary>
        public static int AlignSize(int maxSize)
        {
            return (maxSize + 7) & ~7;
        }

        /// <summary>
        /// 尝试恢复缺失的包。
        /// </summary>
        /// <param name="packets">包列表（缺失位置为空数组）</param>
        /// <param name="missingIndices">缺失的包索引列表</param>
        /// <param name="unitsSrc">源包数量</param>
        /// <param name="unitsFec">FEC 包数量</param>
        /// <param name="logger">日志记录器</param>
        /// <param name="unitSize">固定 unit 长度；>0 时按该长度写回，禁止 rstrip(0)</param>
        public static bool TryRecover(
            List<byte[]> packets,
            List<int> missingIndices,
            int unitsSrc,
            int unitsFec,
            ILogger logger,
            int unitSize = 0)
        {
            if (missingIndices == null || missingIndices.Count == 0)
                return false;

            if (missingIndices.Count > unitsFec)
            {
                logger.LogWarning("⚠️ Insufficient FEC: {Missing} packets missing but only {Fec} FEC packets",
                    missingIndices.Count, unitsFec);
                return false;
            }

            int maxSize = unitSize > 0 ? unitSize : 0;
            if (maxSize == 0)
            {
                for (int i = 0; i < packets.Count; i++)
                {
                    if (packets[i] != null && packets[i].Length > 0)
                    {
                        maxSize = Math.Max(maxSize, packets[i].Length);
                    }
                }
            }

            if (maxSize == 0)
            {
                logger.LogWarning("⚠️ All packets are empty, cannot perform FEC recovery");
                return false;
            }

            int alignedSize = AlignSize(maxSize);
            int totalUnits = unitsSrc + unitsFec;
            var shards = new byte[totalUnits][];
            var shardPresent = new bool[totalUnits];

            for (int i = 0; i < totalUnits && i < packets.Count; i++)
            {
                var pkt = packets[i];
                if (pkt != null && pkt.Length > 0)
                {
                    shards[i] = new byte[alignedSize];
                    Buffer.BlockCopy(pkt, 0, shards[i], 0, Math.Min(pkt.Length, alignedSize));
                    shardPresent[i] = true;
                }
                else
                {
                    shards[i] = new byte[alignedSize];
                    shardPresent[i] = false;
                }
            }

            for (int i = 0; i < totalUnits; i++)
            {
                if (shards[i] == null)
                {
                    shards[i] = new byte[alignedSize];
                    shardPresent[i] = false;
                }
            }

            try
            {
                logger.LogDebug("🧩 Attempting FEC decode: {Missing} missing packets, aligned size {Size}, source {Src}, FEC {Fec}",
                    missingIndices.Count, alignedSize, unitsSrc, unitsFec);

                var codec = ReedSolomon.NET.ReedSolomon.Create(unitsSrc, unitsFec);
                codec.DecodeMissing(shards, shardPresent, 0, alignedSize);

                bool anyRestored = false;
                int writeLen = unitSize > 0 ? unitSize : alignedSize;
                foreach (int index in missingIndices)
                {
                    if (index < 0 || index >= shards.Length || index >= packets.Count)
                    {
                        continue;
                    }

                    var restored = shards[index];
                    var output = new byte[writeLen];
                    Buffer.BlockCopy(restored, 0, output, 0, Math.Min(writeLen, restored.Length));
                    packets[index] = output;
                    anyRestored = true;
                }

                if (anyRestored)
                {
                    logger.LogDebug("✅ FEC recovered {Count} missing packets", missingIndices.Count);
                    return true;
                }

                logger.LogWarning("⚠️ FEC decode recovered no packets");
                return false;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "❌ FEC recovery failed");
                return false;
            }
        }
    }
}
