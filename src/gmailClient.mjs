import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { extractTrainMetadata } from './groqClient.mjs';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

/**
 * Convert a bulleted summary string into clean HTML sections (no paragraphs).
 */
export function renderSummaryToHtml(summaryText) {
  const lines = String(summaryText || '').split(/\r?\n/);
  const blocks = [];
  let currentItems = [];

  const flushItems = () => {
    if (!currentItems.length) return;
    blocks.push(
      `<ul style="margin:6px 0 14px;padding-left:18px;color:#1e293b;font-size:14px;line-height:1.55;">${currentItems.join('')}</ul>`
    );
    currentItems = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    const cleanBullet = line.replace(/^[-*•]\s+/, '').replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
    if (/^[-*•]\s+/.test(line)) {
      currentItems.push(`<li style="margin:4px 0;">${cleanBullet}</li>`);
    } else if (/^[A-Z0-9\s/()&-]{3,40}$/.test(line.replace(/[:#*]/g, '').trim())) {
      flushItems();
      const title = line.replace(/[:#*]/g, '').trim();
      blocks.push(
        `<div style="margin:14px 0 4px;font-size:12px;font-weight:500;color:#111827;">${escapeHtml(title.charAt(0).toUpperCase() + title.slice(1).toLowerCase())}</div>`
      );
    } else {
      currentItems.push(`<li style="margin:4px 0;">${escapeHtml(line.replace(/\*\*/g, ''))}</li>`);
    }
  }
  flushItems();
  return blocks.join('');
}

/**
 * Build an RFC-5322 compatible plain-text or multipart/alternative email message.
 */
export function buildMimeMessage({ from, to, subject, textBody, htmlBody }) {
  const safeSubject = String(subject).replace(/[\r\n]+/g, ' ').trim();
  const normalizedText = String(textBody).replace(/\r?\n/g, '\r\n');
  const dotStuff = (str) => str.replace(/(^|\r\n)\./g, '$1..');

  if (!htmlBody) {
    return [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${safeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuff(normalizedText),
    ].join('\r\n');
  }

  const boundary = `railways_${crypto.randomBytes(12).toString('hex')}`;
  const normalizedHtml = String(htmlBody).replace(/\r?\n/g, '\r\n');

  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${safeSubject}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    dotStuff(normalizedText),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    dotStuff(normalizedHtml),
    '',
    `--${boundary}--`,
  ].join('\r\n');
}

/**
 * Build a clean, card-based HTML email wrapper for Gmail.
 */
export function buildEmailCardHtml({ title, subtitle, metrics = [], summaryText }) {
  const metricCells = metrics
    .map(
      (m) => `
      <td style="width:50%;padding:10px 12px;background:#f5f7fa;border:1px solid #e2e8f0;border-radius:8px;">
        <div style="font-size:12px;color:#6b7487;">${escapeHtml(m.label)}</div>
        <div style="font-size:14px;font-weight:500;color:#111827;margin-top:2px;">${escapeHtml(m.value)}</div>
      </td>`
    );

  const metricRows = [];
  for (let i = 0; i < metricCells.length; i += 2) {
    metricRows.push(`<tr>${metricCells[i]}${metricCells[i + 1] || '<td></td>'}</tr>`);
  }

  return `<!doctype html>
<html>
<body style="margin:0;padding:20px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table role="presentation" style="max-width:600px;width:100%;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
    <tr>
      <td style="padding:20px 24px;background:#2f8f3d;color:#ffffff;">
        <div style="font-size:12px;color:#eaf7ec;font-weight:500;">RailPulse</div>
        <div style="font-size:20px;font-weight:500;margin-top:4px;">${escapeHtml(title)}</div>
        ${subtitle ? `<div style="font-size:13px;color:#dcfce7;margin-top:4px;">${escapeHtml(subtitle)}</div>` : ''}
      </td>
    </tr>
    ${
      metricRows.length
        ? `<tr><td style="padding:16px 24px 4px;"><table role="presentation" style="width:100%;border-spacing:8px;">${metricRows.join('')}</table></td></tr>`
        : ''
    }
    <tr>
      <td style="padding:10px 24px 20px;">
        ${renderSummaryToHtml(summaryText)}
      </td>
    </tr>
    <tr>
      <td style="padding:12px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;">
        Sent by Indian Railways AI Command Center • ${escapeHtml(new Date().toLocaleString('en-IN'))}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Build a structured, Gmail-safe inline-CSS HTML email card matching the web UI:
 * Live status key-value rows, Schedule day/station chips, Seat availability pills, and Tip strip.
 */
export function buildStructuredTrainEmailHtml({ railwayBundle, params, summaryText }) {
  const { live, sched, trainName, currentStation, delay, routeList, availabilityList } =
    extractTrainMetadata(railwayBundle, params);
  const route = railwayBundle.resolvedRoute || {};
  const fare = railwayBundle.fare || {};

  const trainNo = live.trainNumber || live.train_number || params.trainNo;
  const fromCode = route.fromStationCode || routeList[0]?.code || routeList[0]?.stationCode || '';
  const toCode = route.toStationCode || routeList[routeList.length - 1]?.code || routeList[routeList.length - 1]?.stationCode || '';
  const routeLabel = fromCode && toCode ? `${fromCode} → ${toCode}` : 'Full route';

  const locName = live.currentLocation || live.current_station_name || '';
  const locState = live.locationStatus || live.status_as_of || '';
  const statusText =
    locState && locName && /from|at|near/i.test(locState) && !locState.toLowerCase().includes(locName.toLowerCase())
      ? `${locState.charAt(0).toUpperCase() + locState.slice(1)} ${locName}`
      : locState || currentStation || 'Unavailable';

  const delayNum = typeof delay === 'number' ? delay : Number.parseInt(String(live.currentDelayStr || delay || '0'), 10);
  const isLate = Number.isFinite(delayNum) && delayNum > 0;
  const delayBadgeText = isLate
    ? `${delayNum} min Late`
    : live.locationStatus === 'yet to start'
      ? 'Yet to start'
      : 'Right time';
  const delayBadgeStyle = isLate
    ? 'background:#fef2f2;color:#dc2626;'
    : 'background:#eaf7ec;color:#2f8f3d;';

  const dist = live.totalDistanceKm || live.total_distance_km || sched.totalDistance;
  const schedMeta = [dist ? `${dist} km` : '', routeList.length ? `${routeList.length} stops` : ''].filter(Boolean).join(' · ');

  const runDaysRaw = Array.isArray(sched.runningDays || sched.runDays)
    ? (sched.runningDays || sched.runDays).map((d) => String(d).slice(0, 3).toLowerCase())
    : [];
  const allDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const dayChipsHtml = runDaysRaw.length
    ? `<div style="margin:0 0 10px;">${allDays.map((d) => {
        const on = runDaysRaw.includes(d.toLowerCase());
        return `<span style="display:inline-block;margin:0 4px 4px 0;padding:3px 7px;border-radius:6px;font-size:11px;font-weight:500;border:1px solid ${on ? '#bbf7d0' : '#e2e8e4'};background:${on ? '#eaf7ec' : '#f2f5f3'};color:${on ? '#2f8f3d' : '#6b7280'};">${d}</span>`;
      }).join('')}</div>`
    : '';

  const stopCodes = routeList.slice(0, 14).map((s) => s.code || s.stationCode || '').filter(Boolean);
  const stopChipsHtml = stopCodes.length
    ? `<div>${stopCodes.map((c) => `<span style="display:inline-block;margin:0 4px 4px 0;padding:2px 7px;border-radius:6px;font-family:'JetBrains Mono',Consolas,monospace;font-size:11px;border:1px solid #e2e8e4;background:#f2f5f3;color:#4b5563;">${escapeHtml(c)}</span>`).join('')}</div>`
    : `<div style="font-size:13px;color:#6b7280;">${routeList.length} station stops loaded</div>`;

  const effectiveClass = route.classType || params.classType || '3A';
  const effectiveQuota = route.quota || params.quota || 'GN';
  const matchedFare = Array.isArray(fare.fares)
    ? fare.fares.find((f) => String(f.class).toUpperCase() === String(effectiveClass).toUpperCase())
    : null;
  const availMeta = `${effectiveClass} · ${effectiveQuota}${matchedFare?.totalFare ? ` · ₹${matchedFare.totalFare}` : ''}`;

  const availRowsHtml = railwayBundle.seatAvailability?.skipped
    ? `<div style="font-size:13px;color:#6b7280;">${escapeHtml(railwayBundle.seatAvailability.reason)}</div>`
    : availabilityList.length
      ? `<table role="presentation" style="width:100%;border-collapse:separate;border-spacing:0 6px;">${availabilityList.slice(0, 5).map((slot) => {
          const st = String(slot.status || slot.current_status || 'Unavailable');
          const pillStyle = /AVAIL|CNF/i.test(st)
            ? 'background:#eaf7ec;color:#2f8f3d;'
            : /RAC/i.test(st)
              ? 'background:#fffbeb;color:#b45309;'
              : 'background:#fef2f2;color:#dc2626;';
          return `<tr>
            <td style="padding:7px 10px;background:#f2f5f3;border-radius:8px 0 0 8px;font-family:'JetBrains Mono',Consolas,monospace;font-size:12px;color:#111827;">${escapeHtml(slot.date || '')}</td>
            <td style="padding:7px 10px;background:#f2f5f3;border-radius:0 8px 8px 0;text-align:right;"><span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:11px;font-weight:500;${pillStyle}">${escapeHtml(st)}</span></td>
          </tr>`;
        }).join('')}</table>`
      : `<div style="font-size:13px;color:#6b7280;">${escapeHtml(railwayBundle.seatAvailability?.error || 'No seat availability returned.')}</div>`;

  const tipMatch = String(summaryText || '').match(/[-*•]\s*Tip:\s*(.+)/i);
  const tipHtml = tipMatch
    ? `<div style="margin-top:12px;border-left:3px solid #2f8f3d;background:#f2fbf4;border-radius:0 8px 8px 0;padding:10px 14px;font-size:13px;color:#4b5563;"><strong style="color:#111827;font-weight:600;">Tip:</strong> ${escapeHtml(tipMatch[1].replace(/\*\*/g, '').trim())}</div>`
    : '';

  return `<!doctype html>
<html>
<body style="margin:0;padding:20px;background:#f7f9f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;">
  <table role="presentation" style="max-width:600px;width:100%;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8e4;">
    <tr>
      <td style="padding:18px 22px;background:#2f8f3d;color:#ffffff;">
        <div style="font-size:12px;color:#eaf7ec;font-weight:500;">RailPulse</div>
        <div style="font-size:20px;font-weight:600;margin-top:2px;">Train ${escapeHtml(trainNo)} (${escapeHtml(trainName)})</div>
        <div style="font-size:13px;color:#dcfce7;margin-top:4px;">${escapeHtml(routeLabel)} · ${escapeHtml(availMeta)}</div>
      </td>
    </tr>
    <tr>
      <td style="padding:18px 22px;">
        <div style="border:1px solid #e2e8e4;border-radius:12px;padding:14px 16px;margin-bottom:12px;">
          <table role="presentation" style="width:100%;border-bottom:1px solid #e2e8e4;padding-bottom:8px;margin-bottom:10px;">
            <tr>
              <td style="font-size:13px;font-weight:600;color:#111827;">Live status</td>
              <td style="text-align:right;"><span style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:12px;font-weight:500;${delayBadgeStyle}">${escapeHtml(delayBadgeText)}</span></td>
            </tr>
          </table>
          <table role="presentation" style="width:100%;font-size:13px;border-collapse:collapse;">
            <tr><td style="padding:3px 0;color:#6b7280;">Train</td><td style="padding:3px 0;text-align:right;font-weight:500;color:#111827;">${escapeHtml(trainNo)} · ${escapeHtml(trainName)}</td></tr>
            <tr><td style="padding:3px 0;color:#6b7280;">Status</td><td style="padding:3px 0;text-align:right;font-weight:500;color:#111827;">${escapeHtml(statusText)}</td></tr>
            ${live.lastUpdated ? `<tr><td style="padding:3px 0;color:#6b7280;">Updated</td><td style="padding:3px 0;text-align:right;font-family:'JetBrains Mono',Consolas,monospace;font-size:12px;color:#111827;">${escapeHtml(live.lastUpdated)}</td></tr>` : ''}
          </table>
        </div>

        <div style="border:1px solid #e2e8e4;border-radius:12px;padding:14px 16px;margin-bottom:12px;">
          <table role="presentation" style="width:100%;border-bottom:1px solid #e2e8e4;padding-bottom:8px;margin-bottom:10px;">
            <tr>
              <td style="font-size:13px;font-weight:600;color:#111827;">Schedule</td>
              <td style="text-align:right;font-family:'JetBrains Mono',Consolas,monospace;font-size:12px;color:#6b7280;">${escapeHtml(schedMeta)}</td>
            </tr>
          </table>
          ${fromCode && toCode ? `<div style="margin-bottom:10px;font-family:'JetBrains Mono',Consolas,monospace;font-size:14px;font-weight:600;color:#111827;">${escapeHtml(fromCode)} <span style="color:#16a34a;">────────</span> ${escapeHtml(toCode)}</div>` : ''}
          ${dayChipsHtml}
          ${stopChipsHtml}
        </div>

        <div style="border:1px solid #e2e8e4;border-radius:12px;padding:14px 16px;">
          <table role="presentation" style="width:100%;border-bottom:1px solid #e2e8e4;padding-bottom:8px;margin-bottom:6px;">
            <tr>
              <td style="font-size:13px;font-weight:600;color:#111827;">Seat availability</td>
              <td style="text-align:right;font-family:'JetBrains Mono',Consolas,monospace;font-size:12px;color:#6b7280;">${escapeHtml(availMeta)}</td>
            </tr>
          </table>
          ${availRowsHtml}
        </div>

        ${tipHtml}
      </td>
    </tr>
    <tr>
      <td style="padding:12px 22px;background:#f2f5f3;border-top:1px solid #e2e8e4;font-size:11px;color:#6b7280;">
        Sent by RailPulse · ${escapeHtml(new Date().toLocaleString('en-IN'))}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Format clean bulleted plain-text AND structured HTML card email for a train report.
 */
export function formatTrainEmail({ railwayBundle, summary, params }) {
  const { trainName, currentStation, delay, live } = extractTrainMetadata(railwayBundle, params);
  const route = railwayBundle.resolvedRoute || {};
  const routeLabel =
    route.fromStationCode && route.toStationCode
      ? `${route.fromStationCode} -> ${route.toStationCode}`
      : 'Full Route';
  const delayLabel =
    delay !== null && delay !== undefined
      ? typeof delay === 'number'
        ? `${delay} min`
        : String(delay)
      : live.locationStatus || 'On Time / N/A';

  const subject = `Train ${params.trainNo} (${trainName}) • ${routeLabel}`;
  const cleanTextSummary = String(summary || '').replace(/\*\*/g, '').trim();

  const body = [
    `${trainName} (${params.trainNo}) | ${routeLabel}`,
    `Current Location: ${currentStation} (${delayLabel})`,
    '',
    cleanTextSummary,
  ].join('\n');

  const htmlBody = buildStructuredTrainEmailHtml({
    railwayBundle,
    params,
    summaryText: summary,
  });

  return { subject, body, htmlBody };
}

/**
 * Minimal zero-dependency Gmail SMTP over TLS (port 465) client.
 */
export function sendViaGmailSmtp({ user, appPassword, to, subject, textBody, htmlBody }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' },
      () => {}
    );
    if (typeof socket.setTimeout === 'function') socket.setTimeout(15000);
    const hardTimer = setTimeout(() => finish(new Error('Gmail SMTP connection timed out')), 16000);

    let buffer = '';
    let step = 0;
    let settled = false;

    const finish = (err, info) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      socket.destroy();
      if (err) reject(err);
      else resolve(info);
    };

    const sendLine = (line) => {
      socket.write(`${line}\r\n`);
    };

    socket.on('timeout', () => finish(new Error('Gmail SMTP connection timed out')));
    socket.on('error', (err) => finish(err));

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\r\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line) continue;
        if (/^\d{3}-/.test(line)) continue;

        const code = Number.parseInt(line.slice(0, 3), 10);
        if (step === 0 && code === 220) {
          step = 1;
          sendLine('EHLO localhost');
        } else if (step === 1 && code === 250) {
          step = 2;
          const cleanPassword = String(appPassword).replace(/\s+/g, '');
          const authToken = Buffer.from(`\0${user}\0${cleanPassword}`).toString('base64');
          sendLine(`AUTH PLAIN ${authToken}`);
        } else if (step === 2 && code === 235) {
          step = 3;
          sendLine(`MAIL FROM:<${user}>`);
        } else if (step === 3 && code === 250) {
          step = 4;
          sendLine(`RCPT TO:<${to}>`);
        } else if (step === 4 && code === 250) {
          step = 5;
          sendLine('DATA');
        } else if (step === 5 && code === 354) {
          step = 6;
          const mime = buildMimeMessage({ from: user, to, subject, textBody, htmlBody });
          socket.write(`${mime}\r\n.\r\n`);
        } else if (step === 6 && code === 250) {
          step = 7;
          sendLine('QUIT');
          finish(null, { accepted: true, response: line });
        } else {
          finish(new Error(`SMTP error at step ${step}: ${line}`));
        }
      }
    });
  });
}

