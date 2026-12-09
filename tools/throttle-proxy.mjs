/**
 * 极简链路仿真代理（仅用于验证 harness，不参与生产部署）：
 *  - 每个请求在转发前增加 rttMs 固定时延，近似 80 ms 往返（请求/响应一个 RTT）；
 *  - 响应体经过令牌桶整形，限速到 bandwidthBps（题目：6 Mbps = 750_000 B/s）。
 * 代理与目标服务都在本机回环，因此测得的墙钟时间主要反映「链路时延 + 带宽」，
 * 与真实 6 Mbps / 80 ms 链路上的顺序请求模型一致（浏览器并发只会更快）。
 */
import http from 'node:http';
import { Transform } from 'node:stream';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RateShaper extends Transform {
  constructor(rateBytesPerSecond) {
    super();
    this.rate = rateBytesPerSecond;
    this.credits = rateBytesPerSecond;
    this.last = process.hrtime.bigint();
  }

  refill() {
    const now = process.hrtime.bigint();
    const elapsedNs = Number(now - this.last);
    this.last = now;
    this.credits = Math.min(this.rate, this.credits + (this.rate * elapsedNs) / 1e9);
  }

  async acquire(bytes) {
    // 分块等待，避免单次长等；令牌桶允许不超过 rate 的突发。
    while (true) {
      this.refill();
      if (this.credits >= bytes) {
        this.credits -= bytes;
        return;
      }
      const deficit = bytes - this.credits;
      const waitMs = Math.max(1, (deficit / this.rate) * 1000);
      await sleep(waitMs);
    }
  }

  _transform(chunk, _encoding, callback) {
    this.acquire(chunk.length)
      .then(() => callback(null, chunk))
      .catch((err) => callback(err));
  }
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export function startThrottleProxy({
  targetPort,
  port = 0,
  rttMs = 80,
  bandwidthBps = 6_000_000,
} = {}) {
  const rateBps = bandwidthBps / 8;
  /** 逐响应实际转发字节统计（验证 harness 据此计量响应体与重复传输）。 */
  const stats = [];
  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    // 近似一个 RTT 的固定传播时延。
    sleep(rttMs)
      .then(() => {
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
        }
        headers.host = `127.0.0.1:${targetPort}`;

        const upstream = http.request(
          { host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            const shaper = new RateShaper(rateBps);
            let bytes = 0;
            let recorded = false;
            const record = () => {
              if (recorded) return;
              recorded = true;
              stats.push({
                ts: startedAt,
                method: req.method,
                url: req.url,
                status: up.statusCode ?? 0,
                requestRange: req.headers.range ?? null,
                contentRange: up.headers['content-range'] ?? null,
                bytes,
              });
            };
            // 统计实际送达客户端的字节（shaper 出口处），中止时按已发部分计。
            shaper.on('data', (chunk) => {
              bytes += chunk.length;
            });
            res.on('finish', record);
            res.on('close', record);
            up.on('error', () => {
              shaper.destroy();
              if (!res.headersSent) res.writeHead(502);
              res.end();
            });
            up.pipe(shaper).pipe(res);
          },
        );
        upstream.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'proxy_upstream_error' }));
        });
        req.on('error', () => upstream.destroy());
        req.pipe(upstream);
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        stats,
        resetStats: () => {
          stats.length = 0;
        },
        close: () =>
          new Promise((r) => {
            server.close(() => r());
            // 强制关闭残留连接。
            setTimeout(() => {
              server.closeAllConnections?.();
              r();
            }, 500).unref();
          }),
      });
    });
  });
}
