# 林家的私人纪念盒（Private Memorial Box）

用 **React 18 + TypeScript + Vite** 与 **Node.js 22 + Express + TypeScript + PostgreSQL** 交付的私人家庭留言盒。
同一份家庭留言交给甲、乙两个独立会话：两人都能在线阅读，但各自看到**不同的照片子集**；
40 个照片引用权限各异；约 **1.20 MiB** 的原件（MEMBOX 分帧格式：开头说明 + 恰好 80 KiB 常用照片 p01–p06 + 9 段题注）
**只有被主人指派的乙可以下载**；亲友可阅读被授权片段，经**保管人放行**后领取字节一致的原件。

**功能 3（本次新增）· 展台纪念杯录音**：展台有两只外观相近的纪念杯，亲友扫描杯身**实物标签**进入
`/t/<标签uid>` 音频页听主人留言。标签只负责找到材料，能否播放仍按当前亲友的权限实时决定；
错配标签一律挂起**待核**，保管人复核前不签发任何媒体地址。三段**确定性生成**、各 **12 分钟**的录音，
在开头与两处已知位置（2s / 3:32 / 8:26）都埋有**杯号专属的可听标识**（三连哔，880 / 1174.66 / 1567.98 Hz）；
第三段不授权给亲友 guest。播放器按分段索引用 **HTTP Range** 逐段拉流（16 kbps MP3，单段 10s≈19.7 KiB），
页面分析器对发声通路做窄带检测，**以真正听到的标识核对杯号**。

> 本题所有内容（40 张确定性生成的 PNG、1.2 MiB 原件、题注文字、权限矩阵、三段 12 分钟录音）均由
> `server/src/content.ts` 与 `server/src/audio-content.ts`（`audio-pcm.ts` 合成 + `@breezystack/lamejs` 编码）
> 确定性生成，无任何外部图片/字体/音频/CDN 依赖。

---

## 1. 需求与实现对照

| 题目要求 | 实现与验证位置 |
| --- | --- |
| React + TypeScript + Node.js 交付 | `web/`（React+TS+Vite）、`server/`（Express+TS，编译到 `server/dist`） |
| 主人指派 | 主人控制台「原件领取指派」开关 + 40 引用 × 甲/乙/访客可见性矩阵（`PUT /api/admin/grants`、`PUT /api/admin/original-entitlements`） |
| 保管人放行 | 保管人控制台审批亲友申请，签发 30 分钟有效原件授权（`/api/access-requests/requests/:id/approve`） |
| 亲友阅读或领取原件 | `guest` 账号；受限阅读 + 申请 → 放行 → 下载；harness S3 全流程验证 |
| 甲、乙从独立新会话进入 | 5 个独立账号、不透明随机会话 token（库内仅存 SHA-256）、HttpOnly Cookie；harness 使用 6 个独立 Cookie 罐 |
| 6 Mbps、80 ms 下 1 秒内看到开头和首个获准引用 | `tools/throttle-proxy.mjs` 逐请求加 80 ms RTT + 令牌桶 6 Mbps 整形；实测甲 **214 ms**、乙 **204 ms**（阈值 1000 ms） |
| 点开首图前发布正文+媒体总响应体 ≤ 256 KiB | 首屏仅 `GET /api/reader/init`（约 6.3 KiB JSON）+ p01 缩略图（1.5 KiB）；实测 **7.67 KiB**；含全部 6 张常用缩略图的保守上界 **17.49 KiB** |
| 主人阅读中撤回中段引用，其他正文/照片仍可读 | 撤回 p20（甲连续翻到 seg-4 前）与 p24（乙只读片段后）；撤回后媒体请求实时 403，同段 p21 等仍 200；前端 5 s 同步轮询即时更新 |
| 连续翻到底 / 只读获准片段后领取原件两种会话 | harness S1（甲翻完 10 段 + 全矩阵）与 S2（乙只读开篇+seg-1 即下载）分别验证撤回与原件权限 |
| 乙下载原字节一致 | 乙下载 1,258,291 B，与 `data/lin-family-letter-original.membox` **逐字节相同**，SHA-256 `4c5e5d08…751d` 一致；放行后的 guest 同样一致 |
| 甲不能取得原件 | 甲 `GET /api/media/original` 始终 **403**（含申请被保管人拒绝后） |
| 访客拿不到未授权地址 | 未授权/撤回引用的 DTO 只含 `{id,seq,status}`，**不含任何 URL**；索引不预发后续段落地址；240 项媒体直连矩阵全部符合预期；匿名一律 401 |
| 记录首屏/首图/后续阅读各阶段响应量 | `reports/verification-report.md` 第 3 节（按会话×阶段的请求数与字节）；应用内「📊 响应量观测」面板（`GET /api/admin/metrics`，内存环形 + `request_metrics` 表） |
| 受控内容不得触发未许可动作或请求 | 留言全部以 React 文本节点渲染（无 `dangerouslySetInnerHTML`）；所有媒体 URL 由服务端签发为同源 `/api/media/...`；CSP `default-src 'self'; object-src 'none'`；harness 扫描全部响应载荷无外部 URL；前端无外部资源 |