/**
 * Deliver email via Gmail SMTP when configured, or write a preview file to outbox/.
 */
export async function deliverEmail({ to, subject, body, htmlBody }, config, options = {}) {
  const recipient = to || config.emailTo || config.gmailUser;
  const canSendLive =
    !options.forceMock &&
    config.mockMode !== 'true' &&
    Boolean(config.gmailUser && config.gmailAppPassword && recipient);

  if (canSendLive) {
    const smtpSender = options.smtpSender ?? sendViaGmailSmtp;
    const result = await smtpSender({
      user: config.gmailUser,
      appPassword: config.gmailAppPassword,
      to: recipient,
      subject,
      textBody: body,
      htmlBody,
    });
    return {
      mode: 'live',
      delivered: true,
      to: recipient,
      subject,
      body,
      htmlBody,
      smtpResponse: result.response,
    };
  }

  let filePath = null;
  try {
    fs.mkdirSync(config.outboxDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    filePath = path.join(config.outboxDir, `email-${stamp}.txt`);
    const content = [
      `To: ${recipient || '(not configured)'}`,
      `Subject: ${subject}`,
      '',
      body,
    ].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');
  } catch {
    filePath = null;
  }

  return {
    mode: 'preview',
    delivered: false,
    to: recipient || '(not configured)',
    subject,
    body,
    htmlBody,
    previewFile: filePath,
    reason: 'Gmail credentials not set or mock/preview mode active; saved email preview locally.',
  };
}
