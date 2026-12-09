import { useCallback, useEffect, useState } from 'react';
import { api, type AccessRequest, type AudioReviewItem } from '../api';

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

export default function KeeperConsole() {
  const [requests, setRequests] = useState<AccessRequest[] | null>(null);
  const [reviews, setReviews] = useState<AudioReviewItem[] | null>(null);
  const [recOptions, setRecOptions] = useState<Array<{ id: string; cupNo: number; title: string }>>([]);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [busyTag, setBusyTag] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [r, v] = await Promise.all([api.listRequests(), api.audioReviews()]);
    setRequests(r.requests);
    setReviews(v.reviews);
    setRecOptions(v.recordings);
  }, []);

  useEffect(() => {
    reload().catch((err) => setNotice({ kind: 'error', text: err instanceof Error ? err.message : '申请列表加载失败' }));
    const t = setInterval(() => void reload().catch(() => undefined), 5000);
    return () => clearInterval(t);
  }, [reload]);

  const decide = async (r: AccessRequest, decision: 'approve' | 'reject') => {
    setBusyId(r.id);
    setNotice(null);
    try {
      if (decision === 'approve') {
        await api.approveRequest(r.id);
        setNotice({ kind: 'info', text: `已放行 ${r.display_name ?? r.username} 的原件领取申请，30 分钟内可下载字节一致的原件。` });
      } else {
        await api.rejectRequest(r.id);
        setNotice({ kind: 'info', text: `已拒绝 ${r.display_name ?? r.username} 的申请。` });
      }
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '处理失败' });
    } finally {
      setBusyId(null);
    }
  };

  const pending = requests?.filter((r) => r.status === 'pending') ?? [];
  const decided = requests?.filter((r) => r.status !== 'pending') ?? [];
  const pendingTags = reviews?.filter((t) => t.status === 'pending_review') ?? [];
  const handledTags = reviews?.filter((t) => t.status !== 'pending_review') ?? [];

  const reviewTag = async (uid: string, action: 'activate' | 'disable', recordingId?: string) => {
    setBusyTag(uid);
    setNotice(null);
    try {
      await api.reviewTag(uid, action, recordingId);
      setNotice({
        kind: 'info',
        text: action === 'activate' ? `标签 ${uid} 已核对开放，扫码即可按权限播放。` : `标签 ${uid} 已停用。`,
      });
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '标签复核失败' });
    } finally {
      setBusyTag(null);
    }
  };

  return (
    <div className="console-grid">
      <section className="panel">
        <div className="panel-head">
          <h2>保管人放行台</h2>
          <span className="spacer" />
          <span className="tag tag-pending">{pending.length} 条待处理</span>
          <button className="btn btn-ghost btn-sm" onClick={() => void reload()}>刷新</button>
        </div>
        <p className="panel-desc">
          亲友在阅读页提交原件领取申请后出现在这里。「放行」会签发一张 30 分钟有效的领取授权，
          服务端在每次下载时实时校验；甲（jia）在本流程中未获放行前始终 403。
        </p>
        {notice && (
          <div className={`notice notice-${notice.kind === 'error' ? 'error' : 'info'}`} style={{ marginBottom: 14 }}>
            {notice.kind === 'error' ? '⚠ ' : '✓ '}{notice.text}
          </div>
        )}
        {!requests ? (
          <div className="empty-state"><span className="big">⏳</span>正在载入申请…</div>
        ) : requests.length === 0 ? (
          <div className="empty-state"><span className="big">📭</span>还没有领取申请。亲友可在阅读页提交。</div>
        ) : (
          <div className="request-list">
            {pending.map((r) => (
              <div className="request-card" key={r.id}>
                <span style={{ fontSize: 26 }}>🙋</span>
                <div className="r-main">
                  <b>{r.display_name ?? r.username} <span className="mono" style={{ fontSize: 12, color: 'var(--ink-soft)' }}>@{r.username}</span></b>
                  <div className="r-meta">申请 #{r.id} · 提交于 {fmtTime(r.created_at)}</div>
                  <p>{r.reason || '（未填写说明）'}</p>
                </div>
                <div className="request-actions">
                  <button className="btn btn-primary btn-sm" disabled={busyId === r.id} onClick={() => void decide(r, 'approve')}>
                    {busyId === r.id ? '处理中…' : '✓ 放行领取原件'}
                  </button>
                  <button className="btn btn-ghost btn-sm" disabled={busyId === r.id} onClick={() => void decide(r, 'reject')}>
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>🏷️ 标签复核</h2>
          <span className="spacer" />
          <span className="tag tag-pending">{pendingTags.length} 枚待核</span>
        </div>
        <p className="panel-desc">
          错配的实物标签会被挂起（扫码进入时显示「待核」，不签发任何媒体地址）。
          核对无误后可确认开放（保持或改绑录音），或停用该标签。
        </p>
        {pendingTags.length === 0 ? (
          <div className="empty-state"><span className="big">✅</span>没有待核的标签。</div>
        ) : (
          <div className="request-list">
            {pendingTags.map((t) => (
              <div className="request-card" key={t.uid}>
                <span style={{ fontSize: 26 }}>⚠️</span>
                <div className="r-main">
                  <b>{t.label} <span className="mono" style={{ fontSize: 12, color: 'var(--ink-soft)' }}>{t.uid}</span></b>
                  <div className="r-meta">当前登记 → {t.recordingId ?? '未绑定'}</div>
                  <p>{t.mismatchNote ?? '标签与登记材料不符'}</p>
                </div>
                <div className="request-actions">
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={busyTag === t.uid}
                    onClick={() => void reviewTag(t.uid, 'activate')}
                  >
                    ✓ 登记无误，开放
                  </button>
                  {recOptions
                    .filter((r) => r.id !== t.recordingId)
                    .map((r) => (
                      <button
                        key={r.id}
                        className="btn btn-ghost btn-sm"
                        disabled={busyTag === t.uid}
                        onClick={() => void reviewTag(t.uid, 'activate', r.id)}
                      >
                        改绑 {r.cupNo} 号
                      </button>
                    ))}
                  <button
                    className="btn btn-ghost btn-sm"
                    disabled={busyTag === t.uid}
                    onClick={() => void reviewTag(t.uid, 'disable')}
                  >
                    停用
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {handledTags.some((t) => t.reviewedAt) && (
          <div className="table-wrap" style={{ marginTop: 12 }}>
            <table className="matrix">
              <thead>
                <tr><th>标签</th><th>状态</th><th>绑定</th><th>复核人</th><th>复核时间</th></tr>
              </thead>
              <tbody>
                {handledTags.filter((t) => t.reviewedAt).map((t) => (
                  <tr key={t.uid}>
                    <td className="mono">{t.uid}</td>
                    <td><span className={`tag ${t.status === 'active' ? 'tag-approved' : 'tag-locked'}`}>{t.status === 'active' ? '已开放' : '已停用'}</span></td>
                    <td className="mono">{t.recordingId ?? '—'}</td>
                    <td>{t.reviewedBy ?? '—'}</td>
                    <td>{t.reviewedAt ? fmtTime(t.reviewedAt) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {decided.length > 0 && (
        <section className="panel">
          <div className="panel-head"><h2>已处理记录</h2></div>
          <div className="table-wrap">
            <table className="matrix">
              <thead>
                <tr><th>申请</th><th>申请人</th><th>说明</th><th>状态</th><th>处理时间</th></tr>
              </thead>
              <tbody>
                {decided.map((r) => (
                  <tr key={r.id}>
                    <td className="mono">#{r.id}</td>
                    <td className="photo-cell"><b>{r.display_name ?? r.username}</b><span className="mono">{r.username}</span></td>
                    <td style={{ textAlign: 'left', maxWidth: 320 }}>{r.reason || '—'}</td>
                    <td><span className={`tag tag-${r.status}`}>{r.status === 'approved' ? '已放行' : '已拒绝'}</span></td>
                    <td>{r.decided_at ? fmtTime(r.decided_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
