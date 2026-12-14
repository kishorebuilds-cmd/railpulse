import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseEnvFile, loadConfig } from '../src/config.mjs';
import { AuthManager } from '../src/auth.mjs';
import { fetchRailwayBundle, toDdMmYyyy, searchStations, resolveStationCode } from '../src/railwayClient.mjs';
import { runWaitlistRescue } from '../src/features.mjs';
import { generateRailwaySummary } from '../src/groqClient.mjs';
import { buildMimeMessage, formatTrainEmail, deliverEmail, renderSummaryToHtml } from '../src/gmailClient.mjs';
import { auditMarkup } from '../scripts/unslop-audit.mjs';
import { runTrainWorkflow, normalizeWorkflowInput } from '../src/workflow.mjs';
import { createAppServer } from '../src/server.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'railway-wf-'));
}

test('parseEnvFile parses quotes, comments, and ignores blanks', () => {
  const parsed = parseEnvFile(`
    # comment
    RAPIDAPI_KEY="abc123"
    GROQ_MODEL='llama-3.1-8b-instant'
    PORT=4000
  `);
  assert.equal(parsed.RAPIDAPI_KEY, 'abc123');
  assert.equal(parsed.GROQ_MODEL, 'llama-3.1-8b-instant');
  assert.equal(parsed.PORT, '4000');
});

test('loadConfig prefers process.env over .env file', () => {
  const tmp = makeTempDir();
  fs.writeFileSync(path.join(tmp, '.env'), 'RAPIDAPI_KEY=from_file\nPORT=3100\n', 'utf8');
  const cfg = loadConfig(tmp, { RAPIDAPI_KEY: 'from_env' });
  assert.equal(cfg.rapidApiKey, 'from_env');
  assert.equal(cfg.port, 3100);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fetchRailwayBundle mock mode auto-resolves origin and destination from train number', async () => {
  const cfg = { rapidApiHost: 'irctc1.p.rapidapi.com', mockMode: 'auto', rapidApiKey: '' };
  const bundle = await fetchRailwayBundle({ trainNo: '17230' }, cfg);
  assert.equal(bundle.mode, 'mock');
  assert.equal(bundle.liveStatus.ok, true);
  assert.equal(bundle.liveStatus.data.data.train_name, 'SABARI EXPRESS');
  assert.equal(bundle.schedule.ok, true);
  assert.equal(bundle.resolvedRoute.fromStationCode, 'SC');
  assert.equal(bundle.resolvedRoute.toStationCode, 'TVC');
  assert.equal(bundle.resolvedRoute.autoResolved, true);
  assert.equal(bundle.seatAvailability.ok, true);
});

test('fetchRailwayBundle live mode calls all 3 RapidAPI endpoints with expected headers and handles partial errors', async () => {
  const calls = [];
  const stubFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.includes('checkSeatAvailability')) {
      return new Response(JSON.stringify({ message: 'Quota limit reached' }), { status: 429 });
    }
    return new Response(JSON.stringify({ status: true, data: { train_name: 'SABARI EXPRESS' } }), { status: 200 });
  };

  const cfg = {
    railwayProvider: 'rapidapi',
    rapidApiHost: 'irctc1.p.rapidapi.com',
    rapidApiKey: 'test-key',
    mockMode: 'false',
  };

  const bundle = await fetchRailwayBundle(
    {
      trainNo: '17230',
      startDay: '1',
      fromStationCode: 'tvc',
      toStationCode: 'sc',
      date: '2026-12-20',
      classType: '3a',
      quota: 'gn',
    },
    cfg,
    { fetchFn: stubFetch }
  );

  assert.equal(bundle.mode, 'live');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].headers['X-RapidAPI-Key'], 'test-key');
  assert.equal(calls[0].headers['X-RapidAPI-Host'], 'irctc1.p.rapidapi.com');
  assert.match(calls[0].url, /\/api\/v1\/liveTrainStatus\?trainNo=17230&startDay=1/);
  assert.match(calls[1].url, /\/api\/v1\/getTrainSchedule\?trainNo=17230/);
  assert.match(calls[2].url, /fromStationCode=TVC&toStationCode=SC&date=2026-12-20&classType=3A&quota=GN/);
  assert.equal(bundle.liveStatus.ok, true);
  assert.equal(bundle.schedule.ok, true);
  assert.equal(bundle.seatAvailability.ok, false);
  assert.equal(bundle.seatAvailability.status, 429);
});