### 1.1 功能 3（纪念杯录音）需求与实现对照

| 题目要求 | 实现与验证位置 |
| --- | --- |
| 纪念盒加入由实物标记进入的音频页 | 标签落点 `/t/<uid>`（SPA 路径，NFC/二维码即印该地址）；`TagAudioPage.tsx`；展台总览在「🏺 展台标签」页 |
| 标签只负责找材料，按当前亲友权限决定能否播放 | `GET /api/audio/tags/:uid` 仅解析归属；`GET /api/media/audio/:id` 每个请求（含每个 Range）都实时查 `audio_grants` 判定；未授权只回杯号与标题、**不含任何媒体地址** |
| 标签错配须待核 | `physical_tags.status='pending_review'`：解析返回待核、不给材料细节；保管人「🔑 放行台 · 标签复核」确认/改绑/停用（`POST /api/audio/tags/:uid/review`）；亲友页每 5s 自动重查，复核后原地可播 |
| 三段可生成、各 12 分钟录音，开头和两处已知位置都有不同可听标识 | `server/src/audio-pcm.ts` 解析式合成 + `@breezystack/lamejs` 逐段编码（16kHz/16kbps MP3，72×10s 独立分段串联）；标识为三连哔（0.5s×3），位置 2s/212s/506s，频率按杯号 880/1174.66/1567.98 Hz |
| 第三段不给这位亲友 | 种子 `audio_grants`：guest 仅 rec-1/rec-2；guest 直连 rec-3 → 403 JSON（70B，无媒体字节）；harness 断言全程 rec-3 无 2xx 媒体响应 |
| 受限网络 Chromium 冷开，先明确点击获准 | 默认自动播放策略（不加任何豁免旗标）→ 页面必须等一次真实点击；`tools/verify-audio.mjs` 经 6Mbps/80ms 代理冷开、登录、点击「准许并播放」 |
| 首次点击后 950ms 内须实际发声 | 页面实测「点击 → 发声通路首个非静音帧」**350ms**（分段流式：首段 ~19.7KiB，一次 RTT 即可开播） |
| 连续换两只杯、快速换杯后只能听到当前杯 | 换杯芯片点击即授权手势；引擎立即中止在途请求、停掉全部已调度源；harness 断言换杯后旧杯标识 0 次泄漏 |
| 跳到远处又回到原位，再回听同一秒 | 跳转芯片 seek 8:26（听到 506.5s 处标识）→「回到开头」→ 开头同一秒的标识再次被真正听到（冷开+回听共 3 次） |
| 最后完整听一段 10 秒的录音 | 回听原位后连续播放 ≥10s：探针窗口内无 ≥150ms 断档、位置推进 ≥9.9s |
| 播放到回听完成，音频响应体累计 ≤ 6 MiB | 代理逐响应实测：**157.5 KiB**（6 个 206 分段响应），预算 6 MiB；分阶段记录等待与重复传输（回听命中段缓存，重复传输 0 B） |
| 分别记录冷开、远跳、回听的等待及重复传输 | `reports/audio-verification-report.md` 第 2 节阶段表（墙钟等待、响应数、字节、重复字节） |
| 以真正听到的标识核对杯号 | 页面 AnalyserNode 对发声通路做 Goertzel 窄带检测，只有实际流经通路的标识才入账（`window.__audioProbe`）；harness 全部杯号判定均基于该检测 |

