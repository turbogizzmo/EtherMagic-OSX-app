/**
 * Link history + event log.
 *
 * A background sampler reads `plclinkquality` from each signed-in master once a
 * minute (a read-only command), appends the PLC link readings to a per-day
 * JSONL file, and diffs each reading against the previous one to record events
 * (reboots, endpoints joining/leaving, PoE / firmware / Ethernet changes).
 *
 *   data/links-YYYY-MM-DD.jsonl   {"t":ms,"m":"<master mac>","e":[[mac,tx,rx,txSnr,rxSnr],...]}
 *   data/events.jsonl             {"t":ms,"m":"<master mac>","kind":"...","text":"...","mac":"..."}
 *   data/state.json               last snapshot per master (so events survive a restart)
 *
 * Day files older than the retention window are deleted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeInfo, normalizeSlaveTable } from './masters.js';

export interface EpSnap {
  mac: string;
  name?: string;
  tx?: number;
  rx?: number;
  txSnr?: number;
  rxSnr?: number;
  poeVolts?: number;
  fw?: string;
  eth?: string;
}

export interface Snapshot {
  t: number;
  mac: string;
  name?: string;
  fw?: string;
  bleFw?: string;
  uptime?: number;
  uplink?: string;
  endpoints: EpSnap[];
}

export interface HistoryEvent {
  t: number;
  m: string;
  kind: 'reboot' | 'unreachable' | 'reachable' | 'ep-joined' | 'ep-left' | 'link' | 'poe' | 'firmware' | 'ethernet' | 'uplink';
  text: string;
  mac?: string;
}

/** Build a snapshot from a plclinkquality reply (master fields + slv_table). */
export function snapshotFrom(json: any, t: number): Snapshot | null {
  const info = normalizeInfo(json);
  if (!info.mac) return null;
  const uplink = info.ethStatus
    ? info.ethStatus === 'On'
      ? `${info.ethSpeed ?? '?'}M ${info.ethDuplex ?? ''}`.trim()
      : info.ethStatus
    : undefined;
  return {
    t,
    mac: info.mac.toUpperCase(),
    name: info.name,
    fw: info.firmware,
    bleFw: info.bleFirmware,
    uptime: info.uptimeSeconds,
    uplink,
    endpoints: normalizeSlaveTable(json)
      .filter((e) => e.mac)
      .map((e) => ({
        mac: e.mac.toUpperCase(),
        name: e.name,
        tx: e.linkTx,
        rx: e.linkRx,
        txSnr: e.txSnr,
        rxSnr: e.rxSnr,
        poeVolts: e.poeVolts,
        fw: e.firmware,
        eth: e.ethStatus,
      })),
  };
}

