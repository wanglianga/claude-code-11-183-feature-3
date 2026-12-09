/**
 * 实物标签 → 录音材料的解析与复核路由。
 *
 * 原则：标签只负责「找到材料」，能否播放仍按当前登录亲友的实时权限决定；
 *      错配标签一律挂起为 pending_review（待核），复核前不签发任何媒体地址。
 */
import { Router } from 'express';
import { query } from '../db';
import { requireAuth, requireRole, type AuthedRequest } from '../auth';
import {
  canPlayAudio,
  getAudioRecording,
  playableAudioIds,
  type AudioRecordingRow,
  type PhysicalTagRow,
} from '../permissions';

export const audioRouter = Router();

interface TagDto {
  uid: string;
  label: string;
  status: PhysicalTagRow['status'];
  cupNo: number | null;
  mismatchNote?: string;
}

function recordingStreamDto(rec: AudioRecordingRow) {
  return {
    id: rec.id,
    cupNo: rec.cup_no,
    title: rec.title,
    durationSec: Number(rec.duration_sec),
    marker: {
      freqHz: Number(rec.marker_freq_hz),
      positionsSec: JSON.parse(rec.marker_positions) as number[],
    },
    stream: {
      url: `/api/media/audio/${rec.id}`,
      sha256: rec.sha256,
      totalBytes: rec.size_bytes,
      segDurSec: Number(rec.seg_dur_sec),
      offsets: (JSON.parse(rec.seg_offsets) as number[]),
    },
  };
}