---

## 2. 目录结构

```
/workspace/183
├── Dockerfile                # 多阶段构建（node:22-bookworm-slim），一键镜像
├── docker-compose.yml        # app + postgres:18-alpine（带健康检查与数据卷）
├── .dockerignore
├── .env.example              # 本地开发环境变量（默认指向容器自带 PostgreSQL ccdev）
├── package.json              # 根脚本：build / seed / start / verify / verify:audio
├── server/                   # Node.js + Express + TypeScript 后端
│   ├── src/
│   │   ├── content.ts        # 确定性内容生成：PNG 编码器、40 照片、1.2MiB MEMBOX 原件
│   │   ├── audio-pcm.ts      # 录音合成：12 分钟音床 + 杯号标识（纯函数、确定性）
│   │   ├── audio-content.ts  # 分段 MP3 生成（worker 池）与 audio-manifest.json
│   │   ├── audio-encode-worker.ts / lamejs-load.ts
│   │   ├── config.ts / db.ts / auth.ts / permissions.ts / metrics.ts
│   │   ├── seed.ts           # 迁移 + 种子（--reset 清空重建；含录音/标签/播放授权）
│   │   ├── app.ts / index.ts
│   │   └── routes/           # auth / reader / media(含音频 Range) / access / admin / audio(标签)
│   └── tsconfig.json
├── web/                      # React 18 + TypeScript + Vite 前端
│   ├── index.html
│   ├── vite.config.ts
│   └── src/                  # App(含 /t/ 路由) / api / styles / audio/engine.ts(分段流式
│                             #   播放器+标识探针) / components(Login, Reader, Lightbox,
│                             #   OwnerConsole, KeeperConsole(含标签复核), MetricsPanel,
│                             #   StandPage, TagAudioPage)
├── tools/
│   ├── throttle-proxy.mjs    # 6 Mbps / 80 ms 链路仿真代理（含逐响应字节/Range 统计）
│   ├── verify.mjs            # 端到端验证 harness（功能 1-2，产出 reports/）
│   └── verify-audio.mjs      # Chromium 冷开收听验证 harness（功能 3）
├── data/                     # 种子生成（运行时/卷）：原件、manifest、photos/*.png、
│                             #   audio/*.mp3、audio-manifest.json
└── reports/                  # 验证产物：verification-report.{json,md}、
                              #   audio-verification-report.{json,md}、server.log
```

---

## 3. 本地启动（裸机，使用容器预装运行时）

当前隔离容器已预装 Node 22.14（`/opt/node-22/bin/node`，默认 PATH 已指向）与 PostgreSQL 18.1
（`127.0.0.1:5432`，库/用户/密码均为 `ccdev`，已在运行）。Redis 本项目不需要。

```bash
cd /workspace/183

# 1) 安装依赖（npm 已配置 npmmirror）
npm install

# 2) 构建后端与前端（服务端 tsc；前端 tsc 类型检查 + vite 产物到 web/dist）
npm run build

# 3) 初始化数据库并生成内容（首次或想回到干净演示状态时执行；幂等）
npm run seed:reset
#    输出应包含：原件 1258291 字节 (1.200 MiB)、常用区 81920 字节 (80.0 KiB)；
#    三段录音各 720s（约 1.38 MiB）。首次种子需现场编码三段录音（约 2 分钟，
#    可用 AUDIO_ENCODE_WORKERS 调整并行度）；已生成且哈希一致时自动复用、秒级完成。

# 4) 启动服务（同时同源托管 web/dist 与 /api）
npm start
#    → 打开 http://127.0.0.1:4000
```