function dur(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

const poeLabel = (v?: number) => (v ? `${v}V` : 'Off');
const hasLink = (e: EpSnap) => (e.tx ?? 0) > 0 || (e.rx ?? 0) > 0;

/** What changed between two snapshots of the same master. Pure, so it can be tested. */
export function diffEvents(prev: Snapshot | null, cur: Snapshot): HistoryEvent[] {
  if (!prev) return []; // first reading is the baseline
  const out: HistoryEvent[] = [];
  const ev = (kind: HistoryEvent['kind'], text: string, mac?: string) => out.push({ t: cur.t, m: cur.mac, kind, text, mac });

  // Reboot: uptime is lower than it would be had the master kept running.
  if (prev.uptime !== undefined && cur.uptime !== undefined) {
    const expected = prev.uptime + (cur.t - prev.t) / 1000;
    if (cur.uptime < expected - 120) ev('reboot', `Master rebooted (up ${dur(cur.uptime)} when seen again)`);
  }
  if (prev.fw && cur.fw && prev.fw !== cur.fw) ev('firmware', `Master firmware changed ${prev.fw} → ${cur.fw}`);
  if (prev.bleFw && cur.bleFw && prev.bleFw !== cur.bleFw) ev('firmware', `Master BLE firmware changed ${prev.bleFw} → ${cur.bleFw}`);
  if (prev.uplink && cur.uplink && prev.uplink !== cur.uplink) ev('uplink', `Master uplink changed ${prev.uplink} → ${cur.uplink}`);

  const before = new Map(prev.endpoints.map((e) => [e.mac, e]));
  const now = new Map(cur.endpoints.map((e) => [e.mac, e]));
  for (const [mac, e] of now) {
    const label = e.name || mac;
    const p = before.get(mac);
    if (!p) {
      ev('ep-joined', `${label} joined the powerline network`, mac);
      continue;
    }
    if (hasLink(p) && !hasLink(e)) ev('link', `${label} lost its powerline link`, mac);
    if (!hasLink(p) && hasLink(e)) ev('link', `${label} powerline link restored`, mac);
    if (p.poeVolts !== undefined && e.poeVolts !== undefined && p.poeVolts !== e.poeVolts) {
      ev('poe', `${label} PoE changed ${poeLabel(p.poeVolts)} → ${poeLabel(e.poeVolts)}`, mac);
    }
    if (p.fw && e.fw && p.fw !== e.fw) ev('firmware', `${label} firmware changed ${p.fw} → ${e.fw}`, mac);
    if (p.eth && e.eth && p.eth !== e.eth) ev('ethernet', `${label} Ethernet link ${e.eth === 'On' ? 'up' : 'down'}`, mac);
  }
  for (const [mac, p] of before) {
    if (!now.has(mac)) ev('ep-left', `${p.name || mac} dropped off the powerline network`, mac);
  }
  return out;
}

export interface Condition {
  /** hours of recording this summary covers (up to 24) */
  windowHours: number;
  /** share of expected readings the master answered, or null while still too new */
  answeredPct: number | null;
  reboots: number;
  outages: number;
  endpointDrops: number;
  /** when the most recent recorded reboot was noticed */
  lastRebootSeen?: number;
}

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const num = (v: number | undefined) => (v === undefined ? null : v);

export interface SeriesPoint {
  /** [bucket start ms, tx Mbps, rx Mbps, tx SNR dB, rx SNR dB] — averages over the bucket */
  0: number;
  1: number | null;
  2: number | null;
  3: number | null;
  4: number | null;
}

export class HistoryStore {
  private state = new Map<string, Snapshot>(); // by master mac
  private ipToMac = new Map<string, string>();
  private firstSeen = new Map<string, number>(); // by master mac: when recording began
  private condCache = new Map<string, { at: number; value: Condition }>();

  constructor(
    readonly dir: string,
    readonly retentionDays: number,
  ) {
    fs.mkdirSync(dir, { recursive: true });
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      for (const s of j.snapshots ?? []) this.state.set(s.mac, s);
      for (const [ip, mac] of Object.entries(j.ips ?? {})) this.ipToMac.set(ip, mac as string);
      for (const [mac, t] of Object.entries(j.first ?? {})) this.firstSeen.set(mac, t as number);
    } catch {
      /* first run */
    }
  }

  /** Masters we have recorded before: address, MAC and last known name/firmware. */
  known(): { ip: string; mac: string; name?: string; fw?: string }[] {
    return [...this.ipToMac.entries()].map(([ip, mac]) => ({ ip, mac, name: this.state.get(mac)?.name, fw: this.state.get(mac)?.fw }));
  }

  macFor(ip: string): string | undefined {
    return this.ipToMac.get(ip);
  }

  last(mac: string): Snapshot | undefined {
    return this.state.get(mac);
  }

  private append(file: string, obj: unknown): void {
    fs.appendFileSync(path.join(this.dir, file), JSON.stringify(obj) + '\n');
  }

  addEvent(e: HistoryEvent): void {
    this.append('events.jsonl', e);
  }

  /** Store one reading and return the events it produced. */
  record(ip: string, snap: Snapshot): HistoryEvent[] {
    const events = diffEvents(this.state.get(snap.mac) ?? null, snap);
    this.append(`links-${dayOf(snap.t)}.jsonl`, {
      t: snap.t,
      m: snap.mac,
      e: snap.endpoints.map((e) => [e.mac, num(e.tx), num(e.rx), num(e.txSnr), num(e.rxSnr)]),
    });
    for (const e of events) this.addEvent(e);
    this.state.set(snap.mac, snap);
    this.ipToMac.set(ip, snap.mac);
    if (!this.firstSeen.has(snap.mac)) this.firstSeen.set(snap.mac, snap.t);
    try {
      fs.writeFileSync(
        path.join(this.dir, 'state.json'),
        JSON.stringify({
          snapshots: [...this.state.values()],
          ips: Object.fromEntries(this.ipToMac),
          first: Object.fromEntries(this.firstSeen),
        }),
      );
    } catch {
      /* best effort */
    }
    return events;
  }

  /** Bucketed link series for one master between two times. */
  query(mac: string, from: number, to: number, maxPoints = 240, minBucketMs = 60_000) {
    const bucketMs = Math.max(minBucketMs, Math.ceil((to - from) / maxPoints / 1000) * 1000);
    // per endpoint -> bucket index -> [sum, count] x 4 fields
    const acc = new Map<string, Map<number, number[]>>();
    for (let day = Date.parse(dayOf(from)); day <= to; day += 86_400_000) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.dir, `links-${dayOf(day)}.jsonl`), 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let row: any;
        try {
          row = JSON.parse(line);
        } catch {
          continue; // a torn last line
        }
        if (row.m !== mac || row.t < from || row.t > to) continue;
        const b = Math.floor((row.t - from) / bucketMs);
        for (const e of row.e ?? []) {
          let buckets = acc.get(e[0]);
          if (!buckets) acc.set(e[0], (buckets = new Map()));
          let a = buckets.get(b);
          if (!a) buckets.set(b, (a = [0, 0, 0, 0, 0, 0, 0, 0]));
          for (let i = 0; i < 4; i++) {
            const v = e[i + 1];
            if (typeof v === 'number') {
              a[i * 2] += v;
              a[i * 2 + 1]++;
            }
          }
        }
      }
    }
    const names = new Map((this.state.get(mac)?.endpoints ?? []).map((e) => [e.mac, e.name]));
    const avg = (a: number[], i: number) => (a[i * 2 + 1] ? Math.round((a[i * 2] / a[i * 2 + 1]) * 10) / 10 : null);
    const endpoints = [...acc.entries()]
      .map(([epMac, buckets]) => ({
        mac: epMac,
        name: names.get(epMac),
        points: [...buckets.entries()]
          .sort((x, y) => x[0] - y[0])
          .map(([b, a]) => [from + b * bucketMs, avg(a, 0), avg(a, 1), avg(a, 2), avg(a, 3)]),
      }))
      .sort((a, b) => (a.name ?? a.mac).localeCompare(b.name ?? b.mac));
    return { from, to, bucketMs, endpoints };
  }

  /** How many readings were stored for a master in a time window. */
  private sampleCount(mac: string, from: number, to: number): number {
    let n = 0;
    for (let day = Date.parse(dayOf(from)); day <= to; day += 86_400_000) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.dir, `links-${dayOf(day)}.jsonl`), 'utf8');
      } catch {
        continue;
      }
      const needle = `"m":"${mac}"`;
      for (const line of text.split('\n')) {
        if (!line.includes(needle)) continue;
        const t = Number(/"t":(\d+)/.exec(line)?.[1]);
        if (t >= from && t <= to) n++;
      }
    }
    return n;
  }

  /**
   * Last-24h condition summary: how many of the expected once-a-minute readings
   * the master actually answered, plus reboot / outage counts. Cached briefly.
   */
  condition(mac: string, intervalMs: number, now = Date.now()): Condition {
    const hit = this.condCache.get(mac);
    if (hit && now - hit.at < 60_000) return hit.value;
    const first = this.firstSeen.get(mac);
    const from = Math.max(now - 86_400_000, first ?? now);
    const expected = Math.floor((now - from) / intervalMs);
    const got = this.sampleCount(mac, from, now);
    const recent = this.events(mac, 500).filter((e) => e.t >= now - 86_400_000);
    const lastReboot = this.events(mac, 500).find((e) => e.kind === 'reboot');
    const value: Condition = {
      windowHours: Math.round(((now - from) / 3_600_000) * 10) / 10,
      // needs a few readings before a percentage means anything
      answeredPct: expected >= 5 ? Math.min(100, Math.round((got / expected) * 1000) / 10) : null,
      reboots: recent.filter((e) => e.kind === 'reboot').length,
      outages: recent.filter((e) => e.kind === 'unreachable').length,
      endpointDrops: recent.filter((e) => e.kind === 'ep-left' || (e.kind === 'link' && e.text.includes('lost'))).length,
      lastRebootSeen: lastReboot?.t,
    };
    this.condCache.set(mac, { at: now, value });
    return value;
  }

  /** Most recent events for one master, newest first. */
  events(mac: string, limit = 100): HistoryEvent[] {
    let text: string;
    try {
      text = fs.readFileSync(path.join(this.dir, 'events.jsonl'), 'utf8');
    } catch {
      return [];
    }
    const out: HistoryEvent[] = [];
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (!lines[i]) continue;
      try {
        const e = JSON.parse(lines[i]);
        if (e.m === mac) out.push(e);
      } catch {
        /* torn line */
      }
    }
    return out;
  }

  /** Delete day files past the retention window. */
  prune(now = Date.now()): void {
    const cutoff = dayOf(now - this.retentionDays * 86_400_000);
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^links-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && m[1] < cutoff) fs.rmSync(path.join(this.dir, f), { force: true });
    }
  }
}

