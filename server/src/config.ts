import path from 'node:path';

function resolveDataDir(): string {
  const raw = process.env.DATA_DIR;
  if (!raw) return path.resolve(process.cwd(), 'data');
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

export const config = {
  port: Number(process.env.PORT || 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl:
    process.env.DATABASE_URL || 'postgresql://ccdev:ccdev@127.0.0.1:5432/ccdev',
  dataDir: resolveDataDir(),
  webDistDir: process.env.WEB_DIST_DIR
    ? path.resolve(process.cwd(), process.env.WEB_DIST_DIR)
    : path.resolve(process.cwd(), 'web/dist'),
  sessionTtlMs: 12 * 60 * 60 * 1000,
  releaseTtlMs: 30 * 60 * 1000,
  cookieSecure: process.env.COOKIE_SECURE === '1',
  /** 验证 / 本地便利路由（如需要）；生产默认关闭。 */
  enableDevRoutes: process.env.ENABLE_DEV_ROUTES === '1',
  /** 性能闸门阈值（字节）：点开首图前，发布正文 + 媒体响应体上限 256 KiB。 */
  preFirstImageBudgetBytes: 256 * 1024,
  /** 链路仿真参数（仅文档与验证 harness 使用，服务端不做限速）。 */
  link: {
    bandwidthBps: 6_000_000,
    rttMs: 80,
    firstScreenDeadlineMs: 1000,
  },
};
