/**
 * 纪念盒内容生成器（确定性、无外部资源）。
 *
 * 产出：
 *  - 40 个带权限差异的照片引用（每张生成确定性 PNG 主图与缩略图）；
 *  - 一份恰好 1.20 MiB（1_258_291 字节）的「原件」bundle（MEMBOX01 分帧格式）：
 *    开头为说明文字 + p01–p06 常用照片（主图载荷合计恰好 80 KiB），
 *    其后是 9 段题注与其余照片；总体积差额以 PNG 私有 mxPd 块确定性分摊对齐；
 *  - data/content-manifest.json（尺寸 / SHA-256 / 权限矩阵），供种子与验证核对。
 *
 * 所有字节均由本文件确定性生成，重复执行得到完全一致的原件字节。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const BOX_ID = 'lin-family-memorial';
export const BOX_TITLE = '林家的私人纪念盒';
export const BOX_SUBTITLE = '妈妈留下的家庭留言 · 40 张照片引用 · 私人保管';
export const ORIGINAL_FILENAME = 'lin-family-letter-original.membox';
export const MANIFEST_FILENAME = 'content-manifest.json';
/** 目标原件大小：1.20 MiB = 1_258_291 字节 */
export const TARGET_ORIGINAL_SIZE = 1_258_291;
/** 常用照片区域目标：80 KiB = 81_920 字节（p01–p06 主图 PNG 合计） */
export const TARGET_COMMON_BYTES = 81_920;

export interface GrantPlan {
  jia: boolean;
  yi: boolean;
  guest: boolean;
}

export interface SegmentDef {
  id: string;
  ord: number;
  title: string;
  body: string;
  photoIds: string[];
}

export interface PhotoMeta {
  id: string;
  seq: number;
  segmentId: string;
  title: string;
  caption: string;
  common: boolean;
  style: number;
  grant: GrantPlan;
  /** 常用照片的精确主图目标体积（其余照片不设单图目标，参与整体对齐）。 */
  targetMasterBytes: number;
}

export interface PhotoAsset extends PhotoMeta {
  fullFile: string;
  thumbFile: string;
  master: Buffer;
  thumb: Buffer;
  masterSize: number;
  thumbSize: number;
  masterSha256: string;
  thumbSha256: string;
  naturalMasterSize: number;
  alignmentPadBytes: number;
}

export interface GeneratedContent {
  original: Buffer;
  originalSize: number;
  originalSha256: string;
  commonPhotoBytes: number;
  commonFrameBytes: number;
  segments: SegmentDef[];
  photos: PhotoAsset[];
  manifest: ContentManifest;
}

export interface ContentManifest {
  boxId: string;
  title: string;
  subtitle: string;
  generatedBy: string;
  original: {
    filename: string;
    size: number;
    sha256: string;
    targetSize: number;
    magic: string;
    frameCount: number;
    commonPhotoBytes: number;
    commonFrameBytes: number;
    commonPhotoIds: string[];
    alignmentDistributed: boolean;
  };
  segments: Array<{ id: string; ord: number; title: string; body: string; photoIds: string[] }>;
  photos: Array<{
    id: string;
    seq: number;
    segmentId: string;
    title: string;
    caption: string;
    common: boolean;
    style: number;
    grant: GrantPlan;
    fullFile: string;
    thumbFile: string;
    masterSize: number;
    thumbSize: number;
    masterSha256: string;
    thumbSha256: string;
    naturalMasterSize: number;
    alignmentPadBytes: number;
  }>;
}

/* ------------------------------------------------------------------ */
/* 确定性随机与 PNG 编码（自适应行滤波）                                 */
/* ------------------------------------------------------------------ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(text: string): number {
  return crypto.createHash('sha256').update(text).digest().readUInt32BE(0);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

interface PngExtraChunk {
  type: string;
  data: Buffer;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function absByteScore(buf: Buffer): number {
  let s = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const v = buf[i];
    s += v >= 128 ? v - 256 : v;
    if (s > 1 << 30) return s;
  }
  return s;
}

/** 对 RGBA 像素做逐行自适应滤波（None/Sub/Up/Average/Paeth 中选残差最小者）。 */
function filterScanlines(width: number, height: number, rgba: Buffer): Buffer {
  const bpp = 4;
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    const row = rgba.subarray(rowStart, rowStart + stride);
    const candidates: Array<{ type: number; data: Buffer; score: number }> = [];

    const none = Buffer.from(row);
    candidates.push({ type: 0, data: none, score: absByteScore(none) });

    const sub = Buffer.alloc(stride);
    for (let x = bpp; x < stride; x += 1) sub[x] = (row[x] - row[x - bpp]) & 0xff;
    candidates.push({ type: 1, data: sub, score: absByteScore(sub) });

    const up = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) up[x] = (row[x] - prev[x]) & 0xff;
    candidates.push({ type: 2, data: up, score: absByteScore(up) });

    const avg = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? row[x - bpp] : 0;
      avg[x] = (row[x] - ((a + prev[x]) >> 1)) & 0xff;
    }
    candidates.push({ type: 3, data: avg, score: absByteScore(avg) });

    const pa = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const c = x >= bpp ? prev[x - bpp] : 0;
      pa[x] = (row[x] - paethPredictor(a, prev[x], c)) & 0xff;
    }
    candidates.push({ type: 4, data: pa, score: absByteScore(pa) });

    let best = candidates[0];
    for (const cand of candidates.slice(1)) {
      if (cand.score < best.score) best = cand;
    }
    const outRow = y * (stride + 1);
    out[outRow] = best.type;
    best.data.copy(out, outRow + 1);
    prev = Buffer.from(row);
  }
  return out;
}

