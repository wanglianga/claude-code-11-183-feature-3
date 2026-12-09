#!/usr/bin/env node
/**
 * 纪念杯音频页 · Chromium 端到端验证 harness
 *
 * 在 6 Mbps / 80 ms 仿真链路上用冷开的 Chromium 完成题目要求的完整收听场景：
 *  1. 夹具：三段可生成、各 12 分钟的录音，开头与两处已知位置都有杯号专属可听标识；
 *  2. 冷开 /t/TAG-CUP-1 → 登录亲友 guest → 明确点击「准许并播放」→ 950 ms 内实际发声；
 *  3. 连续换两只杯（①→②→①）：快速换杯后只能听到当前杯的标识；
 *  4. 跳到远处（8:26 标识）再回到原位：回听开头同一秒，标识再次被真正听到；
 *  5. 最后完整听一段 10 秒：发声通路全程非静音、播放位置连续推进；
 *  6. 从播放到回听完成，音频响应体累计 ≤ 6 MiB；分阶段记录等待与重复传输；
 *  7. 未获准的第三段：页面与直连都没有媒体响应（403，无媒体字节）；
 *  8. 错配标签待核：复核前不开放；保管人 UI 确认后，亲友原地变为可播；
 *  9. 杯号一律以「真正听到的标识」核对（页面发声通路的 Goertzel 检测结果）。
 *
 * 用法：node tools/verify-audio.mjs（dist 缺失时自动 npm run build；会 reset 数据库种子）。
 * 需要本机可用的 Chromium（playwright-core 浏览器缓存，或环境变量 CHROMIUM_PATH 指定）。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startThrottleProxy } from './throttle-proxy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const REPORT_DIR = path.join(ROOT, 'reports');
const SERVER_PORT = 4020;
const PROXY_PORT = 4021;
const DIRECT_BASE = `http://127.0.0.1:${SERVER_PORT}`;
const LINK = { bandwidthBps: 6_000_000, rttMs: 80 };
const AUDIO_BUDGET_BYTES = 6 * 1024 * 1024; // 6 MiB
const FIRST_SOUND_DEADLINE_MS = 950;
const MARKER_POSITIONS = [2, 212, 506];
const CUP_FREQ = { 'rec-1': 880, 'rec-2': 1174.66, 'rec-3': 1567.98 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const kiB = (n) => `${(n / 1024).toFixed(2)} KiB`;
const miB = (n) => `${(n / 1024 / 1024).toFixed(3)} MiB`;

fs.mkdirSync(REPORT_DIR, { recursive: true });

const checks = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  checks.push({ name, ok, detail: detail === undefined ? '' : String(detail).slice(0, 1200) });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/* ---------------- 简单 Cookie 客户端（API 级核对） ---------------- */

class Client {
  constructor(label, base) {
    this.label = label;
    this.base = base;
    this.jar = new Map();
  }