test('generateRailwaySummary sends serialized JSON (never [object Object]) to Groq API', async () => {
  let capturedBody;
  let capturedHeaders;
  const stubFetch = async (_url, init) => {
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        model: 'llama-3.1-8b-instant',
        choices: [{ message: { content: 'Train 17230 is running 18 mins late near Vijayawada Jn.' } }],
      }),
      { status: 200 }
    );
  };

  const cfg = { groqApiKey: 'gsk_test', groqModel: 'llama-3.1-8b-instant', mockMode: 'false' };
  const bundle = await fetchRailwayBundle({ trainNo: '17230' }, { ...cfg, rapidApiHost: 'irctc1.p.rapidapi.com', mockMode: 'true' });

  const result = await generateRailwaySummary(bundle, { trainNo: '17230' }, cfg, { fetchFn: stubFetch });
  assert.equal(result.mode, 'live');
  assert.equal(capturedHeaders.Authorization, 'Bearer gsk_test');
  assert.equal(capturedBody.model, 'llama-3.1-8b-instant');
  const userMsg = capturedBody.messages[1].content;
  assert.doesNotMatch(userMsg, /\[object Object\]/);
  assert.match(userMsg, /SABARI EXPRESS/);
  assert.match(result.summary, /Vijayawada Jn/);
});

test('formatTrainEmail includes AI summary and deliverEmail writes preview when Gmail is unconfigured', async () => {
  const tmp = makeTempDir();
  const cfg = {
    rapidApiHost: 'irctc1.p.rapidapi.com',
    groqModel: 'llama-3.1-8b-instant',
    mockMode: 'auto',
    outboxDir: tmp,
  };
  const bundle = await fetchRailwayBundle({ trainNo: '17230' }, cfg);
  const formatted = formatTrainEmail({
    railwayBundle: bundle,
    summary: 'AI summary content here',
    params: { trainNo: '17230' },
  });
  assert.match(formatted.subject, /SABARI EXPRESS/);
  assert.match(formatted.body, /AI summary content here/);
  assert.match(formatted.htmlBody, /Live status/);
  assert.match(formatted.htmlBody, /Seat availability/);
  assert.match(formatted.htmlBody, /AVAILABLE-0042/);

  const bulletHtml = renderSummaryToHtml('LIVE STATUS\n- Train: 12951\n- Delay: 5 min');
  assert.match(bulletHtml, /Live status/);
  assert.match(bulletHtml, /<li[^>]*>Train: 12951<\/li>/);

  const delivered = await deliverEmail({ to: 'user@example.com', ...formatted }, cfg);
  assert.equal(delivered.mode, 'preview');
  assert.equal(delivered.delivered, false);
  assert.equal(fs.existsSync(delivered.previewFile), true);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('buildMimeMessage normalizes CRLF and dot-stuffs leading periods', () => {
  const mime = buildMimeMessage({
    from: 'a@gmail.com',
    to: 'b@gmail.com',
    subject: 'Test\nSubject',
    textBody: 'Line 1\n.Leading dot',
  });
  assert.match(mime, /Subject: Test Subject\r\n/);
  assert.match(mime, /Line 1\r\n\.\.Leading dot/);
});

test('normalizeWorkflowInput rejects invalid train numbers', () => {
  assert.throws(() => normalizeWorkflowInput({ trainNo: 'abc' }), /Invalid train number/);
  assert.throws(() => normalizeWorkflowInput({ trainNo: '00000' }), /Invalid train number/);
});

test('runTrainWorkflow aborts before Groq and Gmail when railway lookup fails completely', async () => {
  let groqCalled = false;
  let smtpCalled = false;
  const stubFetch = async (url) => {
    if (url.includes('api.groq.com')) {
      groqCalled = true;
      return new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'Train not found' }), { status: 404 });
  };

  const cfg = {
    railwayProvider: 'irctc_dev',
    irctcDevApiKey: 're_test',
    irctcDevBaseUrl: 'https://api.irctc.dev',
    groqApiKey: 'gsk_test',
    groqModel: 'openai/gpt-oss-20b',
    gmailUser: 'a@gmail.com',
    gmailAppPassword: 'pass',
    emailTo: 'b@gmail.com',
    mockMode: 'false',
    outboxDir: os.tmpdir(),
  };

  await assert.rejects(
    () =>
      runTrainWorkflow(
        { trainNo: '99999' },
        cfg,
        {
          fetchFn: stubFetch,
          smtpSender: async () => {
            smtpCalled = true;
            return { accepted: true };
          },
        }
      ),
    /Invalid or unavailable train/
  );
  assert.equal(groqCalled, false);
  assert.equal(smtpCalled, false);
});

