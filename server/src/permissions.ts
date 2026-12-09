import { query } from './db';
import type { PublicUser } from './auth';

export interface PhotoRow {
  id: string;
  box_id: string;
  seq: number;
  segment_id: string;
  title: string;
  caption: string;
  common: boolean;
  style: number;
  full_file: string;
  thumb_file: string;
  master_size: number;
  thumb_size: number;
  master_sha256: string;
  thumb_sha256: string;
  revoked_at: Date | null;
  revoke_reason: string | null;
}

export interface SegmentRow {
  id: string;
  box_id: string;
  ord: number;
  title: string;
  body: string;
}

export type PhotoStatus = 'granted' | 'locked' | 'revoked';

export interface PhotoAccess {
  view: boolean;
  status: PhotoStatus;
}

/**
 * 实时照片访问判定：每次请求都查库，因此主人撤回后，
 * 已签发页面里的旧地址在再次请求媒体时会被立即拒绝。
 */
export async function getPhotoAccess(user: PublicUser, photo: PhotoRow): Promise<PhotoAccess> {
  if (photo.revoked_at) {
    // 主人在管理台仍可查看撤回项（用于恢复/核对）；其他所有人一律拒绝。
    if (user.role === 'owner') return { view: true, status: 'revoked' };
    return { view: false, status: 'revoked' };
  }
  if (user.role === 'owner' || user.role === 'keeper') {
    return { view: true, status: 'granted' };
  }
  const rows = await query<{ can_view: boolean }>(
    'SELECT can_view FROM grants WHERE user_id = $1 AND photo_id = $2',
    [user.id, photo.id],
  );
  if (rows[0]?.can_view === true) return { view: true, status: 'granted' };
  return { view: false, status: 'locked' };
}

/** 原件下载权：主人 / 被主人指派的人（种子中为乙）/ 保管人放行且在有效期内的领取人。 */
export async function canDownloadOriginal(user: PublicUser): Promise<boolean> {
  if (user.role === 'owner') return true;
  const entitlement = await query('SELECT 1 FROM original_entitlements WHERE user_id = $1 LIMIT 1', [user.id]);
  if (entitlement.length > 0) return true;
  const release = await query(
    'SELECT 1 FROM original_releases WHERE user_id = $1 AND expires_at > now() LIMIT 1',
    [user.id],
  );
  return release.length > 0;
}

export interface PhotoDto {
  id: string;
  seq: number;
  segmentId: string;
  status: PhotoStatus;
  title?: string;
  caption?: string;
  common?: boolean;
  thumbUrl?: string;
  fullUrl?: string;
  thumbBytes?: number;
  fullBytes?: number;
}

/** 只有 granted 才产出媒体地址；locked/revoked 只给 id 与状态，绝不泄露 URL。 */
export function toPhotoDto(photo: PhotoRow, access: PhotoAccess): PhotoDto {
  if (access.status !== 'granted') {
    return { id: photo.id, seq: photo.seq, segmentId: photo.segment_id, status: access.status };
  }
  return {
    id: photo.id,
    seq: photo.seq,
    segmentId: photo.segment_id,
    title: photo.title,
    caption: photo.caption,
    common: photo.common,
    status: 'granted',
    thumbUrl: `/api/media/photos/${photo.id}/thumb`,
    fullUrl: `/api/media/photos/${photo.id}/full`,
    thumbBytes: photo.thumb_size,
    fullBytes: photo.master_size,
  };
}

export interface SegmentDto {
  id: string;
  ord: number;
  title: string;
  body: string;
  photos: PhotoDto[];
}

export function toSegmentDto(seg: SegmentRow, dtos: PhotoDto[]): SegmentDto {
  return { id: seg.id, ord: seg.ord, title: seg.title, body: seg.body, photos: dtos };
}

export interface BoxRow {
  id: string;
  title: string;
  subtitle: string;
  original_filename: string;
  original_size: string;
  original_sha256: string;
  original_common_bytes: number;
  content_version: number;
}

export async function getBoxRow(): Promise<BoxRow | null> {
  const rows = await query<BoxRow>(
    'SELECT id, title, subtitle, original_filename, original_size, original_sha256, original_common_bytes, content_version FROM boxes WHERE id = $1',
    ['lin-family-memorial'],
  );
  return rows[0] ?? null;
}

/* ---------------- 纪念杯录音：标签 / 播放权限 ---------------- */

export interface AudioRecordingRow {
  id: string;
  box_id: string;
  cup_no: number;
  title: string;
  file: string;
  duration_sec: number;
  size_bytes: number;
  sha256: string;
  marker_freq_hz: number;
  marker_positions: string;
  seg_dur_sec: number;
  seg_offsets: string;
}

export interface PhysicalTagRow {
  uid: string;
  box_id: string;
  label: string;
  recording_id: string | null;
  status: 'active' | 'pending_review' | 'disabled';
  mismatch_note: string | null;
  reviewed_by: number | null;
  reviewed_at: Date | null;
  created_at: Date;
}

export async function getAudioRecording(id: string): Promise<AudioRecordingRow | null> {
  const rows = await query<AudioRecordingRow>(
    `SELECT id, box_id, cup_no, title, file, duration_sec, size_bytes, sha256,
            marker_freq_hz, marker_positions, seg_dur_sec, seg_offsets
       FROM audio_recordings WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * 录音播放权：主人/保管人隐含全部可播；其余账号以 audio_grants.can_play 为准。
 * 标签只负责找到材料，能否播放完全由这里的逐请求判定决定。
 */
export async function canPlayAudio(user: PublicUser, recordingId: string): Promise<boolean> {
  if (user.role === 'owner' || user.role === 'keeper') return true;
  const rows = await query<{ can_play: boolean }>(
    'SELECT can_play FROM audio_grants WHERE user_id = $1 AND recording_id = $2',
    [user.id, recordingId],
  );
  return rows[0]?.can_play === true;
}

/** 当前用户可播的录音 id 集合（展台清单用，不含任何媒体地址）。 */
export async function playableAudioIds(user: PublicUser): Promise<string[]> {
  if (user.role === 'owner' || user.role === 'keeper') {
    const rows = await query<{ id: string }>('SELECT id FROM audio_recordings ORDER BY cup_no');
    return rows.map((r) => r.id);
  }
  const rows = await query<{ recording_id: string }>(
    'SELECT recording_id FROM audio_grants WHERE user_id = $1 AND can_play = true',
    [user.id],
  );
  return rows.map((r) => r.recording_id);
}
