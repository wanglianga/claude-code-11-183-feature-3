import { Router } from 'express';
import { query } from '../db';
import { requireRole, type AuthedRequest } from '../auth';
import { recentMetrics, aggregateByStage, aggregateByRoute } from '../metrics';
import { BOX_ID } from '../content';

export const adminRouter = Router();
// 主人控制台全部接口仅 owner 可用（保管人走 access 路由处理放行）。
adminRouter.use(requireRole('owner'));

interface AdminUserRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
}

interface AdminPhotoRow {
  id: string;
  seq: number;
  segment_id: string;
  title: string;
  caption: string;
  common: boolean;
  revoked_at: Date | null;
  revoke_reason: string | null;
}

interface GrantRow {
  user_id: number;
  photo_id: string;
  can_view: boolean;
}

/** 指派总览：账号 + 40 照片 × 甲/乙/访客 的当前授权矩阵 + 撤回状态。 */
adminRouter.get('/state', async (_req: AuthedRequest, res, next) => {
  try {
    const users = await query<AdminUserRow>(
      `SELECT id, username, display_name, role FROM users ORDER BY id`,
    );
    const photos = await query<AdminPhotoRow>(
      `SELECT id, seq, segment_id, title, caption, common, revoked_at, revoke_reason
         FROM photos WHERE box_id = $1 ORDER BY seq`,
      [BOX_ID],
    );
    const grants = await query<GrantRow>(`SELECT user_id, photo_id, can_view FROM grants`);
    const entitlements = await query<{ user_id: number }>(
      `SELECT user_id FROM original_entitlements`,
    );
    const grantMap = new Map<string, boolean>();
    for (const g of grants) grantMap.set(`${g.user_id}:${g.photo_id}`, g.can_view);
    const entSet = new Set(entitlements.map((e) => e.user_id));
    const byUsername = new Map(users.map((u) => [u.username, u.id]));
    const matrix = photos.map((p) => ({
      id: p.id,
      seq: p.seq,
      segmentId: p.segment_id,
      title: p.title,
      caption: p.caption,
      common: p.common,
      revokedAt: p.revoked_at ? p.revoked_at.toISOString() : null,
      revokeReason: p.revoke_reason ?? null,
      grants: {
        jia: grantMap.get(`${byUsername.get('jia')}:${p.id}`) ?? false,
        yi: grantMap.get(`${byUsername.get('yi')}:${p.id}`) ?? false,
        guest: grantMap.get(`${byUsername.get('guest')}:${p.id}`) ?? false,
      },
    }));
    res.json({
      users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name, role: u.role, originalEntitled: entSet.has(u.id) })),
      photos: matrix,
    });
  } catch (err) {
    next(err);
  }
});

interface GrantUpdate {
  username?: string;
  photoId?: string;
  canView?: boolean;
}

/** 主人指派：修改单个或批量照片可见性（PUT /admin/grants）。 */
adminRouter.put('/grants', async (req: AuthedRequest, res, next) => {
  try {
    const body = (req.body ?? {}) as { updates?: GrantUpdate[] } & GrantUpdate;
    const updates: GrantUpdate[] = Array.isArray(body.updates) ? body.updates : [body];
    if (updates.length === 0) {
      res.status(400).json({ error: 'bad_request', message: '没有需要更新的授权' });
      return;
    }
    const userRows = await query<AdminUserRow>(`SELECT id, username FROM users`);
    const userIdByUsername = new Map(userRows.map((u) => [u.username, u.id]));
    let changed = 0;
    for (const u of updates) {
      if (!u.username || !u.photoId || typeof u.canView !== 'boolean') continue;
      const userId = userIdByUsername.get(u.username);
      if (!userId) continue;
      await query(
        `INSERT INTO grants (user_id, photo_id, can_view, updated_at)
         VALUES ($1,$2,$3, now())
         ON CONFLICT (user_id, photo_id) DO UPDATE SET can_view = EXCLUDED.can_view, updated_at = now()`,
        [userId, u.photoId, u.canView],
      );
      changed += 1;
    }
    await query(`UPDATE boxes SET content_version = content_version + 1 WHERE id = $1`, [BOX_ID]);
    res.json({ ok: true, changed });
  } catch (err) {
    next(err);
  }
});