可选：复制 `.env.example` 为 `.env` 调整 `PORT / DATABASE_URL / DATA_DIR`（默认值即可直接运行）。

开发模式（前后端热更新，两个终端）：

```bash
npm run dev:server   # tsx watch 运行 API（:4000）
npm run dev:web      # Vite 开发服务器（:5173，/api 代理到 :4000）
```

### 测试账号（密码均与用户名同名加 `123`）

| 账号 | 密码 | 角色 | 权限要点 |
| --- | --- | --- | --- |
| `owner` | `owner123` | 主人 林慧兰 | 全部阅读；指派/取消照片可见性与原件权；撤回/恢复引用；查看响应量指标；全部录音可播 |
| `keeper` | `keeper123` | 保管人 林建 | 阅读全部未撤回照片；审批亲友原件申请（放行签发 30 分钟授权）；**标签复核**（错配待核 → 开放/改绑/停用）；全部录音可播 |
| `jia` | `jia123` | **甲 · 林晓** | 独立会话；可见 27 张照片（与乙不同）；**无原件权**；可提交领取申请；录音仅 ① 号杯可播 |
| `yi` | `yi123` | **乙 · 林宁** | 独立会话；可见 28 张照片（另一组）；**被主人指派可直接下载原件**；录音 ①② 号杯可播 |
| `guest` | `guest123` | 亲友 周阿姨 | 可见 18 张（含常用区）；无原件权，可申请放行；**录音 ①② 号杯可播，③ 号杯（第三段）不授权** |

> 建议用两个浏览器/两个无痕窗口分别登录 `jia` 与 `yi`，模拟“甲乙从独立新会话进入”；
> 主人可在 `owner` 会话的「主人指派 / 撤回」页撤回 `p20`（第四段）或 `p24`（第五段），
> 阅读页每 5 秒同步一次撤回状态。
>
> 纪念杯展台：登录后进入「🏺 展台标签」可见 4 枚实物标签（①②③ 号杯 + 一枚错配待核的脱落标签），
> 点击「扫码进入」即达 `/t/<uid>` 音频页；③ 号杯对 guest 显示未授权（页面不发起任何媒体请求），
> 错配标签显示「待核」，用 `keeper` 的「🔑 保管人放行 → 标签复核」确认后原地变为可播。

---

## 4. 一键 Docker / Compose 启动

```bash
cd /workspace/183
docker compose up --build
# 首次会构建镜像、启动 postgres:18-alpine（健康检查通过后 app 才启动），
# app 容器入口自动执行 seed（建表 + 生成内容 + 写入账号/权限），然后监听 :4000。
# 打开 http://localhost:4000 ，使用上表账号登录。
docker compose down          # 停止
docker compose down -v       # 同时删除 Postgres 与 data 卷（彻底重置）
```

- `Dockerfile` 为多阶段构建：构建阶段 `npm ci` 全量依赖并 `npm run build`；运行阶段仅 `npm ci --omit=dev`，
  复制 `server/dist` 与 `web/dist`，基础镜像 `node:22-bookworm-slim`（纯 JS 依赖，无需原生编译）。
- `docker-compose.yml` 提供 `db`（PostgreSQL 18，`ccdev/ccdev/ccdev`，带 healthcheck 与 `memorial_pgdata` 卷）
  与 `app`（`memorial_data` 卷挂载 `/app/data` 保存原件/照片/录音/清单）。
- 首次启动时种子会现场编码三段 12 分钟录音（约 2 分钟，落盘到 `memorial_data` 卷）；之后重启直接复用。
- 构建源默认使用 `https://registry.npmmirror.com`，可用 `--build-arg NPM_REGISTRY=...` 覆盖。

> 说明：本次交付所在的验证容器内**没有 Docker CLI 与 daemon**（`/var/run/docker.sock` 不存在），
> 因此镜像未在该容器内实际构建；上述 Compose/Dockerfile 按同一套 `npm run build` + `seed.js` + `index.js`
> 入口编写，而全部功能与性能/安全结论均由第 5 节的 Node 直跑 harness 实际执行得出。