test('HTTP server /health and /webhook/train-status work end-to-end', async () => {
  const tmp = makeTempDir();
  const cfg = {
    rapidApiHost: 'irctc1.p.rapidapi.com',
    rapidApiKey: '',
    groqApiKey: '',
    groqModel: 'llama-3.1-8b-instant',
    gmailUser: '',
    gmailAppPassword: '',
    emailTo: 'tester@example.com',
    mockMode: 'auto',
    port: 0,
    outboxDir: tmp,
  };

  const server = createAppServer(cfg);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.configured.rapidApi, false);

    const hookRes = await fetch(`${baseUrl}/webhook/train-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trainNo: '17230',
        fromStationCode: 'TVC',
        toStationCode: 'SC',
        date: '2026-12-20',
      }),
    });
    assert.equal(hookRes.status, 200);
    const body = await hookRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.steps.railway.mode, 'mock');
    assert.equal(body.steps.groq.mode, 'mock');
    assert.equal(body.steps.email.mode, 'preview');
    assert.match(body.steps.groq.summary, /SABARI EXPRESS/);

    const badRes = await fetch(`${baseUrl}/webhook/train-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trainNo: '' }),
    });
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runTrainWorkflow uses live SMTP callback when Gmail credentials are set', async () => {
  let smtpPayload;
  const stubFetch = async (url) => {
    if (url.includes('api.groq.com')) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'All systems nominal.' } }] }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ status: true, data: { train_name: 'SABARI EXPRESS' } }), { status: 200 });
  };

  const cfg = {
    railwayProvider: 'rapidapi',
    rapidApiHost: 'irctc1.p.rapidapi.com',
    rapidApiKey: 'r-key',
    groqApiKey: 'g-key',
    groqModel: 'openai/gpt-oss-20b',
    gmailUser: 'sender@gmail.com',
    gmailAppPassword: 'app-password',
    emailTo: 'receiver@gmail.com',
    mockMode: 'false',
    outboxDir: os.tmpdir(),
  };

  const result = await runTrainWorkflow(
    { trainNo: '17230' },
    cfg,
    {
      fetchFn: stubFetch,
      smtpSender: async (payload) => {
        smtpPayload = payload;
        return { accepted: true, response: '250 2.0.0 OK' };
      },
    }
  );

  assert.equal(result.steps.email.mode, 'live');
  assert.equal(result.steps.email.delivered, true);
  assert.equal(smtpPayload.to, 'receiver@gmail.com');
  assert.match(smtpPayload.textBody, /All systems nominal\./);
});

test('fetchRailwayBundle irctc_dev provider calls api.irctc.dev endpoints with DD-MM-YYYY date', async () => {
  const calls = [];
  const stubFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (url.includes('/availability')) {
      return new Response(
        JSON.stringify({
          success: true,
          class: '3A',
          quota: 'GN',
          availability: [{ date: '2026-12-20', status: 'AVAILABLE-0012' }],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/live/')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: { trainNumber: '12951', trainName: 'NDLS TEJAS RAJ', currentLocation: 'Kota Jn' },
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        success: true,
        data: { trainNo: '12951', trainName: 'NDLS TEJAS RAJ', stations: [{ code: 'MMCT', name: 'MUMBAI CENTRAL' }] },
      }),
      { status: 200 }
    );
  };

  assert.equal(toDdMmYyyy('2026-12-20'), '20-12-2026');

  const cfg = {
    railwayProvider: 'irctc_dev',
    irctcDevApiKey: 're_live_test',
    irctcDevBaseUrl: 'https://api.irctc.dev',
    mockMode: 'false',
  };

  const bundle = await fetchRailwayBundle(
    {
      trainNo: '12951',
      fromStationCode: 'mmct',
      toStationCode: 'ndls',
      date: '2026-12-20',
      classType: '3a',
      quota: 'gn',
    },
    cfg,
    { fetchFn: stubFetch }
  );

  assert.equal(bundle.provider, 'irctc_dev');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].headers['x-api-key'], 're_live_test');
  assert.match(calls[0].url, /\/api\/v1\/live\/12951$/);
  assert.match(calls[1].url, /\/api\/v1\/trains\/12951$/);
  assert.match(calls[2].url, /\/api\/v1\/trains\/12951\/availability\?from=MMCT&to=NDLS&date=20-12-2026&class=3A&quota=GN/);
});

