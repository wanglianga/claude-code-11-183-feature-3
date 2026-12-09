/**
 * MP3 分段编码 worker：每个 10s 分段用全新的 Mp3Encoder 独立编码，
 * 使每个分段成为可独立 decodeAudioData 的合法 MP3 流（分段边界即帧边界），
 * 前端按清单中的字节偏移用 HTTP Range 精确取段、逐段解码播放。
 *
 * 仅在 dist 形态下被 audio-content.ts 以 worker_threads 启动；
 * 源码（tsx）形态下由生成器退化为进程内串行编码（同一 encodeSegment）。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { synthSegmentPcm, SAMPLE_RATE, MP3_BITRATE_KBPS } from './audio-pcm';
import { loadLamejs } from './lamejs-load';

export interface EncodeTask {
  cupNo: number;
  segIdx: number;
}

export interface EncodeResult {
  segIdx: number;
  data?: Buffer;
  error?: string;
}

/** 编码一个 10s 分段为独立 MP3 流（worker 与串行路径共用）。 */
export async function encodeSegment(cupNo: number, segIdx: number): Promise<Buffer> {
  const { Mp3Encoder } = await loadLamejs();
  const pcm = synthSegmentPcm(cupNo, segIdx);
  const enc = new Mp3Encoder(1, SAMPLE_RATE, MP3_BITRATE_KBPS);
  const parts: Buffer[] = [];
  const CHUNK = 576 * 40; // MPEG-2  granule = 576 样本
  for (let off = 0; off < pcm.length; off += CHUNK) {
    const d = enc.encodeBuffer(pcm.subarray(off, Math.min(off + CHUNK, pcm.length)));
    if (d.length) parts.push(Buffer.from(d));
  }
  const tail = enc.flush();
  if (tail.length) parts.push(Buffer.from(tail));
  return Buffer.concat(parts);
}

async function main(): Promise<void> {
  const task = workerData as EncodeTask;
  try {
    const data = await encodeSegment(task.cupNo, task.segIdx);
    parentPort?.postMessage({ segIdx: task.segIdx, data } satisfies EncodeResult);
  } catch (err) {
    parentPort?.postMessage({ segIdx: task.segIdx, error: String((err as Error)?.stack || err) } satisfies EncodeResult);
  }
}

if (workerData && typeof workerData.segIdx === 'number') {
  void main();
}
