import {
  searchTrainsBetweenStations,
  resolveStationCode,
  getTrainFare,
  getSeatAvailability,
  getChartVacantBerths,
  getStationLiveBoard,
  getPnrStatus,
  fetchRailwayBundle,
} from './railwayClient.mjs';
import { askGroqPrompt } from './groqClient.mjs';
import { deliverEmail, buildEmailCardHtml } from './gmailClient.mjs';

/**
 * Waitlist Rescue & Fare Compare:
 * Finds all trains between two stations, pulls fare breakup for the top candidates,
 * and asks Groq AI to recommend the best backup train/class + optionally emails it.
 */
export async function runWaitlistRescue(raw = {}, config, deps = {}) {
  const forceMock = raw.forceMock === true || raw.forceMock === 'true';
  const mockOverride = forceMock ? true : undefined;
  const fromInput = String(raw.fromStationCode || '').trim();
  const toInput = String(raw.toStationCode || '').trim();
  const date = String(raw.date || new Date().toISOString().slice(0, 10)).trim();
  const quota = String(raw.quota || 'GN').trim().toUpperCase();
  const preferredClass = String(raw.classType || '').trim().toUpperCase();

  if (!fromInput || !toInput) {
    throw new Error('fromStationCode and toStationCode are required.');
  }

  const [fromStationCode, toStationCode] = await Promise.all([
    resolveStationCode(fromInput, config, { fetchFn: deps.fetchFn, forceMock: mockOverride }),
    resolveStationCode(toInput, config, { fetchFn: deps.fetchFn, forceMock: mockOverride }),
  ]);

  const searchRes = await searchTrainsBetweenStations(
    { fromStationCode, toStationCode, date },
    config,
    { fetchFn: deps.fetchFn, forceMock: mockOverride }
  );

  const trains = Array.isArray(searchRes.data?.data) ? searchRes.data.data : [];
  if (trains.length === 0) {
    return {
      ok: true,
      route: { fromStationCode, toStationCode, date, classType: preferredClass || 'ALL', quota },
      totalFound: 0,
      candidates: [],
      recommendation: {
        mode: 'none',
        summary: `NO TRAINS FOUND\n- Route: ${fromStationCode} -> ${toStationCode} on ${date}\n- Tip: Select a station code from the dropdown suggestions (e.g. SBC, MAS, MMCT, NDLS).`,
      },
      email: null,
    };
  }

  const displayTrains = trains.slice(0, 12);
  // Free irctc.dev tier allows 10 req/min: 1 search + 3 fare + 3 availability = 7 calls max.
  const enrichLimit = 3;
  let rateLimited = false;

  const enriched = await Promise.all(
    displayTrains.map(async (train, idx) => {
      const trainNo = train.trainNo || train.trainNumber;
      const baseItem = {
        trainNo,
        trainName: train.trainName,
        trainType: train.trainType,
        fromStation: train.fromStation || fromStationCode,
        toStation: train.toStation || toStationCode,
        departure: train.departure,
        arrival: train.arrival,
        duration: train.durationStr || train.duration,
        distance: train.distance || null,
        halts: train.halts ?? null,
        runningDays: Array.isArray(train.runningDays) ? train.runningDays : [],
        fares: [],
        availability: [],
        checkedClass: preferredClass || '',
      };

      if (idx >= enrichLimit) return baseItem;

      const fareRes = await getTrainFare(
        { trainNo, fromStationCode, toStationCode, quota },
        config,
        { fetchFn: deps.fetchFn, forceMock: mockOverride }
      ).catch(() => ({ ok: false }));
      if (fareRes.status === 429) rateLimited = true;

      const fares = fareRes.ok && Array.isArray(fareRes.data?.fares) ? fareRes.data.fares : [];
      const availableClasses = fareRes.ok && Array.isArray(fareRes.data?.availableClasses)
        ? fareRes.data.availableClasses.map((c) => String(c.code || '').toUpperCase()).filter(Boolean)
        : [];
      const classToCheck =
        preferredClass && (!availableClasses.length || availableClasses.includes(preferredClass))
          ? preferredClass
          : availableClasses[0] || preferredClass || '3A';

      const availRes = await getSeatAvailability(
        { trainNo, fromStationCode, toStationCode, date, classType: classToCheck, quota },
        config,
        { fetchFn: deps.fetchFn, forceMock: mockOverride }
      ).catch(() => ({ ok: false }));
      if (availRes.status === 429) rateLimited = true;

      return {
        ...baseItem,
        fares,
        checkedClass: classToCheck,
        availability: availRes.ok
          ? (availRes.data?.availability || availRes.data?.data || []).slice(0, 3)
          : [],
      };
    })
  );

  const fallbackText = [
    'BEST OPTIONS',
    ...enriched.slice(0, 4).map((t) => {
      const avail = t.availability[0]?.status || t.availability[0]?.current_status || 'Check seat status';
      const fareVal = t.fares.find((f) => f.class === t.checkedClass)?.totalFare;
      return `- ${t.trainNo} ${t.trainName} (${t.departure} -> ${t.arrival}): ${avail}${fareVal ? ` · ${t.checkedClass} INR ${fareVal}` : ''}`;
    }),
  ].join('\n');

  const compactForAi = enriched.slice(0, 6).map((t) => ({
    trainNo: t.trainNo,
    trainName: t.trainName,
    departure: t.departure,
    arrival: t.arrival,
    duration: t.duration,
    checkedClass: t.checkedClass,
    fares: t.fares.map((f) => ({ class: f.class, fare: f.totalFare })),
    nextAvailability: t.availability.slice(0, 2).map((a) => ({ date: a.date, status: a.status || a.current_status })),
  }));

  const ai = await askGroqPrompt(
    {
      systemPrompt:
        'You are an Indian Railways advisor. Only reference trains present in the JSON list—never invent trains. Output ONLY short bullet lines under uppercase headers (NO paragraphs).',
      userPrompt: `Compare these REAL trains for ${fromStationCode} -> ${toStationCode} on ${date} (${quota}) as short bullets:\nBEST PICK\n- ...\nOTHER OPTIONS\n- ...\n${JSON.stringify(compactForAi)}`,
      fallbackText,
    },
    config,
    { fetchFn: deps.fetchFn, forceMock: mockOverride }
  );

  let emailResult = null;
  if (raw.sendEmail) {
    emailResult = await deliverEmail(
      {
        to: raw.emailTo,
        subject: `Train Search: ${fromStationCode} -> ${toStationCode} (${date})`,
        body: ai.summary,
        htmlBody: buildEmailCardHtml({
          title: `Trains: ${fromStationCode} → ${toStationCode}`,
          subtitle: `${date} · ${quota}`,
          summaryText: ai.summary,
        }),
      },
      config,
      { forceMock: mockOverride, smtpSender: deps.smtpSender }
    );
  }

  return {
    ok: true,
    route: { fromStationCode, toStationCode, date, classType: preferredClass || 'ALL', quota },
    totalFound: trains.length,
    rateLimited,
    candidates: enriched,
    recommendation: ai,
    email: emailResult,
  };
}

