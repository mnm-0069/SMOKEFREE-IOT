import express from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { parseTelemetry, TelemetryEngine } from './telemetry.js';
import { EventDetector, HistoryStore } from './history.js';
import { connectSerial, isWristbandPort, listSerialPorts } from './serial.js';
import { DEMO_SCENARIOS, isDemoScenario, makeDemoTelemetry, type DemoScenario } from './demo.js';
import { defaultWeights } from './scoring/probability.js';
import type { Mode, ProcessedTelemetry, Weights } from './types.js';
import { TelemetryCsvExporter } from './export.js';
import { CsvPushClient } from './csv-push.js';
import { resolve } from 'node:path';
import { HighScoreEpisodeTracker, HighScoreEventStore, LastKnownGpsStore } from './high-score.js';
import { validDeviceAuthorization } from './wifi-ingest.js';

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });
const deviceTransport = process.env.DEVICE_TRANSPORT || 'auto';
if (!['serial', 'wifi', 'auto'].includes(deviceTransport)) throw new Error('DEVICE_TRANSPORT must be serial, wifi or auto');
const wifiIngestToken = process.env.WIFI_INGEST_TOKEN || '';
const isAllowedDashboardOrigin = (origin: string) => {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' || url.port !== '5173') return false;
    const host = url.hostname;
    if (host === 'localhost' || host === '127.0.0.1') return true;
    const octets = host.split('.').map(Number);
    if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
    return octets[0] === 10 || octets[0] === 192 && octets[1] === 168 ||
      octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
  } catch { return false; }
};
app.use(cors({ origin: (origin, callback) => callback(null, !origin || isAllowedDashboardOrigin(origin)) }));
app.use(express.json({ limit: '100kb' }));
const history = new HistoryStore();
const highScoreThreshold = Number(process.env.HIGH_SCORE_THRESHOLD) || 70;
const highScoreStore = new HighScoreEventStore(resolve(process.cwd(), process.env.HIGH_SCORE_STORE_FILE || 'data/live-high-score-events.json'), highScoreThreshold);
const highScoreTracker = new HighScoreEpisodeTracker(highScoreStore);
const lastKnownGpsStore = new LastKnownGpsStore(resolve(process.cwd(), process.env.LAST_KNOWN_GPS_FILE || 'data/last-known-gps.json'));
const engines: Record<Mode, TelemetryEngine> = { demo: new TelemetryEngine(history), live: new TelemetryEngine(history, highScoreTracker, lastKnownGpsStore) };
let mode: Mode = 'demo', scenario: DemoScenario = 'normal';
let port: Awaited<ReturnType<typeof connectSerial>> | null = null;
let selectedPort: string | undefined;
let serialError: string | null = null, connecting = false;
let packetCount = 0, packetRate = 0, lastPacketAt: string | null = null;
let wifiLastPacketAtMs = 0;
let activeInputTransport: 'serial' | 'wifi' | null = null;
const packetRateWindow: { at: number; count: number }[] = [];
const logs: { time: string; message: string; level: string }[] = [];
function broadcast(value: unknown) { const data = JSON.stringify(value); for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(data); }
function log(message: string, level = 'info') {
  const entry = { time: new Date().toISOString(), message, level };
  logs.unshift(entry); logs.splice(200); console.log(`[${level}] ${message}`); broadcast({ type: 'log', entry });
}
let csvPush: CsvPushClient | null = null;
const exporter = new TelemetryCsvExporter({
  directory: process.env.CSV_EXPORT_DIR || resolve(process.cwd(), 'exports'),
  windowMs: Number(process.env.CSV_WINDOW_MS) || 5 * 60_000,
  includeGpsCoordinates: process.env.CSV_INCLUDE_GPS === 'true',
  onCompleted: (info, path) => csvPush?.enqueue(info, path),
});
const pushUrl = process.env.CSV_PUSH_URL || '';
const pushToken = process.env.CSV_PUSH_TOKEN || '';
if (pushUrl || pushToken) {
  csvPush = new CsvPushClient(pushUrl, pushToken, exporter, log);
  csvPush.retryPending();
}
function sendTelemetry(value: unknown) {
  packetCount++; lastPacketAt = new Date().toISOString();
  if (mode === 'live' && value && typeof value === 'object' && (value as { type?: string }).type === 'telemetry') {
    try { exporter.append(value as ProcessedTelemetry); }
    catch (error) { log(`CSV export write failed: ${error instanceof Error ? error.message : String(error)}`, 'error'); }
  }
  broadcast(value);
}
function activeEngine() { return engines[mode]; }
function publicStatus() {
  const wifiFresh = wifiLastPacketAtMs > 0 && Date.now() - wifiLastPacketAtMs < 2500;
  const activeTransport = mode !== 'live' ? 'waiting' : wifiFresh ? 'wifi' : port?.isOpen ? 'serial' : activeInputTransport ?? 'waiting';
  const connected = mode === 'live' && (wifiFresh || !!port?.isOpen);
  return { mode, scenario, connected, transportMode: deviceTransport, activeTransport,
    connecting: deviceTransport === 'wifi' ? false : connecting,
    serialPort: deviceTransport === 'wifi' ? null : port?.path ?? selectedPort ?? null,
    serialError: deviceTransport === 'wifi' || wifiFresh ? null : serialError, packetRate, lastPacketAt };
}