/** 主人指派/取消某人的原件下载权。 */
adminRouter.put('/original-entitlements', async (req: AuthedRequest, res, next) => {
  try {
    const { username, granted } = (req.body ?? {}) as { username?: unknown; granted?: unknown };
    if (typeof username !== 'string' || typeof granted !== 'boolean') {
      res.status(400).json({ error: 'bad_request', message: '需要 username 与 granted 布尔值' });
      return;
    }
    const rows = await query<{ id: number }>(`SELECT id FROM users WHERE username = $1`, [username]);
    const userId = rows[0]?.id;
    if (!userId) {
      res.status(404).json({ error: 'user_not_found' });
      return;
    }
    if (granted) {
      await query(
        `INSERT INTO original_entitlements (user_id, granted_by, note) VALUES ($1,$2,'主人在控制台指派')
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, req.user!.id],
      );
    } else {
      await query(`DELETE FROM original_entitlements WHERE user_id = $1`, [userId]);
    }
    await query(`UPDATE boxes SET content_version = content_version + 1 WHERE id = $1`, [BOX_ID]);
    res.json({ ok: true, username, granted });
  } catch (err) {
    next(err);
  }
});

/** 主人在阅读过程中撤回中段引用：立即对所有非主人会话生效。 */
adminRouter.post('/photos/:id/revoke', async (req: AuthedRequest, res, next) => {
  try {
    const { id } = req.params;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 300) : '主人撤回';
    const rows = await query<{ id: string; revoked_at: Date | null }>(
      `UPDATE photos SET revoked_at = now(), revoke_reason = $2
        WHERE id = $1 RETURNING id, revoked_at`,
      [id, reason],
    );
    if (!rows[0]) {
      res.status(404).json({ error: 'photo_not_found' });
      return;
    }
    await query(`UPDATE boxes SET content_version = content_version + 1 WHERE id = $1`, [BOX_ID]);
    res.json({ ok: true, id, revokedAt: rows[0].revoked_at });
  } catch (err) {
    next(err);
  }
});

/** 恢复被撤回的引用。 */
adminRouter.post('/photos/:id/restore', async (req: AuthedRequest, res, next) => {
  try {
    const { id } = req.params;
    const rows = await query<{ id: string }>(
      `UPDATE photos SET revoked_at = NULL, revoke_reason = NULL WHERE id = $1 RETURNING id`,
      [id],
    );
    if (!rows[0]) {
      res.status(404).json({ error: 'photo_not_found' });
      return;
    }
    await query(`UPDATE boxes SET content_version = content_version + 1 WHERE id = $1`, [BOX_ID]);
    res.json({ ok: true, id, restored: true });
  } catch (err) {
    next(err);
  }
});

/** 响应量观测：最近事件 + 按阶段/路由聚合（首屏/首图/后续阅读/下载）。 */
adminRouter.get('/metrics', async (_req: AuthedRequest, res, next) => {
  try {
    res.json({
      stages: aggregateByStage(),
      routes: aggregateByRoute(),
      recent: recentMetrics(120),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/overview', async (_req: AuthedRequest, res, next) => {
  try {
    const photoCount = await query<{ n: string }>(`SELECT count(*)::text AS n FROM photos WHERE box_id=$1`, [BOX_ID]);
    const revoked = await query<{ n: string }>(`SELECT count(*)::text AS n FROM photos WHERE revoked_at IS NOT NULL`);
    const pending = await query<{ n: string }>(`SELECT count(*)::text AS n FROM access_requests WHERE status='pending'`);
    const users = await query<{ n: string }>(`SELECT count(*)::text AS n FROM users`);
    res.json({
      photos: Number(photoCount[0]?.n ?? 0),
      revoked: Number(revoked[0]?.n ?? 0),
      pendingRequests: Number(pending[0]?.n ?? 0),
      users: Number(users[0]?.n ?? 0),
    });
  } catch (err) {
    next(err);
  }
});