/**
 * Post-Chart Vacant Berth Scanner + AI Summary + Optional Email.
 */
export async function runChartVacantScan(raw = {}, config, deps = {}) {
  const forceMock = raw.forceMock === true || raw.forceMock === 'true';
  const mockOverride = forceMock ? true : undefined;
  const trainNo = String(raw.trainNo || '').trim();
  let boardingStation = String(raw.boardingStation || '').trim().toUpperCase();

  if (!/^\d{4,6}$/.test(trainNo)) {
    throw new Error('Valid 4-6 digit trainNo is required.');
  }

  if (!boardingStation) {
    const bundle = await fetchRailwayBundle({ trainNo }, config, {
      fetchFn: deps.fetchFn,
      forceMock: mockOverride,
    });
    boardingStation = bundle.resolvedRoute?.fromStationCode || '';
    if (!boardingStation) {
      throw new Error(`Could not auto-detect origin station for train ${trainNo}.`);
    }
  }

  const res = await getChartVacantBerths(
    { trainNo, boardingStation },
    config,
    { fetchFn: deps.fetchFn, forceMock: mockOverride }
  );

  const chartData = res.data || {};
  const vacantCount = chartData.totalVacantBerths ?? 0;
  const chartPrepared = Boolean(chartData.chartStatus?.isChartPrepared);

  const fallbackText = chartPrepared
    ? `Train ${trainNo} from ${boardingStation}: ${vacantCount} vacant berth(s) found (${JSON.stringify(chartData.summaryByClass || {})}).`
    : `Train ${trainNo} from ${boardingStation}: ${chartData.chartStatus?.message || 'Reservation chart not yet prepared (usually prepared ~4 hours before departure).'}`;

  const ai = await askGroqPrompt(
    {
      systemPrompt:
        'You are an Indian Railways berth advisor. Output ONLY short bullet lines (NO paragraphs).',
      userPrompt: `Summarize this post-chart vacant berth scan in short bullets:\n${JSON.stringify({
        trainNumber: chartData.trainNumber || trainNo,
        trainName: chartData.trainName,
        boardingStation,
        chartStatus: chartData.chartStatus,
        totalVacantBerths: vacantCount,
        summaryByClass: chartData.summaryByClass,
        sampleBerths: (chartData.vacantBerths || []).slice(0, 15),
      })}`,
      fallbackText,
    },
    config,
    { fetchFn: deps.fetchFn, forceMock: mockOverride }
  );

  let emailResult = null;
  if (raw.sendEmail) {
    emailResult = await deliverEmail(
      {
        to: raw.emailTo,
        subject: `Chart Vacant Scan: ${trainNo} from ${boardingStation} (${vacantCount} berths)`,
        body: ai.summary,
        htmlBody: buildEmailCardHtml({
          title: `Vacant Berths: Train ${trainNo}`,
          subtitle: `Boarding: ${boardingStation} • ${vacantCount} berth(s)`,
          summaryText: ai.summary,
        }),
      },
      config,
      { forceMock: mockOverride, smtpSender: deps.smtpSender }
    );
  }

  return {
    ok: true,
    mode: res.mode,
    chart: chartData,
    summary: ai,
    email: emailResult,
  };
}

