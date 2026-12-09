/**
 * 纪念杯录音生成器：三段各 12 分钟的 MP3（16kHz 单声道 16kbps，72×10s 独立分段串联）。
 *
 *  - 分段串联产物本身仍是一份标准 MP3 流（帧边界对齐），任何播放器可整段顺序播放；
 *  - 清单 audio-manifest.json 记录每段字节偏移，前端据此用 HTTP Range 精确取段流式播放；
 *  - 生成确定性：同一环境重复执行得到字节一致的文件；已生成且 SHA-256 匹配时跳过编码。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  CUP_MARKER_FREQ_HZ,
  DURATION_SEC,
  MARKER_POSITIONS_SEC,
  MP3_BITRATE_KBPS,
  SAMPLE_RATE,
  SEGMENT_DUR_SEC,
  SEGMENTS_PER_RECORDING,
} from './audio-pcm';
import { encodeSegment, type EncodeResult, type EncodeTask } from './audio-encode-worker';

export const AUDIO_MANIFEST_FILENAME = 'audio-manifest.json';

export interface AudioRecordingSpec {
  id: string;
  cupNo: number;
  title: string;
  file: string;
}

/** 展台上的三段留言（第三段不授权给亲友 guest）。 */
export const AUDIO_RECORDINGS: AudioRecordingSpec[] = [
  { id: 'rec-1', cupNo: 1, title: '① 号杯 · 给晓晓的叮嘱', file: 'audio/rec-1.mp3' },
  { id: 'rec-2', cupNo: 2, title: '② 号杯 · 给宁宁的家常', file: 'audio/rec-2.mp3' },
  { id: 'rec-3', cupNo: 3, title: '③ 号杯 · 只说给自己听的话', file: 'audio/rec-3.mp3' },
];

export interface AudioManifestRecording {
  id: string;
  cupNo: number;
  title: string;
  file: string;
  durationSec: number;
  sizeBytes: number;
  sha256: string;
  markerFreqHz: number;
  segmentOffsets: number[];
}

export interface AudioManifest {
  format: {
    codec: 'mp3';
    sampleRate: number;
    bitrateKbps: number;
    segmentDurSec: number;
    segmentsPerRecording: number;
    durationSec: number;
  };
  markerPositionsSec: number[];
  recordings: AudioManifestRecording[];
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function readAudioManifest(dataDir: string): AudioManifest | null {
  try {
    const raw = fs.readFileSync(path.join(dataDir, AUDIO_MANIFEST_FILENAME), 'utf8');
    return JSON.parse(raw) as AudioManifest;
  } catch {
    return null;
  }
}

/** 已有产物与清单一致（文件存在且哈希匹配）时直接复用，跳过重新编码。 */
function reusable(dataDir: string, manifest: AudioManifest | null): AudioManifest | null {
  if (!manifest || !Array.isArray(manifest.recordings) || manifest.recordings.length !== AUDIO_RECORDINGS.length) {
    return null;
  }
  for (const rec of manifest.recordings) {
    const file = path.join(dataDir, rec.file);
    if (!fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    if (buf.length !== rec.sizeBytes || sha256(buf) !== rec.sha256) return null;
  }
  return manifest;
}

/** worker 线程池并行编码全部 3×72 个分段；无 dist worker 时（tsx 开发态）退化为串行。 */
async function encodeAllSegments(): Promise<Map<string, Buffer>> {
  const workerFile = path.join(__dirname, 'audio-encode-worker.js');
  const results = new Map<string, Buffer>();
  const tasks: EncodeTask[] = [];
  for (const rec of AUDIO_RECORDINGS) {
    for (let seg = 0; seg < SEGMENTS_PER_RECORDING; seg += 1) {
      tasks.push({ cupNo: rec.cupNo, segIdx: seg });
    }
  }

  if (!fs.existsSync(workerFile)) {
    for (const t of tasks) {
      results.set(`${t.cupNo}:${t.segIdx}`, await encodeSegment(t.cupNo, t.segIdx));
    }
    return results;
  }

  // worker 是独立 V8 isolate，内存开销大；容器内存有限（约 1.5 GiB），池子保持小。
  const poolSize = Math.max(
    2,
    Math.min(Number(process.env.AUDIO_ENCODE_WORKERS) || 3, os.cpus().length - 1),
  );
  let cursor = 0;
  async function runWorker(): Promise<void> {
    while (cursor < tasks.length) {
      const task = tasks[cursor];
      cursor += 1;
      const data = await new Promise<Buffer>((resolve, reject) => {
        const w = new Worker(workerFile, { workerData: task });
        w.once('message', (msg: EncodeResult) => {
          if (msg.error) reject(new Error(`segment ${task.cupNo}:${task.segIdx}: ${msg.error}`));
          else if (msg.data) resolve(Buffer.from(msg.data));
          else reject(new Error(`segment ${task.cupNo}:${task.segIdx}: empty result`));
        });
        w.once('error', reject);
      });
      results.set(`${task.cupNo}:${task.segIdx}`, data);
    }
  }
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

export interface GeneratedAudio {
  manifest: AudioManifest;
  reused: boolean;
  encodeMs: number;
}

export async function generateAudioContent(dataDir: string): Promise<GeneratedAudio> {
  fs.mkdirSync(path.join(dataDir, 'audio'), { recursive: true });

  const cached = reusable(dataDir, readAudioManifest(dataDir));
  if (cached) return { manifest: cached, reused: true, encodeMs: 0 };

  const t0 = Date.now();
  const segments = await encodeAllSegments();

  const recordings: AudioManifestRecording[] = [];
  for (const spec of AUDIO_RECORDINGS) {
    const parts: Buffer[] = [];
    const offsets: number[] = [];
    let cursorBytes = 0;
    for (let seg = 0; seg < SEGMENTS_PER_RECORDING; seg += 1) {
      const data = segments.get(`${spec.cupNo}:${seg}`);
      if (!data) throw new Error(`缺少分段 ${spec.id}#${seg}`);
      offsets.push(cursorBytes);
      parts.push(data);
      cursorBytes += data.length;
    }
    const fileBuf = Buffer.concat(parts);
    fs.writeFileSync(path.join(dataDir, spec.file), fileBuf);
    recordings.push({
      id: spec.id,
      cupNo: spec.cupNo,
      title: spec.title,
      file: spec.file,
      durationSec: DURATION_SEC,
      sizeBytes: fileBuf.length,
      sha256: sha256(fileBuf),
      markerFreqHz: CUP_MARKER_FREQ_HZ[spec.cupNo],
      segmentOffsets: offsets,
    });
  }

  const manifest: AudioManifest = {
    format: {
      codec: 'mp3',
      sampleRate: SAMPLE_RATE,
      bitrateKbps: MP3_BITRATE_KBPS,
      segmentDurSec: SEGMENT_DUR_SEC,
      segmentsPerRecording: SEGMENTS_PER_RECORDING,
      durationSec: DURATION_SEC,
    },
    markerPositionsSec: [...MARKER_POSITIONS_SEC],
    recordings,
  };
  fs.writeFileSync(
    path.join(dataDir, AUDIO_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return { manifest, reused: false, encodeMs: Date.now() - t0 };
}
