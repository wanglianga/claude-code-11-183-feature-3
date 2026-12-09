import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { authMiddleware } from './auth';
import { metricsMiddleware } from './metrics';
import { authRouter } from './routes/auth';
import { readerRouter } from './routes/reader';
import { mediaRouter } from './routes/media';
import { accessRouter } from './routes/access';
import { adminRouter } from './routes/admin';
import { audioRouter } from './routes/audio';

const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
].join('; ');

export function createApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(express.json({ limit: '1mb' }));

  // 响应量记录（在路由前，覆盖全部 /api 请求）。
  app.use(metricsMiddleware);

  // 安全与内容隔离头：前端不加载任何外部源，受控留言只能以纯文本渲染。
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
    res.setHeader('Content-Security-Policy', CSP);
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'private-memorial-box', time: new Date().toISOString() });
  });

  // 所有业务 API 都经过会话解析（具体路由再 requireAuth）。
  app.use(authMiddleware);

  app.use('/api/auth', authRouter);
  app.use('/api/reader', readerRouter);
  app.use('/api/media', mediaRouter);
  app.use('/api/access-requests', accessRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/audio', audioRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'API 路径不存在' });
  });

  // 同源托管 React 构建产物（生产/验证形态：单端口、Cookie 会话）。
  const indexHtml = path.join(config.webDistDir, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(config.webDistDir, { maxAge: '1h', index: false }));
    app.get(/^\/(?!api\/).*/, (_req, res) => {
      res.sendFile(indexHtml);
    });
  } else {
    app.get('/', (_req, res) => {
      res
        .status(200)
        .type('text/plain; charset=utf-8')
        .send('Memorial Box API is running, but web/dist is missing. Run `npm run build:web`.');
    });
  }

  // 统一错误处理。
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[memorial-box] unhandled error:', err);
    if (res.headersSent) return;
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: 'internal_error', message });
  });

  return app;
}
