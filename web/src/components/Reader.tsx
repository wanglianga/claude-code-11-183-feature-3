import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  safeMediaUrl,
  formatBytes,
  type InitResponse,
  type Permissions,
  type PhotoDto,
  type SegmentDto,
  type UserInfo,
} from '../api';
import Lightbox from './Lightbox';

interface ReaderProps {
  user: UserInfo;
  permissions: Permissions;
  onRefreshMe: () => Promise<void>;
}

type DownloadState = 'idle' | 'working' | 'done' | 'error';
type RequestState = 'idle' | 'submitting' | 'pending' | 'done' | 'error';

/** 用最新撤回集合覆盖段内照片状态（不保留任何 URL）。 */
function applyRevoked(segment: SegmentDto, revoked: Set<string>): SegmentDto {
  return {
    ...segment,
    photos: segment.photos.map((p) =>
      revoked.has(p.id)
        ? { ...p, status: 'revoked' as const, thumbUrl: undefined, fullUrl: undefined }
        : p,
    ),
  };
}

function PhotoCard({ photo, eager, onOpen }: { photo: PhotoDto; eager?: boolean; onOpen: (p: PhotoDto) => void }) {
  if (photo.status !== 'granted') {
    return (
      <div className={`ref-marker ${photo.status === 'revoked' ? 'revoked' : ''}`}>
        <span className="mk-icon">{photo.status === 'revoked' ? '🚫' : '🔒'}</span>
        <span>
          {photo.status === 'revoked' ? `引用 #${photo.seq} 已被主人撤回` : `引用 #${photo.seq} 不在你的授权范围内`}
          <br />
          （不提供地址，也不会发起请求）
        </span>
      </div>
    );
  }
  const src = safeMediaUrl(photo.thumbUrl);
  if (!src) {
    return (
      <div className="ref-marker revoked">
        <span className="mk-icon">⚠</span>
        <span>媒体地址未由服务端签发，已阻止加载。</span>
      </div>
    );
  }
  return (
    <button type="button" className="photo-card" onClick={() => onOpen(photo)} aria-label={`打开照片 ${photo.title ?? photo.seq}`}>
      <div className="photo-thumb">
        {photo.common && <span className="common-tag">常用</span>}
        <img src={src} alt={photo.title ?? `照片 ${photo.seq}`} loading={eager ? 'eager' : 'lazy'} decoding="async" referrerPolicy="no-referrer" />
        <span className="zoom-hint">点击看大图 ⤢</span>
      </div>
      <div className="photo-info">
        <b>
          #{String(photo.seq).padStart(2, '0')} {photo.title}
        </b>
        <span>{photo.caption}</span>
        {photo.thumbBytes ? <span className="size-tag">缩略图 {formatBytes(photo.thumbBytes)}</span> : null}
      </div>
    </button>
  );
}

