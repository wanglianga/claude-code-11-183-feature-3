import { Router } from 'express';
import { query } from '../db';
import {
  verifyPassword,
  createSession,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  type AuthedRequest,
  type PublicUser,
} from '../auth';
import { canDownloadOriginal } from '../permissions';

export const authRouter = Router();

interface UserAuthRow {
  id: number;
  username: string;
  display_name: string;
  role: PublicUser['role'];
  password_salt: string;
  password_hash: string;
}

function permissionsFor(user: PublicUser) {
  return {
    canOriginal: false, // 由调用方异步填充后覆盖
    canManage: user.role === 'owner',
    canApprove: user.role === 'owner' || user.role === 'keeper',
  };
}

authRouter.post('/login', async (req: AuthedRequest, res, next) => {
  try {
    const { username, password } = (req.body ?? {}) as { username?: unknown; password?: unknown };
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      res.status(400).json({ error: 'bad_request', message: '需要用户名和密码' });
      return;
    }
    const rows = await query<UserAuthRow>(
      `SELECT id, username, display_name, role, password_salt, password_hash
         FROM users WHERE username = $1`,
      [username.trim()],
    );
    const u = rows[0];
    if (!u || !verifyPassword(password, u.password_salt, u.password_hash)) {
      res.status(401).json({ error: 'invalid_credentials', message: '账号或密码不正确' });
      return;
    }
    const user: PublicUser = { id: u.id, username: u.username, displayName: u.display_name, role: u.role };
    const token = await createSession(u.id);
    setSessionCookie(res, token);
    const perms = permissionsFor(user);
    perms.canOriginal = await canDownloadOriginal(user);
    res.json({ user, permissions: perms });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', async (req: AuthedRequest, res) => {
  if (req.sessionToken) {
    await destroySession(req.sessionToken).catch(() => undefined);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

authRouter.get('/me', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    res.json({
      user,
      permissions: {
        canOriginal: await canDownloadOriginal(user),
        canManage: user.role === 'owner',
        canApprove: user.role === 'owner' || user.role === 'keeper',
      },
    });
  } catch (err) {
    next(err);
  }
});
