/**
 * Derived health checks and firmware status, computed from what the master
 * already reports (no extra device commands).
 */
import type { Endpoint, MasterInfo } from './api';

export interface Note {
  level: 'warn' | 'info';
  text: string;
}

export function cmpVer(a: string, b: string): number {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

export type FwStatus = 'current' | 'behind' | 'ahead';

/** How a running version compares to the newest image in the archive. */
export function fwStatus(running?: string, archive?: string): FwStatus | null {
  if (!running || !archive || !/^\d+(\.\d+)*$/.test(running.trim())) return null;
  const c = cmpVer(running.trim(), archive);
  return c === 0 ? 'current' : c < 0 ? 'behind' : 'ahead';
}

export const FW_LABEL: Record<FwStatus, string> = {
  current: 'up to date',
  behind: 'update available',
  ahead: 'newer than archive',
};

const mbps = (v?: string) => (v !== undefined && v !== '' && !isNaN(Number(v)) ? Number(v) : undefined);

export function masterNotes(info: MasterInfo | null): Note[] {
  if (!info) return [];
  const notes: Note[] = [];
  if (info.ethStatus === 'On') {
    const speed = mbps(info.ethSpeed);
    if (speed !== undefined && speed < 100) {
      notes.push({
        level: 'warn',
        text: `Uplink negotiated at only ${speed} Mbps. Every endpoint shares this link — check the cable and the switch port it plugs into.`,
      });
    }
    if (info.ethDuplex?.toLowerCase() === 'half') {
      notes.push({ level: 'warn', text: 'Uplink is running half duplex, which usually means a cable or negotiation fault.' });
    }
  }
  return notes;
}

export function endpointNotes(ep: Endpoint): Note[] {
  const notes: Note[] = [];
  const tx = ep.linkTx ?? 0, rx = ep.linkRx ?? 0;

  if (ep.snr !== undefined && ep.snr < 10) {
    notes.push({
      level: 'warn',
      text: `Weak powerline signal (SNR ${ep.snr} dB). Try a different outlet or circuit, and avoid power strips and surge protectors.`,
    });
  }
  if (tx > 0 && rx > 0 && Math.max(tx, rx) / Math.min(tx, rx) >= 1.5) {
    notes.push({
      level: 'warn',
      text: `Asymmetric link: ${tx}↑ / ${rx}↓ Mbps. One direction is much noisier than the other.`,
    });
  }
  if (ep.ethStatus === 'On') {
    const speed = mbps(ep.ethSpeed);
    if (speed !== undefined && speed < 100) {
      notes.push({ level: 'warn', text: `Attached device linked at only ${speed} Mbps — check its cable.` });
    }
    if (ep.ethDuplex?.toLowerCase() === 'half') {
      notes.push({ level: 'warn', text: 'Ethernet port is running half duplex, which usually means a cable or negotiation fault.' });
    }
  } else if (ep.ethStatus === 'Off' && (ep.poeVolts ?? 0) > 0) {
    notes.push({ level: 'info', text: `PoE is on (${ep.poeVolts}V) but nothing is linked on the Ethernet port.` });
  }
  return notes;
}
