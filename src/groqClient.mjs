const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Extract normalized train metadata from either irctc.dev or RapidAPI payloads.
 */
export function extractTrainMetadata(railwayBundle, params) {
  const live = railwayBundle.liveStatus?.data?.data ?? railwayBundle.liveStatus?.data ?? {};
  const sched = railwayBundle.schedule?.data?.data ?? railwayBundle.schedule?.data ?? {};
  const seatsRaw = railwayBundle.seatAvailability?.data;

  const trainName =
    live.train_name || live.trainName || sched.trainName || `Train ${params.trainNo}`;
  const currentStation =
    live.current_station_name ||
    live.currentLocation ||
    'Unavailable (train may not be running)';
  const delay =
    live.delay_in_minutes ?? live.currentDelayMin ?? live.currentDelayStr ?? null;

  const routeList = Array.isArray(sched.route)
    ? sched.route
    : Array.isArray(sched.stations)
      ? sched.stations
      : Array.isArray(live.stops)
        ? live.stops
        : [];

  const availabilityList = Array.isArray(seatsRaw?.availability)
    ? seatsRaw.availability
    : Array.isArray(seatsRaw?.data)
      ? seatsRaw.data
      : [];

  return { live, sched, seatsRaw, trainName, currentStation, delay, routeList, availabilityList };
}

/**
 * Compact large station/stop lists before sending to Groq so prompts stay
 * well under free-tier token-per-minute limits.
 */
function compactRailwayForPrompt(railwayBundle, params) {
  const { live, sched, seatsRaw, routeList, availabilityList } = extractTrainMetadata(
    railwayBundle,
    params
  );

  const summarizeStops = (list) => {
    if (list.length <= 10) return list;
    return [
      ...list.slice(0, 4),
      { note: `... ${list.length - 8} intermediate stops omitted ...` },
      ...list.slice(-4),
    ];
  };

  const locName = live.currentLocation || live.current_station_name || '';
  const locState = live.locationStatus || live.status_as_of || '';
  const combinedStatus =
    locState && locName && /from|at|near/i.test(locState) && !locState.toLowerCase().includes(locName.toLowerCase())
      ? `${locState.charAt(0).toUpperCase() + locState.slice(1)} ${locName}`
      : locState || locName || 'Unavailable';

  return {
    query: {
      ...params,
      classType: railwayBundle.resolvedRoute?.classType || params.classType || '3A',
    },
    provider: railwayBundle.provider || railwayBundle.mode,
    resolvedRoute: railwayBundle.resolvedRoute ?? null,
    liveStatus: railwayBundle.liveStatus?.ok
      ? {
          trainNumber: live.trainNumber || live.train_number || params.trainNo,
          trainName: live.trainName || live.train_name,
          currentLocation: locName,
          locationStatus: combinedStatus,
          delay: live.currentDelayStr ?? live.currentDelayMin ?? live.delay_in_minutes,
          lastUpdated: live.lastUpdated,
        }
      : { error: railwayBundle.liveStatus?.error || 'Unavailable' },
    schedule: railwayBundle.schedule?.ok
      ? {
          trainName: sched.trainName,
          runningDays: sched.runningDays || sched.runDays,
          totalStops: routeList.length,
          keyStops: summarizeStops(
            routeList.map((s) => ({
              code: s.code || s.stationCode,
              name: s.name || s.stationName,
              arrival: s.arrival ?? s.arrives,
              departure: s.departure ?? s.departs,
              day: s.day ?? (s.dayOffset !== undefined ? s.dayOffset + 1 : undefined),
            }))
          ),
        }
      : { error: railwayBundle.schedule?.error || 'Unavailable' },
    seatAvailability: railwayBundle.seatAvailability?.skipped
      ? { skipped: railwayBundle.seatAvailability.reason }
      : railwayBundle.seatAvailability?.ok
        ? {
            class: seatsRaw?.class || params.classType,
            quota: seatsRaw?.quota || params.quota,
            upcomingDates: availabilityList.slice(0, 5),
          }
        : { error: railwayBundle.seatAvailability?.error || 'Unavailable' },
  };
}

/**
 * Build a crisp, scannable bullet summary (no paragraphs) for mock/fallback mode.
 */
