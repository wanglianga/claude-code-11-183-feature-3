/**
 * 纪念杯音频引擎：分段流式播放器 + 「真正听到的标识」探针。
 *
 * 播放：按清单中的分段字节偏移，用 HTTP Range 逐段取回独立可解码的 MP3 分段，
 *      decodeAudioData 解码后以 AudioBufferSourceNode 精确衔接调度（纯 Web Audio 路径）。
 *      换杯 = 立刻中止在途请求并停掉全部已调度源，只有当前杯的分段会继续发声。
 * 探针：AnalyserNode 实时做 Goertzel 窄带检测，把「实际流经发声通路的标识」
 *      （杯号频率的三连哔）连同播放位置记录到 window.__audioProbe，
 *      供页面显示与端到端核对「杯号以真正听到的标识为准」。
 */

export interface StreamDescriptor {
  id: string;
  cupNo: number;
  title: string;
  durationSec: number;
  marker: { freqHz: number; positionsSec: number[] };
  stream: { url: string; sha256: string; totalBytes: number; segDurSec: number; offsets: number[] };
}

export interface ProbeEvent {
  t: number;
  type: 'load' | 'play' | 'pause' | 'seek' | 'switch' | 'sound-start' | 'marker' | 'ended' | 'denied';
  playSeq?: number;
  recId?: string;
  pos?: number;
  latencyMs?: number;
  detail?: string;
}

export interface LevelSample {
  t: number;
  rms: number;
  pos: number;
}

interface ScheduledSource {
  src: AudioBufferSourceNode;
  seg: number;
}

const MAX_CACHED_BUFFERS = 16;
const SCHEDULE_AHEAD_SEC = 15; // 预读窗口：宿主抖动时也不会欠载断声
const RMS_SOUND_THRESHOLD = 0.02;