/** 编码 8-bit RGBA PNG；可在 IDAT 前插入私有 ancillary chunk（用于确定性体积对齐）。 */
export function encodePng(width: number, height: number, rgba: Buffer, extraChunks: PngExtraChunk[] = []): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = filterScanlines(width, height, rgba);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    ...extraChunks.map((c) => pngChunk(c.type, c.data)),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 生成确定性的私有对齐块字节（mxPd，PNG 解码器会忽略未知块）。 */
function alignmentChunkData(seedText: string, length: number): Buffer {
  const data = Buffer.alloc(length);
  const rng = mulberry32(hashSeed(`mxPd:${seedText}`));
  for (let i = 0; i < length; i += 1) data[i] = rng() % 256;
  return data;
}

/* ------------------------------------------------------------------ */
/* 确定性「照片」绘制（抽象家庭记忆插画，无任何外部资源）                */
/* ------------------------------------------------------------------ */

class Canvas {
  readonly w: number;
  readonly h: number;
  readonly px: Buffer;
  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.px = Buffer.alloc(w * h * 4);
  }
  set(x: number, y: number, r: number, g: number, b: number, a = 255): void {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= this.w || yi >= this.h) return;
    const i = (yi * this.w + xi) * 4;
    if (a >= 255 || this.px[i + 3] === 0) {
      this.px[i] = r; this.px[i + 1] = g; this.px[i + 2] = b; this.px[i + 3] = a;
    } else {
      const af = a / 255;
      this.px[i] = Math.round(r * af + this.px[i] * (1 - af));
      this.px[i + 1] = Math.round(g * af + this.px[i + 1] * (1 - af));
      this.px[i + 2] = Math.round(b * af + this.px[i + 2] * (1 - af));
      this.px[i + 3] = 255;
    }
  }
  rect(x0: number, y0: number, x1: number, y1: number, c: [number, number, number], a = 255): void {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(this.h, Math.round(y1)); y += 1) {
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(this.w, Math.round(x1)); x += 1) {
        this.set(x, y, c[0], c[1], c[2], a);
      }
    }
  }
  vGradient(y0: number, y1: number, top: [number, number, number], bottom: [number, number, number]): void {
    for (let y = Math.max(0, y0); y < Math.min(this.h, y1); y += 1) {
      const t = (y - y0) / Math.max(1, y1 - y0);
      const c: [number, number, number] = [
        Math.round(top[0] + (bottom[0] - top[0]) * t),
        Math.round(top[1] + (bottom[1] - top[1]) * t),
        Math.round(top[2] + (bottom[2] - top[2]) * t),
      ];
      this.rect(0, y, this.w, y + 1, c);
    }
  }
  circle(cx: number, cy: number, rad: number, c: [number, number, number], a = 255): void {
    for (let y = Math.floor(cy - rad); y <= Math.ceil(cy + rad); y += 1) {
      for (let x = Math.floor(cx - rad); x <= Math.ceil(cx + rad); x += 1) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= rad) this.set(x, y, c[0], c[1], c[2], a);
      }
    }
  }
  triangle(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, c: [number, number, number]): void {
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(y0, y1, y2)));
    for (let y = minY; y <= maxY; y += 1) {
      const xs: number[] = [];
      const edges: Array<[number, number, number, number]> = [[x0, y0, x1, y1], [x1, y1, x2, y2], [x2, y2, x0, y0]];
      for (const [ax, ay, bx, by] of edges) {
        if ((ay <= y && by > y) || (by <= y && ay > y)) {
          xs.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
        }
      }
      if (xs.length >= 2) {
        xs.sort((p, q) => p - q);
        this.rect(xs[0], y, xs[xs.length - 1] + 1, y + 1, c);
      }
    }
  }
  /** 叠加细微颗粒，让主图体积接近真实照片但仍可预测。 */
  grain(rng: () => number, amplitude: number, density = 1): void {
    for (let i = 0; i < this.px.length; i += 4) {
      if (rng() > density) continue;
      const n = Math.round((rng() - 0.5) * 2 * amplitude);
      this.px[i] = clamp255(this.px[i] + n);
      this.px[i + 1] = clamp255(this.px[i + 1] + n);
      this.px[i + 2] = clamp255(this.px[i + 2] + n);
    }
  }
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

