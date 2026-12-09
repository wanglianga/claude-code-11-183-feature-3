import { useState } from 'react';
import { api, type UserInfo, type Permissions } from '../api';

interface Props {
  onLogin: (data: { user: UserInfo; permissions: Permissions }) => void;
}

const TEST_ACCOUNTS = [
  { username: 'owner', password: 'owner123', name: '主人 · 林慧兰', desc: '指派权限 / 撤回引用 / 观测' },
  { username: 'keeper', password: 'keeper123', name: '保管人 · 林建', desc: '审批亲友原件领取' },
  { username: 'jia', password: 'jia123', name: '甲 · 林晓', desc: '27 张照片 · 无原件权' },
  { username: 'yi', password: 'yi123', name: '乙 · 林宁', desc: '另一组照片 · 可领原件' },
  { username: 'guest', password: 'guest123', name: '亲友 · 周阿姨', desc: '受限阅读 · 可申请放行' },
];

export default function Login({ onLogin }: Props) {
  const [username, setUsername] = useState('jia');
  const [password, setPassword] = useState('jia123');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const data = await api.login(username.trim(), password);
      onLogin(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setLoading(false);
    }
  };

  const fill = (acc: (typeof TEST_ACCOUNTS)[number]) => {
    setUsername(acc.username);
    setPassword(acc.password);
    setError(null);
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <section className="login-hero">
          <div className="seal">📷</div>
          <h1>林家的私人纪念盒</h1>
          <p>
            同一份家庭留言，交给甲和乙。两人都能在线阅读，却各见不同的照片；
            完整原件约 1.2 MiB，只向被指派的乙开放领取。
          </p>
          <div className="facts">
            <span>40 个权限不同的照片引用 · 10 段题注</span>
            <span>主人指派 · 保管人放行 · 亲友阅读 / 领取</span>
            <span>6 Mbps · 80 ms 链路下首屏与首张获准照片秒达</span>
            <span>撤回即时生效，未授权地址绝不签发</span>
          </div>
        </section>

        <form className="login-form" onSubmit={submit}>
          <h2>进入纪念盒</h2>
          <div className="field">
            <label htmlFor="username">账号</label>
            <input
              id="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              placeholder="输入测试账号"
            />
          </div>
          <div className="field">
            <label htmlFor="password">密码</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              placeholder="输入密码"
            />
          </div>
          {error && <div className="login-error">⚠ {error}</div>}
          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? '正在进入…' : '登录并打开纪念盒'}
          </button>

          <div className="login-hint">点击下方账号可一键填入（甲乙请分别用独立会话/浏览器进入）</div>
          <div className="accounts">
            {TEST_ACCOUNTS.map((acc) => (
              <button key={acc.username} type="button" className="account-chip" onClick={() => fill(acc)}>
                <b>{acc.name}</b>
                <span>{acc.desc}</span>
                <code>
                  {acc.username} / {acc.password}
                </code>
              </button>
            ))}
          </div>
        </form>
      </div>
    </div>
  );
}