app.get('/api/health', (_req, res) => {
  const latest = activeEngine().latest;
  res.json({ ...publicStatus(), schemaVersion: 2, probability: latest?.probability ?? null, confidence: latest?.confidence ?? 0,
    sensors: latest?.sensors ?? null, configuredWeights: latest?.configuredWeights ?? activeEngine().weights,
    effectiveWeights: latest?.effectiveWeights ?? { motion: 0, smoke: 0, heart: 0, location: 0 }, latest });
});
app.post('/api/device/telemetry', (req, res) => {
  if (deviceTransport === 'serial') return res.status(503).json({ error: 'Wi-Fi telemetry is disabled; set DEVICE_TRANSPORT=auto or wifi and restart the backend.' });
  if (!wifiIngestToken) return res.status(503).json({ error: 'Set WIFI_INGEST_TOKEN before accepting wristband data.' });
  if (!validDeviceAuthorization(req.get('authorization'), wifiIngestToken)) return res.status(401).json({ error: 'Unauthorized device' });
  if (mode !== 'live') return res.status(409).json({ error: 'Switch the dashboard/backend to Live mode before sending device telemetry.' });
  try {
    const raw = parseTelemetry(JSON.stringify(req.body));
    // In auto mode the board may still be streaming the same packets over USB.
    // Switch sources before processing Wi-Fi data and ignore anything already read
    // from USB so a transport handoff cannot reset the temporal scoring state.
    wifiLastPacketAtMs = Date.now();
    if (deviceTransport === 'auto' && port?.isOpen) closePort();
    const previous = engines.live.latest;
    if (previous && (raw.seq <= previous.raw.seq || raw.timestampMs <= previous.deviceTimestampMs)) {
      activeInputTransport = 'wifi';
      return res.status(202).json({ ok: true, seq: raw.seq, skipped: true });
    }
    const processed = engines.live.process(raw, 'live');
    activeInputTransport = 'wifi';
    sendTelemetry(processed);
    res.status(202).json({ ok: true, seq: raw.seq, receivedAt: processed.receivedAt });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid telemetry packet';
    log(`Rejected Wi-Fi telemetry: ${message}`, 'warning');
    res.status(400).json({ error: message });
  }
});
app.get('/api/ports', async (_req, res) => { try { res.json(await listSerialPorts()); } catch (error) { res.status(500).json({ error: String(error) }); } });
app.get('/api/demo/scenarios', (_req, res) => res.json({ selected: scenario, scenarios: DEMO_SCENARIOS }));
app.post('/api/mode', async (req, res) => {
  const next = req.body?.mode;
  if (next !== 'demo' && next !== 'live') return res.status(400).json({ error: 'mode must be demo or live' });
  if (req.body?.serialPort !== undefined && typeof req.body.serialPort !== 'string') return res.status(400).json({ error: 'serialPort must be a string' });
  selectedPort = typeof req.body?.serialPort === 'string' && req.body.serialPort.length ? req.body.serialPort : undefined;
  await setMode(next); res.json({ ...publicStatus(), latest: activeEngine().latest });
});
app.post('/api/weights', (req, res) => {
  const w = req.body as Weights;
  if (!w || ['motion', 'smoke', 'heart', 'location'].some((key) => !Number.isFinite(w[key as keyof Weights]) || w[key as keyof Weights] < 0) || Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - 100) > 0.001) return res.status(400).json({ error: 'Configured weights must be non-negative and total exactly 100' });
  for (const engine of Object.values(engines)) engine.setWeights(w);
  broadcast({ type: 'weights', latest: activeEngine().latest }); res.json({ configuredWeights: w, latest: activeEngine().latest });
});
app.post('/api/demo/scenario', (req, res) => {
  if (!isDemoScenario(req.body?.scenario)) return res.status(400).json({ error: 'Unknown demo scenario', scenarios: DEMO_SCENARIOS });
  if (mode !== 'demo') return res.status(409).json({ error: 'Switch to demo mode before changing the demo scenario' });
  scenario = req.body.scenario; resetDemo(); log(`SIMULATED scenario selected: ${scenario}`); res.json({ scenario, latest: activeEngine().latest });
});
app.post('/api/demo/reset', (_req, res) => { if (mode !== 'demo') return res.status(409).json({ error: 'Switch to demo mode before resetting demo data' }); resetDemo(); res.json({ ok: true, scenario }); });
app.post('/api/smoke/recalibrate', (_req, res) => { activeEngine().resetSmokeBaseline(); log('MQ-2 baseline calibration restarted'); res.json({ ok: true }); });
app.post('/api/heart/recalibrate', (_req, res) => { activeEngine().resetHeartBaseline(); log('Heart baseline calibration restarted'); res.json({ ok: true }); });
app.post('/api/baseline/reset', (_req, res) => { activeEngine().resetSmokeBaseline(); log('MQ-2 baseline calibration restarted'); res.json({ ok: true }); });
app.get('/api/telemetry', (req, res) => { const seconds = Math.max(1, Math.min(600, Number(req.query.seconds) || 60)); res.json(history.listTelemetry(Date.now() - seconds * 1000, mode).reverse()); });
app.get('/api/exports', (_req, res) => res.json({ active: exporter.isActive, current: exporter.currentWindow(), completed: exporter.listCompleted() }));
app.get('/api/events', (req, res) => {
  const hours = Math.max(1, Math.min(720, Number(req.query.hours) || 24));
  const modeFilter = req.query.mode === 'demo' || req.query.mode === 'live' ? req.query.mode : undefined;
  const status = ['candidate', 'confirmed', 'false-positive', 'dismissed'].includes(String(req.query.status)) ? String(req.query.status) as 'candidate' | 'confirmed' | 'false-positive' | 'dismissed' : undefined;
  res.json(history.listEvents(Date.now() - hours * 3600000, modeFilter, status));
});
app.get('/api/heatmap/events', (_req, res) => res.json({ threshold: highScoreStore.threshold, events: highScoreStore.list() }));
app.get('/api/history', (req, res) => { const hours = Math.max(1, Math.min(720, Number(req.query.hours) || 24)); res.json(history.listEvents(Date.now() - hours * 3600000)); });
app.post('/api/events/:id/review', (req, res) => {
  const status = req.body?.status;
  if (!['confirmed', 'false-positive', 'dismissed'].includes(status)) return res.status(400).json({ error: 'status must be confirmed, false-positive or dismissed' });
  const event = history.reviewEvent(req.params.id, status);
  if (!event) return res.status(404).json({ error: 'Event not found' });
  log(`Event ${event.id} reviewed: ${status}`); broadcast({ type: 'event:reviewed', event }); res.json(event);
});
app.get('/api/logs', (_req, res) => res.json(logs));

