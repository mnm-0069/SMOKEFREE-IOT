import { readFileSync } from 'node:fs';
import type { CsvWindowInfo, TelemetryCsvExporter } from './export.js';

type Log = (message: string, level?: 'info' | 'error' | 'warning') => void;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CsvPushClient {
  private inFlight = new Set<string>();

  constructor(private readonly endpoint: string, private readonly token: string, private readonly exporter: TelemetryCsvExporter, private readonly log: Log) {
    if (!endpoint || !token) throw new Error('CSV_PUSH_URL and CSV_PUSH_TOKEN must both be set to enable teammate delivery');
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('CSV_PUSH_URL must use HTTP or HTTPS');
  }

  retryPending() {
    for (const info of this.exporter.listCompleted()) if (info.deliveryStatus !== 'delivered') {
      const file = this.exporter.completedFile(info.filename);
      if (file) this.enqueue(file.info, file.path);
    }
  }

  enqueue(info: CsvWindowInfo, path: string) {
    if (this.inFlight.has(info.filename)) return;
    this.inFlight.add(info.filename);
    this.exporter.markDelivery(info.filename, 'pending');
    void this.deliver(info, path).finally(() => this.inFlight.delete(info.filename));
  }

  private async deliver(info: CsvWindowInfo, path: string) {
    const csv = readFileSync(path, 'utf8');
    const delays = [0, 2000, 5000];
    let lastError = 'Unknown upload error';
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt]) await wait(delays[attempt]!);
      try {
        const response = await fetch(this.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.token}`,
            'content-type': 'text/csv; charset=utf-8',
            'x-file-name': info.filename,
            'x-window-id': info.windowId,
            'x-window-start': info.startedAt,
            'x-window-end': info.endedAt,
            'x-row-count': String(info.rows),
          },
          body: csv,
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`Receiver returned HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
        this.exporter.markDelivery(info.filename, 'delivered');
        this.log(`CSV delivered to teammate: ${info.filename} (${info.rows} rows, ${info.bytes} bytes)`);
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    this.exporter.markDelivery(info.filename, 'failed', lastError);
    this.log(`CSV delivery failed after 3 attempts; local file retained at ${path}: ${lastError}`, 'error');
  }
}
