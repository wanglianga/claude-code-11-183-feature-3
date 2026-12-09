/**
 * 展台标签总览：纪念盒里登记的全部实物标签（NFC/二维码落点为 /t/<uid>）。
 * 标签只负责找材料；每枚标签对当前账号是否可播，由服务端实时判定。
 */
import { useEffect, useState } from 'react';
import { api, type AudioStandResponse } from '../api';

interface Props {
  onNavigate: (path: string) => void;
}

const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  active: { text: '已登记', cls: 'tag-approved' },
  pending_review: { text: '错配待核', cls: 'tag-pending' },
  disabled: { text: '已停用', cls: 'tag-locked' },
};

export default function StandPage({ onNavigate }: Props) {
  const [stand, setStand] = useState<AudioStandResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.audioStand().then(setStand).catch((err) => setError(err instanceof Error ? err.message : '加载失败'));
  }, []);

  if (error) return <div className="empty-state"><span className="big">⚠️</span>{error}</div>;
  if (!stand) return <div className="empty-state"><span className="big">🏺</span>正在载入展台标签…</div>;

  return (
    <div className="console-grid">
      <section className="panel">
        <div className="panel-head">
          <h2>🏺 展台纪念杯 · 实物标签</h2>
          <span className="spacer" />
          <span className="tag tag-approved">{stand.playable.length} 段可播</span>
        </div>
        <p className="panel-desc">
          展台上有两只外观相近的纪念杯（①②）与一只不对外授权的③号杯。亲友扫描杯身标签进入对应音频页；
          标签只负责找到材料，能否播放仍按你的权限决定；错配标签一律先挂起待保管人核对。
        </p>
        <div className="request-list">
          {stand.tags.map((t) => {
            const rec = stand.recordings.find((r) => r.cupNo === t.cupNo);
            const canPlay = rec ? stand.playable.includes(rec.id) : false;
            const st = STATUS_LABEL[t.status] ?? STATUS_LABEL.active;
            return (
              <div className="request-card" key={t.uid}>
                <span style={{ fontSize: 26 }}>{t.status === 'pending_review' ? '⚠️' : '🏷️'}</span>
                <div className="r-main">
                  <b>
                    {t.label}
                    <span className="mono" style={{ fontSize: 12, color: 'var(--ink-soft)' }}> {t.uid}</span>
                  </b>
                  <div className="r-meta">
                    {rec ? `《${rec.title}》 · ${Math.floor(rec.durationSec / 60)}:00` : '未绑定材料'}
                    {t.mismatchNote ? ` · ${t.mismatchNote}` : ''}
                  </div>
                </div>
                <div className="request-actions">
                  <span className={`tag ${st.cls}`}>{st.text}</span>
                  {t.status === 'active' && (
                    <span className={`tag ${canPlay ? 'tag-approved' : 'tag-locked'}`}>{canPlay ? '可播放' : '未授权'}</span>
                  )}
                  <button className="btn btn-primary btn-sm" onClick={() => onNavigate(`/t/${t.uid}`)}>
                    扫码进入
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