interface Palette {
  skyTop: [number, number, number];
  skyBottom: [number, number, number];
  accent: [number, number, number];
  ground: [number, number, number];
  ink: [number, number, number];
}

const PALETTES: Palette[] = [
  { skyTop: [255, 214, 170], skyBottom: [255, 158, 128], accent: [255, 236, 170], ground: [122, 168, 92], ink: [92, 64, 52] },
  { skyTop: [198, 230, 255], skyBottom: [126, 184, 232], accent: [255, 244, 200], ground: [96, 150, 110], ink: [60, 72, 96] },
  { skyTop: [255, 236, 205], skyBottom: [240, 190, 150], accent: [214, 92, 72], ground: [150, 110, 78], ink: [80, 54, 40] },
  { skyTop: [226, 240, 220], skyBottom: [168, 206, 178], accent: [244, 200, 92], ground: [108, 158, 96], ink: [58, 84, 60] },
  { skyTop: [236, 224, 255], skyBottom: [188, 170, 230], accent: [255, 214, 232], ground: [132, 120, 178], ink: [70, 60, 100] },
  { skyTop: [255, 228, 196], skyBottom: [255, 170, 120], accent: [232, 78, 78], ground: [120, 160, 96], ink: [96, 52, 44] },
  { skyTop: [206, 232, 250], skyBottom: [150, 196, 226], accent: [255, 255, 255], ground: [178, 178, 186], ink: [70, 80, 96] },
  { skyTop: [255, 214, 190], skyBottom: [236, 120, 110], accent: [255, 224, 130], ground: [140, 96, 70], ink: [90, 40, 36] },
  { skyTop: [214, 244, 224], skyBottom: [140, 206, 170], accent: [255, 150, 190], ground: [96, 168, 110], ink: [52, 90, 66] },
  { skyTop: [224, 230, 255], skyBottom: [150, 168, 224], accent: [255, 236, 160], ground: [110, 128, 178], ink: [56, 60, 104] },
];

/** 按归一化坐标绘制一张风格化家庭记忆插画。 */
function renderScene(width: number, height: number, seed: number, style: number, grainAmp: number): Buffer {
  const rng = mulberry32(seed);
  const c = new Canvas(width, height);
  const p = PALETTES[style % PALETTES.length];
  const horizon = Math.round(height * (0.58 + rng() * 0.08));
  c.vGradient(0, horizon, p.skyTop, p.skyBottom);
  c.vGradient(horizon, height, p.ground, [Math.round(p.ground[0] * 0.72), Math.round(p.ground[1] * 0.72), Math.round(p.ground[2] * 0.72)]);

  const sunX = width * (0.18 + rng() * 0.64);
  const sunY = height * (0.14 + rng() * 0.16);
  const sunR = Math.min(width, height) * (0.07 + rng() * 0.03);
  c.circle(sunX, sunY, sunR * 1.25, p.accent, 60);
  c.circle(sunX, sunY, sunR, p.accent);

  const motif = style % 5;
  if (motif === 0) {
    const hw = width * 0.34;
    const hx = width * 0.5 - hw / 2 + (rng() - 0.5) * width * 0.1;
    const hy = horizon - height * 0.22;
    c.rect(hx, hy, hx + hw, horizon + height * 0.02, p.ink);
    c.triangle(hx - width * 0.04, hy, hx + hw / 2, hy - height * 0.16, hx + hw + width * 0.04, hy, [178, 74, 60]);
    c.rect(hx + hw * 0.42, hy + height * 0.08, hx + hw * 0.58, horizon, [238, 220, 180]);
    c.rect(hx + hw * 0.12, hy + height * 0.07, hx + hw * 0.3, hy + height * 0.16, [190, 226, 240]);
    c.rect(hx + hw * 0.7, hy + height * 0.07, hx + hw * 0.88, hy + height * 0.16, [190, 226, 240]);
  } else if (motif === 1) {
    const seaTop = horizon;
    c.vGradient(seaTop, height, [96, 170, 214], [40, 104, 168]);
    for (let i = 0; i < 7; i += 1) {
      const y = seaTop + ((i + 1) / 8) * (height - seaTop);
      for (let x = 0; x < width; x += 6) {
        const wy = y + Math.sin((x / width) * Math.PI * 4 + i) * 2;
        c.rect(x, wy, x + 4, wy + 1, [230, 246, 255], 160);
      }
    }
    const bx = width * 0.5;
    const by = horizon + height * 0.12;
    c.triangle(bx - width * 0.05, by, bx + width * 0.05, by, bx, by - height * 0.16, [250, 250, 245]);
    c.rect(bx - width * 0.07, by, bx + width * 0.07, by + height * 0.02, p.ink);
  } else if (motif === 2) {
    const ty = horizon - height * 0.02;
    c.rect(width * 0.12, ty, width * 0.88, ty + height * 0.05, p.ink);
    c.rect(width * 0.18, ty + height * 0.05, width * 0.22, height, p.ink);
    c.rect(width * 0.78, ty + height * 0.05, width * 0.82, height, p.ink);
    c.circle(width * 0.5, ty - height * 0.05, height * 0.07, [226, 196, 140]);
    c.rect(width * 0.42, ty - height * 0.05, width * 0.58, ty - height * 0.01, [206, 170, 110]);
    for (let i = 0; i < 3; i += 1) {
      c.circle(width * (0.3 + i * 0.2), ty - height * 0.12 - i * 2, 3, [255, 255, 255], 120);
    }
  } else if (motif === 3) {
    const tx = width * (0.3 + rng() * 0.4);
    c.rect(tx - width * 0.02, horizon - height * 0.2, tx + width * 0.02, horizon, [110, 78, 52]);
    c.circle(tx, horizon - height * 0.24, width * 0.13, p.ground);
    c.circle(tx - width * 0.08, horizon - height * 0.18, width * 0.09, [86, 140, 84]);
    c.circle(tx + width * 0.09, horizon - height * 0.19, width * 0.09, [120, 176, 104]);
    for (let i = 0; i < 14; i += 1) {
      const fx = rng() * width;
      const fy = horizon + rng() * (height - horizon);
      c.circle(fx, fy, Math.max(2, width * 0.012), [255, 150 + Math.floor(rng() * 80), 190]);
      c.circle(fx, fy, 1.5, p.accent);
    }
  } else {
    const baseY = horizon + height * 0.06;
    const people = [0.34, 0.5, 0.66];
    people.forEach((px) => {
      const x = width * px;
      const hh = height * 0.3;
      c.circle(x, baseY - hh, height * 0.055, [240, 205, 175]);
      c.rect(x - height * 0.05, baseY - hh + height * 0.05, x + height * 0.05, baseY, p.ink);
    });
    c.circle(width * 0.5, height * 0.2, width * 0.02, p.accent);
  }

  c.rect(0, 0, width, 3, [255, 255, 255], 200);
  c.rect(0, height - 3, width, height, [255, 255, 255], 200);
  c.rect(0, 0, 3, height, [255, 255, 255], 200);
  c.rect(width - 3, 0, width, height, [255, 255, 255], 200);

  if (grainAmp > 0) c.grain(rng, grainAmp, 0.4);
  return c.px;
}

