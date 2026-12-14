import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fetchRailwayBundle, getChartVacantBerths } from './railwayClient.mjs';
import { extractTrainMetadata } from './groqClient.mjs';
import { deliverEmail, buildEmailCardHtml } from './gmailClient.mjs';

const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Manages scheduled background train watchers (delay thresholds, seat drops,
 * and post-chart vacant berths) with JSON file persistence and email alerts.
 */
export class WatcherManager {
  constructor(config, options = {}) {
    this.config = config;
    this.deps = options.deps ?? {};
    const defaultStore =
      process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME
        ? path.join(os.tmpdir(), 'railpulse-data', 'watchers.json')
        : path.join(path.dirname(config.outboxDir), 'data', 'watchers.json');
    this.storePath = options.storePath ?? defaultStore;
    this.watchers = this.#load();
    this.timers = new Map();
  }

  #load() {
    try {
      if (fs.existsSync(this.storePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      // Ignore corrupt watcher file and start clean
    }
    return [];
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      fs.writeFileSync(this.storePath, JSON.stringify(this.watchers, null, 2), 'utf8');
    } catch {
      // Ephemeral fallback on read-only serverless environments
    }
  }

  list() {
    return this.watchers;
  }

  create(raw = {}) {
    const trainNo = String(raw.trainNo || '').trim();
    if (!/^\d{4,6}$/.test(trainNo)) {
      throw new Error('trainNo must be a 4-6 digit train number.');
    }

    const intervalMin = Math.max(1, Math.min(180, Number.parseInt(raw.intervalMin ?? '15', 10) || 15));
    const maxDelayMin =
      raw.maxDelayMin !== undefined && raw.maxDelayMin !== ''
        ? Math.max(1, Number.parseInt(raw.maxDelayMin, 10))
        : 20;

    const watcher = {
      id: crypto.randomUUID().slice(0, 8),
      trainNo,
      fromStationCode: String(raw.fromStationCode || '').trim().toUpperCase(),
      toStationCode: String(raw.toStationCode || '').trim().toUpperCase(),
      date: String(raw.date || new Date().toISOString().slice(0, 10)).trim(),
      classType: String(raw.classType || '3A').trim().toUpperCase(),
      quota: String(raw.quota || 'GN').trim().toUpperCase(),
      boardingStation: String(raw.boardingStation || '').trim().toUpperCase(),
      maxDelayMin,
      notifyOnSeatOpen: raw.notifyOnSeatOpen !== false,
      notifyOnChartVacant: Boolean(raw.notifyOnChartVacant),
      emailTo: String(raw.emailTo || this.config.emailTo || this.config.gmailUser || '').trim(),
      intervalMin,
      forceMock: Boolean(raw.forceMock),
      createdAt: new Date().toISOString(),
      lastCheckedAt: null,
      lastAlertAt: null,
      lastSummary: 'Not checked yet',
      alertCount: 0,
    };

    this.watchers.push(watcher);
    this.#save();
    if (this.started) this.#scheduleWatcher(watcher);
    return watcher;
  }

