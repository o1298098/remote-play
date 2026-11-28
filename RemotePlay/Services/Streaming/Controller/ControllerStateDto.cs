namespace RemotePlay.Services.Streaming.Controller
{
    /// <summary>
    /// 浏览器合发送的完整手柄快照（最新状态覆盖）
    /// </summary>
    public sealed class ControllerStateDto
    {
        /// <summary>按键位掩码（不含 L2/R2，二者走扳机字段）</summary>
        public ulong Buttons { get; set; }

        public float LeftX { get; set; }
        public float LeftY { get; set; }
        public float RightX { get; set; }
        public float RightY { get; set; }

        /// <summary>模拟扳机 0~1</summary>
        public float L2 { get; set; }

        /// <summary>模拟扳机 0~1</summary>
        public float R2 { get; set; }

        /// <summary>数字 L2（键盘/虚拟键）优先于模拟值</summary>
        public bool DigitalL2 { get; set; }

        /// <summary>数字 R2（键盘/虚拟键）优先于模拟值</summary>
        public bool DigitalR2 { get; set; }

        public bool HasMotion { get; set; }
        public float GyroX { get; set; }
        public float GyroY { get; set; }
        public float GyroZ { get; set; }
        public float AccelX { get; set; }
        public float AccelY { get; set; }
        public float AccelZ { get; set; }
        public float OrientX { get; set; }
        public float OrientY { get; set; }
        public float OrientZ { get; set; }
        public float OrientW { get; set; } = 1f;

        /// <summary>触摸板槽位；null 表示本包不更新触摸</summary>
        public TouchpadSlotInput[]? Touches { get; set; }
    }
}
