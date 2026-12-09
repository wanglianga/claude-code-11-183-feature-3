import { useCallback, useEffect, useState } from 'react';
import { api, type Permissions, type UserInfo } from './api';
import Login from './components/Login';
import Reader from './components/Reader';
import OwnerConsole from './components/OwnerConsole';
import KeeperConsole from './components/KeeperConsole';
import MetricsPanel from './components/MetricsPanel';
import StandPage from './components/StandPage';
import TagAudioPage from './components/TagAudioPage';

type Me = { user: UserInfo; permissions: Permissions };
type Tab = 'reader' | 'stand' | 'assign' | 'keeper' | 'metrics';

const ROLE_LABEL: Record<UserInfo['role'], string> = {
  owner: '主人',
  keeper: '保管人',
  member: '家庭成员',
  visitor: '亲友访客',
};

function tagUidOf(pathname: string): string | null {
  const m = /^\/t\/([A-Za-z0-9-]+)\/?$/.exec(pathname);
  return m ? m[1] : null;
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab, setTab] = useState<Tab>('reader');
  const [path, setPath] = useState(window.location.pathname);

  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((to: string) => {
    if (window.location.pathname !== to) window.history.pushState(null, '', to);
    setPath(to);
  }, []);

  useEffect(() => {
    api
      .me()
      .then(setMe)
      .catch(() => setMe(null))
      .finally(() => setBooting(false));
  }, []);

  const refreshMe = useCallback(async () => {
    const fresh = await api.me();
    setMe(fresh);
  }, []);

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      /* 即使服务端会话失效也回到登录页 */
    }
    setMe(null);
    setTab('reader');
  };

  if (booting) {
    return (
      <div className="login-wrap">
        <div className="loading-note" style={{ fontSize: 16 }}>
          <span className="spinner" /> 正在打开私人纪念盒…
        </div>
      </div>
    );
  }

  if (!me) {
    return <Login onLogin={(data) => { setMe(data); setTab('reader'); }} />;
  }

  const { user, permissions } = me;
  const tagUid = tagUidOf(path);
  const tabs: Array<{ key: Tab; label: string; show: boolean }> = [
    { key: 'reader', label: '📖 阅读纪念盒', show: true },
    { key: 'stand', label: '🏺 展台标签', show: true },
    { key: 'assign', label: '🧭 主人指派 / 撤回', show: permissions.canManage },
    { key: 'keeper', label: '🔑 保管人放行', show: permissions.canApprove },
    { key: 'metrics', label: '📊 响应量观测', show: permissions.canManage },
  ];

  const goTab = (key: Tab) => {
    setTab(key);
    if (tagUid) navigate('/');
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <div className="brand-mark">盒</div>
            <div className="brand-text">
              <h1>林家的私人纪念盒</h1>
              <small>PRIVATE MEMORIAL BOX · 权限化家庭留言</small>
            </div>
          </div>
          <nav className="nav-tabs" aria-label="主导航">
            {tabs
              .filter((t) => t.show)
              .map((t) => (
                <button
                  key={t.key}
                  className={`nav-tab ${!tagUid && tab === t.key ? 'active' : ''}`}
                  onClick={() => goTab(t.key)}
                >
                  {t.label}
                </button>
              ))}
          </nav>
          <div className="topbar-user">
            <div className="user-chip">
              <div className="avatar">{user.displayName.slice(0, 1)}</div>
              <div className="meta">
                <b>{user.displayName}</b>
                <span>
                  <span className={`role-badge role-${user.role}`}>{ROLE_LABEL[user.role]}</span>{' '}
                  <code className="mono">@{user.username}</code>
                </span>
              </div>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => void logout()}>退出</button>
          </div>
        </div>
      </header>

      <main className="main">
        {tagUid ? (
          <TagAudioPage key={tagUid} uid={tagUid} me={user} onNavigate={navigate} />
        ) : (
          <>
            {tab === 'reader' && <Reader user={user} permissions={permissions} onRefreshMe={refreshMe} />}
            {tab === 'stand' && <StandPage onNavigate={navigate} />}
            {tab === 'assign' && permissions.canManage && <OwnerConsole />}
            {tab === 'keeper' && permissions.canApprove && <KeeperConsole />}
            {tab === 'metrics' && permissions.canManage && <MetricsPanel />}
          </>
        )}
      </main>

      <footer className="footer-note">
        React + TypeScript + Vite · Node.js + Express + PostgreSQL · 所有正文以纯文本渲染、媒体同源鉴权，
        受控内容不加载任何外部资源或发起未许可请求
      </footer>
    </div>
  );
}
