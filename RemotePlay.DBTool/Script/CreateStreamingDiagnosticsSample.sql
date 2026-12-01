-- 串流诊断自动采集表（也可由服务在开关开启时 CREATE IF NOT EXISTS）
CREATE TABLE IF NOT EXISTS t_streaming_diagnostics_sample (
    id character varying(50) NOT NULL,
    session_id character varying(80) NOT NULL,
    source character varying(20) NOT NULL,
    captured_at timestamp with time zone NOT NULL,
    queue_age_avg_ms double precision NULL,
    queue_age_max_ms double precision NULL,
    queue_depth integer NULL,
    queue_depth_max integer NULL,
    send_video_max_ms double precision NULL,
    frames_window integer NULL,
    bitrate_kbps double precision NULL,
    dropped_total bigint NULL,
    waiting_for_idr boolean NULL,
    rtp_clock_ms double precision NULL,
    wall_clock_ms double precision NULL,
    timeline_drift_ms double precision NULL,
    jitter_buffer_ms double precision NULL,
    rtp_jitter_ms double precision NULL,
    decode_fps double precision NULL,
    present_fps double precision NULL,
    jitter_buffer_target_ms double precision NULL,
    playout_delay_hint_ms double precision NULL,
    video_waiting boolean NULL,
    waiting_event_count double precision NULL,
    document_hidden boolean NULL,
    video_ready_state double precision NULL,
    video_paused boolean NULL,
    packets_lost double precision NULL,
    frames_dropped double precision NULL,
    freeze_count double precision NULL,
    nack_count double precision NULL,
    frame_width double precision NULL,
    frame_height double precision NULL,
    decoder character varying(120) NULL,
    codec character varying(80) NULL,
    connection_state character varying(40) NULL,
    extra jsonb NULL,
    CONSTRAINT pk_t_streaming_diagnostics_sample PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS ix_stream_diag_session_time
    ON t_streaming_diagnostics_sample (session_id, captured_at);
CREATE INDEX IF NOT EXISTS ix_stream_diag_captured_at
    ON t_streaming_diagnostics_sample (captured_at);
CREATE INDEX IF NOT EXISTS ix_stream_diag_source_time
    ON t_streaming_diagnostics_sample (source, captured_at);

-- 已有库升级：RTP 时间线对照字段
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS rtp_clock_ms double precision NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS wall_clock_ms double precision NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS timeline_drift_ms double precision NULL;

-- 已有库升级：waiting / jitterBufferTarget / playoutDelayHint
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS jitter_buffer_target_ms double precision NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS playout_delay_hint_ms double precision NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS video_waiting boolean NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS waiting_event_count double precision NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS document_hidden boolean NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS video_ready_state double precision NULL;
ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS video_paused boolean NULL;