---

## 5. 验证方式与本次真实结果

### 5.1 自动化端到端验证（推荐复现）

```bash
npm run verify:all     # = npm run build && npm run verify（功能 1-2）&& npm run verify:audio（功能 3）
# 或分别执行：
npm run verify         # 功能 1-2：node tools/verify.mjs
npm run verify:audio   # 功能 3：node tools/verify-audio.mjs（需要本机 Chromium）
```

`tools/verify.mjs` 会：

1. 执行 `node server/dist/seed.js --reset` 清空并重建数据库与内容；
2. 在 `:4010` 启动被测服务器、在 `:4011` 启动 `tools/throttle-proxy.mjs`
   （**6 Mbps = 750 000 B/s 令牌桶整形 + 每请求 80 ms RTT 时延**）；
3. 用 6 个独立 Cookie 客户端（anon/owner/keeper/jia/yi/guest/shell）跑完三类会话与全部安全矩阵；
4. 写出 **`reports/verification-report.json`**（机器可读）与 **`reports/verification-report.md`**（人读），
   服务日志在 `reports/server.log`；任一检查失败退出码为 1。

### 5.2 本次实际执行结果（2026-12-09，Node v22.14.0 / Linux / PostgreSQL 18.1）

命令 `npm run verify:all` 退出码 **0**：

- **检查项 87/87 全部通过；40 照片 × 6 会话媒体直连授权矩阵 240/240 符合预期。**
- 内容夹具：原件 **1,258,291 B = 1.200 MiB**；常用照片区 p01–p06 主图合计 **81,920 B = 80.00 KiB**；
  原件 SHA-256 `4c5e5d08f645664501d2b3723bd48a0347e16d32ed06e360e963102a6e86751d`。
- 性能闸门（仿真链路实测墙钟，顺序请求、保守口径）：

| 会话 | 首屏（init + p01 缩略图）墙钟 | 首屏内容响应体 | 首图 p01 full |
| --- | ---: | ---: | ---: |
| 甲（jia，连续翻到底会话） | **214 ms**（阈值 1000 ms） | **7,855 B = 7.67 KiB**（闸门 256 KiB） | 13,600 B / 95 ms |
| 乙（yi，只读片段后领取） | **204 ms** | **7,859 B = 7.67 KiB** | 13,600 B / 96 ms |

  保守上界（init + 全部 6 张常用缩略图）甲为 17,910 B = 17.49 KiB，仍远低于 256 KiB。
  应用外壳（HTML+JS+CSS）合计 195,464 B = 190.88 KiB（gzip 后 JS 约 57 KiB），仅作冷加载参考，
  不计入题目规定的「发布正文+媒体」闸门；外壳冷加载墙钟 266 ms。
- 后续阅读响应量（harness 实测，详见报告第 3 节）：
  - 甲连续翻完 10 段：`jia :: reading` 34 个请求合计 **59,567 B = 58.17 KiB**（分段 JSON + 各获准缩略图）；
  - 乙只读开篇 + seg-1 片段：`yi :: reading` 6 个请求合计 **43,287 B = 42.27 KiB**（含 seg-1 获准缩略图、p23 缩略与 p26 大图核对请求）；
  - 原件下载阶段：乙与放行后的 guest 各 1 次 **1,258,291 B（1,228.80 KiB）**，乙下载墙钟 784 ms（经 6 Mbps 整形）。
- 撤回与权限：
  - 甲阅读中途 owner 撤回 `p20` → 同步接口返回 `["p20"]`；seg-4 中 p20 为 `revoked` 且无 URL，
    同段 p21（甲有权）仍签发地址、p19（甲无权）保持 `locked`；甲直连 p20 thumb/full 均 **403**；甲原件 **403**。
  - 乙只读片段期间 owner 撤回 `p24` → 乙同步获知 `["p20","p24"]`；乙直连 p24 **403**；p23 缩略、p26 大图仍 **200**。
  - 乙下载原件与种子文件 **逐字节一致**且 SHA-256 相同；guest 经 keeper 放行后下载同样逐字节一致。
  - guest 放行前原件 403、直连未授权 p11 为 403、越权调用审批 403；甲的申请被 keeper 拒绝后原件仍 403。
  - 匿名访问 init/媒体/原件/管理/申请列表均 **401**；全部客户端响应载荷扫描**无任何 `http(s)://` 外部地址**；
    服务端与页面均下发严格 CSP。

