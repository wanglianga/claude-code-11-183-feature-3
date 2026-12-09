import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { query } from '../db';
import { config } from '../config';
import { requireAuth, type AuthedRequest } from '../auth';
import { getPhotoAccess, canDownloadOriginal, getBoxRow, canPlayAudio, getAudioRecording, type PhotoRow } from '../permissions';

export const mediaRouter = Router();

/** 照片媒体：thumb（首屏/列表）或 full（点开首图/灯箱）。每次请求实时鉴权与撤回判定。 */
mediaRouter.get('/photos/:id/:kind', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const { id, kind } = req.params;
    if (kind !== 'thumb' && kind !== 'full') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const rows = await query<PhotoRow>(
      `SELECT id, box_id, seq, segment_id, title, caption, common, style,
              full_file, thumb_file, master_size, thumb_size, master_sha256, thumb_sha256,
              revoked_at, revoke_reason
         FROM photos WHERE id = $1`,
      [id],
    );
    const photo = rows[0];
    if (!photo) {
      res.status(404).json({ error: 'photo_not_found', message: '照片引用不存在' });
      return;
    }
    const access = await getPhotoAccess(req.user!, photo);
    if (!access.view) {
      res.status(403).json({
        error: access.status === 'revoked' ? 'reference_revoked' : 'photo_forbidden',
        message: access.status === 'revoked' ? '该引用已被主人撤回' : '你没有这张照片的访问权限',
      });
      return;
    }
    const rel = kind === 'thumb' ? photo.thumb_file : photo.full_file;
    const filePath = path.join(config.dataDir, rel);
    if (!fs.existsSync(filePath)) {
      res.status(500).json({ error: 'asset_missing', message: '媒体文件尚未生成' });
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.type('image/png');
    res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
});

/** 原件元数据（仅原件权限持有者可见），前端下载后可比对 SHA-256。 */
mediaRouter.get('/original/meta', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    if (!(await canDownloadOriginal(req.user!))) {
      res.status(403).json({ error: 'original_forbidden', message: '你没有领取原件的权限' });
      return;
    }
    const box = await getBoxRow();
    if (!box) {
      res.status(500).json({ error: 'box_missing' });
      return;
    }
    res.json({
      filename: box.original_filename,
      size: Number(box.original_size),
      sha256: box.original_sha256,
      commonPhotoBytes: box.original_common_bytes,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 纪念杯录音流式媒体：支持 HTTP Range（分段精确取字节）。
 * 每次请求（含每个 Range）都实时判定播放权；未授权一律 403 JSON，不返回任何媒体字节。
 */
mediaRouter.get('/audio/:id', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const rec = await getAudioRecording(req.params.id);
    if (!rec) {
      res.status(404).json({ error: 'recording_not_found', message: '录音不存在' });
      return;
    }
    if (!(await canPlayAudio(req.user!, rec.id))) {
      res.status(403).json({ error: 'audio_forbidden', message: '这段录音没有授权给你' });
      return;
    }
    const filePath = path.join(config.dataDir, rec.file);
    let size: number;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      res.status(500).json({ error: 'asset_missing', message: '录音文件尚未生成' });
      return;
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
      if (!m) {
        res.status(416).setHeader('Content-Range', `bytes */${size}`).json({ error: 'range_not_satisfiable' });
        return;
      }
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (!Number.isFinite(start) || start > end || start >= size) {
        res.status(416).setHeader('Content-Range', `bytes */${size}`).json({ error: 'range_not_satisfiable' });
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', end - start + 1);
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Length', size);
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    next(err);
  }
});

/** 原件下载：服务端发送 dataDir 中的原始字节，不做任何转码/压缩，保证字节一致。 */
mediaRouter.get('/original', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    if (!(await canDownloadOriginal(req.user!))) {
      res.status(403).json({ error: 'original_forbidden', message: '只有被主人指派或经保管人放行的账号可以领取原件' });
      return;
    }
    const box = await getBoxRow();
    if (!box) {
      res.status(500).json({ error: 'box_missing' });
      return;
    }
    const filePath = path.join(config.dataDir, box.original_filename);
    if (!fs.existsSync(filePath)) {
      res.status(500).json({ error: 'original_missing', message: '原件文件尚未生成' });
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.download(filePath, box.original_filename);
  } catch (err) {
    next(err);
  }
});
