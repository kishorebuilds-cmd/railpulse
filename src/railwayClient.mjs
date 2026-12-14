import {
  getMockRailwayData,
  getMockTrainSearch,
  getMockFare,
  getMockChartVacant,
  getMockStationBoard,
  getMockPnr,
  getMockStations,
} from './mockData.mjs';

const DEFAULT_TIMEOUT_MS = 8000;
const AVAIL_TIMEOUT_MS = 5000;

// In-memory TTL caches (bypassed when tests pass custom fetchFn)
const liveCache = new Map();
const scheduleCache = new Map();
const fareCache = new Map();
const availCache = new Map();

const LIVE_TTL_MS = 45 * 1000;
const SCHEDULE_TTL_MS = 30 * 60 * 1000;
const FARE_TTL_MS = 30 * 60 * 1000;
const AVAIL_TTL_MS = 2 * 60 * 1000;

function readCache(map, key, bypass) {
  if (bypass) return null;
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

function writeCache(map, key, value, ttlMs, bypass) {
  if (bypass || !value?.ok) return;
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/**
 * Convert YYYY-MM-DD (HTML date input) to DD-MM-YYYY expected by irctc.dev availability.
 */
export function toDdMmYyyy(dateStr) {
  const s = String(dateStr || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (match) return `${match[3]}-${match[2]}-${match[1]}`;
  return s;
}

async function callJsonEndpoint(url, headers, fetchFn, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { raw: text };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: body?.message || body?.error || `HTTP ${response.status}`,
        data: body,
      };
    }

    return {
      ok: true,
      status: response.status,
      data: body,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err?.name === 'AbortError' ? 'Request timed out' : err.message,
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function resolveRailwayProvider(config, options = {}) {
  if (options.forceMock || config.mockMode === 'true') return 'mock';
  const requested = (config.railwayProvider || 'auto').toLowerCase();
  if (requested === 'irctc_dev' && config.irctcDevApiKey) return 'irctc_dev';
  if (requested === 'rapidapi' && config.rapidApiKey) return 'rapidapi';
  if (requested === 'auto') {
    if (config.irctcDevApiKey) return 'irctc_dev';
    if (config.rapidApiKey) return 'rapidapi';
  }
  if (config.mockMode === 'auto') return 'mock';
  throw new Error('No railway API key configured. Set IRCTC_DEV_API_KEY or RAPIDAPI_KEY in .env.');
}

/**
 * Extract origin and destination station codes from a train schedule payload.
 */
export function extractRouteCodesFromSchedule(scheduleRes) {
  const sched = scheduleRes?.data?.data ?? scheduleRes?.data ?? {};
  const stations = Array.isArray(sched.stations)
    ? sched.stations
    : Array.isArray(sched.route)
      ? sched.route
      : [];

  const from =
    sched.originCode ||
    stations[0]?.code ||
    stations[0]?.stationCode ||
    '';
  const to =
    sched.destinationCode ||
    stations[stations.length - 1]?.code ||
    stations[stations.length - 1]?.stationCode ||
    '';

  return {
    fromStationCode: String(from).trim().toUpperCase(),
    toStationCode: String(to).trim().toUpperCase(),
  };
}

async function fetchFromIrctcDev(params, config, fetchFn, bypassCache = false) {
  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const headers = {
    'x-api-key': config.irctcDevApiKey,
    accept: 'application/json',
  };
  const trainNoRaw = String(params.trainNo).trim();
  const trainNo = encodeURIComponent(trainNoRaw);
  const journeyDate = params.date || new Date().toISOString().slice(0, 10);
  const quotaCode = (params.quota || 'GN').toUpperCase();
  const hintFrom = (params.fromStationCode || '').toUpperCase();
  const hintTo = (params.toStationCode || '').toUpperCase();
  let resolvedClass = (params.classType || '').toUpperCase();

  const cachedLive = readCache(liveCache, `live:${trainNoRaw}`, bypassCache);
  const cachedSched = readCache(scheduleCache, `sched:${trainNoRaw}`, bypassCache);

  const livePromise = cachedLive
    ? Promise.resolve(cachedLive)
    : callJsonEndpoint(`${base}/api/v1/live/${trainNo}`, headers, fetchFn).then((r) => {
        writeCache(liveCache, `live:${trainNoRaw}`, r, LIVE_TTL_MS, bypassCache);
        return r;
      });
  const schedPromise = cachedSched
    ? Promise.resolve(cachedSched)
    : callJsonEndpoint(`${base}/api/v1/trains/${trainNo}`, headers, fetchFn).then((r) => {
        writeCache(scheduleCache, `sched:${trainNoRaw}`, r, SCHEDULE_TTL_MS, bypassCache);
        return r;
      });

  const buildAvailUrl = (from, to, cls) => {
    const url = new URL(`${base}/api/v1/trains/${trainNo}/availability`);
    url.searchParams.set('from', from);
    url.searchParams.set('to', to);
    url.searchParams.set('date', toDdMmYyyy(journeyDate));
    url.searchParams.set('class', cls);
    url.searchParams.set('quota', quotaCode);
    return url.toString();
  };

  const fetchAvailCached = async (from, to, cls) => {
    const key = `avail:${trainNoRaw}:${from}:${to}:${toDdMmYyyy(journeyDate)}:${cls}:${quotaCode}`;
    const hit = readCache(availCache, key, bypassCache);
    if (hit) return hit;
    const res = await callJsonEndpoint(buildAvailUrl(from, to, cls), headers, fetchFn, AVAIL_TIMEOUT_MS);
    if (res.ok && !/invalid journey class/i.test(String(res.data?.availability?.[0]?.status || ''))) {
      writeCache(availCache, key, res, AVAIL_TTL_MS, bypassCache);
    }
    return res;
  };

  const fetchFareCached = async (from, to) => {
    const key = `fare:${trainNoRaw}:${from}:${to}:${quotaCode}`;
    const hit = readCache(fareCache, key, bypassCache);
    if (hit) return hit;
    const fareUrl = new URL(`${base}/api/v1/trains/${trainNo}/fare`);
    fareUrl.searchParams.set('from', from);
    fareUrl.searchParams.set('to', to);
    fareUrl.searchParams.set('quota', quotaCode);
    const res = await callJsonEndpoint(fareUrl.toString(), headers, fetchFn);
    writeCache(fareCache, key, res, FARE_TTL_MS, bypassCache);
    return res;
  };

  // If route is already known (e.g. clicked "Track live" from search results),
  // fire live + schedule + availability ALL in one parallel round-trip!
  const cachedFareHint =
    hintFrom && hintTo ? readCache(fareCache, `fare:${trainNoRaw}:${hintFrom}:${hintTo}:${quotaCode}`, bypassCache) : null;
  let earlyClass = resolvedClass;
  if (!earlyClass && cachedFareHint?.ok) {
    const classes = Array.isArray(cachedFareHint.data?.availableClasses)
      ? cachedFareHint.data.availableClasses.map((c) => String(c.code || '').toUpperCase()).filter(Boolean)
      : [];
    earlyClass = classes.includes('3A') ? '3A' : classes[0] || '';
  }

  const skipAvailability = Boolean(params.skipAvailability);
  let earlyAvailPromise = null;
  if (!skipAvailability && hintFrom && hintTo && earlyClass) {
    earlyAvailPromise = fetchAvailCached(hintFrom, hintTo, earlyClass);
  }

  const [liveStatus, schedule, earlyAvail] = await Promise.all([
    livePromise,
    schedPromise,
    earlyAvailPromise || Promise.resolve(null),
  ]);

  const auto = extractRouteCodesFromSchedule(schedule);
  const fromStationCode = (hintFrom || auto.fromStationCode || '').toUpperCase();
  const toStationCode = (hintTo || auto.toStationCode || '').toUpperCase();
  const autoResolved = !hintFrom && !hintTo && Boolean(fromStationCode && toStationCode);

  let seatAvailability = earlyAvail;
  let fareInfo = cachedFareHint?.ok ? cachedFareHint.data : null;
  if (earlyAvail) {
    resolvedClass = earlyClass;
  }

  if (skipAvailability) {
    resolvedClass = resolvedClass || earlyClass || '3A';
    seatAvailability = {
      ok: true,
      deferred: true,
      skipped: true,
      reason: 'Loading seat availability...',
      data: null,
    };
  } else if (fromStationCode && toStationCode && !seatAvailability) {
    const cachedFare = readCache(fareCache, `fare:${trainNoRaw}:${fromStationCode}:${toStationCode}:${quotaCode}`, bypassCache);
    if (cachedFare?.ok) {
      fareInfo = cachedFare.data;
      const classes = Array.isArray(cachedFare.data?.availableClasses)
        ? cachedFare.data.availableClasses.map((c) => String(c.code || '').toUpperCase()).filter(Boolean)
        : [];
      resolvedClass = resolvedClass || (classes.includes('3A') ? '3A' : classes[0] || '3A');
    } else if (!resolvedClass) {
      // Optimistically try 3A directly (saves an entire sequential /fare round-trip on most trains).
      resolvedClass = '3A';
    }
    seatAvailability = await fetchAvailCached(fromStationCode, toStationCode, resolvedClass);
  }

  // Fallback: if availability says "Invalid Journey Class" (e.g. daytime CC/2S train like 12608),
  // fetch & cache /fare and retry with a valid class.
  if (!skipAvailability && fromStationCode && toStationCode && seatAvailability) {
    const firstMsg = String(seatAvailability.data?.availability?.[0]?.status || seatAvailability.error || '');
    if (/invalid journey class/i.test(firstMsg) && !fareInfo) {
      const fareRes = await fetchFareCached(fromStationCode, toStationCode);
      if (fareRes.ok) {
        fareInfo = fareRes.data;
        const validClass = fareRes.data?.availableClasses?.[0]?.code;
        if (validClass && validClass.toUpperCase() !== resolvedClass) {
          resolvedClass = validClass.toUpperCase();
          seatAvailability = await fetchAvailCached(fromStationCode, toStationCode, resolvedClass);
        }
      }
    }
  } else if (!seatAvailability) {
    resolvedClass = resolvedClass || '3A';
    seatAvailability = {
      ok: true,
      skipped: true,
      reason: `Origin/destination station codes unavailable for train ${params.trainNo} in schedule database.`,
      data: null,
    };
  }

  // If /api/v1/trains/:trainNo returned 404 but /api/v1/live/:trainNo succeeded with stops,
  // expose the live stops as a fallback schedule so the summary still has route details.
  let resolvedSchedule = schedule;
  if (!schedule.ok && liveStatus.ok && Array.isArray(liveStatus.data?.data?.stops)) {
    resolvedSchedule = {
      ok: true,
      status: 200,
      derivedFromLive: true,
      data: {
        success: true,
        data: {
          trainNo: liveStatus.data.data.trainNumber,
          trainName: liveStatus.data.data.trainName,
          totalDistance: liveStatus.data.data.totalDistanceKm,
          stations: liveStatus.data.data.stops.map((s, idx) => ({
            seq: idx + 1,
            name: s.stationName,
            arrival: s.arrives,
            departure: s.departs,
            dayOffset: (s.day ?? 1) - 1,
          })),
        },
      },
    };
  }

  return {
    mode: 'live',
    provider: 'irctc_dev',
    resolvedRoute: {
      fromStationCode: fromStationCode || null,
      toStationCode: toStationCode || null,
      date: journeyDate,
      classType: resolvedClass || '3A',
      quota: quotaCode,
      autoResolved,
    },
    fare: fareInfo,
    liveStatus,
    schedule: resolvedSchedule,
    seatAvailability,
  };
}

async function fetchFromRapidApi(params, config, fetchFn, options) {
  const headers = {
    'X-RapidAPI-Key': config.rapidApiKey,
    'X-RapidAPI-Host': config.rapidApiHost,
  };
  const trainNo = String(params.trainNo).trim();
  const startDay = String(params.startDay ?? '1');

  const buildUrl = (endpointPath, queryParams) => {
    const url = new URL(`https://${config.rapidApiHost}${endpointPath}`);
    for (const [key, value] of Object.entries(queryParams)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  };

  const delayMs = options.requestDelayMs ?? (options.fetchFn ? 0 : 1100);
  const pause = () =>
    delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();

  const liveStatus = await callJsonEndpoint(
    buildUrl('/api/v1/liveTrainStatus', { trainNo, startDay }),
    headers,
    fetchFn
  );

  await pause();
  const schedule = await callJsonEndpoint(
    buildUrl('/api/v1/getTrainSchedule', { trainNo }),
    headers,
    fetchFn
  );

  const auto = extractRouteCodesFromSchedule(schedule);
  const fromStationCode = (params.fromStationCode || auto.fromStationCode || '').toUpperCase();
  const toStationCode = (params.toStationCode || auto.toStationCode || '').toUpperCase();
  const autoResolved = !params.fromStationCode && !params.toStationCode && Boolean(fromStationCode && toStationCode);
  const journeyDate = params.date || new Date().toISOString().slice(0, 10);

  let seatAvailability;
  if (fromStationCode && toStationCode) {
    await pause();
    seatAvailability = await callJsonEndpoint(
      buildUrl('/api/v1/checkSeatAvailability', {
        trainNo,
        fromStationCode,
        toStationCode,
        date: journeyDate,
        classType: (params.classType || '3A').toUpperCase(),
        quota: (params.quota || 'GN').toUpperCase(),
      }),
      headers,
      fetchFn
    );
  } else {
    seatAvailability = {
      ok: true,
      skipped: true,
      reason: 'Origin/destination station codes unavailable for seat check.',
      data: null,
    };
  }

  return {
    mode: 'live',
    provider: 'rapidapi',
    resolvedRoute: {
      fromStationCode: fromStationCode || null,
      toStationCode: toStationCode || null,
      date: journeyDate,
      autoResolved,
    },
    liveStatus,
    schedule,
    seatAvailability,
  };
}

/**
 * Fetch live status, train schedule, and seat availability (automatically resolving
 * origin & destination stations from the train schedule when omitted).
 */
export async function fetchRailwayBundle(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const trainNo = String(params.trainNo || '').trim();
  if (!trainNo) {
    throw new Error('trainNo is required');
  }

  const provider = resolveRailwayProvider(config, options);

  if (provider === 'mock') {
    const journeyDate = params.date || new Date().toISOString().slice(0, 10);
    const mock = getMockRailwayData({ ...params, date: journeyDate });
    const auto = extractRouteCodesFromSchedule({ data: mock.schedule });
    const fromStationCode = (params.fromStationCode || auto.fromStationCode || '').toUpperCase();
    const toStationCode = (params.toStationCode || auto.toStationCode || '').toUpperCase();
    const autoResolved = !params.fromStationCode && !params.toStationCode && Boolean(fromStationCode && toStationCode);

    return {
      mode: 'mock',
      provider: 'mock',
      resolvedRoute: {
        fromStationCode: fromStationCode || null,
        toStationCode: toStationCode || null,
        date: journeyDate,
        autoResolved,
      },
      liveStatus: { ok: true, status: 200, data: mock.liveStatus },
      schedule: { ok: true, status: 200, data: mock.schedule },
      seatAvailability:
        fromStationCode && toStationCode
          ? { ok: true, status: 200, data: mock.seatAvailability }
          : {
              ok: true,
              skipped: true,
              reason: 'Origin/destination station codes unavailable.',
              data: null,
            },
    };
  }

  if (provider === 'irctc_dev') {
    return fetchFromIrctcDev(params, config, fetchFn, Boolean(options.fetchFn));
  }

  return fetchFromRapidApi(params, config, fetchFn, options);
}

/**
 * Search trains running between two stations on a given date (irctc.dev + mock fallback).
 */
export async function searchTrainsBetweenStations(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const provider = resolveRailwayProvider(config, options);
  const from = String(params.fromStationCode || '').trim().toUpperCase();
  const to = String(params.toStationCode || '').trim().toUpperCase();
  const date = toDdMmYyyy(params.date || new Date().toISOString().slice(0, 10));

  if (!from || !to) throw new Error('fromStationCode and toStationCode are required.');

  if (provider === 'mock') {
    return { mode: 'mock', provider: 'mock', ok: true, data: getMockTrainSearch({ fromStationCode: from, toStationCode: to, date }) };
  }
  if (provider !== 'irctc_dev') {
    throw new Error('Train search requires irctc.dev provider or mock mode.');
  }

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const url = new URL(`${base}/api/v1/trains/search`);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  url.searchParams.set('date', date);

  const res = await callJsonEndpoint(
    url.toString(),
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn
  );
  return { mode: 'live', provider: 'irctc_dev', ...res };
}

/**
 * Fetch class-wise fare breakup for a train route (irctc.dev + mock fallback).
 */
export async function getTrainFare(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const provider = resolveRailwayProvider(config, options);
  const trainNo = String(params.trainNo || '').trim();
  const from = String(params.fromStationCode || '').trim().toUpperCase();
  const to = String(params.toStationCode || '').trim().toUpperCase();
  const quota = String(params.quota || 'GN').trim().toUpperCase();

  if (!trainNo || !from || !to) throw new Error('trainNo, fromStationCode, and toStationCode are required.');

  if (provider === 'mock') {
    return { mode: 'mock', provider: 'mock', ok: true, data: getMockFare({ trainNo, fromStationCode: from, toStationCode: to, quota }) };
  }
  if (provider !== 'irctc_dev') {
    throw new Error('Fare lookup requires irctc.dev provider or mock mode.');
  }

  const bypassCache = Boolean(options.fetchFn);
  const cacheKey = `fare:${trainNo}:${from}:${to}:${quota}`;
  const hit = readCache(fareCache, cacheKey, bypassCache);
  if (hit) return { mode: 'live', provider: 'irctc_dev', cached: true, ...hit };

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const url = new URL(`${base}/api/v1/trains/${encodeURIComponent(trainNo)}/fare`);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  url.searchParams.set('quota', quota);

  const res = await callJsonEndpoint(
    url.toString(),
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn,
    AVAIL_TIMEOUT_MS
  );
  writeCache(fareCache, cacheKey, res, FARE_TTL_MS, bypassCache);
  return { mode: 'live', provider: 'irctc_dev', ...res };
}

/**
 * Fetch seat availability for a specific train, segment, date, class, and quota
 * without calling live status or schedule endpoints (saves API credits & rate limit).
 */
export async function getSeatAvailability(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const provider = resolveRailwayProvider(config, options);
  const trainNo = String(params.trainNo || '').trim();
  const from = String(params.fromStationCode || '').trim().toUpperCase();
  const to = String(params.toStationCode || '').trim().toUpperCase();
  const date = String(params.date || new Date().toISOString().slice(0, 10)).trim();
  const classType = String(params.classType || '3A').trim().toUpperCase();
  const quota = String(params.quota || 'GN').trim().toUpperCase();

  if (!trainNo || !from || !to) {
    throw new Error('trainNo, fromStationCode, and toStationCode are required.');
  }

  if (provider === 'mock') {
    const mock = getMockRailwayData({
      trainNo,
      fromStationCode: from,
      toStationCode: to,
      date,
      classType,
      quota,
    });
    return { mode: 'mock', provider: 'mock', ok: true, status: 200, data: mock.seatAvailability };
  }
  if (provider !== 'irctc_dev') {
    throw new Error('Direct seat availability lookup requires irctc.dev provider or mock mode.');
  }

  const bypassCache = Boolean(options.fetchFn);
  const cacheKey = `avail:${trainNo}:${from}:${to}:${toDdMmYyyy(date)}:${classType}:${quota}`;
  const hit = readCache(availCache, cacheKey, bypassCache);
  if (hit) return { mode: 'live', provider: 'irctc_dev', cached: true, ...hit };

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const url = new URL(`${base}/api/v1/trains/${encodeURIComponent(trainNo)}/availability`);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  url.searchParams.set('date', toDdMmYyyy(date));
  url.searchParams.set('class', classType);
  url.searchParams.set('quota', quota);

  const res = await callJsonEndpoint(
    url.toString(),
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn,
    AVAIL_TIMEOUT_MS
  );
  if (res.ok && !/invalid journey class/i.test(String(res.data?.availability?.[0]?.status || ''))) {
    writeCache(availCache, cacheKey, res, AVAIL_TTL_MS, bypassCache);
  }
  return { mode: 'live', provider: 'irctc_dev', ...res };
}

/**
 * Scan post-chart vacant berths for a train from a boarding station.
 */
export async function getChartVacantBerths(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const provider = resolveRailwayProvider(config, options);
  const trainNo = String(params.trainNo || '').trim();
  const boardingStation = String(params.boardingStation || params.fromStationCode || '').trim().toUpperCase();

  if (!trainNo || !boardingStation) {
    throw new Error('trainNo and boardingStation are required.');
  }

  if (provider === 'mock') {
    return { mode: 'mock', provider: 'mock', ok: true, data: getMockChartVacant({ trainNo, boardingStation }) };
  }
  if (provider !== 'irctc_dev') {
    throw new Error('Chart-vacant scan requires irctc.dev provider or mock mode.');
  }

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const url = new URL(`${base}/api/v1/trains/${encodeURIComponent(trainNo)}/chart-vacant`);
  url.searchParams.set('boardingStation', boardingStation);

  const res = await callJsonEndpoint(
    url.toString(),
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn
  );
  return { mode: 'live', provider: 'irctc_dev', ...res };
}

/**
 * Fetch live arrival/departure board (with platforms and delays) for a station.
 */
export async function getStationLiveBoard(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const provider = resolveRailwayProvider(config, options);
  const stationCode = String(params.stationCode || '').trim().toUpperCase();

  if (!stationCode) throw new Error('stationCode is required.');

  if (provider === 'mock') {
    return { mode: 'mock', provider: 'mock', ok: true, data: getMockStationBoard({ stationCode }) };
  }
  if (provider !== 'irctc_dev') {
    throw new Error('Station live board requires irctc.dev provider or mock mode.');
  }

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const res = await callJsonEndpoint(
    `${base}/api/v1/live/station/${encodeURIComponent(stationCode)}`,
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn
  );
  return { mode: 'live', provider: 'irctc_dev', ...res };
}

/**
 * Fetch 10-digit PNR status.
 */
export async function getPnrStatus(params, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const provider = resolveRailwayProvider(config, options);
  const pnr = String(params.pnr || '').trim();

  if (!/^\d{10}$/.test(pnr)) throw new Error('pnr must be a 10-digit number.');

  if (provider === 'mock') {
    return { mode: 'mock', provider: 'mock', ok: true, data: getMockPnr({ pnr }) };
  }
  if (provider !== 'irctc_dev') {
    throw new Error('PNR lookup requires irctc.dev provider or mock mode.');
  }

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const res = await callJsonEndpoint(
    `${base}/api/v1/pnr/${encodeURIComponent(pnr)}`,
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn
  );
  return { mode: 'live', provider: 'irctc_dev', ...res };
}

const stationCache = new Map();
const STATION_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Autocomplete Indian Railways stations by name or code (irctc.dev + mock fallback).
 */
export async function searchStations(query, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const q = String(query || '').trim();
  if (q.length < 2) return { ok: true, mode: 'empty', stations: [] };

  const provider = resolveRailwayProvider(config, options);
  if (provider === 'mock' || provider !== 'irctc_dev') {
    return { ok: true, mode: 'mock', stations: getMockStations(q) };
  }

  const cacheKey = q.toLowerCase();
  const cached = stationCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && !options.fetchFn) {
    return { ok: true, mode: 'live', stations: cached.stations };
  }

  const base = (config.irctcDevBaseUrl || 'https://api.irctc.dev').replace(/\/$/, '');
  const url = new URL(`${base}/api/v1/trains/stations`);
  url.searchParams.set('q', q);

  const res = await callJsonEndpoint(
    url.toString(),
    { 'x-api-key': config.irctcDevApiKey, accept: 'application/json' },
    fetchFn,
    AVAIL_TIMEOUT_MS
  );
  if (!res.ok) {
    return { ok: true, mode: 'fallback', stations: getMockStations(q) };
  }

  const list = Array.isArray(res.data?.data) ? res.data.data : [];
  const stations = list.slice(0, 12).map((s) => ({
    code: String(s.code || '').toUpperCase(),
    name: String(s.name || ''),
    state: String(s.state || ''),
  }));
  if (!options.fetchFn) {
    stationCache.set(cacheKey, { stations, expiresAt: Date.now() + STATION_CACHE_TTL_MS });
  }
  return {
    ok: true,
    mode: 'live',
    stations,
  };
}

const CITY_DEFAULT_CODES = {
  bengaluru: 'SBC',
  bangalore: 'SBC',
  chennai: 'MAS',
  madras: 'MAS',
  mumbai: 'MMCT',
  bombay: 'MMCT',
  delhi: 'NDLS',
  'new delhi': 'NDLS',
  hyderabad: 'SC',
  secunderabad: 'SC',
  kolkata: 'HWH',
  calcutta: 'HWH',
  kochi: 'ERS',
  cochin: 'ERS',
  trivandrum: 'TVC',
  thiruvananthapuram: 'TVC',
};

/**
 * Resolve either a station code ("SBC"), display label ("Ksr Bengaluru (SBC)"),
 * or city name ("bengaluru") into a valid uppercase station code.
 */
export async function resolveStationCode(rawInput, config, options = {}) {
  const cleaned = String(rawInput || '').trim();
  if (!cleaned) return '';

  // Match explicit code in parentheses like "Ksr Bengaluru (SBC)"
  const parenMatch = /\(([A-Za-z]{2,5})\)\s*$/.exec(cleaned);
  if (parenMatch) return parenMatch[1].toUpperCase();

  // Match known direct city alias first (e.g. "bengaluru" -> "SBC", not "BNC")
  const alias = CITY_DEFAULT_CODES[cleaned.toLowerCase()];
  if (alias) return alias;

  // Match raw uppercase/short station code (e.g. "SBC", "MAS", "MMCT")
  if (/^[A-Za-z]{2,5}$/.test(cleaned)) return cleaned.toUpperCase();

  // Otherwise query autocomplete API
  const res = await searchStations(cleaned, config, options);
  const first = res.stations?.[0];
  return first?.code ? first.code.toUpperCase() : cleaned.toUpperCase();
}