### 5.3 纪念杯录音（功能 3）端到端验证与本次真实结果

```bash
npm run verify:audio   # 自动 reset 种子、启动 :4020 服务与 :4021 仿真代理（6Mbps/80ms）、冷开 Chromium
```

`tools/verify-audio.mjs` 用无头 Chromium（playwright-core，**默认自动播放策略、不加任何豁免旗标**）
经链路仿真代理完成完整收听场景，全部杯号判定均以页面发声通路上**真正听到的标识**为准。
本次实际执行（2026-12-09，Node v22.14.0 / Chromium 159 / Linux）退出码 **0**，**44/44 项检查通过**：

- **冷开**：未登录先见登录表单；登录后到点击授权前 **0 个**音频媒体请求；点击「准许并播放」后
  **350ms** 实际发声（闸门 950ms，页面实测点击→首个非静音帧）；随后听到 ① 号杯开头标识（rec-1@2.23s）。
- **连续换杯 ①→②→①**：每次换杯后只听到当前杯标识，旧杯标识泄漏 **0 次**。
- **远跳与回听**：跳 8:26 听到 @506.52s 处 ① 号杯标识；回到开头后开头同一秒标识再次被听到
  （冷开+回听共 3 次）；最后完整听 10 秒：窗口 232 帧无 ≥150ms 断档、位置推进 9.99s。
- **音频响应体预算**：从播放到回听完成累计 **161,280 B = 157.5 KiB**（8 个 206 分段响应；
  预算 6 MiB），重复传输 **0 B**（回听命中段缓存）。分阶段实测：

| 阶段 | 等待 | 音频响应数 | 音频字节 | 重复传输 |
| --- | ---: | ---: | ---: | ---: |
| 冷开（点击→听到开头标识） | 2,424 ms | 2 | 40,320 B（39.38 KiB） | 0 B |
| 连续换两只杯（①→②→①） | 4,894 ms | 2 | 40,320 B（39.38 KiB） | 0 B |
| 远跳（点击→听到 8:26 标识） | 642 ms | 3 | 60,480 B（59.06 KiB） | 0 B |
| 回听（回到原位→听满 10 秒） | 2,342 ms | 1 | 20,160 B（19.69 KiB） | 0 B |

- **未获准的第三段**：guest 的 ③ 号杯页显示未授权、不发起媒体请求；页面内直连 rec-3 →
  **403**（70B JSON，无媒体字节）；全程 rec-3 的 2xx 媒体响应为 0。
- **错配标签待核**：TAG-MIS-4 页显示「待核」且无媒体请求；保管人 keeper 在 UI「标签复核」确认
  「登记无误，开放」后，亲友页 5s 内原地变为可播，播放后听到 ② 号杯标识（登记指向 rec-2）。
- **API 矩阵**：匿名访问 stand/tags/media 一律 401；jia/yi/guest × rec-1/2/3 直连（Range 1 字节）
  11/11 符合授权矩阵；keeper/owner 全部可播。

报告产物：`reports/audio-verification-report.{json,md}`（阶段表/检查项/夹具哈希），
服务日志 `reports/audio-server.log`。

> 说明：本 harness 需要本机 Chromium（playwright-core 浏览器缓存；可用 `CHROMIUM_PATH` 指定）。
> 当前验证容器已预置 Chromium 159；Docker 镜像内未含浏览器，镜像内验证以 5.2 节的
> Node 直跑 harness（功能 1-2）为准，功能 3 的 Chromium 场景在开发容器中执行。