/** 展台清单：全部标签状态 + 录音元信息（不含媒体地址）+ 我可播的录音 id。 */
audioRouter.get('/stand', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const tags = await query<PhysicalTagRow & { cup_no: number | null }>(
      `SELECT t.uid, t.box_id, t.label, t.recording_id, t.status, t.mismatch_note,
              t.reviewed_by, t.reviewed_at, t.created_at, r.cup_no
         FROM physical_tags t
         LEFT JOIN audio_recordings r ON r.id = t.recording_id
        ORDER BY t.uid`,
    );
    const recordings = await query<AudioRecordingRow>(
      `SELECT id, box_id, cup_no, title, file, duration_sec, size_bytes, sha256,
              marker_freq_hz, marker_positions, seg_dur_sec, seg_offsets
         FROM audio_recordings ORDER BY cup_no`,
    );
    const playable = await playableAudioIds(req.user!);
    res.json({
      tags: tags.map(
        (t): TagDto => ({
          uid: t.uid,
          label: t.label,
          status: t.status,
          cupNo: t.cup_no,
          ...(t.status === 'pending_review' && t.mismatch_note ? { mismatchNote: t.mismatch_note } : {}),
        }),
      ),
      recordings: recordings.map((r) => ({
        id: r.id,
        cupNo: r.cup_no,
        title: r.title,
        durationSec: Number(r.duration_sec),
        markerFreqHz: Number(r.marker_freq_hz),
      })),
      playable,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 扫码进入：解析标签。
 *  - active 且有权 → 签发流式播放描述（含同源媒体地址与分段索引）；
 *  - active 但无权 → 只回杯号与标题，绝不给地址；
 *  - pending_review / disabled → 待核/停用状态，不给材料细节。
 */
audioRouter.get('/tags/:uid', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const rows = await query<PhysicalTagRow>(
      `SELECT uid, box_id, label, recording_id, status, mismatch_note, reviewed_by, reviewed_at, created_at
         FROM physical_tags WHERE uid = $1`,
      [req.params.uid],
    );
    const tag = rows[0];
    if (!tag) {
      res.status(404).json({ error: 'tag_not_found', message: '这个标签没有登记在纪念盒里' });
      return;
    }
    if (tag.status === 'pending_review') {
      res.json({
        status: 'pending_review',
        tag: { uid: tag.uid, label: tag.label, status: tag.status },
        mismatchNote: tag.mismatch_note ?? '标签与登记材料不符，待保管人核对',
      });
      return;
    }
    if (tag.status === 'disabled' || !tag.recording_id) {
      res.json({
        status: 'disabled',
        tag: { uid: tag.uid, label: tag.label, status: tag.status },
      });
      return;
    }
    const rec = await getAudioRecording(tag.recording_id);
    if (!rec) {
      res.status(500).json({ error: 'recording_missing', message: '标签指向的录音不存在' });
      return;
    }
    if (!(await canPlayAudio(req.user!, rec.id))) {
      res.json({
        status: 'ok',
        tag: { uid: tag.uid, label: tag.label, status: tag.status },
        canPlay: false,
        recording: { cupNo: rec.cup_no, title: rec.title, durationSec: Number(rec.duration_sec) },
      });
      return;
    }
    res.json({
      status: 'ok',
      tag: { uid: tag.uid, label: tag.label, status: tag.status },
      canPlay: true,
      recording: recordingStreamDto(rec),
    });
  } catch (err) {
    next(err);
  }
});

/** 保管人/主人：待核标签列表（含最近已处理的，便于追溯）。 */
audioRouter.get('/reviews', requireRole('owner', 'keeper'), async (_req, res, next) => {
  try {
    const rows = await query<PhysicalTagRow & { reviewer_name: string | null }>(
      `SELECT t.uid, t.box_id, t.label, t.recording_id, t.status, t.mismatch_note,
              t.reviewed_by, t.reviewed_at, t.created_at, u.display_name AS reviewer_name
         FROM physical_tags t
         LEFT JOIN users u ON u.id = t.reviewed_by
        ORDER BY (t.status = 'pending_review') DESC, t.uid`,
    );
    const recordings = await query<{ id: string; cup_no: number; title: string }>(
      'SELECT id, cup_no, title FROM audio_recordings ORDER BY cup_no',
    );
    res.json({
      reviews: rows.map((t) => ({
        uid: t.uid,
        label: t.label,
        status: t.status,
        recordingId: t.recording_id,
        mismatchNote: t.mismatch_note,
        reviewedBy: t.reviewer_name,
        reviewedAt: t.reviewed_at,
      })),
      recordings: recordings.map((r) => ({ id: r.id, cupNo: r.cup_no, title: r.title })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 保管人/主人复核：确认绑定（可改绑录音）或停用标签。
 * body: { action: 'activate' | 'disable', recordingId?: string }
 */
audioRouter.post('/tags/:uid/review', requireRole('owner', 'keeper'), async (req: AuthedRequest, res, next) => {
  try {
    const { action, recordingId } = (req.body ?? {}) as { action?: unknown; recordingId?: unknown };
    if (action !== 'activate' && action !== 'disable') {
      res.status(400).json({ error: 'bad_request', message: 'action 只能是 activate 或 disable' });
      return;
    }
    const rows = await query<PhysicalTagRow>('SELECT uid, status, recording_id FROM physical_tags WHERE uid = $1', [req.params.uid]);
    const tag = rows[0];
    if (!tag) {
      res.status(404).json({ error: 'tag_not_found' });
      return;
    }
    if (action === 'activate') {
      const targetId = typeof recordingId === 'string' && recordingId ? recordingId : tag.recording_id;
      if (!targetId || !(await getAudioRecording(targetId))) {
        res.status(400).json({ error: 'recording_not_found', message: '改绑目标录音不存在' });
        return;
      }
      await query(
        `UPDATE physical_tags
            SET status = 'active', recording_id = $2, reviewed_by = $3, reviewed_at = now()
          WHERE uid = $1`,
        [tag.uid, targetId, req.user!.id],
      );
      res.json({ ok: true, uid: tag.uid, status: 'active', recordingId: targetId });
      return;
    }
    await query(
      `UPDATE physical_tags
          SET status = 'disabled', reviewed_by = $2, reviewed_at = now()
        WHERE uid = $1`,
      [tag.uid, req.user!.id],
    );
    res.json({ ok: true, uid: tag.uid, status: 'disabled' });
  } catch (err) {
    next(err);
  }
});
