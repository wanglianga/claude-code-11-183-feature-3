/**
 * 数据库迁移 + 种子。
 *   node server/dist/seed.js            幂等：建表、补齐账号/权限/内容（保留撤回等运行态）
 *   node server/dist/seed.js --reset     清空全部表并重新生成内容与权限矩阵（验证前使用）
 */
import { config } from './config';
import { migrate, resetAllData, pool, closeDb } from './db';
import { hashPassword } from './auth';
import {
  generateContent,
  BOX_ID,
  BOX_TITLE,
  BOX_SUBTITLE,
  ORIGINAL_FILENAME,
  type ContentManifest,
} from './content';
import { generateAudioContent, AUDIO_RECORDINGS, type AudioManifest } from './audio-content';

interface AccountSeed {
  username: string;
  password: string;
  displayName: string;
  role: 'owner' | 'keeper' | 'member' | 'visitor';
  note: string;
}

export const ACCOUNTS: AccountSeed[] = [
  { username: 'owner', password: 'owner123', displayName: '林慧兰 · 主人', role: 'owner', note: '纪念盒主人：指派权限、撤回引用、查看指标' },
  { username: 'keeper', password: 'keeper123', displayName: '林建 · 保管人', role: 'keeper', note: '保管人：审批亲友的原件领取申请（放行/拒绝）' },
  { username: 'jia', password: 'jia123', displayName: '甲 · 林晓', role: 'member', note: '甲：独立会话阅读，可见被指派的 27 张照片，无原件权' },
  { username: 'yi', password: 'yi123', displayName: '乙 · 林宁', role: 'member', note: '乙：独立会话阅读，可见另一组照片，被主人指派可下载原件' },
  { username: 'guest', password: 'guest123', displayName: '周阿姨 · 亲友', role: 'visitor', note: '亲友访客：可读常用与被授权照片，可申请保管人放行领取原件' },
];

async function ensureUsers(): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const acc of ACCOUNTS) {
    const { salt, hash } = hashPassword(acc.password);
    const rows = await pool.query<{ id: number }>(
      `INSERT INTO users (username, display_name, role, password_salt, password_hash)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (username) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [acc.username, acc.displayName, acc.role, salt, hash],
    );
    ids.set(acc.username, rows.rows[0].id);
  }
  return ids;
}

async function seedContent(manifest: ContentManifest, userIds: Map<string, number>): Promise<void> {
  const ownerId = userIds.get('owner')!;

  await pool.query(
    `INSERT INTO boxes (id, title, subtitle, owner_user_id, original_filename, original_size, original_sha256, original_common_bytes, content_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1)
     ON CONFLICT (id) DO NOTHING`,
    [
      BOX_ID, BOX_TITLE, BOX_SUBTITLE, ownerId,
      ORIGINAL_FILENAME, manifest.original.size, manifest.original.sha256,
      manifest.original.commonPhotoBytes,
    ],
  );

  for (const seg of manifest.segments) {
    await pool.query(
      `INSERT INTO segments (id, box_id, ord, title, body)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO NOTHING`,
      [seg.id, BOX_ID, seg.ord, seg.title, seg.body],
    );
  }

  for (const p of manifest.photos) {
    await pool.query(
      `INSERT INTO photos
        (id, box_id, seq, segment_id, title, caption, common, style,
         full_file, thumb_file, master_size, thumb_size, master_sha256, thumb_sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.id, BOX_ID, p.seq, p.segmentId, p.title, p.caption, p.common, p.style,
        p.fullFile, p.thumbFile, p.masterSize, p.thumbSize, p.masterSha256, p.thumbSha256,
      ],
    );
  }

  // 权限矩阵：为 jia/yi/guest 三个账号写入全部 40 行 can_view（false 也显式落库，便于管理台调整）。
  for (const username of ['jia', 'yi', 'guest'] as const) {
    const userId = userIds.get(username)!;
    for (const p of manifest.photos) {
      const canView = p.grant[username] === true;
      await pool.query(
        `INSERT INTO grants (user_id, photo_id, can_view) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, photo_id) DO NOTHING`,
        [userId, p.id, canView],
      );
    }
  }

  // 主人指派：乙拥有原件下载权（种子状态下唯一的非主人原件持有人）。
  const yiId = userIds.get('yi')!;
  await pool.query(
    `INSERT INTO original_entitlements (user_id, granted_by, note)
     VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO NOTHING`,
    [yiId, ownerId, '主人指派：乙是家庭原件保管人，可下载与原件字节一致的 MEMBOX 文件'],
  );
}

/* ---------------- 纪念杯录音：录音 / 实物标签 / 播放授权 ---------------- */