/* ------------------------------------------------------------------ */
/* 叙事内容：10 个段落、40 个照片引用                                   */
/* ------------------------------------------------------------------ */

const INTRO_BODY =
  '孩子们，这只纪念盒里收着我们家的照片和话。开头这六张是最常翻的几张，我把它们和这份说明放在原件最前面；' +
  '后面是一段一段的题注，按这些年的日子排下来。甲和乙各自能看到的照片不一样，这是我特意安排的：' +
  '有些回忆只讲给一个人听。完整的原件只有乙能领取，用来替家里收好；其他人可以在线读、看自己被允许的照片。' +
  '如果我中途收回哪一张，别着急，其余的文字和照片都还在。愿你们慢慢看，看到哪里都好。—— 妈妈';

interface PhotoSeed {
  title: string;
  caption: string;
}

const PHOTO_TEXTS: PhotoSeed[] = [
  { title: '全家福 · 2019 春节', caption: '大年三十，所有人都到齐了，这张挂在客厅最显眼的地方。' },
  { title: '小院的春天', caption: '院里的海棠开了，我在花树下晒了一下午太阳。' },
  { title: '厨房里的蒸笼', caption: '每年腊月都要蒸的年糕，热气把眼镜都糊白了。' },
  { title: '海边的第一次', caption: '你第一次踩到海浪，回头喊我看的样子我一直记得。' },
  { title: '老房子门口', caption: '搬家前在门口拍的，门框上还留着你们量身高的刻痕。' },
  { title: '生日蜡烛', caption: '六十岁生日，你们偷偷订了蛋糕，蜡烛吹灭前我许的愿是一家人都平安。' },
  { title: '播种的午后', caption: '在小院角上种下番茄苗，你们争着浇水，鞋上全是泥。' },
  { title: '海棠花落', caption: '风一吹花瓣落了一肩，甲说要把花瓣夹进书本里。' },
  { title: '晒被子', caption: '春天的太阳有味道，晚上钻进被子里全是阳光。' },
  { title: '院里的小猫', caption: '流浪来的橘猫不肯走，后来成了小院的第二个主人。' },
  { title: '外婆的菜谱本', caption: '本子边角都卷了，每道菜旁边都记着谁爱吃。' },
  { title: '包饺子比赛', caption: '甲包的饺子站不住，乙包的像小元宝。' },
  { title: '糖醋排骨', caption: '糖和醋的比例是外婆口传的，我抄了三遍才记住。' },
  { title: '灶台火光', caption: '冬天灶台边最暖和，你们围在旁边等第一块肉。' },
  { title: '沙滩城堡', caption: '城堡修了又被浪冲掉，你们说明年再修一个更大的。' },
  { title: '日落栈桥', caption: '栈桥尽头的日落把海面染成橘色，我们站了很久。' },
  { title: '捡贝壳', caption: '小桶里装了半桶贝壳，回家后一颗一颗洗干净。' },
  { title: '泳衣与沙', caption: '沙子从泳衣里倒出来，足足有一小堆。' },
  { title: '门框身高线', caption: '从五岁到十五岁，刻痕一道比一道高。' },
  { title: '旧木箱里的信', caption: '木箱底压着你们小时候写的纸条，字歪歪扭扭。' },
  { title: '藤椅与收音机', caption: '爷爷的藤椅还在，收音机里永远是评弹。' },
  { title: '窗台上的盆花', caption: '这盆君子兰养了十二年，搬家时谁都舍不得丢。' },
  { title: '七岁的蛋糕', caption: '奶油抹了一脸，蜡烛是数字 7。' },
  { title: '六十岁的合影', caption: '孩子们凑钱办的酒席，我嘴上说浪费，心里高兴。' },
  { title: '许愿时刻', caption: '灯光暗下来，歌声响起来，我差点掉眼泪。' },
  { title: '切第一刀', caption: '蛋糕是乙挑的口味，说妈妈最爱栗子。' },
  { title: '第一天上学', caption: '背着新书包回头看了三次，我站在路口直到看不见。' },
  { title: '红领巾', caption: '第一次戴上红领巾，骄傲得走路都抬着头。' },
  { title: '路口的早点摊', caption: '每天早上一个豆浆油条，摊主都认识我们了。' },
  { title: '放学路队', caption: '排着路队唱着歌，书包在背后一颠一颠。' },
  { title: '一桌年夜饭', caption: '十二道菜，鱼要留到初一，叫年年有余。' },
  { title: '写春联', caption: '乙的毛笔字越来越好，春联都是他写的。' },
  { title: '烟花映脸', caption: '窗外烟花亮起来，每张脸都红红的。' },
  { title: '守岁', caption: '电视里的春晚当背景，你们熬夜打牌，我在旁边笑。' },
  { title: '公园晨练', caption: '清晨的公园有打太极的老人，也有追泡泡的小孩。' },
  { title: '路边的月季', caption: '这条路走了二十年，月季开了又谢。' },
  { title: '一起散步', caption: '晚饭后绕河走一圈，是我们家最安静的时间。' },
  { title: '写给未来的信', caption: '这封信和原件放在一起，等你们想我的时候再读。' },
  { title: '新家的钥匙', caption: '纪念盒交给乙保管，就像当年爷爷把钥匙交给我。' },
  { title: '再见与再见', caption: '照片会旧，话不会。无论走到哪里，家都在这个盒子里。' },
];

