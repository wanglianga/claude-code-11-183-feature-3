import { Router } from 'express';
import { query, withTx } from '../db';
import { config } from '../config';
import { requireAuth, requireRole, type AuthedRequest } from '../auth';
import { canDownloadOriginal } from '../permissions';

export const accessRouter = Router();
const BOX_ID = 'lin-family-memorial';

interface RequestRow {
  id: number;
  box_id: string;
  user_id: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  decided_by: number | null;
  decided_at: Date | null;
  created_at: Date;
  username?: string;
  display_name?: string;
}

/** 亲友提交原件领取申请（保管人放行流程的起点）。 */
accessRouter.post('/requests', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    if (await canDownloadOriginal(user)) {
      res.status(409).json({ error: 'already_entitled', message: '你已拥有原件领取权限，可直接下载' });
      return;
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : '';
    const pending = await query<RequestRow>(
      `SELECT id FROM access_requests WHERE user_id = $1 AND status = 'pending' ORDER BY id DESC LIMIT 1`,
      [user.id],
    );
    if (pending[0]) {
      res.status(409).json({ error: 'request_pending', message: '已有待审批的申请，请等待保管人放行', requestId: pending[0].id });
      return;
    }
    const rows = await query<RequestRow>(
      `INSERT INTO access_requests (box_id, user_id, reason) VALUES ($1,$2,$3)
       RETURNING id, box_id, user_id, reason, status, decided_by, decided_at, created_at`,
      [BOX_ID, user.id, reason],
    );
    res.status(201).json({ request: rows[0] });
  } catch (err) {
    next(err);
  }
});

/** 我的申请与当前有效放行。 */
accessRouter.get('/requests/mine', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const rows = await query<RequestRow>(
      `SELECT id, box_id, user_id, reason, status, decided_by, decided_at, created_at
         FROM access_requests WHERE user_id = $1 ORDER BY id DESC LIMIT 20`,
      [req.user!.id],
    );
    const releases = await query<{ id: number; expires_at: Date; created_at: Date }>(
      `SELECT id, expires_at, created_at FROM original_releases
        WHERE user_id = $1 AND expires_at > now() ORDER BY id DESC`,
      [req.user!.id],
    );
    res.json({ requests: rows, activeReleases: releases });
  } catch (err) {
    next(err);
  }
});

/** 保管人/主人查看全部申请。 */
accessRouter.get('/requests', requireRole('owner', 'keeper'), async (_req: AuthedRequest, res, next) => {
  try {
    const rows = await query<RequestRow>(
      `SELECT r.id, r.box_id, r.user_id, r.reason, r.status, r.decided_by, r.decided_at, r.created_at,
              u.username, u.display_name
         FROM access_requests r JOIN users u ON u.id = r.user_id
        ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC`,
    );
    res.json({ requests: rows });
  } catch (err) {
    next(err);
  }
});

/** 保管人放行：批准申请并签发 30 分钟有效的原件领取授权（服务端每次下载实时校验）。 */
accessRouter.post('/requests/:id/approve', requireRole('owner', 'keeper'), async (req: AuthedRequest, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    const result = await withTx(async (client) => {
      const got = await client.query<RequestRow>('SELECT * FROM access_requests WHERE id = $1 FOR UPDATE', [id]);
      const r = got.rows[0];
      if (!r) return { status: 404 as const, body: { error: 'request_not_found', message: '申请不存在' } };
      if (r.status !== 'pending') {
        return { status: 409 as const, body: { error: 'request_decided', message: `该申请已被${r.status === 'approved' ? '放行' : '拒绝'}` } };
      }
      await client.query(
        `UPDATE access_requests SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1`,
        [id, req.user!.id],
      );
      const expiresAt = new Date(Date.now() + config.releaseTtlMs);
      const rel = await client.query(
        `INSERT INTO original_releases (request_id, user_id, granted_by, expires_at)
         VALUES ($1,$2,$3,$4) RETURNING id, user_id, expires_at`,
        [id, r.user_id, req.user!.id, expiresAt],
      );
      await client.query(`UPDATE boxes SET content_version = content_version + 1 WHERE id = $1`, [BOX_ID]);
      return { status: 200 as const, body: { ok: true, decision: 'approved', release: rel.rows[0] } };
    });
    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

/** 保管人拒绝申请。 */
accessRouter.post('/requests/:id/reject', requireRole('owner', 'keeper'), async (req: AuthedRequest, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    const rows = await query<RequestRow>(
      `UPDATE access_requests SET status = 'rejected', decided_by = $2, decided_at = now()
        WHERE id = $1 AND status = 'pending' RETURNING id, status`,
      [id, req.user!.id],
    );
    if (!rows[0]) {
      res.status(404).json({ error: 'request_not_found_or_decided', message: '申请不存在或已处理' });
      return;
    }
    res.json({ ok: true, decision: 'rejected' });
  } catch (err) {
    next(err);
  }
});
