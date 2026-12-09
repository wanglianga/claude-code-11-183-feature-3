/**
 * 实物标签音频页（/t/:uid）：扫码进入的落点。
 *
 *  - 标签只负责找到材料；能否播放由服务端按当前登录亲友的权限实时决定；
 *  - 错配标签显示「待核」，每 5s 自动重查，保管人复核后原地变为可播；
 *  - 首次播放必须经一次明确点击（浏览器自动播放策略要求的手势），
 *    换杯芯片的点击本身就是下一只杯的授权手势（自动开播）；
 *  - 页面把「真正听到的标识」（杯号频率三连哔）实时列出，供核对杯号。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AudioStandResponse, type TagResolveResponse, type UserInfo } from '../api';
import { audioEngine, installProbeGlobal, type ProbeEvent } from '../audio/engine';

installProbeGlobal();

interface Props {
  uid: string;
  me: UserInfo;
  onNavigate: (path: string) => void;
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const CUP_NAME: Record<number, string> = { 1: '① 号杯', 2: '② 号杯', 3: '③ 号杯' };

export default function TagAudioPage({ uid, me, onNavigate }: Props) {
  const [resolved, setResolved] = useState<TagResolveResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stand, setStand] = useState<AudioStandResponse | null>(null);
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [heard, setHeard] = useState<ProbeEvent[]>([]);
  const resolvedRef = useRef<TagResolveResponse | null>(null);
  resolvedRef.current = resolved;

  const resolve = useCallback(async () => {
    try {
      const r = await api.resolveTag(uid);
      setResolved(r);
      setError(null);
      return r;
    } catch (err) {
      setError(err instanceof Error ? err.message : '标签解析失败');
      return null;
    }
  }, [uid]);

  // 首次解析 + 展台清单（换杯芯片用）。
  useEffect(() => {
    audioEngine.stop();
    setResolved(null);
    setError(null);
    void (async () => {
      const r = await resolve();
      // 换杯芯片点击进入：这次点击就是授权手势，直接开播。
      if (r && r.status === 'ok' && r.canPlay && audioEngine.consumeAutoPlay()) {
        audioEngine.ensureContext();
        audioEngine.load(r.recording, { autoplay: true });
      }
      if (r && r.status === 'ok' && !r.canPlay) {
        audioEngine.markDenied(`标签 ${uid} 对应录音未授权给当前账号`);
      }
    })();
    api.audioStand().then((s) => {
      setStand(s);
      // 全部杯号的标识频率交给探针：用于检出「换杯后仍有旧杯声音」的串杯泄漏。
      for (const r of s.recordings) audioEngine.markerFreqs[r.id] = r.markerFreqHz;
    }).catch(() => undefined);
    return () => audioEngine.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // 待核状态：每 5s 自动重查，保管人复核后原地变为可播。
  useEffect(() => {
    if (resolved?.status !== 'pending_review') return;
    const t = window.setInterval(() => void resolve(), 5000);
    return () => window.clearInterval(t);
  }, [resolved?.status, resolve]);

  // 播放位置与「听到的标识」轮询（仅刷新展示，不影响引擎）。
  useEffect(() => {
    const t = window.setInterval(() => {
      setPosition(audioEngine.position());
      setPlaying(audioEngine.isPlaying());
      setHeard(audioEngine.events.filter((e) => e.type === 'marker').slice(-6).reverse());
    }, 250);
    return () => window.clearInterval(t);
  }, []);

  const startPlay = () => {
    const r = resolvedRef.current;
    if (!r || r.status !== 'ok' || !r.canPlay) return;
    audioEngine.ensureContext();
    if (audioEngine.currentId() === r.recording.id) {
      audioEngine.play();
    } else {
      audioEngine.load(r.recording, { autoplay: true });
    }
  };

  const switchCup = (targetUid: string) => {
    if (targetUid === uid) return;
    audioEngine.armAutoPlay();
    onNavigate(`/t/${targetUid}`);
  };

  const cupNameOf = (recId?: string) => {
    const rec = stand?.recordings.find((x) => x.id === recId);
    return rec ? CUP_NAME[rec.cupNo] ?? `${rec.cupNo} 号杯` : recId ?? '—';
  };

  /* ---------------- 各状态渲染 ---------------- */

  let body: React.ReactNode;
  if (error) {
    body = <div className="empty-state"><span className="big">⚠️</span>{error}</div>;
  } else if (!resolved) {
    body = <div className="empty-state"><span className="big">🏷️</span>正在解析标签 <code className="mono">{uid}</code> …</div>;
  } else if (resolved.status === 'pending_review') {
    body = (
      <div className="panel">
        <div className="panel-head"><h2>⚠️ 标签待核</h2><span className="tag tag-pending">pending_review</span></div>
        <p className="panel-desc">
          {resolved.mismatchNote}。错配标签在保管人核对前不会开放播放，本页每 5 秒自动重查。
        </p>
        <div className="empty-state"><span className="big">🔍</span>等待保管人核对标签 <code className="mono">{uid}</code> …</div>
      </div>
    );
  } else if (resolved.status === 'disabled') {
    body = (
      <div className="panel">
        <div className="panel-head"><h2>标签已停用</h2></div>
        <div className="empty-state"><span className="big">🚫</span>这枚标签已被保管人停用。</div>
      </div>
    );
  } else if (!resolved.canPlay) {
    body = (
      <div className="panel">
        <div className="panel-head"><h2>{resolved.tag.label}</h2><span className="tag tag-locked">未授权</span></div>
        <p className="panel-desc">
          标签找到了材料《{resolved.recording.title}》（{fmtClock(resolved.recording.durationSec)}），
          但这段录音没有授权给 {me.displayName}。页面不会发起任何媒体请求。
        </p>
        <div className="empty-state"><span className="big">🔒</span>这段留言只属于被授权的人。</div>
      </div>
    );
  } else {
    const rec = resolved.recording;
    const dur = rec.durationSec;
    return (
      <div className="console-grid">
        <section className="panel">
          <div className="panel-head">
            <h2>{resolved.tag.label}</h2>
            <span className="spacer" />
            <span className={`tag ${playing ? 'tag-approved' : 'tag-pending'}`}>{playing ? '▶ 播放中' : '已暂停'}</span>
          </div>
          <p className="panel-desc">
            《{rec.title}》 · {fmtClock(dur)} · 标识位置：{rec.marker.positionsSec.map((p) => fmtClock(p)).join(' / ')}
          </p>

          <div className="player-row">
            {!playing ? (
              <button className="btn btn-primary" onClick={startPlay}>▶ 准许并播放</button>
            ) : (
              <button className="btn btn-ghost" onClick={() => audioEngine.pause()}>⏸ 暂停</button>
            )}
            <div className="player-pos mono">{fmtClock(position)} / {fmtClock(dur)}</div>
          </div>
          <div className="player-track" aria-label="播放进度">
            <div className="player-fill" style={{ width: `${Math.min(100, (position / dur) * 100).toFixed(2)}%` }} />
          </div>

          <div className="chip-row">
            <span className="chip-label">跳转：</span>
            <button className="chip" onClick={() => audioEngine.seek(0)}>⏮ 回到开头</button>
            {rec.marker.positionsSec.map((p) => (
              <button key={p} className="chip" onClick={() => audioEngine.seek(p)}>
                {p === rec.marker.positionsSec[0] ? '开头标识' : `${fmtClock(p)} 标识`}
              </button>
            ))}
          </div>

          <div className="chip-row">
            <span className="chip-label">换杯：</span>
            {(stand?.tags ?? []).map((t) => (
              <button
                key={t.uid}
                className={`chip ${t.uid === uid ? 'chip-active' : ''}`}
                title={t.status === 'pending_review' ? '待核' : undefined}
                onClick={() => switchCup(t.uid)}
              >
                {t.label}
                {t.status === 'pending_review' ? ' ·待核' : ''}
              </button>
            ))}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head"><h2>👂 真正听到的标识</h2><span className="spacer" /><span className="tag tag-approved">实时</span></div>
          <p className="panel-desc">
            分析器对发声通路做窄带检测：只有实际流经扬声器通路的杯号标识才会出现在这里，用它核对杯号。
          </p>
          {heard.length === 0 ? (
            <div className="empty-state"><span className="big">…</span>还没有听到标识，播放到标识位置试试。</div>
          ) : (
            <div className="request-list">
              {heard.map((e, i) => (
                <div className="request-card" key={`${e.t}-${i}`}>
                  <span style={{ fontSize: 22 }}>🔔</span>
                  <div className="r-main">
                    <b>{cupNameOf(e.recId)}</b>
                    <div className="r-meta">播放位置 {fmtClock(e.pos ?? 0)} · 第 {e.playSeq} 次播放</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="console-grid">
      <section className="panel" style={{ marginBottom: 0 }}>
        <div className="panel-head">
          <h2>🏷️ 标签 {uid}</h2>
          <span className="spacer" />
          <button className="btn btn-ghost btn-sm" onClick={() => onNavigate('/')}>← 返回展台</button>
        </div>
      </section>
      {body}
    </div>
  );
}