const SEGMENT_DEFS: Array<{ id: string; ord: number; title: string; body: string; ranges: [number, number] }> = [
  { id: 'seg-0', ord: 0, title: '开篇 · 给孩子们的话', body: INTRO_BODY, ranges: [1, 6] },
  {
    id: 'seg-1', ord: 1, title: '第一段 · 春日小院',
    body: '那年春天小院刚整理出来，土是新翻的，空气里有青草味。我们在角上种了番茄和月季，小猫是那时候来的。日子慢，一张照片能讲好半天。',
    ranges: [7, 10],
  },
  {
    id: 'seg-2', ord: 2, title: '第二段 · 外婆的厨房',
    body: '厨房是家里最热闹的地方。外婆的菜谱本传了下来，糖多一勺少一勺都有讲究。每逢过节，案板上全是手，谁都想搭把手，谁都帮倒忙。',
    ranges: [11, 14],
  },
  {
    id: 'seg-3', ord: 3, title: '第三段 · 海边暑假',
    body: '那年暑假带你们去看海，住的旅馆窗外就是栈桥。白天挖沙子捡贝壳，傍晚看日落，晚上听着浪声睡觉。那是我们最后一次四个人的长途旅行。',
    ranges: [15, 18],
  },
  {
    id: 'seg-4', ord: 4, title: '第四段 · 老房子的午后',
    body: '老房子住了三十年，搬家前我们回去收拾了一个下午。门框上的刻痕、木箱里的纸条、爷爷的藤椅，每一样都有声音。有些引用我后来想收回，不是因为忘了，而是想把那段午后留给合适的人。',
    ranges: [19, 22],
  },
  {
    id: 'seg-5', ord: 5, title: '第五段 · 生日那天',
    body: '生日是家里的大事，从七岁到六十岁，蛋糕的口味换了又换，身边的人一直都在。吹蜡烛前的那几秒最安静，所有愿望都关于这个家。',
    ranges: [23, 26],
  },
  {
    id: 'seg-6', ord: 6, title: '第六段 · 上学路',
    body: '从家到学校要走十二分钟，这条路我们走了十几年。早点摊的热气、路口的红绿灯、放学时的路队，拼成了你们整个童年的背景。',
    ranges: [27, 30],
  },
  {
    id: 'seg-7', ord: 7, title: '第七段 · 年夜饭',
    body: '年夜饭的菜单年年差不多，因为每个人都有自己舍不得换的那道菜。写春联、放烟花、守岁，年的味道不在菜里，在一屋子人的声音里。',
    ranges: [31, 34],
  },
  {
    id: 'seg-8', ord: 8, title: '第八段 · 散步与花',
    body: '后来你们各自忙，回家的日子少了。我和你爸每天晚饭后绕河走一圈，路边的月季开了又谢。走到桥顶的时候，总会想起小时候牵着你们走路的手。',
    ranges: [35, 37],
  },
  {
    id: 'seg-9', ord: 9, title: '第九段 · 写给未来',
    body: '最后这段是写给以后的。纪念盒里的原件交给乙保管，他答应我会一直收好；甲有甲的照片，乙有乙的照片，亲友们也能读到被允许的部分。规则可以变，想念不会。',
    ranges: [38, 40],
  },
];

