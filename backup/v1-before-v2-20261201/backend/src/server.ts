import express from 'express';
import cors from 'cors';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { TelemetryEngine } from './telemetry.js';
import { EventDetector, HistoryStore } from './history.js';
import { connectSerial, isWristbandPort, listSerialPorts } from './serial.js';
import { DEMO_SCENARIOS, isDemoScenario, makeDemoTelemetry, type DemoScenario } from './demo.js';
import { defaultWeights } from './scoring/probability.js';
import type { Mode, Weights } from './types.js';

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });
const allowedOrigins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173']);
app.use(cors({ origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)) }));
app.use(express.json({ limit: '100kb' }));
const history = new HistoryStore();
const engines: Record<Mode, TelemetryEngine> = { demo: new TelemetryEngine(history), live: new TelemetryEngine(history) };
let mode: Mode = 'demo', scenario: DemoScenario = 'normal';
let port: Awaited<ReturnType<typeof connectSerial>> | null = null;
let selectedPort: string | undefined;
let serialError: string | null = null, connecting = false;
let packetCount = 0, packetRate = 0, lastPacketAt: string | null = null;
const logs: { time: string; message: string; level: string }[] = [];
function broadcast(value: unknown) { const data = JSON.stringify(value); for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(data); }
function log(message: string, level = 'info') {
  const entry = { time: new Date().toISOString(), message, level };
  logs.unshift(entry); logs.splice(200); console.log(`[${level}] ${message}`); broadcast({ type: 'log', entry });
}
function sendTelemetry(value: unknown) { packetCount++; lastPacketAt = new Date().toISOString(); broadcast(value); }
function activeEngine() { return engines[mode]; }
function publicStatus() { return { mode, scenario, connected: mode === 'live' && !!port?.isOpen, connecting, serialPort: port?.path ?? selectedPort ?? null, serialError, packetRate, lastPacketAt }; }

app.get('/api/health', (_req, res) => {
  const latest = activeEngine().latest;
  res.json({ ...publicStatus(), schemaVersion: 2, probability: latest?.probability ?? null, confidence: latest?.confidence ?? 0,
    sensors: latest?.sensors ?? null, configuredWeights: latest?.configuredWeights ?? activeEngine().weights,
    effectiveWeights: latest?.effectiveWeights ?? { motion: 0, smoke: 0, heart: 0, location: 0 }, latest });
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
app.get('/api/events', (req, res) => {
  const hours = Math.max(1, Math.min(720, Number(req.query.hours) || 24));
  const modeFilter = req.query.mode === 'demo' || req.query.mode === 'live' ? req.query.mode : undefined;
  const status = ['candidate', 'confirmed', 'false-positive', 'dismissed'].includes(String(req.query.status)) ? String(req.query.status) as 'candidate' | 'confirmed' | 'false-positive' | 'dismissed' : undefined;
  res.json(history.listEvents(Date.now() - hours * 3600000, modeFilter, status));
});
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
  closePort(); mode = next; serialError = null; connecting = false;
  activeEngine().resetTemporalState(); packetRate = 0; packetCount = 0; lastPacketAt = null;
  log(`Mode changed to ${next.toUpperCase()}${next === 'demo' ? ' · SIMULATED' : ''}`);
  if (next === 'live') await attemptSerialConnection();
  broadcast({ type: 'status', ...publicStatus(), latest: activeEngine().latest });
}
function closePort() {
  if (!port) return;
  const closing = port; port = null;
  try { closing.close(); } catch (error) { log(`Serial close warning: ${String(error)}`, 'warning'); }
}
async function attemptSerialConnection() {
  if (connecting || mode !== 'live' || port?.isOpen) return;
  connecting = true;
  try {
    const available = await listSerialPorts();
    if (selectedPort && !available.some((item) => item.path === selectedPort)) throw new Error(`Selected serial port ${selectedPort} is not available`);
    const candidate = selectedPort ?? process.env.SERIAL_PORT ?? available.find(isWristbandPort)?.path;
    if (!candidate) throw new Error('No USB serial port detected; connect the wristband or choose a port');
    port = await connectSerial(engines.live, 'live', sendTelemetry, log, candidate);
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
const rateTimer = setInterval(() => { packetRate = packetCount; packetCount = 0; broadcast({ type: 'metrics', packetRate, lastPacketAt }); }, 1000);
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
server.listen(portNumber, '127.0.0.1', () => log(`Wristband V2 API and WebSocket listening on http://127.0.0.1:${portNumber}`));
function shutdown() {
  clearInterval(demoTimer); clearInterval(rateTimer); clearInterval(staleTimer); clearInterval(serialRetry); closePort();
  wss.close(); server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
