import { useCallback, useEffect, useState } from 'react';
import { api, formatBytes, type MetricsResponse } from '../api';

const STAGE_LABEL: Record<string, string> = {
  'first-screen': '首屏（正文 init + 首个获准缩略图）',
  'first-image': '首图（点开第一张 full）',
  reading: '后续阅读（分段正文 + 缩略图）',
  sync: '撤回同步轮询',
  'original-download': '原件下载（约 1.2 MiB）',
  'download-meta': '原件元数据',
  auth: '登录',
  'access-request': '领取申请',
  'admin-assign': '主人指派',
  'admin-revoke': '撤回操作',
  'admin-restore': '恢复操作',
  'admin-metrics': '指标查询',
  'un tagged': '未标记（如 <img> 直连媒体）',
};

export default function MetricsPanel() {
  const [data, setData] = useState<MetricsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setData(await api.metrics());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '指标加载失败');
    }
  }, []);

  useEffect(() => {
    void reload();
    const t = setInterval(() => void reload(), 5000);
    return () => clearInterval(t);
  }, [reload]);

  if (error) {
    return <div className="panel"><div className="notice notice-error">指标加载失败：{error}</div></div>;
  }
  if (!data) {
    return <div className="panel"><div className="loading-note"><span className="spinner" /> 正在汇总响应量…</div></div>;
  }

  const stageTotal = data.stages.reduce((s, r) => s + r.resBytes, 0);

  return (
    <div className="console-grid">
      <section className="panel">
        <div className="panel-head">
          <h2>各阶段响应量（服务端实时记录）</h2>
          <span className="spacer" />
          <button className="btn btn-ghost btn-sm" onClick={() => void reload()}>立即刷新</button>
        </div>
        <p className="panel-desc">
          响应体字节取自 HTTP Content-Length；客户端验证 harness 另按实际下载字节记录于
          <code> reports/verification-report.json</code>。内容闸门：点开首图前「发布正文 + 媒体」累计 ≤ 256 KiB。
        </p>
        <div className="metrics-grid">
          <div className="table-wrap">
            <table className="metrics-table">
              <thead>
                <tr><th>阶段</th><th>请求数</th><th>响应体</th><th>错误</th><th>平均耗时</th></tr>
              </thead>
              <tbody>
                {data.stages.length === 0 && (
                  <tr><td colSpan={5} className="empty-state">暂无带阶段标记的请求</td></tr>
                )}
                {data.stages.map((s) => (
                  <tr key={s.stage}>
                    <td>{STAGE_LABEL[s.stage] ?? s.stage}</td>
                    <td>{s.requests}</td>
                    <td className="mono">{formatBytes(s.resBytes)}<br />({s.resBytes} B)</td>
                    <td>{s.errorCount}</td>
                    <td>{s.avgMs} ms</td>
                  </tr>
                ))}
                <tr style={{ fontWeight: 700, background: 'var(--paper-deep)' }}>
                  <td>合计</td><td>{data.stages.reduce((a, s) => a + s.requests, 0)}</td>
                  <td className="mono">{formatBytes(stageTotal)}</td><td>—</td><td>—</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><h2>按路由聚合（响应体字节 Top）</h2></div>
        <div className="table-wrap">
          <table className="metrics-table">
            <thead>
              <tr><th>路由</th><th>次数</th><th>响应体</th><th>错误</th><th>平均</th></tr>
            </thead>
            <tbody>
              {data.routes.slice(0, 25).map((r) => (
                <tr key={r.key}>
                  <td className="mono" style={{ wordBreak: 'break-all' }}>{r.key}</td>
                  <td>{r.requests}</td>
                  <td className="mono">{formatBytes(Number(r.bytes))}</td>
                  <td>{r.errors}</td>
                  <td>{r.avgMs} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