/** 展台实物标签：TAG-MIS-4 是错配待核标签（在①号杯旁拾得，登记却指向②号材料）。 */
const TAG_SEEDS: Array<{ uid: string; label: string; recordingId: string | null; status: 'active' | 'pending_review'; note?: string }> = [
  { uid: 'TAG-CUP-1', label: '展台纪念杯 ①', recordingId: 'rec-1', status: 'active' },
  { uid: 'TAG-CUP-2', label: '展台纪念杯 ②', recordingId: 'rec-2', status: 'active' },
  { uid: 'TAG-CUP-3', label: '展台纪念杯 ③', recordingId: 'rec-3', status: 'active' },
  {
    uid: 'TAG-MIS-4',
    label: '拾得的脱落标签 ④',
    recordingId: 'rec-2',
    status: 'pending_review',
    note: '标签在 ① 号杯旁拾得，登记却指向 ② 号杯材料，疑似错配，待保管人核对后再开放',
  },
];

/** 播放授权矩阵：guest（亲友）只有 ①② 两段；第三段不给这位亲友。 */
const AUDIO_GRANT_PLAN: Record<string, Record<string, boolean>> = {
  jia: { 'rec-1': true, 'rec-2': false, 'rec-3': false },
  yi: { 'rec-1': true, 'rec-2': true, 'rec-3': false },
  guest: { 'rec-1': true, 'rec-2': true, 'rec-3': false },
};

async function seedAudio(manifest: AudioManifest, userIds: Map<string, number>): Promise<void> {
  for (const rec of manifest.recordings) {
    await pool.query(
      `INSERT INTO audio_recordings
        (id, box_id, cup_no, title, file, duration_sec, size_bytes, sha256,
         marker_freq_hz, marker_positions, seg_dur_sec, seg_offsets)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO NOTHING`,
      [
        rec.id, BOX_ID, rec.cupNo, rec.title, rec.file, rec.durationSec, rec.sizeBytes, rec.sha256,
        rec.markerFreqHz, JSON.stringify(manifest.markerPositionsSec),
        manifest.format.segmentDurSec, JSON.stringify(rec.segmentOffsets),
      ],
    );
  }

  for (const tag of TAG_SEEDS) {
    await pool.query(
      `INSERT INTO physical_tags (uid, box_id, label, recording_id, status, mismatch_note)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (uid) DO NOTHING`,
      [tag.uid, BOX_ID, tag.label, tag.recordingId, tag.status, tag.note ?? null],
    );
  }

  for (const [username, plan] of Object.entries(AUDIO_GRANT_PLAN)) {
    const userId = userIds.get(username);
    if (!userId) continue;
    for (const rec of AUDIO_RECORDINGS) {
      await pool.query(
        `INSERT INTO audio_grants (user_id, recording_id, can_play) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, recording_id) DO NOTHING`,
        [userId, rec.id, plan[rec.id] === true],
      );
    }
  }
}

export async function runSeed(options: { reset?: boolean } = {}): Promise<void> {
  await migrate();
  if (options.reset) {
    await resetAllData();
    // 重置后 users 为空，重新插入。
  }
  const content = generateContent(config.dataDir);
  const userIds = await ensureUsers();
  await seedContent(content.manifest, userIds);

  // 纪念杯录音：确定性生成（已生成且哈希一致时跳过编码），并写入录音/标签/授权。
  const audio = await generateAudioContent(config.dataDir);
  await seedAudio(audio.manifest, userIds);

  // 清理过期会话/释放（幂等维护）。
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');

  const jiaCount = content.manifest.photos.filter((p) => p.grant.jia).length;
  const yiCount = content.manifest.photos.filter((p) => p.grant.yi).length;
  const guestCount = content.manifest.photos.filter((p) => p.grant.guest).length;
  console.log('[seed] 纪念盒内容已就绪');
  console.log(`[seed] DATA_DIR=${config.dataDir}`);
  console.log(`[seed] 原件 ${content.originalSize} 字节 (${(content.originalSize / 1024 / 1024).toFixed(3)} MiB) sha256=${content.originalSha256.slice(0, 24)}…`);
  console.log(`[seed] 常用照片区 p01–p06 主图合计 ${content.commonPhotoBytes} 字节 (${(content.commonPhotoBytes / 1024).toFixed(1)} KiB)`);
  console.log(`[seed] 照片 40 张；可见数 甲=${jiaCount} 乙=${yiCount} 访客=${guestCount}`);
  for (const rec of audio.manifest.recordings) {
    console.log(
      `[seed] 录音 ${rec.id}（${rec.cupNo} 号杯）${rec.durationSec}s ${(rec.sizeBytes / 1024 / 1024).toFixed(2)} MiB` +
      ` 标识 ${rec.markerFreqHz}Hz@${audio.manifest.markerPositionsSec.join(',')}s sha256=${rec.sha256.slice(0, 16)}…${audio.reused ? '（复用）' : ''}`,
    );
  }
  if (!audio.reused) console.log(`[seed] 三段录音编码耗时 ${(audio.encodeMs / 1000).toFixed(1)}s`);
  console.log('[seed] 测试账号: owner/owner123 keeper/keeper123 jia/jia123 yi/yi123 guest/guest123');
}

async function main(): Promise<void> {
  const reset = process.argv.includes('--reset');
  try {
    await runSeed({ reset });
  } catch (err) {
    console.error('[seed] 失败:', err);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}

// 仅在作为 CLI 直接运行时执行 main（被 verify 等以模块方式复用时不自动执行）。
if (require.main === module) {
  void main();
}
