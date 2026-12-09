import { useCallback, useEffect, useState } from 'react';
import { api, type AdminState, type AdminPhotoMatrix } from '../api';

const GRANT_COLUMNS = [
  { key: 'jia' as const, username: 'jia', label: '甲 · 林晓' },
  { key: 'yi' as const, username: 'yi', label: '乙 · 林宁' },
  { key: 'guest' as const, username: 'guest', label: '亲友 · 访客' },
];

export default function OwnerConsole() {
  const [state, setState] = useState<AdminState | null>(null);
  const [overview, setOverview] = useState<{ photos: number; revoked: number; pendingRequests: number; users: number } | null>(null);
  const [reason, setReason] = useState('阅读中调整权限：撤回这张中段引用');
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [s, o] = await Promise.all([api.adminState(), api.overview()]);
    setState(s);
    setOverview(o);
  }, []);

  useEffect(() => {
    reload().catch((err) => setNotice({ kind: 'error', text: err instanceof Error ? err.message : '状态加载失败' }));
  }, [reload]);

  const toggleGrant = async (photo: AdminPhotoMatrix, username: string, col: 'jia' | 'yi' | 'guest', checked: boolean) => {
    // 乐观更新，失败回滚由 reload 修正。
    setState((prev) =>
      prev
        ? {
            ...prev,
            photos: prev.photos.map((p) =>
              p.id === photo.id ? { ...p, grants: { ...p.grants, [col]: checked } } : p,
            ),
          }
        : prev,
    );
    setBusy(`grant-${photo.id}-${username}`);
    try {
      await api.updateGrants([{ username, photoId: photo.id, canView: checked }]);
      setNotice({ kind: 'info', text: `已${checked ? '授予' : '取消'} ${username} 对 ${photo.id}（#${photo.seq}）的可见性，阅读端下次请求即生效。` });
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '授权更新失败' });
      await reload();
    } finally {
      setBusy(null);
    }
  };

  const toggleEntitlement = async (username: string, current: boolean) => {
    setBusy(`ent-${username}`);
    try {
      await api.setOriginalEntitlement(username, !current);
      setNotice({ kind: 'info', text: `原件下载权：${username} → ${!current ? '已指派' : '已取消'}` });
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '原件指派失败' });
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (photo: AdminPhotoMatrix) => {
    setBusy(`revoke-${photo.id}`);
    try {
      await api.revokePhoto(photo.id, reason.trim() || '主人撤回');
      setNotice({ kind: 'info', text: `已撤回 ${photo.id}（#${photo.seq}）：甲乙与访客的后续媒体请求将被拒绝，其他正文与照片不受影响。` });
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '撤回失败' });
    } finally {
      setBusy(null);
    }
  };

  const restore = async (photo: AdminPhotoMatrix) => {
    setBusy(`restore-${photo.id}`);
    try {
      await api.restorePhoto(photo.id);
      setNotice({ kind: 'info', text: `已恢复 ${photo.id}（#${photo.seq}）的引用。` });
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '恢复失败' });
    } finally {
      setBusy(null);
    }
  };

  if (!state) {
    return <div className="panel"><div className="loading-note"><span className="spinner" /> 正在载入指派矩阵…</div></div>;
  }

  const entitlementUsers = state.users.filter((u) => ['jia', 'yi', 'guest', 'keeper'].includes(u.username));

  return (
    <div className="console-grid">
      <div className="stat-row">
        <div className="stat-card"><div className="n">{overview?.photos ?? 40}</div><div className="l">照片引用总数</div></div>
        <div className="stat-card"><div className="n">{overview?.revoked ?? 0}</div><div className="l">已撤回引用</div></div>
        <div className="stat-card"><div className="n">{overview?.pendingRequests ?? 0}</div><div className="l">待放行申请</div></div>
        <div className="stat-card"><div className="n">{overview?.users ?? state.users.length}</div><div className="l">账号数</div></div>
      </div>

      {notice && (
        <div className={`notice notice-${notice.kind === 'error' ? 'error' : 'info'}`} style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <span>{notice.kind === 'error' ? '⚠' : '✓'}</span>
          <span style={{ flex: 1 }}>{notice.text}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => setNotice(null)}>知道了</button>
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <h2>原件领取指派</h2>
          <span className="spacer" />
          <span className="panel-desc" style={{ margin: 0 }}>种子状态下仅乙（yi）被主人指派；保管人放行产生的是 30 分钟临时授权。</span>
        </div>
        <div className="table-wrap">
          <table className="matrix">
            <thead>
              <tr><th>账号</th><th>身份</th><th>原件下载权</th></tr>
            </thead>
            <tbody>
              {entitlementUsers.map((u) => (
                <tr key={u.id}>
                  <td className="photo-cell"><b>{u.displayName}</b><span className="mono">{u.username}</span></td>
                  <td><span className={`role-badge role-${u.role}`}>{u.role}</span></td>
                  <td>
                    <label className="switch" aria-label={`切换 ${u.username} 原件权`}>
                      <input
                        type="checkbox"
                        checked={u.originalEntitled}
                        disabled={busy === `ent-${u.username}`}
                        onChange={() => void toggleEntitlement(u.username, u.originalEntitled)}
                      />
                      <span className="track" />
                    </label>
                    <span style={{ marginLeft: 10, fontSize: 12, color: u.originalEntitled ? 'var(--green-deep)' : 'var(--ink-soft)' }}>
                      {u.originalEntitled ? '已指派' : '未指派'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>40 个引用的可见性指派与撤回</h2>
          <span className="spacer" />
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="撤回原因（写入审计字段）"
            style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '8px 12px', fontSize: 13, minWidth: 240 }}
            maxLength={300}
          />
          <button className="btn btn-ghost btn-sm" onClick={() => void reload()}>刷新</button>
        </div>
        <p className="panel-desc">
          开关即时写入授权表；撤回会把引用标记为 revoked，所有非主人会话的后续媒体请求立即 403，
          同段其他照片与全部正文保持可读。未授权格子不会向前端签发任何媒体地址。
        </p>
        <div className="table-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th>照片引用</th>
                {GRANT_COLUMNS.map((c) => (
                  <th key={c.key}>{c.label}</th>
                ))}
                <th>撤回操作</th>
              </tr>
            </thead>
            <tbody>
              {state.photos.map((p) => (
                <tr key={p.id} className={p.revokedAt ? 'revoked-row' : ''}>
                  <td className="photo-cell">
                    <b>
                      #{String(p.seq).padStart(2, '0')} {p.title}
                      {p.common && <span className="tag tag-common" style={{ marginLeft: 6 }}>常用</span>}
                      {p.revokedAt && <span className="tag tag-revoked" style={{ marginLeft: 6 }}>已撤回</span>}
                    </b>
                    <span>
                      {p.segmentId} · {p.id}
                      {p.revokedAt ? ` · ${p.revokeReason ?? ''} · ${new Date(p.revokedAt).toLocaleString('zh-CN')}` : ''}
                    </span>
                  </td>
                  {GRANT_COLUMNS.map((c) => (
                    <td key={c.key}>
                      <label className="switch" aria-label={`${c.username} 查看 ${p.id}`}>
                        <input
                          type="checkbox"
                          checked={p.grants[c.key]}
                          disabled={busy === `grant-${p.id}-${c.username}` || !!p.revokedAt}
                          onChange={(e) => void toggleGrant(p, c.username, c.key, e.target.checked)}
                        />
                        <span className="track" />
                      </label>
                    </td>
                  ))}
                  <td>
                    {p.revokedAt ? (
                      <button className="btn btn-ghost btn-sm" disabled={busy === `restore-${p.id}`} onClick={() => void restore(p)}>
                        {busy === `restore-${p.id}` ? '…' : '恢复引用'}
                      </button>
                    ) : (
                      <button className="btn btn-danger btn-sm" disabled={busy === `revoke-${p.id}`} onClick={() => void revoke(p)}>
                        {busy === `revoke-${p.id}` ? '…' : '撤回'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <p className="footer-note" style={{ padding: 0 }}>
        阶段响应量（首屏 / 首图 / 后续阅读 / 原件下载）请见「📊 响应量观测」页；
        自动化核对产物位于 <code>reports/verification-report.md</code>。
      </p>
    </div>
  );
}