test('extended API endpoints (rescue, chart-vacant, station-board, pnr, watchers) work end-to-end', async () => {
  const tmp = makeTempDir();
  const cfg = {
    railwayProvider: 'auto',
    irctcDevApiKey: '',
    rapidApiKey: '',
    groqApiKey: '',
    groqModel: 'openai/gpt-oss-20b',
    gmailUser: '',
    gmailAppPassword: '',
    emailTo: 'tester@example.com',
    mockMode: 'auto',
    port: 0,
    outboxDir: tmp,
  };

  const server = createAppServer(cfg, {
    watcherStorePath: path.join(tmp, 'watchers.json'),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const rescueRes = await fetch(`${baseUrl}/api/rescue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromStationCode: 'MMCT',
        toStationCode: 'NDLS',
        date: '2026-12-20',
        classType: '3A',
        quota: 'GN',
        sendEmail: true,
      }),
    });
    assert.equal(rescueRes.status, 200);
    const rescue = await rescueRes.json();
    assert.equal(rescue.ok, true);
    assert.equal(rescue.candidates.length, 3);
    assert.equal(rescue.email.mode, 'preview');

    const chartRes = await fetch(`${baseUrl}/api/chart-vacant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trainNo: '12951', boardingStation: 'MMCT' }),
    });
    assert.equal(chartRes.status, 200);
    const chart = await chartRes.json();
    assert.equal(chart.chart.totalVacantBerths, 3);

    const boardRes = await fetch(`${baseUrl}/api/station-board`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stationCode: 'NDLS' }),
    });
    assert.equal(boardRes.status, 200);
    const board = await boardRes.json();
    assert.equal(board.board.stationCode, 'NDLS');

    const badPnrRes = await fetch(`${baseUrl}/api/pnr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pnr: '123' }),
    });
    assert.equal(badPnrRes.status, 400);

    const pnrRes = await fetch(`${baseUrl}/api/pnr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pnr: '2415678901' }),
    });
    assert.equal(pnrRes.status, 200);
    const pnr = await pnrRes.json();
    assert.match(pnr.advice.summary, /RAC 4/);

    const createW = await fetch(`${baseUrl}/api/watchers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trainNo: '12951',
        fromStationCode: 'MMCT',
        toStationCode: 'NDLS',
        date: '2026-12-20',
        maxDelayMin: 3,
        notifyOnSeatOpen: true,
        notifyOnChartVacant: true,
        boardingStation: 'MMCT',
      }),
    });
    assert.equal(createW.status, 201);
    const created = await createW.json();
    const wid = created.watcher.id;

    const checkW = await fetch(`${baseUrl}/api/watchers/${wid}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(checkW.status, 200);
    const checked = await checkW.json();
    assert.equal(checked.triggered, true);
    assert.equal(checked.reasons.length, 3);
    assert.equal(checked.email.mode, 'preview');

    const delW = await fetch(`${baseUrl}/api/watchers/${wid}`, { method: 'DELETE' });
    assert.equal(delW.status, 200);
  } finally {
    server.watcherManager.stopAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AuthManager signup, signin, token verification, and error handling work', () => {
  const tmp = makeTempDir();
  const auth = new AuthManager({ dataDir: tmp });
  const { user, token } = auth.signup({
    name: 'Kishore',
    email: 'Kishore@Example.com',
    password: 'secret123',
  });
  assert.equal(user.email, 'kishore@example.com');
  assert.equal(auth.verifyToken(token).email, 'kishore@example.com');

  assert.throws(
    () => auth.signup({ email: 'kishore@example.com', password: 'secret123' }),
    /already exists/
  );
  assert.throws(
    () => auth.signin({ email: 'kishore@example.com', password: 'wrongpass' }),
    /Invalid email or password/
  );

  const signedIn = auth.signin({ email: 'kishore@example.com', password: 'secret123' });
  assert.equal(signedIn.user.id, user.id);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('signed-in user session email and auto-resolved train route flow through API endpoints', async () => {
  const tmp = makeTempDir();
  const cfg = {
    railwayProvider: 'auto',
    irctcDevApiKey: '',
    rapidApiKey: '',
    groqApiKey: '',
    groqModel: 'openai/gpt-oss-20b',
    gmailUser: '',
    gmailAppPassword: '',
    emailTo: '',
    mockMode: 'auto',
    port: 0,
    outboxDir: tmp,
  };

  const server = createAppServer(cfg, {
    authDataDir: tmp,
    watcherStorePath: path.join(tmp, 'watchers.json'),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Kishore',
        email: 'alertuser@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(signupRes.status, 201);
    const cookie = signupRes.headers.get('set-cookie').split(';')[0];

    const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
    const me = await meRes.json();
    assert.equal(me.user.email, 'alertuser@gmail.com');

    // Call webhook with ONLY trainNo (no from/to/day/email)
    const hookRes = await fetch(`${baseUrl}/webhook/train-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ trainNo: '12951' }),
    });
    assert.equal(hookRes.status, 200);
    const hook = await hookRes.json();
    assert.equal(hook.steps.railway.resolvedRoute.fromStationCode, 'MMCT');
    assert.equal(hook.steps.railway.resolvedRoute.toStationCode, 'NDLS');
    assert.equal(hook.steps.email.to, 'alertuser@gmail.com');

    // Call chart-vacant with ONLY trainNo
    const chartRes = await fetch(`${baseUrl}/api/chart-vacant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ trainNo: '12951', sendEmail: true }),
    });
    assert.equal(chartRes.status, 200);
    const chart = await chartRes.json();
    assert.equal(chart.chart.boardingStation, 'MMCT');
    assert.equal(chart.email.to, 'alertuser@gmail.com');

    // Create watcher with ONLY trainNo
    const wRes = await fetch(`${baseUrl}/api/watchers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ trainNo: '12951', notifyOnChartVacant: true }),
    });
    assert.equal(wRes.status, 201);
    const w = await wRes.json();
    assert.equal(w.watcher.emailTo, 'alertuser@gmail.com');
  } finally {
    server.watcherManager.stopAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Supabase Google OAuth token exchange verifies user and sets session cookie', async () => {
  const tmp = makeTempDir();
  const stubFetch = async (url, init) => {
    if (url.endsWith('/auth/v1/user')) {
      if (init.headers.Authorization === 'Bearer valid-google-jwt') {
        return new Response(
          JSON.stringify({
            id: 'sb-user-123',
            email: 'GoogleUser@gmail.com',
            user_metadata: { full_name: 'Kishore Google' },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ message: 'Invalid JWT' }), { status: 401 });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const cfg = {
    supabaseUrl: 'https://demo-proj.supabase.co',
    supabaseAnonKey: 'sb_anon_demo',
    groqModel: 'openai/gpt-oss-20b',
    mockMode: 'auto',
    port: 0,
    outboxDir: tmp,
  };

  const server = createAppServer(cfg, {
    authDataDir: tmp,
    watcherStorePath: path.join(tmp, 'watchers.json'),
    fetchFn: stubFetch,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cfgRes = await fetch(`${baseUrl}/api/auth/config`);
    const cfgBody = await cfgRes.json();
    assert.equal(cfgBody.supabaseEnabled, true);
    assert.equal(cfgBody.supabaseUrl, 'https://demo-proj.supabase.co');

    const badRes = await fetch(`${baseUrl}/api/auth/supabase-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: 'bad-jwt' }),
    });
    assert.equal(badRes.status, 401);

    const okRes = await fetch(`${baseUrl}/api/auth/supabase-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: 'valid-google-jwt' }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.user.email, 'googleuser@gmail.com');
    assert.equal(okBody.user.name, 'Kishore Google');
    const cookie = okRes.headers.get('set-cookie').split(';')[0];

    const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
    const me = await meRes.json();
    assert.equal(me.user.email, 'googleuser@gmail.com');

    const hookRes = await fetch(`${baseUrl}/webhook/train-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ trainNo: '12951' }),
    });
    const hook = await hookRes.json();
    assert.equal(hook.steps.email.to, 'googleuser@gmail.com');

    const imgRes = await fetch(`${baseUrl}/images/hero-train.jpg`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/jpeg');

    const badImg = await fetch(`${baseUrl}/images/missing.jpg`);
    assert.equal(badImg.status, 404);
  } finally {
    server.watcherManager.stopAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unslop audit detects slop tells and public/index.html passes cleanly', () => {
  const sloppy = '<div style="background:linear-gradient(135deg,#38bdf8,#818cf8);font-weight:900;text-transform:uppercase;">🚆 Magic Link</div>';
  const badReport = auditMarkup(sloppy, 'sloppy.html');
  assert.ok(badReport.count >= 4);
  assert.ok(badReport.score < 100);

  const appHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const cleanReport = auditMarkup(appHtml, 'public/index.html');
  assert.equal(cleanReport.count, 0);
  assert.equal(cleanReport.score, 100);
});

