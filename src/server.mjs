import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { AuthManager } from './auth.mjs';
import { runTrainWorkflow } from './workflow.mjs';
import {
  runWaitlistRescue,
  runChartVacantScan,
  runStationBoardCheck,
  runPnrAdvisor,
} from './features.mjs';
import { searchStations, getSeatAvailability, getTrainFare } from './railwayClient.mjs';
import { WatcherManager } from './watchers.mjs';

const __dirname = import.meta.url
  ? path.dirname(fileURLToPath(import.meta.url))
  : path.join(process.cwd(), 'src');
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PUBLIC_INDEX = path.join(PUBLIC_DIR, 'index.html');
const IMAGES_DIR = path.join(PUBLIC_DIR, 'images');

const IMAGE_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  if (req.body !== undefined) {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      return Promise.resolve(req.body);
    }
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    const trimmed = raw.trim();
    if (!trimmed) return Promise.resolve({});
    try {
      return Promise.resolve(JSON.parse(trimmed));
    } catch {
      return Promise.reject(new Error('Invalid JSON payload'));
    }
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function isValidationError(message) {
  return /invalid|required|must be|not found|already exists|valid email|password/i.test(
    String(message)
  );
}

export function createAppServer(config = loadConfig(), deps = {}) {
  const authManager =
    deps.authManager ?? new AuthManager({ dataDir: deps.authDataDir });
  const watcherManager =
    deps.watcherManager ??
    new WatcherManager(config, { deps, storePath: deps.watcherStorePath });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const sessionUser = authManager.getUserFromRequest(req);

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const html = fs.readFileSync(PUBLIC_INDEX, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname.startsWith('/images/')) {
      const filename = path.basename(reqUrl.pathname.slice('/images/'.length));
      const ext = path.extname(filename).toLowerCase();
      const mime = IMAGE_MIME[ext];
      const fullPath = path.join(IMAGES_DIR, filename);
      if (!mime || !fullPath.startsWith(IMAGES_DIR) || !fs.existsSync(fullPath)) {
        sendJson(res, 404, { ok: false, error: 'Image not found' });
        return;
      }
      const bytes = fs.readFileSync(fullPath);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': bytes.length,
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(bytes);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/auth/config') {
      const enabled = Boolean(config.supabaseUrl && config.supabaseAnonKey);
      sendJson(res, 200, {
        ok: true,
        supabaseEnabled: enabled,
        supabaseUrl: enabled ? config.supabaseUrl : '',
        supabaseAnonKey: enabled ? config.supabaseAnonKey : '',
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/auth/supabase-session') {
      try {
        const input = await readJsonBody(req);
        const { user, token } = await authManager.verifySupabaseAccessToken(
          input.accessToken,
          config,
          deps.fetchFn
        );
        sendJson(
          res,
          200,
          { ok: true, user },
          { 'Set-Cookie': authManager.buildSessionCookieHeader(token) }
        );
      } catch (err) {
        sendJson(res, 401, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/auth/me') {
      sendJson(res, 200, { ok: true, user: sessionUser });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/auth/signup') {
      try {
        const input = await readJsonBody(req);
        const { user, token } = authManager.signup(input);
        sendJson(
          res,
          201,
          { ok: true, user },
          { 'Set-Cookie': authManager.buildSessionCookieHeader(token) }
        );
      } catch (err) {
        const status = err.message.includes('already exists') ? 409 : 400;
        sendJson(res, status, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/auth/signin') {
      try {
        const input = await readJsonBody(req);
        const { user, token } = authManager.signin(input);
        sendJson(
          res,
          200,
          { ok: true, user },
          { 'Set-Cookie': authManager.buildSessionCookieHeader(token) }
        );
      } catch (err) {
        sendJson(res, 401, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/auth/signout') {
      sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': authManager.buildClearCookieHeader() }
      );
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      const activeProvider = config.irctcDevApiKey
        ? 'irctc.dev'
        : config.rapidApiKey
          ? 'rapidapi'
          : null;
      sendJson(res, 200, {
        ok: true,
        mockMode: config.mockMode,
        railwayProvider: activeProvider || 'mock',
        activeWatchers: watcherManager.list().length,
        configured: {
          railway: Boolean(activeProvider),
          rapidApi: Boolean(config.rapidApiKey),
          irctcDev: Boolean(config.irctcDevApiKey),
          groq: Boolean(config.groqApiKey),
          gmail: Boolean(config.gmailUser && config.gmailAppPassword),
        },
      });
      return;
    }

    if (
      (req.method === 'POST' && reqUrl.pathname === '/webhook/train-status') ||
      (req.method === 'GET' && reqUrl.pathname === '/api/train-status')
    ) {
      try {
        const input =
          req.method === 'POST'
            ? await readJsonBody(req)
            : Object.fromEntries(reqUrl.searchParams.entries());
        if (sessionUser?.email) {
          input.emailTo = sessionUser.email;
        }
        const result = await runTrainWorkflow(input, config, deps);
        sendJson(res, 200, result);
      } catch (err) {
        const status = isValidationError(err.message) ? 400 : 500;
        sendJson(res, status, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/availability') {
      try {
        const trainNo = reqUrl.searchParams.get('trainNo') || '';
        const fromStationCode = reqUrl.searchParams.get('from') || '';
        const toStationCode = reqUrl.searchParams.get('to') || '';
        const date = reqUrl.searchParams.get('date') || new Date().toISOString().slice(0, 10);
        const quota = reqUrl.searchParams.get('quota') || 'GN';
        let classType = (reqUrl.searchParams.get('class') || '').toUpperCase();
        const forceMock = reqUrl.searchParams.get('forceMock') === 'true';
        const opts = { fetchFn: deps.fetchFn, forceMock: forceMock ? true : undefined };

        if (!classType) {
          const fare = await getTrainFare({ trainNo, fromStationCode, toStationCode, quota }, config, opts).catch(() => ({ ok: false }));
          const classes = Array.isArray(fare.data?.availableClasses)
            ? fare.data.availableClasses.map((c) => String(c.code || '').toUpperCase()).filter(Boolean)
            : [];
          classType = classes.includes('3A') ? '3A' : classes[0] || '3A';
        }
        let avail = await getSeatAvailability({ trainNo, fromStationCode, toStationCode, date, classType, quota }, config, opts);
        const firstMsg = String(avail.data?.availability?.[0]?.status || avail.error || '');
        if (/invalid journey class/i.test(firstMsg)) {
          const fare = await getTrainFare({ trainNo, fromStationCode, toStationCode, quota }, config, opts).catch(() => ({ ok: false }));
          const valid = fare.data?.availableClasses?.[0]?.code;
          if (valid && valid.toUpperCase() !== classType) {
            classType = valid.toUpperCase();
            avail = await getSeatAvailability({ trainNo, fromStationCode, toStationCode, date, classType, quota }, config, opts);
          }
        }
        sendJson(res, 200, { ok: Boolean(avail.ok), classType, quota, seatAvailability: avail });
      } catch (err) {
        sendJson(res, isValidationError(err.message) ? 400 : 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/stations') {
      try {
        const q = reqUrl.searchParams.get('q') || '';
        const result = await searchStations(q, config, deps);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/rescue') {
      try {
        const input = await readJsonBody(req);
        if (sessionUser?.email) input.emailTo = sessionUser.email;
        sendJson(res, 200, await runWaitlistRescue(input, config, deps));
      } catch (err) {
        sendJson(res, isValidationError(err.message) ? 400 : 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/chart-vacant') {
      try {
        const input = await readJsonBody(req);
        if (sessionUser?.email) input.emailTo = sessionUser.email;
        sendJson(res, 200, await runChartVacantScan(input, config, deps));
      } catch (err) {
        sendJson(res, isValidationError(err.message) ? 400 : 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/station-board') {
      try {
        const input = await readJsonBody(req);
        sendJson(res, 200, await runStationBoardCheck(input, config, deps));
      } catch (err) {
        sendJson(res, isValidationError(err.message) ? 400 : 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/pnr') {
      try {
        const input = await readJsonBody(req);
        sendJson(res, 200, await runPnrAdvisor(input, config, deps));
      } catch (err) {
        sendJson(res, isValidationError(err.message) ? 400 : 500, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/watchers') {
      const all = watcherManager.list();
      const watchers = sessionUser?.email
        ? all.filter((w) => !w.emailTo || w.emailTo === sessionUser.email)
        : all;
      sendJson(res, 200, { ok: true, watchers });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/watchers') {
      try {
        const input = await readJsonBody(req);
        if (sessionUser?.email) input.emailTo = sessionUser.email;
        const watcher = watcherManager.create(input);
        sendJson(res, 201, { ok: true, watcher });
      } catch (err) {
        sendJson(res, isValidationError(err.message) ? 400 : 500, { ok: false, error: err.message });
      }
      return;
    }

    const watcherCheckMatch = /^\/api\/watchers\/([^/]+)\/check$/.exec(reqUrl.pathname);
    if (req.method === 'POST' && watcherCheckMatch) {
      try {
        const input = await readJsonBody(req);
        const result = await watcherManager.checkNow(watcherCheckMatch[1], input.forceMock);
        sendJson(res, 200, result);
      } catch (err) {
        const status = err.message.includes('not found') ? 404 : 500;
        sendJson(res, status, { ok: false, error: err.message });
      }
      return;
    }

    const watcherIdMatch = /^\/api\/watchers\/([^/]+)$/.exec(reqUrl.pathname);
    if (req.method === 'DELETE' && watcherIdMatch) {
      const removed = watcherManager.remove(watcherIdMatch[1]);
      if (!removed) {
        sendJson(res, 404, { ok: false, error: 'Watcher not found' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  server.authManager = authManager;
  server.watcherManager = watcherManager;
  return server;
}

const isMain =
  Boolean(import.meta.url) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const server = createAppServer(config);
  server.watcherManager.startAll();
  server.listen(config.port, '127.0.0.1', () => {
    console.log(`Indian Railways AI Command Center listening on http://127.0.0.1:${config.port}`);
    console.log(`Webhook endpoint: POST http://127.0.0.1:${config.port}/webhook/train-status`);
  });
}