async function setMode(next: Mode) {
  if (next === mode && next === 'demo') return;
  if (next === mode && next === 'live' && port?.isOpen && (!selectedPort || port.path === selectedPort)) return;
  if (mode === 'live' && next !== 'live') {
    highScoreTracker.finish();
    try { exporter.stop(); } catch (error) { log(`CSV window close failed: ${String(error)}`, 'error'); }
  }
  closePort(); mode = next; serialError = null; connecting = false; wifiLastPacketAtMs = 0; activeInputTransport = null;
  activeEngine().resetTemporalState(); packetRate = 0; packetCount = 0; packetRateWindow.length = 0; lastPacketAt = null;
  log(`Mode changed to ${next.toUpperCase()}${next === 'demo' ? ' · SIMULATED' : ''}`);
  if (next === 'live') {
    try { exporter.start(); } catch (error) { log(`CSV export could not start: ${error instanceof Error ? error.message : String(error)}`, 'error'); }
    await attemptSerialConnection();
  }
  broadcast({ type: 'status', ...publicStatus(), latest: activeEngine().latest });
}
function closePort() {
  if (!port) return;
  const closing = port; port = null; activeInputTransport = null;
  try { closing.close(); } catch (error) { log(`Serial close warning: ${String(error)}`, 'warning'); }
}
async function attemptSerialConnection() {
  const wifiFresh = wifiLastPacketAtMs > 0 && Date.now() - wifiLastPacketAtMs < 2500;
  if (deviceTransport === 'wifi' || deviceTransport === 'auto' && wifiFresh || connecting || mode !== 'live' || port?.isOpen) return;
  connecting = true;
  try {
    const available = await listSerialPorts();
    if (selectedPort && !available.some((item) => item.path === selectedPort)) throw new Error(`Selected serial port ${selectedPort} is not available`);
    const candidate = selectedPort ?? process.env.SERIAL_PORT ?? available.find(isWristbandPort)?.path;
    if (!candidate) throw new Error('No USB serial port detected; connect the wristband or choose a port');
    port = await connectSerial(engines.live, 'live', (value) => {
      if (deviceTransport === 'auto' && wifiLastPacketAtMs > 0 && Date.now() - wifiLastPacketAtMs < 2500) return;
      activeInputTransport = 'serial';
      sendTelemetry(value);
    }, log, candidate);
    serialError = null;
  } catch (error) {
    serialError = error instanceof Error ? error.message : String(error);
    log(`Serial connection failed: ${serialError}`, 'error');
  } finally { connecting = false; broadcast({ type: 'status', ...publicStatus(), latest: activeEngine().latest }); }
}
function resetDemo() {
  const oldWeights = engines.demo.weights;
  engines.demo = new TelemetryEngine(history); engines.demo.setWeights(oldWeights); history.clearMode('demo');
}