### 5.4 手工验证要点

1. 分别用 `jia/jia123`、`yi/yi123` 在两个独立浏览器会话登录：首屏应在约 0.2–0.3 s（本机）出现开篇与 p01；
   目录芯片中两人绿色编号集合不同。
2. `owner` 登录 →「主人指派 / 撤回」→ 撤回 `#20`；回到甲的阅读页，最多 5 s 出现撤回提示，p20 卡片变为撤回占位，
   同段其他照片可正常点开；乙的「领取原件」始终可下载且页面显示 SHA-256 校验通过。
3. `guest` 登录 → 阅读页底部「申请领取原件」→ `keeper` 登录「保管人放行」→ 回到 guest 页（8 s 内自动刷新）出现领取按钮，
   下载文件大小 1,258,291 B；可用 `sha256sum data/lin-family-letter-original.membox` 与页面/报告哈希比对。
4. 不登录直接访问 `http://127.0.0.1:4000/api/media/original` 应返回 401；用甲会话访问应返回 403。
5. 纪念杯展台：用 `guest/guest123` 登录 →「🏺 展台标签」→「扫码进入」① 号杯 → 点击「准许并播放」，
   应立刻听到留言（开头 0:02 有三连哔标识）；点「8:26 标识」可远跳，「⏮ 回到开头」可回听；
   右侧「👂 真正听到的标识」会实时列出听到的杯号。换杯芯片可在 ①② 间切换。
6. 同一 guest 会话进入 ③ 号杯（展台清单里点③）应显示「未授权」且无播放按钮；
   直接访问 `http://127.0.0.1:4000/api/media/audio/rec-3`（guest 会话）应返回 403。
7. 进入「拾得的脱落标签 ④」应显示「标签待核」；另开 `keeper/keeper123` →「🔑 保管人放行」→
   「标签复核」→「✓ 登记无误，开放」；回到 guest 的待核页，5 秒内自动变为可播放（② 号杯材料）。

---