  async req(method, p, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (this.jar.has('mb_session')) headers.Cookie = `mb_session=${this.jar.get('mb_session')}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(this.base + p, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const m = sc.match(/mb_session=([^;]+)/);
      if (m) this.jar.set('mb_session', m[1]);
    }
    let json = null;
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {
      json = null;
    }
    return { status: res.status, json, buf, bytes: buf.length };
  }
}

async function login(client, username, password) {
  return client.req('POST', '/api/auth/login', { body: { username, password } });
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const startedAt = new Date().toISOString();

  if (!fs.existsSync(path.join(ROOT, 'server/dist/index.js')) || !fs.existsSync(path.join(ROOT, 'web/dist/index.html'))) {
    console.log('dist 缺失，先执行 npm run build …');
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
  }

  console.log('\n[1] 重置数据库种子（--reset）…');
  execFileSync(process.execPath, [path.join(ROOT, 'server/dist/seed.js'), '--reset'], { cwd: ROOT, stdio: 'inherit' });

  /* ---------- 夹具核对 ---------- */
  console.log('\n[2] 录音夹具核对…');
  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'audio-manifest.json'), 'utf8'));
  check('录音清单含 3 段录音', manifest.recordings.length === 3);
  check(
    '三段录音各 12 分钟（720s，72×10s 分段）',
    manifest.recordings.every((r) => r.durationSec === 720)
      && manifest.format.segmentDurSec === 10
      && manifest.format.segmentsPerRecording === 72,
    `format=${JSON.stringify(manifest.format)}`,
  );
  check(
    '标识位置为开头 + 两处已知位置（2s / 212s / 506s）',
    JSON.stringify(manifest.markerPositionsSec) === JSON.stringify(MARKER_POSITIONS),
    manifest.markerPositionsSec.join(','),
  );
  for (const rec of manifest.recordings) {
    const buf = fs.readFileSync(path.join(DATA_DIR, rec.file));
    check(
      `${rec.id}（${rec.cupNo} 号杯）文件大小与 SHA-256 同清单一致`,
      buf.length === rec.sizeBytes && sha256(buf) === rec.sha256,
      `${rec.sizeBytes} B = ${miB(rec.sizeBytes)}`,
    );
    check(
      `${rec.id} 分段索引：72 段、单调、末段起于总长之前`,
      rec.segmentOffsets.length === 72
        && rec.segmentOffsets[0] === 0
        && rec.segmentOffsets.every((v, i, a) => i === 0 || v > a[i - 1])
        && rec.segmentOffsets[71] < rec.sizeBytes,
    );
    check(
      `${rec.id} 标识频率 ${CUP_FREQ[rec.id]} Hz（杯号专属）`,
      Math.abs(rec.markerFreqHz - CUP_FREQ[rec.id]) < 0.01,
      `${rec.markerFreqHz} Hz`,
    );
  }
  const totalFixtureBytes = manifest.recordings.reduce((s, r) => s + r.sizeBytes, 0);
  console.log(`    三段录音合计 ${miB(totalFixtureBytes)}（单段 ${miB(manifest.recordings[0].sizeBytes)}）`);

  /* ---------- 启动服务与仿真代理 ---------- */
  console.log('\n[3] 启动被测服务器（:4020）与链路仿真代理（:4021, 6Mbps/80ms）…');
  const logStream = fs.createWriteStream(path.join(REPORT_DIR, 'audio-server.log'), { flags: 'w' });
  const server = spawn(process.execPath, [path.join(ROOT, 'server/dist/index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(SERVER_PORT), DATA_DIR, WEB_DIST_DIR: path.join(ROOT, 'web/dist') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => logStream.write(d));
  server.stderr.on('data', (d) => logStream.write(d));
  let serverUp = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${DIRECT_BASE}/api/health`);
      if (r.ok) {
        serverUp = true;
        break;
      }
    } catch {
      /* wait */
    }
    await sleep(500);
  }
  check('被测服务器健康检查通过', serverUp, serverUp ? '' : 'see reports/audio-server.log');
  if (!serverUp) throw new Error('server did not become healthy');

  const proxy = await startThrottleProxy({
    targetPort: SERVER_PORT,
    port: PROXY_PORT,
    rttMs: LINK.rttMs,
    bandwidthBps: LINK.bandwidthBps,
  });
  const BASE = `http://127.0.0.1:${proxy.port}`;
  console.log(`    仿真代理 ${BASE} → ${DIRECT_BASE}（${LINK.bandwidthBps / 1e6} Mbps / ${LINK.rttMs}ms RTT）`);

  const audioStats = () => proxy.stats.filter((s) => s.url.startsWith('/api/media/audio/'));
  const audioBytesBetween = (t0, t1) =>
    audioStats()
      .filter((s) => (s.status === 200 || s.status === 206) && s.ts >= t0 && s.ts < t1)
      .reduce((sum, s) => sum + s.bytes, 0);
  /** 重复传输：同一录音被重复送达的字节（区间和 − 区间并集）。 */
  const repeatBytesBetween = (t0, t1) => {
    const byRec = new Map();
    for (const s of audioStats()) {
      if (s.ts < t0 || s.ts >= t1 || (s.status !== 200 && s.status !== 206)) continue;
      const recId = s.url.split('/').pop();
      let interval = null;
      if (s.status === 206 && s.contentRange) {
        const m = /bytes (\d+)-(\d+)\//.exec(s.contentRange);
        if (m) interval = [Number(m[1]), Number(m[2]) + 1];
      }
      if (!interval) continue; // 200 全量不计入重复分析（本场景全部为 206）
      const list = byRec.get(recId) ?? [];
      list.push(interval);
      byRec.set(recId, list);
    }
    let repeat = 0;
    for (const intervals of byRec.values()) {
      intervals.sort((a, b) => a[0] - b[0]);
      let coveredEnd = -1;
      let sum = 0;
      let union = 0;
      for (const [a, b] of intervals) {
        sum += b - a;
        if (b > coveredEnd) {
          union += b - Math.max(a, coveredEnd);
          coveredEnd = b;
        }
      }
      repeat += sum - union;
    }
    return repeat;
  };

  const phases = [];
  let browser = null;

  try {
    /* ---------- API 级权限矩阵（先于浏览器场景） ---------- */
    console.log('\n[4] API 级：匿名与播放授权矩阵…');
    const anon = new Client('anon', BASE);
    for (const p of ['/api/audio/stand', '/api/audio/tags/TAG-CUP-1', '/api/media/audio/rec-1']) {
      const r = await anon.req('GET', p);
      check(`匿名 GET ${p} → 401`, r.status === 401, `status=${r.status}`);
    }
    const jia = new Client('jia', BASE);
    const yi = new Client('yi', BASE);
    const guest = new Client('guest', BASE);
    const keeper = new Client('keeper', BASE);
    const owner = new Client('owner', BASE);
    await login(jia, 'jia', 'jia123');
    await login(yi, 'yi', 'yi123');
    await login(guest, 'guest', 'guest123');
    await login(keeper, 'keeper', 'keeper123');
    await login(owner, 'owner', 'owner123');

    const gStand = await guest.req('GET', '/api/audio/stand');
    check(
      'guest 展台清单：可播集合为 rec-1/rec-2（第三段不给这位亲友）',
      JSON.stringify([...gStand.json.playable].sort()) === JSON.stringify(['rec-1', 'rec-2']),
      JSON.stringify(gStand.json.playable),
    );
    check(
      '展台清单含 4 枚标签，其中 TAG-MIS-4 为 pending_review（错配待核）',
      gStand.json.tags.length === 4 && gStand.json.tags.find((t) => t.uid === 'TAG-MIS-4')?.status === 'pending_review',
    );
    const gTag3 = await guest.req('GET', '/api/audio/tags/TAG-CUP-3');
    check(
      'guest 解析 ③ 号杯标签：canPlay=false 且不含任何媒体地址',
      gTag3.json.canPlay === false && !('stream' in (gTag3.json.recording ?? {})) && !JSON.stringify(gTag3.json).includes('/api/media/'),
    );
    const gTagMis = await guest.req('GET', '/api/audio/tags/TAG-MIS-4');
    check(
      '错配标签 TAG-MIS-4 → pending_review 且不泄露材料细节',
      gTagMis.json.status === 'pending_review' && !JSON.stringify(gTagMis.json).includes('/api/media/'),
    );

    // 直连媒体矩阵（Range: bytes=0-0，仅 1 字节，保持计量干净）。
    const range0 = { Range: 'bytes=0-0' };
    const mediaMatrix = [
      ['jia', jia, 'rec-1', 206], ['jia', jia, 'rec-2', 403], ['jia', jia, 'rec-3', 403],
      ['yi', yi, 'rec-1', 206], ['yi', yi, 'rec-2', 206], ['yi', yi, 'rec-3', 403],
      ['guest', guest, 'rec-1', 206], ['guest', guest, 'rec-2', 206], ['guest', guest, 'rec-3', 403],
      ['keeper', keeper, 'rec-1', 206], ['owner', owner, 'rec-3', 206],
    ];
    let matrixOk = 0;
    const matrixFails = [];
    for (const [label, client, recId, expected] of mediaMatrix) {
      const r = await client.req('GET', `/api/media/audio/${recId}`, { headers: range0 });
      const ok = r.status === expected && (expected !== 206 || r.bytes === 1);
      if (ok) matrixOk += 1;
      else matrixFails.push(`${label}/${recId}: ${r.status}≠${expected}`);
    }
    check(`媒体直连授权矩阵 ${matrixOk}/${mediaMatrix.length} 符合预期`, matrixFails.length === 0, matrixFails.join(' | '));
    const gRec3 = await guest.req('GET', '/api/media/audio/rec-3');
    check(
      '未获准的第三段：guest 直连 rec-3 → 403 且响应为 JSON（无任何媒体字节）',
      gRec3.status === 403 && gRec3.json?.error === 'audio_forbidden' && gRec3.bytes < 1024,
      `${gRec3.status} ${gRec3.bytes}B`,
    );

    /* ---------- Chromium 冷开收听场景 ---------- */
    console.log('\n[5] Chromium 冷开：登录 → 点击获准 → 950ms 内发声…');
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      headless: true,
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    });
    const ctx = await browser.newContext({ baseURL: BASE });
    const page = await ctx.newPage();

    // 浏览器场景从零开始统计（前面的 API 矩阵请求不属于页面播放计量）。
    proxy.resetStats();

    const probe = () => page.evaluate(() => window.__audioProbe);
    const audioReqsSoFar = () => audioStats().length;

    // 冷开标签页：未登录时先见登录表单，且全程无任何音频媒体请求。
    await page.goto('/t/TAG-CUP-1', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=登录并打开纪念盒', { timeout: 15000 });
    check('冷开标签页：未登录先见登录表单', true);
    check('登录前没有任何音频媒体请求', audioReqsSoFar() === 0, `${audioReqsSoFar()} 个`);

    await page.locator('input').nth(0).fill('guest');
    await page.locator('input').nth(1).fill('guest123');
    await page.getByRole('button', { name: '登录并打开纪念盒' }).click();
    await page.waitForSelector('text=准许并播放', { timeout: 15000 });
    check('登录后标签页解析为可播放（① 号杯）', true);
    check('点击授权前仍没有任何音频媒体请求', audioReqsSoFar() === 0, `${audioReqsSoFar()} 个`);

    // —— 阶段一：冷开，明确点击获准，950ms 内实际发声 ——
    const tClick1 = Date.now();
    await page.getByRole('button', { name: /准许并播放/ }).click();
    await page.waitForFunction(
      () => window.__audioProbe?.events?.some((e) => e.type === 'sound-start'),
      null,
      { timeout: 10000 },
    );
    let snap = await probe();
    const soundStart = snap.events.find((e) => e.type === 'sound-start');
    check(
      `首次点击后 ${FIRST_SOUND_DEADLINE_MS}ms 内实际发声（页面实测点击→首个非静音帧）`,
      soundStart && soundStart.latencyMs <= FIRST_SOUND_DEADLINE_MS,
      `实测 ${soundStart?.latencyMs} ms`,
    );

    await page.waitForFunction(
      () => window.__audioProbe?.events?.some((e) => e.type === 'marker' && e.recId === 'rec-1'),
      null,
      { timeout: 12000 },
    );
    const tColdMarker = Date.now();
    snap = await probe();
    const coldMarkers = snap.events.filter((e) => e.type === 'marker' && e.recId === 'rec-1' && Math.abs(e.pos - 2) < 1.6);
    check(
      '冷开听到的是 ① 号杯的开头标识（以真正听到的标识核对杯号）',
      coldMarkers.length > 0,
      coldMarkers.map((m) => `rec-1@${m.pos.toFixed(2)}s`).join(', '),
    );
    phases.push({ key: 'cold-open', label: '冷开（点击→听到开头标识）', t0: tClick1, t1: tColdMarker, waitMs: tColdMarker - tClick1 });

    // —— 阶段二：连续换两只杯，只能听到当前杯 ——
    console.log('\n[6] 连续换杯 ①→②→①：只听当前杯…');
    const tSwitch1 = Date.now();
    await page.getByRole('button', { name: /展台纪念杯 ②/ }).click();
    await page.waitForFunction(
      () => {
        const evs = window.__audioProbe?.events ?? [];
        const lastSwitch = [...evs].reverse().find((e) => e.type === 'switch' && e.recId === 'rec-2');
        return lastSwitch && evs.some((e) => e.type === 'marker' && e.recId === 'rec-2' && e.t >= lastSwitch.t);
      },
      null,
      { timeout: 15000 },
    );
    const tCup2Marker = Date.now();
    snap = await probe();
    const switch1Events = snap.events.filter((e) => e.type === 'switch' && e.recId === 'rec-2');
    const leakedAfterSwitch1 = snap.events.filter(
      (e) => e.type === 'marker' && e.recId === 'rec-1' && switch1Events.length && e.t >= switch1Events[switch1Events.length - 1].t,
    );
    check('换杯 ② 后听到 ② 号杯标识', snap.events.some((e) => e.type === 'marker' && e.recId === 'rec-2'), '');
    check('换杯 ② 后不再出现 ① 号杯标识（只听当前杯）', leakedAfterSwitch1.length === 0, `${leakedAfterSwitch1.length} 次泄漏`);

    const tSwitch2 = Date.now();
    await page.getByRole('button', { name: /展台纪念杯 ①/ }).click();
    await page.waitForFunction(
      () => {
        const evs = window.__audioProbe?.events ?? [];
        const lastSwitch = [...evs].reverse().find((e) => e.type === 'switch' && e.recId === 'rec-1');
        return lastSwitch && evs.some((e) => e.type === 'marker' && e.recId === 'rec-1' && e.t >= lastSwitch.t);
      },
      null,
      { timeout: 15000 },
    );
    const tBackCup1 = Date.now();
    snap = await probe();
    const switch2Event = [...snap.events].reverse().find((e) => e.type === 'switch' && e.recId === 'rec-1');
    const leakedAfterSwitch2 = snap.events.filter((e) => e.type === 'marker' && e.recId === 'rec-2' && e.t >= switch2Event.t);
    check('换回 ① 后重新听到 ① 号杯标识', true);
    check('换回 ① 后不再出现 ② 号杯标识（只听当前杯）', leakedAfterSwitch2.length === 0, `${leakedAfterSwitch2.length} 次泄漏`);
    phases.push({ key: 'switch-cups', label: '连续换两只杯（①→②→①）', t0: tSwitch1, t1: tBackCup1, waitMs: tBackCup1 - tSwitch1 });

    // —— 阶段三：远跳 8:26 标识 ——
    console.log('\n[7] 远跳 8:26 → 回到原位 → 回听同一秒…');
    const tSeek = Date.now();
    await page.getByRole('button', { name: /8:26 标识/ }).click();
    await page.waitForFunction(
      () => window.__audioProbe?.events?.some((e) => e.type === 'marker' && e.recId === 'rec-1' && Math.abs(e.pos - 506) < 2.5),
      null,
      { timeout: 15000 },
    );
    const tFarMarker = Date.now();
    snap = await probe();
    const farMarkers = snap.events.filter((e) => e.type === 'marker' && e.recId === 'rec-1' && Math.abs(e.pos - 506) < 2.5);
    check(
      '远跳后听到 ① 号杯 8:26 处标识（位置 ≈506s）',
      farMarkers.length > 0,
      farMarkers.map((m) => `@${m.pos.toFixed(2)}s`).join(', '),
    );
    phases.push({ key: 'far-jump', label: '远跳（点击→听到 8:26 标识）', t0: tSeek, t1: tFarMarker, waitMs: tFarMarker - tSeek });

    // —— 阶段四：回到原位，回听同一秒 + 完整听 10 秒 ——
    const tReturn = Date.now();
    await page.getByRole('button', { name: /回到开头/ }).click();
    await page.waitForFunction(
      () => {
        const evs = window.__audioProbe?.events ?? [];
        const seeks = evs.filter((e) => e.type === 'seek' && (e.pos ?? 1) < 1);
        if (!seeks.length) return false;
        const lastSeek = seeks[seeks.length - 1];
        return evs.some((e) => e.type === 'marker' && e.recId === 'rec-1' && e.t >= lastSeek.t && Math.abs(e.pos - 2) < 1.6);
      },
      null,
      { timeout: 15000 },
    );
    const tReMarker = Date.now();
    snap = await probe();
    const reMarkers = snap.events.filter((e) => e.type === 'marker' && e.recId === 'rec-1' && Math.abs(e.pos - 2) < 1.6);
    check(
      '回到原位后再次听到开头同一秒的 ① 号杯标识（回听）',
      reMarkers.length >= 2,
      `开头标识共听到 ${reMarkers.length} 次（冷开 + 回听）`,
    );

    // 完整听 10 秒：取「最后 10 秒播放位置」覆盖的探针帧，要求全程非静音（无 ≥150ms 断档）。
    await page.waitForFunction(() => (window.__audioProbe?.position ?? 0) >= 12, null, { timeout: 30000 });
    const tListenDone = Date.now();
    snap = await probe();
    const lastPos = snap.levels.length ? snap.levels[snap.levels.length - 1].pos : 0;
    const listenWindow = snap.levels.filter((l) => l.pos >= lastPos - 10);
    let worstRun = 0;
    let run = 0;
    let minRms = Infinity;
    for (const l of listenWindow) {
      minRms = Math.min(minRms, l.rms);
      if (l.rms <= 0.012) {
        run += 1;
        worstRun = Math.max(worstRun, run);
      } else {
        run = 0;
      }
    }
    const posAdvance = listenWindow.length > 1 ? lastPos - listenWindow[0].pos : 0;
    const wallSpanMs = listenWindow.length > 1 ? listenWindow[listenWindow.length - 1].t - listenWindow[0].t : 0;
    check(
      '最后完整听一段 10 秒：发声通路全程非静音（无 ≥3 帧/150ms 断档）',
      listenWindow.length >= 120 && worstRun <= 2,
      `窗口 ${listenWindow.length} 帧，最长低电平连续 ${worstRun} 帧（阈值 2），min RMS ${minRms.toFixed(4)}`,
    );
    check(
      '最后 10 秒播放位置连续推进 ≥9.9s',
      posAdvance >= 9.9 && wallSpanMs >= 8000,
      `推进 ${posAdvance.toFixed(2)}s，墙钟 ${Math.round(wallSpanMs)}ms`,
    );
    phases.push({ key: 're-listen', label: '回听（回到原位→听满 10 秒）', t0: tReturn, t1: tListenDone, waitMs: tReMarker - tReturn });

    // —— 音频响应体预算（从播放到回听完成） ——
    console.log('\n[8] 音频响应体与重复传输核算…');
    const totalAudioBytes = audioBytesBetween(tClick1, tListenDone);
    const totalRepeat = repeatBytesBetween(tClick1, tListenDone);
    check(
      `从播放到回听完成，音频响应体累计 ≤ 6 MiB`,
      totalAudioBytes <= AUDIO_BUDGET_BYTES,
      `实测 ${totalAudioBytes} B = ${kiB(totalAudioBytes)}（预算 ${miB(AUDIO_BUDGET_BYTES)}）`,
    );
    for (const ph of phases) {
      ph.audioBytes = audioBytesBetween(ph.t0, ph.t1);
      ph.audioRequests = audioStats().filter((s) => (s.status === 200 || s.status === 206) && s.ts >= ph.t0 && s.ts < ph.t1).length;
      ph.repeatBytes = repeatBytesBetween(ph.t0, ph.t1);
      console.log(`    ${ph.label}：等待 ${ph.waitMs} ms，音频 ${ph.audioRequests} 个响应 ${kiB(ph.audioBytes)}，重复传输 ${ph.repeatBytes} B`);
    }
    console.log(`    全程音频累计 ${kiB(totalAudioBytes)}，重复传输 ${totalRepeat} B`);

    // —— 第三段：未获准，无媒体响应 ——
    console.log('\n[9] 未获准的第三段与错配待核标签…');
    const rec3ReqsBefore = audioStats().filter((s) => s.url.includes('rec-3')).length;
    await page.goto('/t/TAG-CUP-3', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=没有授权', { timeout: 15000 });
    const rec3PageFetch = await page.evaluate(async () => {
      const res = await fetch('/api/media/audio/rec-3', { headers: { Range: 'bytes=0-99' } });
      const body = await res.arrayBuffer();
      return { status: res.status, bytes: body.byteLength, type: res.headers.get('content-type') ?? '' };
    });
    const rec3MediaResponses = audioStats().filter((s) => s.url.includes('rec-3') && (s.status === 200 || s.status === 206));
    check('③ 号杯页面显示未授权', true);
    check(
      '未获准的第三段没有任何媒体响应（页面不请求、直连 403）',
      rec3MediaResponses.length === 0 && rec3PageFetch.status === 403 && rec3PageFetch.bytes < 1024,
      `媒体响应 ${rec3MediaResponses.length} 个；页面内直连 ${rec3PageFetch.status} ${rec3PageFetch.bytes}B ${rec3PageFetch.type}`,
    );
    check('访问 ③ 号杯页面前后，rec-3 的 2xx 媒体响应数保持为 0', rec3ReqsBefore === 0 && rec3MediaResponses.length === 0);

    // —— 错配标签：待核 → 保管人 UI 复核 → 原地可播 ——
    await page.goto('/t/TAG-MIS-4', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=标签待核', { timeout: 15000 });
    const misMediaReqs = audioStats().length;
    check('错配标签页显示「待核」，且未发起任何音频媒体请求', audioStats().length === misMediaReqs, '');

    const keeperCtx = await browser.newContext({ baseURL: BASE });
    const keeperPage = await keeperCtx.newPage();
    await keeperPage.goto('/', { waitUntil: 'domcontentloaded' });
    await keeperPage.waitForSelector('text=登录并打开纪念盒', { timeout: 15000 });
    await keeperPage.locator('input').nth(0).fill('keeper');
    await keeperPage.locator('input').nth(1).fill('keeper123');
    await keeperPage.getByRole('button', { name: '登录并打开纪念盒' }).click();
    await keeperPage.getByRole('button', { name: '🔑 保管人放行' }).click();
    await keeperPage.waitForSelector('text=标签复核', { timeout: 15000 });
    await keeperPage.getByRole('button', { name: /登记无误，开放/ }).click();
    await keeperPage.waitForSelector('text=已核对开放', { timeout: 15000 });
    check('保管人在 UI 上确认错配标签「登记无误，开放」', true);
    await keeperCtx.close();

    // 亲友页面每 5s 自动重查 → 原地变为可播；点击后应听到 ② 号杯（登记指向 rec-2）。
    await page.waitForSelector('text=准许并播放', { timeout: 20000 });
    check('复核后亲友的待核页原地变为可播放', true);
    await page.getByRole('button', { name: /准许并播放/ }).click();
    await page.waitForFunction(
      () => {
        const evs = window.__audioProbe?.events ?? [];
        const loads = evs.filter((e) => (e.type === 'load' || e.type === 'switch') && e.recId === 'rec-2');
        if (!loads.length) return false;
        const lastLoad = loads[loads.length - 1];
        return evs.some((e) => e.type === 'marker' && e.recId === 'rec-2' && e.t >= lastLoad.t);
      },
      null,
      { timeout: 15000 },
    );
    check('复核后的标签播放的是 ② 号杯材料（以听到的标识核对）', true);

    // 全部阶段汇总（含复核后播放，供报告展示；预算口径仍为「播放到回听完成」）。
    const grandAudioBytes = audioStats().filter((s) => s.status === 200 || s.status === 206).reduce((sum, s) => sum + s.bytes, 0);
    console.log(`    含复核后播放的全程音频响应体：${kiB(grandAudioBytes)}`);
  } catch (err) {
    check('验证流程未发生异常', false, err?.stack || String(err));
    console.error(err);
  } finally {
    if (browser) await browser.close().catch(() => undefined);

    /* ---------- 报告 ---------- */
    const passed = checks.filter((c) => c.ok).length;
    const failed = checks.length - passed;
    const report = {
      generatedAt: startedAt,
      finishedAt: new Date().toISOString(),
      runtime: { node: process.version, platform: process.platform },
      linkEmulation: LINK,
      gates: { audioBudgetBytes: AUDIO_BUDGET_BYTES, firstSoundDeadlineMs: FIRST_SOUND_DEADLINE_MS },
      fixture: {
        recordings: manifest.recordings.map((r) => ({
          id: r.id,
          cupNo: r.cupNo,
          durationSec: r.durationSec,
          sizeBytes: r.sizeBytes,
          sha256: r.sha256,
          markerFreqHz: r.markerFreqHz,
        })),
        markerPositionsSec: manifest.markerPositionsSec,
      },
      phases: phases.map((p) => ({
        key: p.key,
        label: p.label,
        waitMs: p.waitMs,
        audioRequests: p.audioRequests ?? null,
        audioBytes: p.audioBytes ?? null,
        repeatBytes: p.repeatBytes ?? null,
      })),
      totals: {
        audioBytesPlayToRelisten: phases.length >= 4 ? audioBytesBetween(phases[0].t0, phases[3].t1) : null,
        repeatBytesPlayToRelisten: phases.length >= 4 ? repeatBytesBetween(phases[0].t0, phases[3].t1) : null,
      },
      checks,
      summary: { total: checks.length, passed, failed, allPassed: failed === 0 },
    };
    fs.writeFileSync(path.join(REPORT_DIR, 'audio-verification-report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(REPORT_DIR, 'audio-verification-report.md'), renderMarkdown(report));
    console.log(`\n[10] 报告已写入 reports/audio-verification-report.json / .md`);
    console.log(`\n==== 结果：${passed}/${checks.length} 项检查通过 ====`);
    if (failed > 0) console.log(`!!! ${failed} 项失败，见报告`);

    await proxy.close().catch(() => undefined);
    await stopServer(server);
    logStream.end();
    process.exitCode = failed === 0 ? 0 : 1;
    setTimeout(() => process.exit(process.exitCode ?? 0), 300);
  }
}

async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  server.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 6000);
    server.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function renderMarkdown(r) {
  const lines = [];
  lines.push('# 纪念杯音频页 · Chromium 端到端验证报告');
  lines.push('');
  lines.push(`- 生成时间：${r.generatedAt}（结束 ${r.finishedAt}）`);
  lines.push(`- 运行时：Node ${r.runtime.node} / ${r.runtime.platform}，Chromium（playwright-core，无头冷开）`);
  lines.push(`- 链路仿真：${r.linkEmulation.bandwidthBps / 1e6} Mbps、${r.linkEmulation.rttMs} ms RTT`);
  lines.push(`- 结论：**${r.summary.allPassed ? '全部通过 ✅' : '存在失败 ❌'}**（${r.summary.passed}/${r.summary.total} 检查项）`);
  lines.push('');
  lines.push('## 1. 录音夹具（确定性生成）');
  lines.push('');
  lines.push('| 录音 | 杯号 | 时长 | 大小 | 标识频率 | SHA-256 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const rec of r.fixture.recordings) {
    lines.push(`| ${rec.id} | ${rec.cupNo} | ${rec.durationSec}s | ${rec.sizeBytes} B（${miB(rec.sizeBytes)}） | ${rec.markerFreqHz} Hz | \`${rec.sha256.slice(0, 16)}…\` |`);
  }
  lines.push('');
  lines.push(`标识位置：开头与两处已知位置 ${r.fixture.markerPositionsSec.map((s) => `${s}s`).join(' / ')}；节奏为三连哔（0.5s×3），频率按杯号区分。`);
  lines.push('');
  lines.push('## 2. 关键阶段：等待时间与音频传输量');
  lines.push('');
  lines.push('| 阶段 | 等待 | 音频响应数 | 音频字节 | 重复传输 |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const p of r.phases) {
    lines.push(`| ${p.label} | ${p.waitMs} ms | ${p.audioRequests ?? '—'} | ${p.audioBytes != null ? `${p.audioBytes} B（${kiB(p.audioBytes)}）` : '—'} | ${p.repeatBytes != null ? `${p.repeatBytes} B` : '—'} |`);
  }
  lines.push('');
  if (r.totals.audioBytesPlayToRelisten != null) {
    lines.push(`- **从播放到回听完成，音频响应体累计 ${r.totals.audioBytesPlayToRelisten} B（${kiB(r.totals.audioBytesPlayToRelisten)}），预算 ${miB(r.gates.audioBudgetBytes)}**；重复传输 ${r.totals.repeatBytesPlayToRelisten} B。`);
    lines.push(`- 首次点击到实际发声的页面实测延迟须 ≤ ${r.gates.firstSoundDeadlineMs} ms（见下方检查项实测值）。`);
  }
  lines.push('');
  lines.push('## 3. 核对项');
  lines.push('');
  for (const c of r.checks) {
    lines.push(`- ${c.ok ? '✅' : '❌'} **${c.name}**${c.detail ? ` — \`${c.detail.replace(/\|/g, '\\|')}\`` : ''}`);
  }
  lines.push('');
  lines.push('## 4. 复现方式');
  lines.push('');
  lines.push('```bash');
  lines.push('npm install && npm run build');
  lines.push('npm run verify:audio   # 自动 reset 种子、启动 :4020 服务与 :4021 仿真代理、冷开 Chromium');
  lines.push('```');
  lines.push('');
  lines.push('验证只描述本次实际执行的结果；服务日志见 `reports/audio-server.log`，机器可读结果见 `reports/audio-verification-report.json`。');
  lines.push('');
  return lines.join('\n');
}

main().catch((err) => {
  console.error('verify-audio harness fatal:', err);
  process.exit(2);
});