/**
 * Live Station Board check (platform numbers, scheduled vs actual, delays).
 */
export async function runStationBoardCheck(raw = {}, config, deps = {}) {
  const forceMock = raw.forceMock === true || raw.forceMock === 'true';
  const mockOverride = forceMock ? true : undefined;
  const stationCode = String(raw.stationCode || '').trim().toUpperCase();
  if (!stationCode) throw new Error('stationCode is required.');

  const res = await getStationLiveBoard(
    { stationCode },
    config,
    { fetchFn: deps.fetchFn, forceMock: mockOverride }
  );
  if (res.ok === false) {
    throw new Error(res.error || 'Failed to fetch station live board.');
  }

  return {
    ok: true,
    mode: res.mode,
    board: res.data,
  };
}

/**
 * 10-digit PNR Status & AI Confirmation/Berth Decoder.
 */
export async function runPnrAdvisor(raw = {}, config, deps = {}) {
  const forceMock = raw.forceMock === true || raw.forceMock === 'true';
  const mockOverride = forceMock ? true : undefined;
  const pnr = String(raw.pnr || '').trim();
  if (!/^\d{10}$/.test(pnr)) throw new Error('pnr must be a 10-digit number.');

  const res = await getPnrStatus({ pnr }, config, {
    fetchFn: deps.fetchFn,
    forceMock: mockOverride,
  });
  if (res.ok === false) {
    throw new Error(res.error || 'PNR lookup failed.');
  }

  const pnrPayload = res.data?.data ?? res.data;
  const passengers = Array.isArray(pnrPayload?.passengers) ? pnrPayload.passengers : [];
  const fallbackText = `PNR ${pnr} (${pnrPayload?.trainNumber || ''} ${pnrPayload?.trainName || ''}): ${
    passengers.map((p) => `P${p.number}: ${p.currentStatus}`).join(', ') || 'Status retrieved'
  }`;

  const ai = await askGroqPrompt(
    {
      systemPrompt:
        'You are an Indian Railways PNR advisor. Output ONLY short bullet lines (NO paragraphs).',
      userPrompt: `Analyze this PNR status in crisp bullet lines:\n${JSON.stringify(pnrPayload)}`,
      fallbackText,
    },
    config,
    { fetchFn: deps.fetchFn, forceMock: mockOverride }
  );

  return {
    ok: true,
    mode: res.mode,
    pnr: pnrPayload,
    advice: ai,
  };
}
