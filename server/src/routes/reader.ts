import { Router } from 'express';
import { query } from '../db';
import { requireAuth, type AuthedRequest } from '../auth';
import {
  getBoxRow,
  getPhotoAccess,
  canDownloadOriginal,
  toPhotoDto,
  toSegmentDto,
  type PhotoAccess,
  type PhotoRow,
  type SegmentRow,
} from '../permissions';

export const readerRouter = Router();
const BOX_ID = 'lin-family-memorial';

async function loadBundle() {
  const box = await getBoxRow();
  const segments = await query<SegmentRow>(
    'SELECT id, box_id, ord, title, body FROM segments WHERE box_id = $1 ORDER BY ord',
    [BOX_ID],
  );
  const photos = await query<PhotoRow>(
    `SELECT id, box_id, seq, segment_id, title, caption, common, style,
            full_file, thumb_file, master_size, thumb_size, master_sha256, thumb_sha256,
            revoked_at, revoke_reason
       FROM photos WHERE box_id = $1 ORDER BY seq`,
    [BOX_ID],
  );
  return { box, segments, photos };
}

/**
 * 首屏初始化：只返回开篇段（说明 + 常用照片卡片描述）与 40 条引用索引。
 * 未授权/已撤回引用不含任何媒体 URL；首图地址为首个获准引用的缩略图。
 */
readerRouter.get('/init', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const { box, segments, photos } = await loadBundle();
    if (!box) {
      res.status(500).json({ error: 'box_missing', message: '纪念盒内容尚未初始化' });
      return;
    }
    const access = new Map<string, PhotoAccess>();
    for (const p of photos) access.set(p.id, await getPhotoAccess(user, p));

    const openingSeg = segments.find((s) => s.ord === 0) ?? segments[0];
    const openingPhotos = photos.filter((p) => p.segment_id === openingSeg.id);
    const opening = toSegmentDto(
      openingSeg,
      openingPhotos.map((p) => toPhotoDto(p, access.get(p.id)!)),
    );

    // 引用索引只给 id/序号/段落/状态，不附带后续段落的媒体地址：
    // 媒体地址随对应段落请求才签发，保证「只读获准片段」的会话不会提前拿到未读引用地址。
    const references = photos.map((p) => ({
      id: p.id,
      seq: p.seq,
      segmentId: p.segment_id,
      status: access.get(p.id)!.status,
      thumbUrl: null,
    }));

    const firstGranted = photos.find((p) => access.get(p.id)?.status === 'granted') ?? null;
    const firstGrantedDto = firstGranted ? toPhotoDto(firstGranted, access.get(firstGranted.id)!) : null;
    const canOriginal = await canDownloadOriginal(user);
    const revokedIds = photos.filter((p) => p.revoked_at != null).map((p) => p.id);

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      box: {
        id: box.id,
        title: box.title,
        subtitle: box.subtitle,
        originalFilename: box.original_filename,
        originalSize: Number(box.original_size),
        originalSha256: box.original_sha256,
        originalCommonBytes: box.original_common_bytes,
      },
      viewer: user,
      permissions: {
        canOriginal,
        canManage: user.role === 'owner',
        canApprove: user.role === 'owner' || user.role === 'keeper',
      },
      contentVersion: box.content_version,
      revokedIds,
      opening,
      references,
      firstGranted: firstGrantedDto
        ? {
            id: firstGrantedDto.id,
            seq: firstGrantedDto.seq,
            title: firstGrantedDto.title,
            thumbUrl: firstGrantedDto.thumbUrl,
            fullUrl: firstGrantedDto.fullUrl,
            thumbBytes: firstGrantedDto.thumbBytes,
            fullBytes: firstGrantedDto.fullBytes,
          }
        : null,
      segmentCount: segments.length,
    });
  } catch (err) {
    next(err);
  }
});

/** 后续阅读：按段拉取题注与该段照片（无限滚动逐段请求）。 */
readerRouter.get('/segments/:ord', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const ord = Number(req.params.ord);
    if (!Number.isInteger(ord) || ord < 0 || ord > 99) {
      res.status(400).json({ error: 'bad_request', message: '段落序号非法' });
      return;
    }
    const user = req.user!;
    const segRows = await query<SegmentRow>(
      'SELECT id, box_id, ord, title, body FROM segments WHERE box_id = $1 AND ord = $2',
      [BOX_ID, ord],
    );
    const seg = segRows[0];
    if (!seg) {
      res.status(404).json({ error: 'segment_not_found', message: '没有这一段' });
      return;
    }
    const photos = await query<PhotoRow>(
      `SELECT id, box_id, seq, segment_id, title, caption, common, style,
              full_file, thumb_file, master_size, thumb_size, master_sha256, thumb_sha256,
              revoked_at, revoke_reason
         FROM photos WHERE segment_id = $1 ORDER BY seq`,
      [seg.id],
    );
    const dtos = [];
    for (const p of photos) {
      dtos.push(toPhotoDto(p, await getPhotoAccess(user, p)));
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ segment: toSegmentDto(seg, dtos), nextOrd: ord + 1 < 10 ? ord + 1 : null });
  } catch (err) {
    next(err);
  }
});

/** 轻量同步：主人撤回/恢复后，阅读端轮询此处即可更新，不必重拉全文。 */
readerRouter.get('/sync', requireAuth, async (_req: AuthedRequest, res, next) => {
  try {
    const rows = await query<{ content_version: number; revoked_ids: string[] }>(
      `SELECT b.content_version,
              ARRAY(SELECT id FROM photos WHERE box_id = b.id AND revoked_at IS NOT NULL ORDER BY seq) AS revoked_ids
         FROM boxes b WHERE b.id = $1`,
      [BOX_ID],
    );
    const row = rows[0];
    res.json({
      contentVersion: row?.content_version ?? 1,
      revokedIds: row?.revoked_ids ?? [],
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});