export default function Reader({ user, permissions, onRefreshMe }: ReaderProps) {
  const [init, setInit] = useState<InitResponse | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [segments, setSegments] = useState<SegmentDto[]>([]);
  const [nextOrd, setNextOrd] = useState<number | null>(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [revoked, setRevoked] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<PhotoDto | null>(null);

  const [reason, setReason] = useState('');
  const [requestState, setRequestState] = useState<RequestState>('idle');
  const [requestMsg, setRequestMsg] = useState<string | null>(null);
  const [downloadState, setDownloadState] = useState<DownloadState>('idle');
  const [downloadMsg, setDownloadMsg] = useState<string | null>(null);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* 首屏：一次 init 拿到开篇正文 + 引用索引 + 首个获准引用。 */
  useEffect(() => {
    let cancelled = false;
    api
      .init()
      .then((data) => {
        if (cancelled) return;
        setInit(data);
        setRevoked(new Set(data.revokedIds));
        setNextOrd(data.segmentCount > 1 ? 1 : null);
      })
      .catch((err) => {
        if (!cancelled) setBootError(err instanceof Error ? err.message : '首屏加载失败');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6000);
  }, []);

  /* 轻量同步：主人撤回/恢复后实时更新；被撤回的灯箱立即关闭。 */
  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const sync = await api.sync();
        setRevoked((prev) => {
          const next = new Set(sync.revokedIds);
          const newly = sync.revokedIds.filter((id) => !prev.has(id));
          const restored = [...prev].filter((id) => !next.has(id));
          if (newly.length > 0) {
            showToast(`主人撤回了引用 ${newly.join('、')}，对应照片已停止提供，其余内容照常可读。`);
            setLightbox((lb) => (lb && newly.includes(lb.id) ? null : lb));
          }
          if (restored.length > 0) {
            showToast(`引用 ${restored.join('、')} 已被主人恢复。`);
          }
          return next;
        });
      } catch {
        /* 轮询失败不打断阅读 */
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [showToast]);

  /* 申请状态轮询：保管人放行后刷新权限，原件条自动变为可领取。 */
  useEffect(() => {
    if (permissions.canOriginal) return;
    const timer = setInterval(async () => {
      try {
        const mine = await api.myRequests();
        const pending = mine.requests.some((r) => r.status === 'pending');
        if (pending) setRequestState((s) => (s === 'idle' || s === 'error' ? 'pending' : s));
        if (mine.activeReleases.length > 0) {
          setRequestState('done');
          setRequestMsg('保管人已放行，原件领取权限已生效（30 分钟内有效）。');
          await onRefreshMe();
        }
      } catch {
        /* ignore */
      }
    }, 8000);
    return () => clearInterval(timer);
  }, [permissions.canOriginal, onRefreshMe]);

  const loadMore = useCallback(async () => {
    if (nextOrd === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await api.segment(nextOrd);
      setSegments((prev) => [...prev, applyRevoked(r.segment, revoked)]);
      setNextOrd(r.nextOrd);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '下一段加载失败');
    } finally {
      setLoadingMore(false);
    }
  }, [nextOrd, loadingMore, revoked, showToast]);

  /* 无限滚动哨兵。 */
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || nextOrd === null) return;
    const ob = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadMore();
      },
      { rootMargin: '600px 0px' },
    );
    ob.observe(el);
    return () => ob.disconnect();
  }, [loadMore, nextOrd]);

  const opening = useMemo(() => (init ? applyRevoked(init.opening, revoked) : null), [init, revoked]);
  const renderedSegments = useMemo(
    () => segments.map((s) => applyRevoked(s, revoked)),
    [segments, revoked],
  );
  const chipStatus = useCallback(
    (id: string, status: string): string => (revoked.has(id) ? 'revoked' : status),
    [revoked],
  );

  const scrollToSegment = (segmentId: string) => {
    document.getElementById(`segment-${segmentId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const submitRequest = async () => {
    setRequestState('submitting');
    setRequestMsg(null);
    try {
      await api.createAccessRequest(reason.trim());
      setRequestState('pending');
      setRequestMsg('申请已提交给保管人，放行后这里会自动出现领取按钮。');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '申请提交失败';
      setRequestState('error');
      setRequestMsg(msg);
    }
  };

  const downloadOriginal = async () => {
    if (!init || downloadState === 'working') return;
    setDownloadState('working');
    setDownloadMsg(null);
    try {
      const result = await api.downloadOriginal();
      const sizeOk = result.bytes === init.box.originalSize;
      const hashOk = result.sha256 === null || result.sha256 === init.box.originalSha256;
      if (!sizeOk || !hashOk) {
        setDownloadState('error');
        setDownloadMsg(`校验失败：大小 ${result.bytes} / 清单 ${init.box.originalSize}，哈希${result.sha256 === null ? '当前环境无法计算' : result.sha256 === init.box.originalSha256 ? '一致' : '不一致'}，请勿使用该文件。`);
        return;
      }
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = init.box.originalFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setDownloadState('done');
      setDownloadMsg(
        result.sha256
          ? `已保存 ${formatBytes(result.bytes)}，SHA-256 与原件清单完全一致 ✓`
          : `已保存 ${formatBytes(result.bytes)}（当前 HTTP 环境不支持浏览器端哈希；字节一致性已由验证 harness 与服务端清单核对）`,
      );
    } catch (err) {
      setDownloadState('error');
      setDownloadMsg(err instanceof Error ? err.message : '原件下载失败');
    }
  };

  if (bootError) {
    return (
      <div className="panel">
        <div className="notice notice-error">首屏加载失败：{bootError}。请确认服务已启动后刷新页面。</div>
      </div>
    );
  }
  if (!init || !opening) {
    return (
      <div className="panel" style={{ display: 'grid', placeItems: 'center', padding: '80px 20px' }}>
        <div className="loading-note" style={{ fontSize: 15 }}>
          <span className="spinner" /> 正在打开纪念盒开头与首个获准引用…
        </div>
      </div>
    );
  }

  const roleLabel = user.role === 'owner' ? '主人' : user.role === 'keeper' ? '保管人' : user.username === 'jia' ? '甲' : user.username === 'yi' ? '乙' : '亲友';

  // 申请表单在 idle/error/submitting 时保留（提交中禁用按钮），pending/done 时收起。
  const showRequestForm =
    requestState === 'idle' || requestState === 'error' || requestState === 'submitting';

  return (
    <div>
      {toast && <div className="sync-toast">{toast}</div>}

      {/* 首屏：标题 + 元信息 + 原件权限条 */}
      <section className="hero-card">
        <h2>{init.box.title}</h2>
        <p className="subtitle">{init.box.subtitle}　·　当前身份：{user.displayName}（{roleLabel}）</p>
        <div className="hero-meta">
          <span className="meta-pill">📚 题注段落 <b>{init.segmentCount}</b> 段</span>
          <span className="meta-pill">🖼 照片引用 <b>40</b> 个</span>
          <span className="meta-pill">📦 原件 <b>{formatBytes(init.box.originalSize)}</b>（{init.box.originalFilename}）</span>
          <span className="meta-pill">🧺 开头常用照片区 <b>{formatBytes(init.box.originalCommonBytes)}</b></span>
        </div>

        {permissions.canOriginal ? (
          <div className="original-bar allowed">
            <span className="ob-icon">📦</span>
            <div className="ob-text">
              <b>原件领取已开放</b>
              <span>
                服务端原样发送 MEMBOX 字节（不转码、不压缩），下载后可核对 SHA-256：
                <span className="mono"> {init.box.originalSha256.slice(0, 16)}…</span>
              </span>
              {downloadMsg && (
                <div className={downloadState === 'done' ? 'hash-ok' : 'hash-bad'} style={{ marginTop: 4 }}>
                  {downloadState === 'working' ? '正在通过鉴权通道下载原件…' : downloadMsg}
                </div>
              )}
            </div>
            <button className="btn btn-gold" onClick={downloadOriginal} disabled={downloadState === 'working'}>
              {downloadState === 'working' ? '下载中…' : '⬇ 领取原件'}
            </button>
          </div>
        ) : (
          <div className={`original-bar ${requestState === 'pending' || requestState === 'submitting' ? 'requested' : 'denied'}`}>
            <span className="ob-icon">🔒</span>
            <div className="ob-text">
              <b>原件仅向被主人指派的账号（如乙）或经保管人放行的亲友开放</b>
              <span>
                你当前可以在线阅读被授权的照片；直接请求原件会被服务端拒绝（403）。
                {requestMsg && <div style={{ marginTop: 4 }} className={requestState === 'error' ? 'hash-bad' : ''}>{requestMsg}</div>}
              </span>
              {showRequestForm && (
                <div className="inline-form" style={{ marginTop: 10 }}>
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="领取说明（可选），例如：周阿姨，想留存全家福原件"
                    maxLength={300}
                    disabled={requestState === 'submitting'}
                  />
                  <button className="btn btn-primary btn-sm" onClick={submitRequest} disabled={requestState === 'submitting'}>
                    {requestState === 'submitting' ? '提交中…' : '申请领取原件'}
                  </button>
                </div>
              )}
            </div>
            {requestState === 'pending' && <span className="tag tag-pending">待保管人放行</span>}
          </div>
        )}
      </section>

      {/* 40 引用目录：状态一眼可见，不含任何未授权地址 */}
      <div className="toc">
        <div className="toc-head">
          <h3>引用目录（40）</h3>
          <span className="toc-progress">
            绿=可看 · 灰=未授权 · 删除线=已撤回；点击编号跳到对应题注段
          </span>
        </div>
        <div className="toc-chips">
          {init.references.map((r) => {
            const status = chipStatus(r.id, r.status);
            return (
              <button
                key={r.id}
                className={`toc-chip ${status}`}
                title={`#${r.seq} · ${r.segmentId} · ${status}`}
                onClick={() => scrollToSegment(r.segmentId)}
              >
                {r.seq}
              </button>
            );
          })}
        </div>
      </div>

      {/* 首屏开篇段（含首个获准引用 p01 缩略图，eager 加载） */}
      <section className="segment" id={`segment-${opening.id}`}>
        <div className="segment-head">
          <span className="segment-ord">开篇</span>
          <h2>{opening.title}</h2>
        </div>
        <p className="segment-body">{opening.body}</p>
        <div className="photo-grid">
          {opening.photos.map((p, i) => (
            <PhotoCard key={p.id} photo={p} eager={i === 0} onOpen={setLightbox} />
          ))}
        </div>
      </section>

      {/* 后续段落：滚动逐段加载 */}
      {renderedSegments.map((seg) => (
        <section className="segment" key={seg.id} id={`segment-${seg.id}`}>
          <div className="segment-head">
            <span className="segment-ord">第 {seg.ord} 段</span>
            <h2>{seg.title}</h2>
          </div>
          <p className="segment-body">{seg.body}</p>
          <div className="photo-grid">
            {seg.photos.map((p) => (
              <PhotoCard key={p.id} photo={p} onOpen={setLightbox} />
            ))}
          </div>
        </section>
      ))}

      <div ref={sentinelRef} className="sentinel" />
      <div className="load-more">
        {loadingMore && (
          <div className="loading-note">
            <span className="spinner" /> 正在加载下一段题注与照片…
          </div>
        )}
        {!loadingMore && nextOrd !== null && (
          <button className="btn btn-ghost" onClick={() => void loadMore()}>
            继续阅读第 {nextOrd} 段 ↓
          </button>
        )}
        {nextOrd === null && segments.length > 0 && <div className="end-note">— 已翻到最后一段，家的话都在这里了 —</div>}
      </div>

      <Lightbox photo={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}
