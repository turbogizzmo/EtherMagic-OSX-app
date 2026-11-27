/**
 * Direct readings from the powerline chips (Qualcomm QCA7500), which know more
 * than the master's own API exposes: each chip's bridged address (a device
 * behind the adapter) and per-link block error counters.
 *
 * These are HomePlug AV management frames, which need root to send. The
 * dashboard therefore calls a small root-owned wrapper through `sudo -n`; the
 * wrapper (tools/plc-helper/plc-query) only issues read-only queries. Without
 * the helper installed this module simply reports "not available".
 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const HELPER = '/Library/EtherMagicPLC/plc-query';
const enabled = () => process.env.PLC_HELPER !== '0';

export interface Counters {
  /** physical blocks delivered / failed since the chip's counters were last cleared */
  pass: number;
  fail: number;
  /** fail / (pass + fail), percent */
  errPct: number;
  /** the same ratio over the time since the dashboard's previous reading, when enough traffic flowed */
  recentErrPct?: number;
}

export interface Station {
  /** true for the chip nearest this computer (the one that answered locally) */
  local: boolean;
  /** CCO = the network's coordinator, STA = an ordinary station */
  role: string;
  tei: number;
  mac: string;
  /** one address the chip is bridging for */
  bridged?: string;
  /** true when that address is just the adapter's own internal one (chip MAC + 1) */
  bridgedIsOwn?: boolean;
  txMbps?: number;
  rxMbps?: number;
  chipset?: string;
  firmware?: string;
  /** link counters between the local chip and this station */
  tx?: Counters;
  rx?: Counters;
}

const macInt = (m: string) => parseInt(m.replace(/:/g, ''), 16);

/** Parse `plcstat -t` output. */
export function parseTopology(text: string): Station[] {
  const out: Station[] = [];
  const row = /^\s*(LOC|REM)\s+(\S+)\s+(\d+)\s+([0-9A-F:]{17})\s+([0-9A-F:]{17})\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/i;
  for (const line of text.split('\n')) {
    const m = row.exec(line);
    if (!m) continue;
    const mac = m[4].toUpperCase();
    // A second query running at the same time makes every chip answer twice.
    if (out.some((s) => s.mac === mac)) continue;
    const bda = m[5].toUpperCase();
    const n = (v: string) => (/^\d+$/.test(v) ? Number(v) : undefined);
    const none = bda === '00:00:00:00:00:00' || bda === 'FF:FF:FF:FF:FF:FF';
    out.push({
      local: m[1].toUpperCase() === 'LOC',
      role: m[2].toUpperCase(),
      tei: Number(m[3]),
      mac,
      bridged: none ? undefined : bda,
      bridgedIsOwn: none ? undefined : macInt(bda) === macInt(mac) + 1,
      txMbps: n(m[6]),
      rxMbps: n(m[7]),
      chipset: m[8],
      firmware: m[9],
    });
  }
  return out;
}

/** Parse the TX / RX rows of `plcstat -d both` output. */
export function parseLinkStats(text: string): { tx?: Counters; rx?: Counters } {
  const out: { tx?: Counters; rx?: Counters } = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(TX|RX)\s+(\d+)\s+(\d+)\s+([\d.]+)%/.exec(line);
    if (!m) continue;
    const pass = Number(m[2]);
    const fail = Number(m[3]);
    const total = pass + fail;
    out[m[1] === 'TX' ? 'tx' : 'rx'] = { pass, fail, errPct: total ? Math.round((fail / total) * 1000) / 10 : 0 };
  }
  return out;
}

function query(args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('/usr/bin/sudo', ['-n', HELPER, ...args], { timeout: 8000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: err ? String(stderr || err.message) : stdout });
    });
  });
}

export type PlcResult =
  | { available: false; reason: 'disabled' | 'not-installed' | 'not-permitted' | 'no-answer'; detail?: string }
  | { available: true; iface: string; at: number; stations: Station[] };

let cache: { key: string; at: number; value: PlcResult } | null = null;
// previous counters per link, to turn lifetime totals into a recent error rate
const previous = new Map<string, { tx?: Counters; rx?: Counters }>();

function withRecent(cur: Counters | undefined, prev: Counters | undefined): Counters | undefined {
  if (!cur || !prev) return cur;
  const dPass = cur.pass - prev.pass;
  const dFail = cur.fail - prev.fail;
  // counters went backwards (cleared / chip reset) or too little traffic to judge
  if (dPass < 0 || dFail < 0 || dPass + dFail < 200) return cur;
  return { ...cur, recentErrPct: Math.round((dFail / (dPass + dFail)) * 1000) / 10 };
}

let inFlight: Promise<PlcResult> | null = null;

/**
 * Read the powerline network as seen from the chip nearest this computer.
 * Only one read runs at a time: overlapping queries on the same interface hear
 * each other's replies, so concurrent callers share the read in progress.
 */
export function readPlc(iface: string | undefined): Promise<PlcResult> {
  if (inFlight) return inFlight;
  inFlight = readPlcOnce(iface).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function readPlcOnce(iface: string | undefined): Promise<PlcResult> {
  if (!enabled()) return { available: false, reason: 'disabled' };
  if (!fs.existsSync(HELPER)) return { available: false, reason: 'not-installed' };
  if (!iface || !/^[a-z]+[0-9]+$/.test(iface)) return { available: false, reason: 'no-answer', detail: 'no usable network interface' };
  if (cache && cache.key === iface && Date.now() - cache.at < 20_000) return cache.value;

  const topo = await query(['topology', iface]);
  let value: PlcResult;
  if (!topo.ok) {
    value = /password is required|not allowed|sudoers/i.test(topo.out)
      ? { available: false, reason: 'not-permitted' }
      : { available: false, reason: 'no-answer', detail: topo.out.trim().split('\n')[0] };
  } else {
    const stations = parseTopology(topo.out);
    if (stations.length === 0) {
      value = { available: false, reason: 'no-answer', detail: 'no powerline chip answered on this network segment' };
    } else {
      for (const s of stations) {
        if (s.local) continue;
        const res = await query(['stats', iface, 'local', s.mac]);
        if (!res.ok) continue;
        const cur = parseLinkStats(res.out);
        const prev = previous.get(s.mac);
        s.tx = withRecent(cur.tx, prev?.tx);
        s.rx = withRecent(cur.rx, prev?.rx);
        previous.set(s.mac, cur);
      }
      value = { available: true, iface, at: Date.now(), stations };
    }
  }
  cache = { key: iface, at: Date.now(), value };
  return value;
}