export interface SamplerOptions {
  store: HistoryStore;
  intervalMs: number;
  /** IPs to read this round (signed-in masters) */
  targets: () => string[];
  /** read plclinkquality; resolve with the parsed JSON, or null if unreachable/refused */
  read: (ip: string) => Promise<any | null>;
  log?: (msg: string) => void;
}

/** Start the once-a-minute sampler. Returns a stop function. */
export function startSampler(o: SamplerOptions): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const failing = new Map<string, { since: number; count: number; reported: boolean }>();
  let lastPrune = 0;

  const round = async () => {
    for (const ip of o.targets()) {
      if (stopped) return;
      const t = Date.now();
      let json: any | null = null;
      try {
        json = await o.read(ip);
      } catch {
        json = null;
      }
      const snap = json ? snapshotFrom(json, t) : null;
      const mac = snap?.mac ?? o.store.macFor(ip);
      if (!snap) {
        // Report "unreachable" on the second miss in a row, so one blip isn't an event.
        const f = failing.get(ip) ?? { since: t, count: 0, reported: false };
        f.count++;
        if (f.count >= 2 && !f.reported && mac) {
          o.store.addEvent({ t: f.since, m: mac, kind: 'unreachable', text: 'Master unreachable' });
          f.reported = true;
        }
        failing.set(ip, f);
        continue;
      }
      const f = failing.get(ip);
      if (f?.reported) {
        o.store.addEvent({ t, m: snap.mac, kind: 'reachable', text: `Master reachable again after ${dur((t - f.since) / 1000)}` });
      }
      failing.delete(ip);
      const events = o.store.record(ip, snap);
      for (const e of events) o.log?.(`[history] ${e.text}`);
    }
    if (Date.now() - lastPrune > 6 * 3_600_000) {
      lastPrune = Date.now();
      try {
        o.store.prune();
      } catch {
        /* best effort */
      }
    }
  };

  const loop = async () => {
    const started = Date.now();
    try {
      await round();
    } catch (e) {
      o.log?.(`[history] sampler error: ${String(e)}`);
    }
    if (!stopped) timer = setTimeout(loop, Math.max(1000, o.intervalMs - (Date.now() - started)));
  };
  timer = setTimeout(loop, 3000); // give discovery a moment after startup
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
