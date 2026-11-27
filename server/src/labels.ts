/**
 * What is plugged into each adapter. The master's firmware doesn't report the
 * attached device, so this is the user's own note per endpoint: free text and,
 * optionally, the MAC of a device picked from the network list (its current IP
 * is then looked up live).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface EndpointLabel {
  note?: string;
  deviceMac?: string;
}

const MAC_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;

export class LabelStore {
  private labels = new Map<string, EndpointLabel>(); // by endpoint MAC (upper-case)
  private file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'labels.json');
    try {
      for (const [mac, l] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))) {
        this.labels.set(mac, l as EndpointLabel);
      }
    } catch {
      /* none saved yet */
    }
  }

  all(): Record<string, EndpointLabel> {
    return Object.fromEntries(this.labels);
  }

  /** Save (or, when both fields are empty, clear) a label. Returns an error message for bad input. */
  set(endpointMac: string, input: { note?: unknown; deviceMac?: unknown }): string | null {
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, 80) : '';
    const deviceMac = typeof input.deviceMac === 'string' ? input.deviceMac.trim().toUpperCase() : '';
    if (deviceMac && !MAC_RE.test(deviceMac)) return 'invalid device MAC';
    const key = endpointMac.toUpperCase();
    if (!note && !deviceMac) this.labels.delete(key);
    else this.labels.set(key, { ...(note ? { note } : {}), ...(deviceMac ? { deviceMac } : {}) });
    fs.writeFileSync(this.file, JSON.stringify(this.all(), null, 2));
    return null;
  }
}
