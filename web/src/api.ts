/**
 * 前端 API 客户端：同源 Cookie 会话；所有媒体地址均由服务端按权限签发为
 * /api/media/... 相对路径，前端不拼接任何外部地址。
 */

export type Role = 'owner' | 'keeper' | 'member' | 'visitor';

export interface UserInfo {
  id: number;
  username: string;
  displayName: string;
  role: Role;
}

export interface Permissions {
  canOriginal: boolean;
  canManage: boolean;
  canApprove: boolean;
}

export type PhotoStatus = 'granted' | 'locked' | 'revoked';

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

export interface SegmentDto {
  id: string;
  ord: number;
  title: string;
  body: string;
  photos: PhotoDto[];
}

export interface ReferenceIndexItem {
  id: string;
  seq: number;
  segmentId: string;
  status: PhotoStatus;
  thumbUrl: string | null;
}

export interface InitResponse {
  box: {
    id: string;
    title: string;
    subtitle: string;
    originalFilename: string;
    originalSize: number;
    originalSha256: string;
    originalCommonBytes: number;
  };
  viewer: UserInfo;
  permissions: Permissions;
  contentVersion: number;
  revokedIds: string[];
  opening: SegmentDto;
  references: ReferenceIndexItem[];
  firstGranted: {
    id: string;
    seq: number;
    title?: string;
    thumbUrl: string;
    fullUrl: string;
    thumbBytes?: number;
    fullBytes?: number;
  } | null;
  segmentCount: number;
}

export interface AccessRequest {
  id: number;
  box_id: string;
  user_id: number;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  decided_by: number | null;
  decided_at: string | null;
  created_at: string;
  username?: string;
  display_name?: string;
}

export interface AdminPhotoMatrix {
  id: string;
  seq: number;
  segmentId: string;
  title: string;
  caption: string;
  common: boolean;
  revokedAt: string | null;
  revokeReason: string | null;
  grants: { jia: boolean; yi: boolean; guest: boolean };
}

export interface AdminState {
  users: Array<{ id: number; username: string; displayName: string; role: Role; originalEntitled: boolean }>;
  photos: AdminPhotoMatrix[];
}

export interface MetricEvent {
  ts: number;
  method: string;
  route: string;
  status: number;
  reqBytes: number;
  resBytes: number;
  durationMs: number;
  userId: number | null;
  stage: string | null;
}