  remove(id) {
    const idx = this.watchers.findIndex((w) => w.id === id);
    if (idx === -1) return false;
    const timer = this.timers.get(id);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(id);
    }
    this.watchers.splice(idx, 1);
    this.#save();
    return true;
  }

  async checkNow(id, overrideForceMock) {
    const watcher = this.watchers.find((w) => w.id === id);
    if (!watcher) throw new Error(`Watcher ${id} not found.`);

    const forceMock = overrideForceMock ?? watcher.forceMock ? true : undefined;
    const bundle = await fetchRailwayBundle(
      {
        trainNo: watcher.trainNo,
        fromStationCode: watcher.fromStationCode,
        toStationCode: watcher.toStationCode,
        date: watcher.date,
        classType: watcher.classType,
        quota: watcher.quota,
      },
      this.config,
      { fetchFn: this.deps.fetchFn, forceMock }
    );

    const { trainName, currentStation, delay, availabilityList } = extractTrainMetadata(bundle, {
      trainNo: watcher.trainNo,
    });

    const reasons = [];
    const numericDelay = typeof delay === 'number' ? delay : Number.parseInt(String(delay), 10);
    if (Number.isFinite(numericDelay) && numericDelay >= watcher.maxDelayMin) {
      reasons.push(`Delay is ${numericDelay} min (threshold ${watcher.maxDelayMin} min) at ${currentStation}`);
    }

    if (watcher.notifyOnSeatOpen && availabilityList.length > 0) {
      const openSlots = availabilityList.filter((a) =>
        /AVAILABLE|CURR_AVBL|RAC/i.test(String(a.status || a.current_status || ''))
      );
      if (openSlots.length > 0) {
        const first = openSlots[0];
        reasons.push(`Seats open on ${first.date}: ${first.status || first.current_status}`);
      }
    }

    const resolvedBoarding =
      watcher.boardingStation || bundle.resolvedRoute?.fromStationCode || '';

    if (watcher.notifyOnChartVacant && resolvedBoarding) {
      const chart = await getChartVacantBerths(
        { trainNo: watcher.trainNo, boardingStation: resolvedBoarding },
        this.config,
        { fetchFn: this.deps.fetchFn, forceMock }
      );
      const vacantCount = chart.data?.totalVacantBerths ?? 0;
      if (vacantCount > 0) {
        reasons.push(`${vacantCount} post-chart vacant berth(s) found from ${resolvedBoarding}`);
      }
    }

    watcher.lastCheckedAt = new Date().toISOString();
    watcher.lastSummary =
      reasons.length > 0
        ? `ALERT: ${reasons.join(' | ')}`
        : `OK (${trainName} at ${currentStation}; no alert triggers met)`;

    let emailResult = null;
    const cooldownOk =
      !watcher.lastAlertAt ||
      Date.now() - new Date(watcher.lastAlertAt).getTime() >= DEFAULT_COOLDOWN_MS;

    if (reasons.length > 0 && cooldownOk) {
      const alertSummary = [
        'TRIGGERED ALERTS',
        ...reasons.map((r) => `- ${r}`),
      ].join('\n');
      emailResult = await deliverEmail(
        {
          to: watcher.emailTo,
          subject: `Train Alert [${watcher.trainNo} ${trainName}]: ${reasons[0]}`,
          body: [
            `${trainName} (${watcher.trainNo}) • ${currentStation}`,
            '',
            alertSummary,
          ].join('\n'),
          htmlBody: buildEmailCardHtml({
            title: `Watcher Alert: ${trainName} (${watcher.trainNo})`,
            subtitle: `Current Location: ${currentStation}`,
            metrics: [
              { label: 'Train', value: `${watcher.trainNo} ${trainName}` },
              { label: 'Current Location', value: currentStation },
            ],
            summaryText: alertSummary,
          }),
        },
        this.config,
        { forceMock, smtpSender: this.deps.smtpSender }
      );
      watcher.lastAlertAt = watcher.lastCheckedAt;
      watcher.alertCount += 1;
    }

    this.#save();
    return {
      ok: true,
      watcher,
      triggered: reasons.length > 0,
      reasons,
      email: emailResult,
    };
  }

  #scheduleWatcher(watcher) {
    if (this.timers.has(watcher.id)) return;
    const intervalMs = watcher.intervalMin * 60 * 1000;
    const timer = setInterval(() => {
      this.checkNow(watcher.id).catch(() => {});
    }, intervalMs);
    timer.unref?.();
    this.timers.set(watcher.id, timer);
  }

  startAll() {
    this.started = true;
    for (const watcher of this.watchers) {
      this.#scheduleWatcher(watcher);
    }
  }

  stopAll() {
    this.started = false;
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
  }
}