test('searchStations and resolveStationCode handle mock, aliases, paren labels, and live irctc.dev', async () => {
  const mockCfg = { railwayProvider: 'auto', mockMode: 'auto' };
  const mockRes = await searchStations('beng', mockCfg);
  assert.equal(mockRes.ok, true);
  assert.equal(mockRes.mode, 'mock');
  assert.ok(mockRes.stations.some((s) => s.code === 'SBC'));

  const shortRes = await searchStations('b', mockCfg);
  assert.equal(shortRes.stations.length, 0);

  assert.equal(await resolveStationCode('KSR Bengaluru (SBC)', mockCfg), 'SBC');
  assert.equal(await resolveStationCode('bengaluru', mockCfg), 'SBC');
  assert.equal(await resolveStationCode('chennai', mockCfg), 'MAS');
  assert.equal(await resolveStationCode('mas', mockCfg), 'MAS');

  const seenUrls = [];
  const stubFetch = async (url) => {
    seenUrls.push(url);
    return new Response(
      JSON.stringify({
        success: true,
        data: [
          { code: 'SBC', name: 'Ksr Bengaluru', state: 'Karnataka' },
          { code: 'BNC', name: 'Bengaluru Cant', state: 'Karnataka' },
        ],
      }),
      { status: 200 }
    );
  };
  const liveCfg = {
    railwayProvider: 'irctc_dev',
    irctcDevApiKey: 're_live_test',
    irctcDevBaseUrl: 'https://api.irctc.dev',
    mockMode: 'false',
  };
  const liveRes = await searchStations('beng', liveCfg, { fetchFn: stubFetch });
  assert.equal(liveRes.mode, 'live');
  assert.equal(liveRes.stations[0].code, 'SBC');
  assert.match(seenUrls[0], /\/api\/v1\/trains\/stations\?q=beng/);

  const resolvedFreeText = await resolveStationCode('bengaluru city junction', liveCfg, { fetchFn: stubFetch });
  assert.equal(resolvedFreeText, 'SBC');
});