## 6. API 概览（同源 `/api`，Cookie 会话或 `Authorization: Bearer <token>`）

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /api/auth/login` / `POST /api/auth/logout` / `GET /api/auth/me` | 公开/登录 | 登录下发 `mb_session` HttpOnly Cookie |
| `GET /api/reader/init` | 登录 | 首屏：开篇段 + 40 引用状态索引（不预发后续段 URL）+ 首个获准引用 + 权限 |
| `GET /api/reader/segments/:ord` | 登录 | 逐段题注与该段照片 DTO（仅 granted 含 URL） |
| `GET /api/reader/sync` | 登录 | 轻量撤回同步：`{contentVersion, revokedIds}` |
| `GET /api/media/photos/:id/thumb|full` | 登录 + 实时授权 | 每次查库判定 grant/撤回；撤回即时失效 |
| `GET /api/media/original/meta` / `GET /api/media/original` | 原件权 | owner / `original_entitlements`（种子仅 yi）/ 有效期内 `original_releases` |
| `POST /api/access-requests/requests`、`GET .../mine` | 登录 | 亲友申请与我的状态 |
| `GET /api/access-requests/requests`、`POST .../:id/approve|reject` | owner/keeper | 保管人放行（签发 30 分钟授权）/拒绝 |
| `GET /api/admin/state`、`PUT /api/admin/grants`、`PUT /api/admin/original-entitlements` | owner | 指派矩阵与原件权 |
| `POST /api/admin/photos/:id/revoke|restore` | owner | 撤回/恢复引用（写 `revoked_at/revoke_reason`） |
| `GET /api/admin/metrics`、`/api/admin/overview` | owner | 阶段/路由响应量聚合与计数 |
| `GET /api/audio/stand` | 登录 | 展台清单：全部标签状态 + 录音元信息（无媒体地址）+ 我可播集合 |
| `GET /api/audio/tags/:uid` | 登录 | 解析标签：active+有权 → 签发流式描述（同源地址+分段索引）；无权 → 仅杯号标题；pending_review/disabled → 待核/停用 |
| `GET /api/media/audio/:id` | 登录 + 实时授权 | 录音分段/全量：支持 `Range`（206/416/200）；未授权 403 无媒体字节 |
| `GET /api/audio/reviews`、`POST /api/audio/tags/:uid/review` | owner/keeper | 待核标签列表；确认开放（可改绑录音）/ 停用 |
| `GET /api/health` | 公开 | 健康检查 |

权限模型要点：照片可见性 = 非撤回 且（owner/keeper 角色 或 `grants.can_view=true`）；
撤回对除 owner 外所有角色即时生效（owner 在控制台仍可查看/恢复）。原件下载权与单图授权相互独立，
且**不随照片撤回改变原件字节**——原件是主人交付的不可变 master，题目要求的字节一致核对针对该文件。

## 7. 技术与工程说明

- **数据持久化**：PostgreSQL（users/boxes/segments/photos/grants/original_entitlements/sessions/
  access_requests/original_releases/request_metrics，功能 3 新增 audio_recordings/physical_tags/
  audio_grants）；会话 token 仅存 SHA-256；密码使用 Node `scrypt` + 随机盐。
- **内容生成**：自实现 PNG 编码器（CRC、自适应 5 种行滤波、zlib），插画由确定性 PRNG + 矢量图元绘制；
  MEMBOX 为 `MAGIC + TLV 分帧（meta/text/image/pad）`；常用 6 图经私有 `mxPd` 块精确对齐到 80 KiB，
  其余 34 图分摊总差额，使原件恰好 1,258,291 B。
- **录音生成（功能 3）**：`audio-pcm.ts` 以全局时间的解析式合成 16kHz 单声道 PCM（三正弦音床 +
  杯号频率三连哔标识，跨段无相位跳变）；`@breezystack/lamejs` 以 16kbps CBR 逐 10s 段独立编码
  （每段都是可独立解码的合法 MP3 流），串联成 12 分钟整文件；清单 `audio-manifest.json` 记录
  72 段字节偏移与 SHA-256。worker 线程池并行（默认 3，`AUDIO_ENCODE_WORKERS` 可调）；
  已生成且哈希一致时种子自动复用。同一环境重复生成字节一致。
- **分段流式播放**：页面按清单索引用 `fetch` + `Range` 逐段取流（单段 ≈19.7 KiB），
  `decodeAudioData` 解码后以 `AudioBufferSourceNode` 精确衔接（15s 预读窗口、16 段 LRU 缓存）；
  换杯立即中止在途请求并停掉全部已调度源。这是纯 Web Audio 通路，不依赖媒体元素的输出设备，
  在无头/无声卡环境同样可验证「实际发声」。
- **标识探针**：`AnalyserNode`（4096 点）每 50ms 对全部杯号频率做 Goertzel 窄带检测
  （目标功率 > 6× 两侧保护带功率且连续 3 帧），事件与 RMS 电平写入 `window.__audioProbe`；
  切换后 300ms 屏蔽窗口避免分析器缓冲尾帧误报。验证 harness 只凭这些「真正听到的标识」核对杯号。
- **性能设计**：首屏不加载任何图片字节以外的媒体；缩略图单张约 1.6–2.5 KiB、`loading="lazy"`；
  段落无限滚动按需请求；接口响应均为小 JSON；录音按需分段拉流（整段 12 分钟仅 1.38 MiB，
  收听全程实际传输约 0.15 MiB）；服务端不启用压缩以保证响应体计量与字节核对清晰。
- **安全**：HttpOnly/SameSite=Lax 会话 Cookie；统一 CSP、`X-Content-Type-Options: nosniff`、
  `X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、Permissions-Policy；
  所有授权（照片、原件、录音）在服务端逐请求判定；前端不使用任何 HTML 注入与外部源。
- **验证产物**：`reports/verification-report.md`（功能 1-2）与 `reports/audio-verification-report.md`
  （功能 3）为本次真实执行结果；重新运行 `npm run verify` / `npm run verify:audio` 会 reset 数据并刷新报告。