export interface MetricsResponse {
  stages: Array<{ stage: string; requests: number; resBytes: number; errorCount: number; avgMs: number }>;
  routes: Array<{ key: string; requests: number; bytes: string; errors: number; avgMs: string }>;
  recent: MetricEvent[];
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(status: number, message: string, data: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

interface RequestOptions extends RequestInit {
  stage?: string;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (options.stage) headers.set('X-Stage', options.stage);
  const res = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      typeof data === 'object' && data && 'message' in data
        ? String((data as { message: unknown }).message)
        : `请求失败（${res.status}）`;
    throw new ApiError(res.status, msg, data);
  }
  return data as T;
}

/** 只允许同源 /api/media 相对地址进入 <img src>。 */
export function safeMediaUrl(url: string | undefined | null): string | undefined {
  if (typeof url !== 'string') return undefined;
  if (url.startsWith('/api/media/') && !url.includes('//')) return url;
  return undefined;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

export async function sha256Hex(buf: ArrayBuffer): Promise<string | null> {
  // 127.0.0.1/localhost 为安全上下文；经 LAN http 访问时 subtle 可能不可用，
  // 此时返回 null，由调用方跳过浏览器端哈希（字节一致性由服务端清单与 verify harness 权威核对）。
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const api = {
  me: () => request<{ user: UserInfo; permissions: Permissions }>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<{ user: UserInfo; permissions: Permissions }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
      stage: 'auth',
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  init: () => request<InitResponse>('/api/reader/init', { stage: 'first-screen' }),
  segment: (ord: number) =>
    request<{ segment: SegmentDto; nextOrd: number | null }>(`/api/reader/segments/${ord}`, { stage: 'reading' }),
  sync: () =>
    request<{ contentVersion: number; revokedIds: string[]; serverTime: string }>('/api/reader/sync', {
      stage: 'sync',
    }),

  originalMeta: () =>
    request<{ filename: string; size: number; sha256: string; commonPhotoBytes: number }>(
      '/api/media/original/meta',
      { stage: 'download-meta' },
    ),
  async downloadOriginal(): Promise<{ bytes: number; sha256: string | null; blob: Blob }> {
    const res = await fetch('/api/media/original', {
      credentials: 'same-origin',
      headers: { 'X-Stage': 'original-download' },
    });
    if (!res.ok) {
      let message = `原件下载失败（${res.status}）`;
      try {
        const body = await res.json();
        if (body?.message) message = body.message;
      } catch {
        /* ignore */
      }
      throw new ApiError(res.status, message, null);
    }
    const buf = await res.arrayBuffer();
    return { bytes: buf.byteLength, sha256: await sha256Hex(buf), blob: new Blob([buf], { type: 'application/octet-stream' }) };
  },

  createAccessRequest: (reason: string) =>
    request<{ request: AccessRequest }>('/api/access-requests/requests', {
      method: 'POST',
      body: JSON.stringify({ reason }),
      stage: 'access-request',
    }),
  myRequests: () =>
    request<{ requests: AccessRequest[]; activeReleases: Array<{ id: number; expires_at: string; created_at: string }> }>(
      '/api/access-requests/requests/mine',
    ),
  listRequests: () => request<{ requests: AccessRequest[] }>('/api/access-requests/requests'),
  approveRequest: (id: number) =>
    request<{ ok: boolean; decision: string }>(`/api/access-requests/requests/${id}/approve`, { method: 'POST' }),
  rejectRequest: (id: number) =>
    request<{ ok: boolean; decision: string }>(`/api/access-requests/requests/${id}/reject`, { method: 'POST' }),

  adminState: () => request<AdminState>('/api/admin/state'),
  updateGrants: (updates: Array<{ username: string; photoId: string; canView: boolean }>) =>
    request<{ ok: boolean; changed: number }>('/api/admin/grants', {
      method: 'PUT',
      body: JSON.stringify({ updates }),
      stage: 'admin-assign',
    }),
  setOriginalEntitlement: (username: string, granted: boolean) =>
    request<{ ok: boolean; username: string; granted: boolean }>('/api/admin/original-entitlements', {
      method: 'PUT',
      body: JSON.stringify({ username, granted }),
      stage: 'admin-assign',
    }),
  revokePhoto: (id: string, reason: string) =>
    request<{ ok: boolean; id: string; revokedAt: string }>(`/api/admin/photos/${id}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
      stage: 'admin-revoke',
    }),
  restorePhoto: (id: string) =>
    request<{ ok: boolean; id: string; restored: boolean }>(`/api/admin/photos/${id}/restore`, {
      method: 'POST',
      stage: 'admin-restore',
    }),
  metrics: () => request<MetricsResponse>('/api/admin/metrics', { stage: 'admin-metrics' }),
  overview: () =>
    request<{ photos: number; revoked: number; pendingRequests: number; users: number }>('/api/admin/overview'),

  /* ---------------- 纪念杯：实物标签与录音 ---------------- */
  audioStand: () => request<AudioStandResponse>('/api/audio/stand', { stage: 'audio-stand' }),
  resolveTag: (uid: string) => request<TagResolveResponse>(`/api/audio/tags/${encodeURIComponent(uid)}`, { stage: 'tag-resolve' }),
  audioReviews: () => request<AudioReviewsResponse>('/api/audio/reviews', { stage: 'tag-review' }),
  reviewTag: (uid: string, action: 'activate' | 'disable', recordingId?: string) =>
    request<{ ok: boolean; uid: string; status: string; recordingId?: string }>(
      `/api/audio/tags/${encodeURIComponent(uid)}/review`,
      { method: 'POST', body: JSON.stringify({ action, recordingId }), stage: 'tag-review' },
    ),
};

/* ---------------- 纪念杯：标签 / 录音 DTO ---------------- */

export type TagStatus = 'active' | 'pending_review' | 'disabled';

export interface StandTagDto {
  uid: string;
  label: string;
  status: TagStatus;
  cupNo: number | null;
  mismatchNote?: string;
}

export interface AudioStandResponse {
  tags: StandTagDto[];
  recordings: Array<{ id: string; cupNo: number; title: string; durationSec: number; markerFreqHz: number }>;
  playable: string[];
}

export interface TagRecordingDto {
  id: string;
  cupNo: number;
  title: string;
  durationSec: number;
  marker: { freqHz: number; positionsSec: number[] };
  stream: { url: string; sha256: string; totalBytes: number; segDurSec: number; offsets: number[] };
}

export type TagResolveResponse =
  | { status: 'ok'; tag: { uid: string; label: string; status: TagStatus }; canPlay: true; recording: TagRecordingDto }
  | { status: 'ok'; tag: { uid: string; label: string; status: TagStatus }; canPlay: false; recording: { cupNo: number; title: string; durationSec: number } }
  | { status: 'pending_review'; tag: { uid: string; label: string; status: TagStatus }; mismatchNote: string }
  | { status: 'disabled'; tag: { uid: string; label: string; status: TagStatus } };

export interface AudioReviewItem {
  uid: string;
  label: string;
  status: TagStatus;
  recordingId: string | null;
  mismatchNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

export interface AudioReviewsResponse {
  reviews: AudioReviewItem[];
  recordings: Array<{ id: string; cupNo: number; title: string }>;
}