export function buildFallbackSummary(railwayBundle, params) {
  const { trainName, currentStation, delay, routeList, availabilityList, live, sched } =
    extractTrainMetadata(railwayBundle, params);

  const delayText =
    delay !== null && delay !== undefined
      ? typeof delay === 'number'
        ? `${delay} min`
        : String(delay)
      : live.locationStatus || 'On time / N/A';

  const lines = [
    'LIVE STATUS',
    `- Train: ${params.trainNo} - ${trainName}`,
    `- Location: ${currentStation}`,
    `- Status / Delay: ${delayText}`,
    '',
    'SCHEDULE',
  ];

  if (routeList.length > 0) {
    const first = routeList[0];
    const last = routeList[routeList.length - 1];
    const days = Array.isArray(sched.runningDays || sched.runDays)
      ? (sched.runningDays || sched.runDays).join(', ')
      : 'Daily / Check schedule';
    lines.push(
      `- Route: ${first.name || first.stationName || first.stationCode} (${first.departure || first.departs || 'N/A'}) -> ${last.name || last.stationName || last.stationCode} (${last.arrival || last.arrives || 'N/A'})`,
      `- Running Days: ${days}`,
      `- Total Stops: ${routeList.length}`
    );
  } else if (railwayBundle.schedule?.ok === false) {
    lines.push(`- Error: ${railwayBundle.schedule.error}`);
  } else {
    lines.push('- Schedule details unavailable');
  }

  lines.push('', `SEAT AVAILABILITY (${params.classType || '3A'} / ${params.quota || 'GN'})`);
  if (railwayBundle.seatAvailability?.skipped) {
    lines.push(`- Skipped: ${railwayBundle.seatAvailability.reason}`);
  } else if (availabilityList.length > 0) {
    for (const slot of availabilityList.slice(0, 4)) {
      lines.push(
        `- ${slot.date || params.date}: ${slot.status || slot.current_status}${slot.fare_inr ? ` (INR ${slot.fare_inr})` : ''}`
      );
    }
  } else if (railwayBundle.seatAvailability?.ok === false) {
    lines.push(`- Unavailable: ${railwayBundle.seatAvailability.error}`);
  } else {
    lines.push('- No seat data returned');
  }

  return lines.join('\n');
}

/**
 * Shared helper to call Groq Chat Completions with timeout and mock fallback.
 */
export async function askGroqPrompt({ systemPrompt, userPrompt, fallbackText }, config, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const forceMock =
    options.forceMock ??
    (config.mockMode === 'true' ||
      (config.mockMode === 'auto' && !config.groqApiKey));

  if (forceMock) {
    return {
      mode: 'mock',
      model: config.groqModel,
      summary: fallbackText,
      promptPreview: userPrompt,
    };
  }

  if (!config.groqApiKey) {
    throw new Error('GROQ_API_KEY is missing. Set it in .env or enable MOCK_MODE.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  try {
    const response = await fetchFn(GROQ_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.groqApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: config.groqModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.15,
      }),
      signal: controller.signal,
    });

    const body = await response.json();
    if (!response.ok) {
      throw new Error(body?.error?.message || `Groq HTTP ${response.status}`);
    }

    const summary = body?.choices?.[0]?.message?.content?.trim();
    if (!summary) {
      throw new Error('Groq returned an empty summary');
    }

    return {
      mode: 'live',
      model: body.model || config.groqModel,
      summary,
      usage: body.usage ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generate a clean, bullet-point summary (strictly no paragraphs) via Groq.
 */
export async function generateRailwaySummary(railwayBundle, params, config, options = {}) {
  const payloadSnapshot = compactRailwayForPrompt(railwayBundle, params);

  const promptContent = [
    'Format the response STRICTLY as short bullet lines under 3 uppercase section headers (NO paragraphs, NO markdown tables, NO long sentences):',
    'LIVE STATUS',
    '- Train: ...',
    '- Location: ...',
    '- Delay / Status: ...',
    '',
    'SCHEDULE',
    '- Route: ...',
    '- Running Days: ...',
    '- Key Stops: ...',
    '',
    'SEAT AVAILABILITY',
    '- <Date>: <Status>',
    '- Tip: <1 short line>',
    '',
    `Data: ${JSON.stringify(payloadSnapshot)}`,
  ].join('\n');

  return askGroqPrompt(
    {
      systemPrompt:
        'You are an Indian Railways assistant. Output ONLY crisp bullet points under short headers. Never write paragraphs or tables. Only state facts present in the JSON.',
      userPrompt: promptContent,
      fallbackText: buildFallbackSummary(railwayBundle, params),
    },
    config,
    options
  );
}