function goertzelPower(data: Float32Array, freq: number, sampleRate: number): number {
  const n = data.length;
  const k = Math.round((freq * n) / sampleRate);
  const w = (2 * Math.PI * k) / n;
  const coeff = 2 * Math.cos(w);
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i += 1) {
    s0 = data[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  // 归一化：振幅 A 的正弦 ≈ A²
  return power / ((n / 2) * (n / 2));
}

class AudioEngine {
  private ctx: AudioContext | null = null;
  private input: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analysisBuf: Float32Array | null = null;

  /** 全部杯号 → 标识频率（含未授权的第三段，用于发现「串杯」泄漏）。 */
  markerFreqs: Record<string, number> = {};

  private current: StreamDescriptor | null = null;
  private generation = 0;
  private buffers = new Map<string, AudioBuffer>();
  private inFlight = new Map<string, Promise<AudioBuffer | null>>();
  private scheduled = new Map<number, ScheduledSource>();
  private fetchCtrl: AbortController | null = null;
  private schedulerTimer: number | null = null;

  private posBase = 0; // 名义播放位置（秒）
  private ctxTimeBase = 0;
  private nextSeg = 0;
  private playing = false;
  private playSeq = 0;
  private playRequestedAt = 0;
  private soundStartLoggedFor = 0;
  private lastDescId: string | null = null; // stop() 也不清除：跨页面重挂载仍能识别「换杯」
  private markerBlankUntil = 0; // 切换后短暂屏蔽标识检测，避免分析器缓冲尾帧被算作旧杯泄漏

  /** 换杯芯片点击后由页面设置：下一个解析完成的标签页自动开播（这次点击就是授权手势）。 */
  private autoPlayArmed = false;

  readonly events: ProbeEvent[] = [];
  readonly levels: LevelSample[] = [];
  private markerFrames: Record<string, number> = {};
  private markerCooling: Record<string, number> = {};
  private probeStarted = false;

  /* ---------------- 基础：AudioContext / 探针 ---------------- */

  /** 必须在用户手势里调用（点击「准许并播放」/ 换杯芯片）。 */
  ensureContext(): void {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    void ctx.resume();
    const input = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    input.connect(analyser);
    analyser.connect(ctx.destination);
    this.ctx = ctx;
    this.input = input;
    this.analyser = analyser;
    this.analysisBuf = new Float32Array(analyser.fftSize);
    this.startProbe();
  }

  private emit(ev: ProbeEvent): void {
    this.events.push(ev);
    if (this.events.length > 400) this.events.splice(0, this.events.length - 400);
  }

  private startProbe(): void {
    if (this.probeStarted) return;
    this.probeStarted = true;
    window.setInterval(() => this.probeTick(), 50);
  }

  private probeTick(): void {
    const ctx = this.ctx;
    const analyser = this.analyser;
    const buf = this.analysisBuf;
    if (!ctx || !analyser || !buf) return;
    analyser.getFloatTimeDomainData(buf);
    let energy = 0;
    for (let i = 0; i < buf.length; i += 1) energy += buf[i] * buf[i];
    const rms = Math.sqrt(energy / buf.length);
    const now = performance.now();
    const pos = this.position();

    this.levels.push({ t: now, rms, pos });
    if (this.levels.length > 400) this.levels.splice(0, this.levels.length - 400);

    // 「实际发声」判定：点击后首个 RMS 超阈帧。
    if (this.playing && rms > RMS_SOUND_THRESHOLD && this.soundStartLoggedFor !== this.playSeq) {
      this.soundStartLoggedFor = this.playSeq;
      this.emit({
        t: now,
        type: 'sound-start',
        playSeq: this.playSeq,
        recId: this.current?.id,
        pos,
        latencyMs: Math.round(now - this.playRequestedAt),
      });
    }

    // 标识检测：目标频率功率 vs 两侧保护频率功率（bed/噪声在宽带上平坦，比值趋 1）。
    if (now >= this.markerBlankUntil) {
      for (const [recId, freq] of Object.entries(this.markerFreqs)) {
        const p = goertzelPower(buf, freq, ctx.sampleRate);
        const guard = Math.max(
          goertzelPower(buf, freq * 0.87, ctx.sampleRate),
          goertzelPower(buf, freq * 1.15, ctx.sampleRate),
        );
        const active = p > 0.02 && p > 6 * guard;
        const cooling = this.markerCooling[recId] ?? 0;
        if (cooling > 0) {
          // 已上报过这声哔：抑制约 500ms，避免同一声哔重复计数。
          this.markerCooling[recId] = cooling - 1;
          this.markerFrames[recId] = 0;
        } else {
          const frames = active ? (this.markerFrames[recId] ?? 0) + 1 : 0;
          this.markerFrames[recId] = frames;
          if (frames >= 3) {
            // 连续 3 帧（≈150ms）确认一次标识；哔长 500ms，足够稳健。
            this.emit({ t: now, type: 'marker', recId, pos, playSeq: this.playSeq });
            this.markerCooling[recId] = 10;
            this.markerFrames[recId] = 0;
          }
        }
      }
    }
  }

  /* ---------------- 播放控制 ---------------- */

  position(): number {
    if (!this.ctx || !this.current) return this.posBase;
    if (!this.playing) return this.posBase;
    const pos = this.posBase + (this.ctx.currentTime - this.ctxTimeBase);
    return Math.max(0, Math.min(this.current.durationSec, pos));
  }

  isPlaying(): boolean {
    return this.playing;
  }

  currentId(): string | null {
    return this.current?.id ?? null;
  }

  currentPlaySeq(): number {
    return this.playSeq;
  }

  private stopAllSources(): void {
    for (const { src } of this.scheduled.values()) {
      try {
        src.stop();
      } catch {
        /* 未开始的源 stop 会抛错，忽略 */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.scheduled.clear();
  }

  private async ensureBuffer(desc: StreamDescriptor, seg: number): Promise<AudioBuffer | null> {
    const key = `${desc.id}:${seg}`;
    const cached = this.buffers.get(key);
    if (cached) {
      // LRU：重新插入到末尾
      this.buffers.delete(key);
      this.buffers.set(key, cached);
      return cached;
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const gen = this.generation;
    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const start = desc.stream.offsets[seg];
        const end = (desc.stream.offsets[seg + 1] ?? desc.stream.totalBytes) - 1;
        const res = await fetch(desc.stream.url, {
          credentials: 'same-origin',
          headers: { Range: `bytes=${start}-${end}`, 'X-Stage': 'audio-stream' },
          signal: this.fetchCtrl?.signal,
        });
        if (!res.ok) return null;
        const bytes = await res.arrayBuffer();
        if (gen !== this.generation || !this.ctx) return null;
        const buf = await this.ctx.decodeAudioData(bytes);
        if (gen !== this.generation) return null;
        this.buffers.set(key, buf);
        while (this.buffers.size > MAX_CACHED_BUFFERS) {
          const oldest = this.buffers.keys().next().value;
          if (oldest === undefined) break;
          this.buffers.delete(oldest);
        }
        return buf;
      } catch {
        return null; // AbortError / 网络错误：换杯或离线时静默丢弃
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, promise);
    return promise;
  }

  private scheduleAhead(): void {
    if (!this.playing || !this.current || !this.ctx || !this.input) return;
    const desc = this.current;
    const segDur = desc.stream.segDurSec;
    const segCount = desc.stream.offsets.length;
    const horizon = this.position() + SCHEDULE_AHEAD_SEC;
    const gen = this.generation;

    while (this.nextSeg < segCount && this.nextSeg * segDur < horizon) {
      const seg = this.nextSeg;
      this.nextSeg += 1;
      void this.ensureBuffer(desc, seg).then((buf) => {
        if (!buf || gen !== this.generation || !this.playing || this.current !== desc) return;
        if (!this.ctx || !this.input || this.scheduled.has(seg)) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.input);
        const startCtx = this.ctxTimeBase + (seg * segDur - this.posBase);
        const now = this.ctx.currentTime;
        if (startCtx <= now + 0.005) {
          const offset = Math.max(0, now - startCtx);
          if (offset >= buf.duration) return; // 该段已整体过去
          src.start(now + 0.01, offset);
        } else {
          src.start(startCtx);
        }
        this.scheduled.set(seg, { src, seg });
      });
    }

    if (this.position() >= desc.durationSec - 0.05 && this.playing) {
      this.pause();
      this.emit({ t: performance.now(), type: 'ended', recId: desc.id, pos: desc.durationSec });
    }
  }

  private playFrom(posSec: number): void {
    if (!this.current || !this.ctx) return;
    this.stopAllSources();
    this.playing = true;
    this.playSeq += 1;
    this.playRequestedAt = performance.now();
    this.posBase = Math.max(0, Math.min(posSec, this.current.durationSec));
    this.ctxTimeBase = this.ctx.currentTime + 0.08;
    this.nextSeg = Math.floor(this.posBase / this.current.stream.segDurSec);
    this.emit({
      t: this.playRequestedAt,
      type: 'play',
      playSeq: this.playSeq,
      recId: this.current.id,
      pos: this.posBase,
    });
    this.scheduleAhead();
    if (this.schedulerTimer !== null) window.clearInterval(this.schedulerTimer);
    this.schedulerTimer = window.setInterval(() => this.scheduleAhead(), 120);
  }

  /** 装入新的录音描述（换杯/首次进入）；会立即停掉旧声音并中止在途请求。 */
  load(desc: StreamDescriptor, opts: { autoplay?: boolean; startAt?: number } = {}): void {
    this.generation += 1;
    this.fetchCtrl?.abort();
    this.fetchCtrl = new AbortController();
    this.stopAllSources();
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    const isSwitch = this.lastDescId !== null && this.lastDescId !== desc.id;
    this.current = desc;
    this.lastDescId = desc.id;
    this.markerFreqs[desc.id] = desc.marker.freqHz;
    this.markerBlankUntil = performance.now() + 300;
    this.markerFrames = {};
    this.markerCooling = {};
    this.playing = false;
    this.posBase = opts.startAt ?? 0;
    this.nextSeg = Math.floor(this.posBase / desc.stream.segDurSec);
    this.emit({
      t: performance.now(),
      type: isSwitch ? 'switch' : 'load',
      recId: desc.id,
      pos: this.posBase,
      detail: isSwitch ? `切换到 ${desc.id}` : '装入',
    });
    if (opts.autoplay) this.playFrom(this.posBase);
  }

  play(): void {
    if (!this.current || this.playing) return;
    this.playFrom(this.posBase);
  }

  pause(): void {
    if (!this.playing) return;
    this.posBase = this.position();
    this.playing = false;
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.stopAllSources();
    this.emit({ t: performance.now(), type: 'pause', recId: this.current?.id, pos: this.posBase });
  }

  seek(posSec: number): void {
    if (!this.current) return;
    const target = Math.max(0, Math.min(posSec, this.current.durationSec - 0.1));
    this.emit({ t: performance.now(), type: 'seek', recId: this.current.id, pos: target, playSeq: this.playSeq });
    if (this.playing) {
      this.playFrom(target);
    } else {
      this.posBase = target;
    }
  }

  stop(): void {
    this.generation += 1;
    this.fetchCtrl?.abort();
    this.fetchCtrl = null;
    this.stopAllSources();
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.playing = false;
    this.current = null;
    this.posBase = 0;
  }

  /* ---------------- 页面手势配合 ---------------- */

  armAutoPlay(): void {
    this.autoPlayArmed = true;
  }

  /** 页面展示「未授权」时记录一条事件（harness 据此核对未获准段无任何媒体动作）。 */
  markDenied(detail: string): void {
    this.emit({ t: performance.now(), type: 'denied', detail });
  }

  consumeAutoPlay(): boolean {
    const armed = this.autoPlayArmed;
    this.autoPlayArmed = false;
    return armed;
  }

  probeSnapshot() {
    return {
      events: this.events.slice(),
      levels: this.levels.slice(),
      position: this.position(),
      playing: this.playing,
      current: this.current?.id ?? null,
      playSeq: this.playSeq,
    };
  }
}

/** 模块级单例：跨标签页导航保持同一个 AudioContext 与探针。 */
export const audioEngine = new AudioEngine();

declare global {
  interface Window {
    __audioProbe?: ReturnType<AudioEngine['probeSnapshot']> & { engine?: AudioEngine };
  }
}

// 供验证 harness 与页面日志读取的探针快照（每次调用实时生成）。
export function installProbeGlobal(): void {
  Object.defineProperty(window, '__audioProbe', {
    configurable: true,
    get: () => audioEngine.probeSnapshot(),
  });
}