const demoStartedAt = Date.now(); let sequence = 0;
const demoTimer = setInterval(() => {
  if (mode !== 'demo') return;
  const timestampMs = Date.now() - demoStartedAt;
  const raw = makeDemoTelemetry(sequence++, timestampMs, scenario);
  sendTelemetry(engines.demo.process(raw, 'demo'));
}, 40);
const rateTimer = setInterval(() => {
  packetRateWindow.push({ at: Date.now(), count: packetCount }); packetCount = 0;
  while (packetRateWindow.length > 5) packetRateWindow.shift();
  const samples = packetRateWindow.reduce((sum, sample) => sum + sample.count, 0);
  packetRate = Math.round(samples / Math.max(1, packetRateWindow.length));
  const status = publicStatus();
  broadcast({ type: 'metrics', packetRate, lastPacketAt, connected: status.connected,
    transportMode: status.transportMode, activeTransport: status.activeTransport, serialError: status.serialError });
}, 1000);
const staleTimer = setInterval(() => { const latest = activeEngine().refreshConfidence(); if (latest) broadcast(latest); }, 500);
const serialRetry = setInterval(() => { if (mode === 'live' && (!port || !port.isOpen)) void attemptSerialConnection(); }, 5000);
wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: 'status', ...publicStatus(), latest: activeEngine().latest }));
  if (activeEngine().latest) socket.send(JSON.stringify(activeEngine().latest));
  socket.on('message', async (message) => {
    try {
      const data = JSON.parse(message.toString());
      if (data.type === 'mode' && (data.mode === 'demo' || data.mode === 'live')) await setMode(data.mode);
      else if (data.type === 'scenario' && isDemoScenario(data.scenario) && mode === 'demo') { scenario = data.scenario; resetDemo(); }
      else if (data.type === 'weights' && data.weights) {
        const w = data.weights as Weights;
        if (Object.values(w).every((value) => Number.isFinite(value) && value >= 0) && Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - 100) < 0.001) for (const engine of Object.values(engines)) engine.setWeights(w);
      }
    } catch (error) { log(`Malformed WebSocket command: ${String(error)}`, 'error'); }
  });
});
const portNumber = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1';
server.listen(portNumber, host, () => log(`Wristband V2 API and WebSocket listening on http://${host}:${portNumber}`));
function shutdown() {
  clearInterval(demoTimer); clearInterval(rateTimer); clearInterval(staleTimer); clearInterval(serialRetry);
  highScoreTracker.finish();
  try { exporter.stop(); } catch (error) { log(`CSV export shutdown warning: ${String(error)}`, 'warning'); }
  closePort();
  wss.close(); server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
