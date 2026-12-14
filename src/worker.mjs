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

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function isValidationError(message) {
  return /invalid|required|must be|not found|already exists|valid email|password/i.test(
    String(message)
  );
}

async function readJson(request) {
  const text = (await request.text()).trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON payload');
  }
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const config = loadConfig('/tmp/railpulse', env);
    const authManager = new AuthManager({
      ...(env.SESSION_SECRET ? { secret: env.SESSION_SECRET } : {}),
      dataDir: '/tmp/railpulse-data',
    });

    const nodeLikeReq = {
      headers: {
        cookie: request.headers.get('cookie') || '',
      },
    };
    const sessionUser = authManager.getUserFromRequest(nodeLikeReq);

    try {
      if (request.method === 'GET' && url.pathname === '/api/auth/config') {
        const enabled = Boolean(config.supabaseUrl && config.supabaseAnonKey);
        return jsonResponse({
          ok: true,
          supabaseEnabled: enabled,
          supabaseUrl: enabled ? config.supabaseUrl : '',
          supabaseAnonKey: enabled ? config.supabaseAnonKey : '',
        });
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/supabase-session') {
        try {
          const input = await readJson(request);
          const { user, token } = await authManager.verifySupabaseAccessToken(
            input.accessToken,
            config
          );
          return jsonResponse({ ok: true, user }, 200, {
            'Set-Cookie': authManager.buildSessionCookieHeader(token),
          });
        } catch (err) {
          return jsonResponse({ ok: false, error: err.message }, 401);
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/auth/me') {
        return jsonResponse({ ok: true, user: sessionUser });
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/signup') {
        try {
          const input = await readJson(request);
          const { user, token } = authManager.signup(input);
          return jsonResponse({ ok: true, user }, 201, {
            'Set-Cookie': authManager.buildSessionCookieHeader(token),
          });
        } catch (err) {
          const status = err.message.includes('already exists') ? 409 : 400;
          return jsonResponse({ ok: false, error: err.message }, status);
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/signin') {
        try {
          const input = await readJson(request);
          const { user, token } = authManager.signin(input);
          return jsonResponse({ ok: true, user }, 200, {
            'Set-Cookie': authManager.buildSessionCookieHeader(token),
          });
        } catch (err) {
          return jsonResponse({ ok: false, error: err.message }, 401);
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/auth/signout') {
        return jsonResponse({ ok: true }, 200, {
          'Set-Cookie': authManager.buildClearCookieHeader(),
        });
      }

      if (request.method === 'GET' && url.pathname === '/health') {
        const activeProvider = config.irctcDevApiKey
          ? 'irctc.dev'
          : config.rapidApiKey
            ? 'rapidapi'
            : null;
        return jsonResponse({
          ok: true,
          runtime: 'cloudflare-workers',
          mockMode: config.mockMode,
          railwayProvider: activeProvider || 'mock',
          configured: {
            railway: Boolean(activeProvider),
            rapidApi: Boolean(config.rapidApiKey),
            irctcDev: Boolean(config.irctcDevApiKey),
            groq: Boolean(config.groqApiKey),
            gmail: Boolean(config.gmailUser && config.gmailAppPassword),
          },
        });
      }

      if (
        (request.method === 'POST' && url.pathname === '/webhook/train-status') ||
        (request.method === 'GET' && url.pathname === '/api/train-status')
      ) {
        try {
          const input =
            request.method === 'POST'
              ? await readJson(request)
              : Object.fromEntries(url.searchParams.entries());
          if (sessionUser?.email) input.emailTo = sessionUser.email;
          const result = await runTrainWorkflow(input, config);
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err.message },
            isValidationError(err.message) ? 400 : 500
          );
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/availability') {
        try {
          const trainNo = url.searchParams.get('trainNo') || '';
          const fromStationCode = url.searchParams.get('from') || '';
          const toStationCode = url.searchParams.get('to') || '';
          const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
          const quota = url.searchParams.get('quota') || 'GN';
          let classType = (url.searchParams.get('class') || '').toUpperCase();
          const forceMock = url.searchParams.get('forceMock') === 'true';
          const opts = { forceMock: forceMock ? true : undefined };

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
          return jsonResponse({ ok: Boolean(avail.ok), classType, quota, seatAvailability: avail });
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err.message },
            isValidationError(err.message) ? 400 : 500
          );
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/stations') {
        try {
          const q = url.searchParams.get('q') || '';
          return jsonResponse(await searchStations(q, config));
        } catch (err) {
          return jsonResponse({ ok: false, error: err.message }, 500);
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/rescue') {
        try {
          const input = await readJson(request);
          if (sessionUser?.email) input.emailTo = sessionUser.email;
          return jsonResponse(await runWaitlistRescue(input, config));
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err.message },
            isValidationError(err.message) ? 400 : 500
          );
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/chart-vacant') {
        try {
          const input = await readJson(request);
          if (sessionUser?.email) input.emailTo = sessionUser.email;
          return jsonResponse(await runChartVacantScan(input, config));
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err.message },
            isValidationError(err.message) ? 400 : 500
          );
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/station-board') {
        try {
          const input = await readJson(request);
          return jsonResponse(await runStationBoardCheck(input, config));
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err.message },
            isValidationError(err.message) ? 400 : 500
          );
        }
      }

      if (request.method === 'POST' && url.pathname === '/api/pnr') {
        try {
          const input = await readJson(request);
          return jsonResponse(await runPnrAdvisor(input, config));
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err.message },
            isValidationError(err.message) ? 400 : 500
          );
        }
      }

      if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
        return env.ASSETS.fetch(request);
      }

      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', path: url.pathname, error: err.message }));
      return jsonResponse({ ok: false, error: err.message || 'Internal error' }, 500);
    }
  },
};