test('GET /api/stations returns station suggestions and runWaitlistRescue skips Groq on empty search', async () => {
  const tmp = makeTempDir();
  const mockServerCfg = {
    railwayProvider: 'auto',
    mockMode: 'auto',
    port: 0,
    outboxDir: tmp,
  };
  const server = createAppServer(mockServerCfg, {
    authDataDir: tmp,
    watcherStorePath: path.join(tmp, 'watchers.json'),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/stations?q=beng`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.stations.some((s) => s.code === 'SBC'));
  } finally {
    server.watcherManager.stopAll();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  let groqCalled = false;
  const stubFetch = async (url) => {
    if (url.includes('api.groq.com')) {
      groqCalled = true;
      return new Response('{}', { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
  };
  const liveCfg = {
    railwayProvider: 'irctc_dev',
    irctcDevApiKey: 're_live_test',
    irctcDevBaseUrl: 'https://api.irctc.dev',
    groqApiKey: 'gsk_test',
    groqModel: 'openai/gpt-oss-20b',
    mockMode: 'false',
    outboxDir: os.tmpdir(),
  };
  const emptyResult = await runWaitlistRescue(
    { fromStationCode: 'bengaluru', toStationCode: 'chennai', date: '2026-12-15', sendEmail: false },
    liveCfg,
    { fetchFn: stubFetch }
  );
  assert.equal(emptyResult.ok, true);
  assert.equal(emptyResult.totalFound, 0);
  assert.deepEqual(emptyResult.candidates, []);
  assert.equal(emptyResult.recommendation.mode, 'none');
  assert.match(emptyResult.recommendation.summary, /NO TRAINS FOUND/);
  assert.equal(groqCalled, false);
});
