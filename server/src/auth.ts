import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { query } from './db';
import { config } from './config';

export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  role: 'owner' | 'keeper' | 'member' | 'visitor';
}

export interface AuthedRequest extends Request {
  user?: PublicUser;
  sessionToken?: string;
}

/* ---------------- 密码哈希（scrypt，确定性盐） ---------------- */

export function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')): { salt: string; hash: string } {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

/* ---------------- 会话（不透明随机 token，库内只存 sha256） ---------------- */

export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function createSession(userId: number): Promise<string> {
  const token = generateToken();
  const expiresAt = new Date(Date.now() + config.sessionTtlMs);
  await query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [tokenHash(token), userId, expiresAt],
  );
  return token;
}

export async function destroySession(token: string): Promise<void> {
  await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash(token)]);
}

interface SessionRow {
  user_id: number;
  username: string;
  display_name: string;
  role: PublicUser['role'];
}

export async function resolveSession(token: string | undefined): Promise<PublicUser | null> {
  if (!token) return null;
  const rows = await query<SessionRow>(
    `SELECT u.id AS user_id, u.username, u.display_name, u.role
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash(token)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.user_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
  };
}

export function extractToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = req.headers.cookie;
  if (cookie) {
    for (const part of cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const key = part.slice(0, idx).trim();
      if (key === 'mb_session') return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

export function setSessionCookie(res: Response, token: string): void {
  const parts = [
    `mb_session=${token}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`,
  ];
  if (config.cookieSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', 'mb_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

/* ---------------- 中间件 ---------------- */

export async function authMiddleware(req: AuthedRequest, _res: Response, next: NextFunction): Promise<void> {
  try {
    req.sessionToken = extractToken(req);
    req.user = (await resolveSession(req.sessionToken)) ?? undefined;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'unauthorized', message: '请先登录纪念盒' });
    return;
  }
  next();
}

export function requireRole(...roles: PublicUser['role'][]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'unauthorized', message: '请先登录纪念盒' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: 'forbidden', message: '当前账号无权执行该操作' });
      return;
    }
    next();
  };
}
