import { createApp } from './app';
import { config } from './config';
import { migrate, closeDb } from './db';
import { runSeed } from './seed';

async function main(): Promise<void> {
  await migrate();
  // 启动时幂等补齐内容与账号（容器入口也会先执行 seed；重复执行安全，且不覆盖撤回态）。
  await runSeed({ reset: false });

  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`[memorial-box] HTTP listening on http://0.0.0.0:${config.port}`);
    console.log(`[memorial-box] DATA_DIR=${config.dataDir}`);
    console.log(`[memorial-box] WEB_DIST_DIR=${config.webDistDir}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[memorial-box] received ${signal}, shutting down…`);
    server.close(async () => {
      await closeDb().catch(() => undefined);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[memorial-box] startup failed:', err);
  process.exit(1);
});
