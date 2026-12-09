/**
 * 纪念杯录音 PCM 合成（纯函数、确定性、无依赖）。
 *
 * 三段 12 分钟「主人留言」共用的合成规则：
 *  - 背景：低音量三正弦音床（196 / 246.94 / 329.63 Hz，慢调幅），杯号仅做轻微失谐，
 *    保证全程有连续可听内容（供「是否真的在发声」的 RMS 判定）；
 *  - 标识：开头（t=2s）与两处已知位置（t=212s、t=506s）各放一段「三连哔」可听标识，
 *    标识频率按杯号区分（880 / 1174.66 / 1567.98 Hz），节奏相同（0.5s 响 + 0.25s 停 ×3），
 *    标识期间音床自动压低，保证标识在频域上绝对主导、可被 Goertzel 稳定检出；
 *  - 全部样本由全局时间 t 的解析式给出，与分段无关，因此跨段边界无相位跳变。
 *
 * 同一代码被三条路径复用：种子期串行生成、worker 线程并行生成、（测试中的）频谱核对。
 */

export const SAMPLE_RATE = 16_000;
export const SEGMENT_DUR_SEC = 10;
export const SEGMENTS_PER_RECORDING = 72; // 72 × 10s = 720s = 12 分钟
export const DURATION_SEC = SEGMENT_DUR_SEC * SEGMENTS_PER_RECORDING;
export const MP3_BITRATE_KBPS = 16;

/** 可听标识位置（秒）：开头 + 两处已知位置。均刻意避开 10s 分段边界。 */
export const MARKER_POSITIONS_SEC = [2, 212, 506] as const;

/** 杯号 → 标识频率（Hz）。彼此间隔 >390 Hz，且避开音床谐波，便于窄带检测。 */
export const CUP_MARKER_FREQ_HZ: Record<number, number> = {
  1: 880.0,
  2: 1174.66,
  3: 1567.98,
};

const BEEP_ON_SEC = 0.5;
const BEEP_OFF_SEC = 0.25;
const BEEP_COUNT = 3;
const MARKER_SPAN_SEC = BEEP_COUNT * BEEP_ON_SEC + (BEEP_COUNT - 1) * BEEP_OFF_SEC; // 2.0s
const EDGE_SEC = 0.008;

/** 背景音床：三正弦 + 慢调幅，全程非静音；开头 0.4s 淡入避免爆音。 */
function bedSample(cupNo: number, t: number): number {
  const detune = 1 + 0.002 * cupNo;
  const a = Math.sin(2 * Math.PI * 196 * detune * t) * (0.7 + 0.3 * Math.sin(2 * Math.PI * 0.25 * t));
  const b = Math.sin(2 * Math.PI * 246.94 * detune * t + 1.7 * Math.sin(2 * Math.PI * 0.11 * t)) * 0.7;
  const c = Math.sin(2 * Math.PI * 329.63 * detune * t) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.05 * t + cupNo));
  let s = 0.11 * a + 0.075 * b + 0.045 * c;
  if (t < 0.4) s *= t / 0.4;
  return s;
}

/** 标识门控包络：t 时刻处于某次「哔」内时返回 0..1（8ms 升余弦边沿），否则 0。 */
function markerGate(t: number, markerStart: number): number {
  const x = t - markerStart;
  if (x < 0 || x >= MARKER_SPAN_SEC) return 0;
  const period = BEEP_ON_SEC + BEEP_OFF_SEC;
  const inBeep = x % period;
  if (inBeep >= BEEP_ON_SEC) return 0;
  const g = Math.min(1, inBeep / EDGE_SEC, (BEEP_ON_SEC - inBeep) / EDGE_SEC);
  return 0.5 - 0.5 * Math.cos(Math.PI * g);
}

/** 全局时间 t 处的采样值（浮点，-1..1）。 */
export function synthSample(cupNo: number, t: number): number {
  const bed = bedSample(cupNo, t);
  let gate = 0;
  for (const pos of MARKER_POSITIONS_SEC) {
    const g = markerGate(t, pos);
    if (g > gate) gate = g;
  }
  if (gate <= 0) return bed;
  const freq = CUP_MARKER_FREQ_HZ[cupNo];
  const beep = 0.55 * gate * Math.sin(2 * Math.PI * freq * t);
  return bed * (1 - 0.8 * gate) + beep;
}

/** 合成第 segIdx 个 10 秒分段的 PCM（16kHz 单声道 Int16）。 */
export function synthSegmentPcm(cupNo: number, segIdx: number): Int16Array {
  const n = SAMPLE_RATE * SEGMENT_DUR_SEC;
  const out = new Int16Array(n);
  const t0 = segIdx * SEGMENT_DUR_SEC;
  for (let i = 0; i < n; i += 1) {
    const s = synthSample(cupNo, t0 + i / SAMPLE_RATE);
    const v = Math.round(s * 32767);
    out[i] = v > 32767 ? 32767 : v < -32767 ? -32767 : v;
  }
  return out;
}