/**
 * 40 个引用的权限矩阵（权限各不相同：共有 / 甲专属 / 乙专属 / 访客可读 / 仅主人）。
 * p20、p24 特意授予甲/乙，作为阅读中撤回的验证目标。
 */
export function grantForSeq(seq: number): GrantPlan {
  if (seq <= 6) return { jia: true, yi: true, guest: true };
  const table: Record<number, [boolean, boolean, boolean]> = {
    7: [true, true, true],
    8: [true, false, true],
    9: [false, true, true],
    10: [true, true, false],
    11: [false, true, false],
    12: [true, false, false],
    13: [false, false, false],
    14: [true, true, false],
    15: [true, false, true],
    16: [false, true, false],
    17: [true, true, true],
    18: [true, false, false],
    19: [false, true, true],
    20: [true, true, false],
    21: [true, false, false],
    22: [false, true, false],
    23: [true, true, false],
    24: [false, true, true],
    25: [true, false, false],
    26: [true, true, true],
    27: [false, false, false],
    28: [true, true, false],
    29: [true, false, true],
    30: [false, true, false],
    31: [true, true, true],
    32: [true, false, false],
    33: [false, true, false],
    34: [true, true, false],
    35: [true, false, true],
    36: [false, true, false],
    37: [true, true, false],
    38: [false, false, false],
    39: [true, true, false],
    40: [false, true, true],
  };
  const row = table[seq];
  if (!row) throw new Error(`missing grant for seq ${seq}`);
  return { jia: row[0], yi: row[1], guest: row[2] };
}

/** 常用照片 p01–p06 的主图目标体积（合计恰好 80 KiB，含 PNG 块开销）。 */
function commonTarget(seq: number): number {
  const targets: Record<number, number> = {
    1: 13600, 2: 13200, 3: 12900, 4: 14100, 5: 13500, 6: 14620,
  };
  return targets[seq];
}

/* ------------------------------------------------------------------ */
/* MEMBOX 分帧原件格式                                                  */
/* ------------------------------------------------------------------ */

const MEMBOX_MAGIC = Buffer.from('MEMBOX01', 'ascii');
const FRAME_META = 1;
const FRAME_TEXT = 2;
const FRAME_IMAGE = 3;

