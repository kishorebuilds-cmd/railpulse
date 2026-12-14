import { loadConfig } from '../../src/config.mjs';
import { createAppServer } from '../../src/server.mjs';
import { EventEmitter } from 'node:events';

const config = loadConfig(process.cwd(), process.env);
const server = createAppServer(config);

export async function handler(event) {
  let url = '/';
  if (event.rawUrl) {
    const parsed = new URL(event.rawUrl);
    url = `${parsed.pathname}${parsed.search}`;
  } else {
    const qs = event.rawQuery ? `?${event.rawQuery}` : '';
    url = `${event.path || '/'}${qs}`;
  }

  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(event.headers || {})) {
    normalizedHeaders[String(k).toLowerCase()] = v;
  }

  const bodyBuf = event.body
    ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8')
    : null;

  return new Promise((resolve) => {
    const req = Object.assign(new EventEmitter(), {
      method: event.httpMethod || 'GET',
      url,
      headers: normalizedHeaders,
    });

    const headers = {};
    let statusCode = 200;
    const chunks = [];

    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      },
      setHeader(k, v) {
        headers[String(k).toLowerCase()] = v;
      },
      end(chunk) {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        const multiValueHeaders = {};
        const singleHeaders = {};
        for (const [k, v] of Object.entries(headers)) {
          if (Array.isArray(v)) multiValueHeaders[k] = v;
          else singleHeaders[k] = String(v);
        }
        resolve({
          statusCode,
          headers: singleHeaders,
          ...(Object.keys(multiValueHeaders).length ? { multiValueHeaders } : {}),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      },
    };

    server.emit('request', req, res);
    if (bodyBuf && bodyBuf.length) req.emit('data', bodyBuf);
    req.emit('end');
  });
}
