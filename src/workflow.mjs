import { fetchRailwayBundle } from './railwayClient.mjs';
import { generateRailwaySummary, buildFallbackSummary } from './groqClient.mjs';
import { formatTrainEmail, deliverEmail } from './gmailClient.mjs';

/**
 * Normalize incoming webhook/UI/CLI parameters with sensible defaults.
 */
export function normalizeWorkflowInput(raw = {}) {
  const trainNo = String(raw.trainNo ?? raw.train ?? '').trim();
  if (!trainNo || !/^\d{4,6}$/.test(trainNo) || /^0+$/.test(trainNo)) {
    throw new Error('Invalid train number. Enter a valid 5-digit Indian Railways train number (e.g. 12951).');
  }

  return {
    trainNo,
    startDay: String(raw.startDay ?? '1'),
    fromStationCode: raw.fromStationCode ? String(raw.fromStationCode).trim().toUpperCase() : '',
    toStationCode: raw.toStationCode ? String(raw.toStationCode).trim().toUpperCase() : '',
    date: raw.date ? String(raw.date).trim() : '',
    classType: raw.classType ? String(raw.classType).trim().toUpperCase() : '',
    quota: raw.quota ? String(raw.quota).trim().toUpperCase() : 'GN',
    emailTo: raw.emailTo ? String(raw.emailTo).trim() : '',
    skipEmail: Boolean(raw.skipEmail),
    skipAvailability: raw.skipAvailability === true || raw.skipAvailability === 'true',
    fast: raw.fast === true || raw.fast === 'true',
    forceMock: raw.forceMock === true || raw.forceMock === 'true',
  };
}

/**
 * Execute the full 4-step Indian Railways workflow:
 * 1. Webhook / Trigger input validation
 * 2. RapidAPI Indian Railways (Live Status + Schedule + Seat Availability)
 * 3. Groq AI Summary
 * 4. Gmail Delivery (or local preview in outbox/)
 */
export async function runTrainWorkflow(rawInput, config, deps = {}) {
  const startedAt = Date.now();
  const params = normalizeWorkflowInput(rawInput);

  const mockOverride = params.forceMock ? true : undefined;

  const railwayStart = Date.now();
  const railwayBundle = await fetchRailwayBundle(params, config, {
    fetchFn: deps.fetchFn,
    forceMock: mockOverride,
  });
  const railwayMs = Date.now() - railwayStart;

  if (!railwayBundle.liveStatus?.ok && !railwayBundle.schedule?.ok) {
    const apiMsg =
      railwayBundle.liveStatus?.error ||
      railwayBundle.schedule?.error ||
      `Train ${params.trainNo} was not found.`;
    throw new Error(`Invalid or unavailable train (${params.trainNo}): ${apiMsg}`);
  }

  const groqStart = Date.now();
  const aiResult =
    params.fast && params.skipEmail
      ? {
          mode: 'instant',
          model: 'structured-direct',
          summary: buildFallbackSummary(railwayBundle, params),
        }
      : await generateRailwaySummary(railwayBundle, params, config, {
          fetchFn: deps.fetchFn,
          forceMock: mockOverride,
        });
  const groqMs = Date.now() - groqStart;

  const emailContent = formatTrainEmail({
    railwayBundle,
    summary: aiResult.summary,
    params,
  });

  const emailStart = Date.now();
  const emailResult = params.skipEmail
    ? { mode: 'skipped', delivered: false, ...emailContent }
    : await deliverEmail(
        {
          to: params.emailTo,
          subject: emailContent.subject,
          body: emailContent.body,
          htmlBody: emailContent.htmlBody,
        },
        config,
        { forceMock: mockOverride, smtpSender: deps.smtpSender }
      );
  const emailMs = Date.now() - emailStart;

  return {
    ok: true,
    params,
    timingsMs: {
      total: Date.now() - startedAt,
      railway: railwayMs,
      groq: groqMs,
      email: emailMs,
    },
    steps: {
      railway: railwayBundle,
      groq: aiResult,
      email: emailResult,
    },
  };
}