function frame(type: number, id: string, payload: Buffer): Buffer {
  const idBuf = Buffer.from(id, 'utf8');
  const header = Buffer.alloc(1 + 2 + idBuf.length + 4);
  let o = 0;
  header[o] = type;
  o += 1;
  header.writeUInt16BE(idBuf.length, o);
  o += 2;
  idBuf.copy(header, o);
  o += idBuf.length;
  header.writeUInt32BE(payload.length, o);
  return Buffer.concat([header, payload]);
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface PreparedPhoto {
  meta: PhotoMeta;
  width: number;
  height: number;
  rgba: Buffer;
  natural: Buffer;
  thumb: Buffer;
}

function renderMasterRgba(meta: PhotoMeta): { width: number; height: number; rgba: Buffer } {
  // 风格化插画以渐变/形状为主，不叠加高噪点颗粒，保证 PNG 体积可控；
  // 与 1.2 MiB 原件的体积差由确定性 mxPd 对齐块分摊。
  const width = meta.common ? 320 : 480;
  const height = meta.common ? 240 : 360;
  const rgba = renderScene(width, height, hashSeed(`master:${meta.id}`), meta.style, 0);
  return { width, height, rgba };
}

function makeThumbPng(meta: PhotoMeta): Buffer {
  const width = 168;
  const height = 126;
  const rgba = renderScene(width, height, hashSeed(`thumb:${meta.id}`), meta.style, 0);
  return encodePng(width, height, rgba);
}

/** 组装 MEMBOX；masters 提供每张照片的最终 PNG 字节。 */
function assembleBundle(
  segments: SegmentDef[],
  masters: Map<string, Buffer>,
): { buf: Buffer; frameCount: number; commonFrameBytes: number } {
  const frames: Buffer[] = [MEMBOX_MAGIC];
  const metaPayload = Buffer.from(
    JSON.stringify({
      boxId: BOX_ID,
      title: BOX_TITLE,
      subtitle: BOX_SUBTITLE,
      format: 'MEMBOX/1',
      createdAt: '2026-09-12T09:00:00+08:00',
      photoCount: 40,
      note: '家庭留言原件：开头为说明与常用照片，其后为分段题注。',
    }, null, 2),
    'utf8',
  );
  frames.push(frame(FRAME_META, 'meta', metaPayload));
  let frameCount = 1;

  const pushText = (id: string, kind: string, text: string) => {
    frames.push(frame(FRAME_TEXT, id, Buffer.from(JSON.stringify({ kind, text }), 'utf8')));
    frameCount += 1;
  };
  const pushImage = (id: string) => {
    frames.push(frame(FRAME_IMAGE, id, masters.get(id)!));
    frameCount += 1;
  };

  const seg0 = segments[0];
  pushText(seg0.id, 'intro', seg0.body);
  const commonFrameStart = frames.length;
  for (const id of seg0.photoIds) pushImage(id);
  const commonFrameBytes = frames.slice(commonFrameStart).reduce((sum, f) => sum + f.length, 0);

  for (const seg of segments.slice(1)) {
    pushText(seg.id, 'caption', seg.body);
    for (const id of seg.photoIds) pushImage(id);
  }

  return { buf: Buffer.concat(frames), frameCount, commonFrameBytes };
}

/* ------------------------------------------------------------------ */
/* 主生成流程（两遍体积对齐）                                            */
/* ------------------------------------------------------------------ */

export function buildPhotoDefs(): { segments: SegmentDef[]; photos: PhotoMeta[] } {
  const segments: SegmentDef[] = SEGMENT_DEFS.map((s) => ({
    id: s.id,
    ord: s.ord,
    title: s.title,
    body: s.body,
    photoIds: [],
  }));
  const photos: PhotoMeta[] = [];
  for (let seq = 1; seq <= 40; seq += 1) {
    const id = `p${String(seq).padStart(2, '0')}`;
    const segDef = SEGMENT_DEFS.find((s) => seq >= s.ranges[0] && seq <= s.ranges[1]);
    if (!segDef) throw new Error(`no segment for photo ${seq}`);
    const text = PHOTO_TEXTS[seq - 1];
    const common = seq <= 6;
    const meta: PhotoMeta = {
      id,
      seq,
      segmentId: segDef.id,
      title: text.title,
      caption: text.caption,
      common,
      style: (seq - 1) % PALETTES.length,
      grant: grantForSeq(seq),
      targetMasterBytes: common ? commonTarget(seq) : 0,
    };
    photos.push(meta);
    segments.find((s) => s.id === segDef.id)!.photoIds.push(id);
  }
  return { segments, photos };
}

/** 生成全部内容并写入 dataDir；返回内存对象与清单。 */
export function generateContent(dataDir: string): GeneratedContent {
  fs.mkdirSync(path.join(dataDir, 'photos'), { recursive: true });
  const { segments, photos: defs } = buildPhotoDefs();

  // 第一遍：渲染全部自然 PNG 与缩略图（保留 RGBA 以便追加对齐块重编码）。
  const prepared: PreparedPhoto[] = defs.map((meta) => {
    const { width, height, rgba } = renderMasterRgba(meta);
    const natural = encodePng(width, height, rgba);
    const thumb = makeThumbPng(meta);
    return { meta, width, height, rgba, natural, thumb };
  });
  const byId = new Map(prepared.map((p) => [p.meta.id, p]));

  // 常用照片：用 mxPd 块把每张主图精确对齐到预算，合计恰好 80 KiB。
  const commonMasters = new Map<string, Buffer>();
  let commonPhotoBytes = 0;
  const commonPadById = new Map<string, number>();
  for (const p of prepared.filter((x) => x.meta.common)) {
    const padLen = Math.max(0, p.meta.targetMasterBytes - p.natural.length - 12);
    commonPadById.set(p.meta.id, padLen);
    const png = encodePng(p.width, p.height, p.rgba, [
      { type: 'mxPd', data: alignmentChunkData(p.meta.id, padLen) },
    ]);
    commonMasters.set(p.meta.id, png);
    commonPhotoBytes += png.length;
  }

  // 先用「常用终稿 + 其余自然稿」组装基准 bundle，计算与 1.20 MiB 的差额。
  const baseMasters = new Map<string, Buffer>();
  for (const p of prepared) {
    baseMasters.set(p.meta.id, p.meta.common ? commonMasters.get(p.meta.id)! : p.natural);
  }
  const base = assembleBundle(segments, baseMasters);
  const normalIds = prepared.filter((p) => !p.meta.common).map((p) => p.meta.id);

  // 把差额平均分摊到 34 张非常用照片的 mxPd 块（每块另含 12 字节 chunk 开销），
  // 使最终原件长度恰好等于 TARGET_ORIGINAL_SIZE。
  const padLenById = new Map<string, number>();
  let alignmentDistributed = false;
  const growthBudget = TARGET_ORIGINAL_SIZE - base.buf.length - normalIds.length * 12;
  if (growthBudget > 0) {
    alignmentDistributed = true;
    const each = Math.floor(growthBudget / normalIds.length);
    let remainder = growthBudget - each * normalIds.length;
    for (const id of normalIds) {
      const extra = remainder > 0 ? 1 : 0;
      if (remainder > 0) remainder -= 1;
      padLenById.set(id, each + extra);
    }
  } else {
    for (const id of normalIds) padLenById.set(id, 0);
  }

  // 第二遍：生成最终主图（常用为精确预算稿；其余带分摊对齐块）。
  const finalMasters = new Map<string, Buffer>();
  const padBytesById = new Map<string, number>();
  for (const p of prepared) {
    let png: Buffer;
    let padLen: number;
    if (p.meta.common) {
      padLen = commonPadById.get(p.meta.id)!;
      png = commonMasters.get(p.meta.id)!;
    } else {
      padLen = padLenById.get(p.meta.id) ?? 0;
      png = encodePng(p.width, p.height, p.rgba, [
        { type: 'mxPd', data: alignmentChunkData(p.meta.id, padLen) },
      ]);
    }
    finalMasters.set(p.meta.id, png);
    padBytesById.set(p.meta.id, padLen);
  }

  const assembled = assembleBundle(segments, finalMasters);
  const original = assembled.buf;
  const originalSha = sha256(original);

  // 写入媒体文件与原件。
  const assets: PhotoAsset[] = prepared.map((p) => {
    const master = finalMasters.get(p.meta.id)!;
    const fullFile = path.join('photos', `${p.meta.id}-full.png`);
    const thumbFile = path.join('photos', `${p.meta.id}-thumb.png`);
    fs.writeFileSync(path.join(dataDir, fullFile), master);
    fs.writeFileSync(path.join(dataDir, thumbFile), p.thumb);
    return {
      ...p.meta,
      fullFile,
      thumbFile,
      master,
      thumb: p.thumb,
      masterSize: master.length,
      thumbSize: p.thumb.length,
      masterSha256: sha256(master),
      thumbSha256: sha256(p.thumb),
      naturalMasterSize: p.natural.length,
      alignmentPadBytes: padBytesById.get(p.meta.id) ?? 0,
    };
  });

  const manifest: ContentManifest = {
    boxId: BOX_ID,
    title: BOX_TITLE,
    subtitle: BOX_SUBTITLE,
    generatedBy: 'server/src/content.ts deterministic generator',
    original: {
      filename: ORIGINAL_FILENAME,
      size: original.length,
      sha256: originalSha,
      targetSize: TARGET_ORIGINAL_SIZE,
      magic: MEMBOX_MAGIC.toString('ascii'),
      frameCount: assembled.frameCount,
      commonPhotoBytes,
      commonFrameBytes: assembled.commonFrameBytes,
      commonPhotoIds: segments[0].photoIds,
      alignmentDistributed,
    },
    segments: segments.map((s) => ({ id: s.id, ord: s.ord, title: s.title, body: s.body, photoIds: s.photoIds })),
    photos: assets.map((a) => ({
      id: a.id,
      seq: a.seq,
      segmentId: a.segmentId,
      title: a.title,
      caption: a.caption,
      common: a.common,
      style: a.style,
      grant: a.grant,
      fullFile: a.fullFile,
      thumbFile: a.thumbFile,
      masterSize: a.masterSize,
      thumbSize: a.thumbSize,
      masterSha256: a.masterSha256,
      thumbSha256: a.thumbSha256,
      naturalMasterSize: a.naturalMasterSize,
      alignmentPadBytes: a.alignmentPadBytes,
    })),
  };

  fs.writeFileSync(path.join(dataDir, ORIGINAL_FILENAME), original);
  fs.writeFileSync(path.join(dataDir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2));
  return {
    original,
    originalSize: original.length,
    originalSha256: originalSha,
    commonPhotoBytes,
    commonFrameBytes: assembled.commonFrameBytes,
    segments,
    photos: assets,
    manifest,
  };
}

/** 读取已生成的清单（验证脚本 / 服务启动核对用）。 */
export function readManifest(dataDir: string): ContentManifest {
  return JSON.parse(fs.readFileSync(path.join(dataDir, MANIFEST_FILENAME), 'utf8')) as ContentManifest;
}
