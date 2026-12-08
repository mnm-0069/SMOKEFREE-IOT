import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertCircle, Check, ChevronDown, CircleHelp, Clock3, Cloud, Download, Flame, HeartPulse, MapPin, RotateCcw, Usb, Wifi, WifiOff, Zap } from './icons';
import { CircleMarker, MapContainer, TileLayer, Tooltip, useMap } from 'react-leaflet';
import { HeatLayer } from 'leaflet.heat';
import type { Layer } from 'leaflet';
import { API, api, connect } from './services/socket';
import type { DemoScenario, Event, HighScoreLocationEvent, LogEntry, Mode, SensorKey, Telemetry, Weights } from './types';

const SENSOR_ORDER: SensorKey[] = ['motion', 'smoke', 'heart', 'location'];
const SENSOR_LABEL: Record<SensorKey, string> = { motion: 'Motion', smoke: 'MQ-2 environment', heart: 'Heart rate', location: 'GPS context' };
const SENSOR_COLOR: Record<SensorKey, string> = { motion: '#5278c9', smoke: '#d88638', heart: '#c35875', location: '#368d70' };
const SCENARIO_NAMES = ['normal', 'walking', 'drinking', 'eating', 'phone', 'random', 'smoking-like', 'gas-spike', 'gps-unavailable', 'no-finger', 'degraded'];
type Sample = { time: number; acceleration: number | null; dynamic: number | null; gyro: number | null; smoke: number | null; smokeBaseline: number | null; heart: number | null; heartBaseline: number | null };

function Chart({ title, unit, series }: { title: string; unit: string; series: { label: string; color: string; values: (number | null)[] }[] }) {
  const all = series.flatMap((item) => item.values.filter((v): v is number => v !== null && Number.isFinite(v)));
  if (!all.length) return <article className="chart-card"><div className="chart-heading"><h3>{title}</h3><span>{unit}</span></div><div className="chart-unavailable">Waiting for an available sensor signal</div></article>;
  const min = Math.min(...all), max = Math.max(...all), span = Math.max(max - min, 1);
  const pathFor = (values: (number | null)[]) => values.map((v, i) => v === null ? null : `${i ? 'L' : 'M'} ${values.length <= 1 ? 50 : i / (values.length - 1) * 100} ${38 - ((v - min) / span) * 30}`).filter(Boolean).join(' ');
  return <article className="chart-card"><div className="chart-heading"><h3>{title}</h3><span>{unit} · last 30 s</span></div><svg className="chart-svg" viewBox="0 0 100 42" preserveAspectRatio="none" role="img" aria-label={`${title} time series`}><path className="grid-line" d="M0 8H100M0 22H100M0 36H100"/>{series.map((item) => item.values.some((v) => v !== null) && <path key={item.label} d={pathFor(item.values)} fill="none" stroke={item.color} strokeWidth="1.45" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round"/> )}</svg><div className="chart-legend">{series.map((item) => <span key={item.label}><i style={{ background: item.color }}/>{item.label}</span>)}</div></article>;
}

function DensityLayer({ events, hotspots }: { events: Event[]; hotspots: HighScoreLocationEvent[] }) {
  const map = useMap();
  useEffect(() => {
    const confirmed = events.filter((event) => event.reviewStatus === 'confirmed' && event.latitude !== null && event.longitude !== null)
      .map((event) => [event.latitude!, event.longitude!, Math.max(0.1, Math.min(1, event.confidence / 100))] as [number, number, number]);
    const highScore = hotspots.filter((event) => event.latitude !== null && event.longitude !== null)
      .map((event) => [event.latitude!, event.longitude!, Math.max(0.2, Math.min(1, event.peakScore / 100))] as [number, number, number]);
    const points = [...confirmed, ...highScore];
    const layer = new HeatLayer(points, { radius: 34, blur: 24, maxZoom: 17, minOpacity: 0.24, gradient: { 0.2: '#72bba5', 0.55: '#e9ba65', 1: '#d15b4c' } }) as unknown as Layer;
    layer.addTo(map);
    return () => { map.removeLayer(layer); };
  }, [events, hotspots, map]);
  return null;
}

function Recenter({ point }: { point: [number, number] }) { const map = useMap(); useEffect(() => { map.setView(point, map.getZoom(), { animate: false }); }, [point[0], point[1], map]); return null; }

function HighScoreTable({ events }: { events: HighScoreLocationEvent[] }) {
  return <div className="high-score-log"><div className="section-head compact"><div><h3>Saved high-score episodes</h3><span>Live heuristic records · threshold ≥70 for 3 seconds</span></div></div>{events.length ? <div className="table-wrap"><table><thead><tr><th>STARTED</th><th>PEAK</th><th>GPS FIX</th><th>FIX AGE</th></tr></thead><tbody>{events.slice(0, 20).map((event) => <tr key={event.id}><td>{new Date(event.startedAt).toLocaleString()}</td><td>{event.peakScore}%</td><td>{event.latitude !== null && event.longitude !== null ? `${event.latitude.toFixed(6)}, ${event.longitude.toFixed(6)}${event.gpsIsStale ? ' · LAST KNOWN' : ''}` : 'No saved fix'}</td><td>{event.gpsAgeMs === null ? '—' : `${Math.round(event.gpsAgeMs / 1000)} s`}</td></tr>)}</tbody></table></div> : <div className="empty-state">No live score has stayed at or above 70 for 3 seconds yet.</div>}</div>;
}

function MapPanel({ data, events, hotspots, mode }: { data: Telemetry | null; events: Event[]; hotspots: HighScoreLocationEvent[]; mode: Mode }) {
  const active = Boolean(data?.sensors.location.available && data.raw.gps.valid && data.raw.gps.latitude !== undefined && data.raw.gps.longitude !== undefined);
  const stale = data?.location.lastKnown;
  const lastHotspot = hotspots.find((event) => event.latitude !== null && event.longitude !== null);
  const center: [number, number] | null = active ? [data!.raw.gps.latitude!, data!.raw.gps.longitude!] : stale ? [stale.latitude, stale.longitude] : lastHotspot ? [lastHotspot.latitude!, lastHotspot.longitude!] : null;
  const liveHotspots = mode === 'live' ? hotspots : [];
  return <section className="panel map-panel"><div className="section-head"><div><span className="eyebrow">LOCATION CONTEXT</span><h2>Live high-score heatmap</h2></div><span className={`pill ${active ? 'good' : 'muted'}`}><MapPin size={14}/>{active ? 'CURRENT FIX' : stale || lastHotspot ? 'LAST KNOWN' : 'NO FIX'}</span></div>
    {center ? <><div className="map-wrap"><MapContainer center={center} zoom={15} scrollWheelZoom={false}><TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"/><Recenter point={center}/><DensityLayer events={events.filter((event) => event.mode === mode)} hotspots={liveHotspots}/>{active ? <CircleMarker center={center} radius={8} pathOptions={{ color: mode === 'demo' ? '#6880b6' : '#2b9b70', fillColor: mode === 'demo' ? '#6880b6' : '#2b9b70', fillOpacity: 0.9 }}><Tooltip>{mode === 'demo' ? 'SIMULATED reference fix' : 'Current valid GPS fix'}</Tooltip></CircleMarker> : stale ? <CircleMarker center={center} radius={7} pathOptions={{ color: '#87918e', fillColor: '#b9c0bd', fillOpacity: 0.7, dashArray: '3 4' }}><Tooltip>LAST KNOWN GPS LOCATION — USED FOR HISTORY CONTEXT</Tooltip></CircleMarker> : <CircleMarker center={center} radius={7} pathOptions={{ color: '#d15b4c', fillColor: '#d15b4c', fillOpacity: 0.8 }}><Tooltip>Most recent saved high-score location</Tooltip></CircleMarker>}</MapContainer><div className="map-overlay"><i className="heat-key"/>Confirmed + sustained high-score locations</div></div><p className="muted-copy">{mode === 'live' ? `${liveHotspots.length} saved live high-score episode(s). ` : ''}{active ? mode === 'demo' ? 'SIMULATED demo reference coordinate; not a live fix.' : 'High-score points require a live score ≥70 sustained for 3 seconds. They are heuristic observations, not confirmed smoking events.' : stale ? 'The last-known location anchors the location-history score.' : lastHotspot ? 'Centered on the latest saved high-score location.' : mode === 'demo' ? 'SIMULATED demo reference. Not a device measurement.' : 'No current or saved GPS position is available.'}</p></> : <div className="no-map"><MapPin size={24}/><b>NO LOCATION DATA</b><span>No current or saved GPS position is available.</span></div>}
  </section>;
}

export default function App() {
  const [data, setData] = useState<Telemetry | null>(null);
  const [mode, setMode] = useState<Mode>('demo');
  const [socketConnected, setSocketConnected] = useState(false);
  const [serialConnected, setSerialConnected] = useState(false);
  const [deviceTransport, setDeviceTransport] = useState<'serial' | 'wifi' | 'auto'>('auto');
  const [activeTransport, setActiveTransport] = useState<'serial' | 'wifi' | 'waiting'>('waiting');
  const [packetRate, setPacketRate] = useState(0);
  const [scenario, setScenario] = useState('normal');
  const [scenarios, setScenarios] = useState<DemoScenario[]>([]);
  const [ports, setPorts] = useState<{ path: string; manufacturer?: string | null }[]>([]);
  const [selectedPort, setSelectedPort] = useState('');
  const [serialError, setSerialError] = useState<string | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [highScoreEvents, setHighScoreEvents] = useState<HighScoreLocationEvent[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [hours, setHours] = useState(24);
  const [weights, setWeights] = useState<Weights>({ motion: 45, smoke: 30, heart: 15, location: 10 });
  const [rawOpen, setRawOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [commandBusy, setCommandBusy] = useState(false);
  const [lastPacketAt, setLastPacketAt] = useState<string | null>(null);
  const samples = useRef<Sample[]>([]);
  const lastUiSample = useRef(0);
  const lastHealthSignature = useRef('');
  const weightTimer = useRef<number | null>(null);

  const addLog = useCallback((entry: LogEntry) => setLogs((current) => [entry, ...current].slice(0, 100)), []);
  useEffect(() => {
    const socket = connect((message) => {
      if (message.type === 'telemetry') {
        const next = message as Telemetry;
        setMode(next.mode);
        const time = Date.parse(next.receivedAt);
        const healthSignature = SENSOR_ORDER.map((key) => `${key}:${next.sensors[key].available}:${next.sensors[key].reason}:${next.sensors[key].included}`).join('|');
        const healthChanged = healthSignature !== lastHealthSignature.current;
        const newSample = time - lastUiSample.current >= 140 || !lastUiSample.current;
        if (newSample) {
          lastUiSample.current = time; setData(next); setWeights(next.configuredWeights); setLastPacketAt(next.receivedAt);
          samples.current = [...samples.current, { time, acceleration: next.sensors.motion.available ? next.motion.accelerationMagnitude : null, dynamic: next.sensors.motion.available ? next.motion.dynamicAcceleration : null, gyro: next.sensors.motion.available ? next.motion.gyroscopeMagnitude : null, smoke: next.sensors.smoke.available ? next.smoke.smoothed : null, smokeBaseline: next.sensors.smoke.available ? next.smoke.baseline : null, heart: next.sensors.heart.available ? next.heart.bpm : null, heartBaseline: next.sensors.heart.available ? next.heart.baselineBpm : null }].slice(-220);
        } else if (healthChanged) setData(next);
        lastHealthSignature.current = healthSignature;
      } else if (message.type === 'status') {
        setMode(message.mode); setSerialConnected(!!message.connected); setDeviceTransport(message.transportMode === 'wifi' || message.transportMode === 'serial' ? message.transportMode : 'auto'); setActiveTransport(message.activeTransport === 'wifi' || message.activeTransport === 'serial' ? message.activeTransport : 'waiting'); setSerialError(message.serialError ?? null); setLastPacketAt(message.lastPacketAt ?? null);
        if (message.latest === null) { setData(null); samples.current = []; lastUiSample.current = 0; lastHealthSignature.current = ''; }
      } else if (message.type === 'metrics') { setPacketRate(message.packetRate ?? 0); setLastPacketAt(message.lastPacketAt ?? null); if (typeof message.connected === 'boolean') setSerialConnected(message.connected); if (message.transportMode === 'wifi' || message.transportMode === 'serial' || message.transportMode === 'auto') setDeviceTransport(message.transportMode); if (message.activeTransport === 'wifi' || message.activeTransport === 'serial' || message.activeTransport === 'waiting') setActiveTransport(message.activeTransport); }
      else if (message.type === 'log') addLog(message.entry);
      else if (message.type === 'event:reviewed') setEvents((current) => current.map((event) => event.id === message.event.id ? message.event : event));
    }, setSocketConnected);
    return () => socket.close();
  }, [addLog]);

  const refresh = useCallback(async () => {
    const [portList, eventList, hotspotList, logList, scenarioList, health] = await Promise.allSettled([
      api<typeof ports>('/api/ports'), api<Event[]>(`/api/events?hours=${hours}`), api<{ events: HighScoreLocationEvent[] }>('/api/heatmap/events'), api<LogEntry[]>('/api/logs'), api<{ selected: string; scenarios: DemoScenario[] }>('/api/demo/scenarios'), api<any>('/api/health'),
    ]);
    if (portList.status === 'fulfilled') { setPorts(portList.value); if (!selectedPort && portList.value.length === 1) setSelectedPort(portList.value[0]!.path); }
    if (eventList.status === 'fulfilled') setEvents(eventList.value);
    if (hotspotList.status === 'fulfilled') setHighScoreEvents(hotspotList.value.events);
    if (logList.status === 'fulfilled') setLogs(logList.value);
    if (scenarioList.status === 'fulfilled') { setScenarios(scenarioList.value.scenarios); setScenario(scenarioList.value.selected); }
    if (health.status === 'fulfilled') { setMode(health.value.mode); setSerialConnected(!!health.value.connected); setDeviceTransport(health.value.transportMode === 'wifi' || health.value.transportMode === 'serial' ? health.value.transportMode : 'auto'); setActiveTransport(health.value.activeTransport === 'wifi' || health.value.activeTransport === 'serial' ? health.value.activeTransport : 'waiting'); setSerialError(health.value.serialError ?? null); setPacketRate(health.value.packetRate); setLastPacketAt(health.value.lastPacketAt); if (health.value.configuredWeights) setWeights(health.value.configuredWeights); }
  }, [hours, selectedPort]);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 5000); return () => window.clearInterval(timer); }, [refresh]);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);

  const requestMode = async (next: Mode, portOverride = selectedPort) => {
    setCommandBusy(true); setSerialError(null);
    try { const status = await api<any>('/api/mode', { method: 'POST', body: JSON.stringify({ mode: next, serialPort: next === 'live' ? portOverride || undefined : undefined }) }); setMode(next); setSerialConnected(!!status.connected); setDeviceTransport(status.transportMode === 'wifi' || status.transportMode === 'serial' ? status.transportMode : 'auto'); setActiveTransport(status.activeTransport === 'wifi' || status.activeTransport === 'serial' ? status.activeTransport : 'waiting'); setSerialError(status.serialError ?? null); }
    catch (error) { setSerialError(String(error)); }
    finally { setCommandBusy(false); }
  };
  const changeScenario = async (next: string) => {
    setScenario(next); samples.current = []; setData(null);
    try { await api('/api/demo/scenario', { method: 'POST', body: JSON.stringify({ scenario: next }) }); } catch (error) { addLog({ time: new Date().toISOString(), message: String(error), level: 'error' }); }
  };
  const resetDemo = async () => {
    if (mode !== 'demo') return;
    try { await api('/api/demo/reset', { method: 'POST' }); setData(null); samples.current = []; lastUiSample.current = 0; setEvents((current) => current.filter((event) => event.mode !== 'demo')); addLog({ time: new Date().toISOString(), message: 'Demo scenario and demo history reset', level: 'info' }); }
    catch (error) { addLog({ time: new Date().toISOString(), message: `Demo reset failed: ${error}`, level: 'error' }); }
  };
  const changeWeight = (key: SensorKey, value: number) => {
    const next: Weights = { ...weights, [key]: value };
    const others = SENSOR_ORDER.filter((item) => item !== key), remaining = 100 - value;
    const total = others.reduce((sum, item) => sum + weights[item], 0); let assigned = 0;
    others.forEach((item, index) => { const amount = index === others.length - 1 ? remaining - assigned : total ? Math.round(remaining * weights[item] / total) : Math.floor(remaining / others.length); next[item] = amount; assigned += amount; });
    setWeights(next); window.clearTimeout(weightTimer.current ?? undefined); weightTimer.current = window.setTimeout(() => { void api('/api/weights', { method: 'POST', body: JSON.stringify(next) }).catch((error) => addLog({ time: new Date().toISOString(), message: `Weight update failed: ${error}`, level: 'error' })); }, 140);
  };
  const action = async (path: string, body?: unknown) => { try { await api(path, body ? { method: 'POST', body: JSON.stringify(body) } : { method: 'POST' }); addLog({ time: new Date().toISOString(), message: path.includes('smoke') ? 'MQ-2 baseline calibration restarted' : 'Heart baseline calibration restarted', level: 'info' }); } catch (error) { addLog({ time: new Date().toISOString(), message: String(error), level: 'error' }); } };
  const review = async (id: string, status: 'confirmed' | 'false-positive' | 'dismissed') => { try { const event = await api<Event>(`/api/events/${encodeURIComponent(id)}/review`, { method: 'POST', body: JSON.stringify({ status }) }); setEvents((current) => current.map((item) => item.id === id ? event : item)); } catch (error) { addLog({ time: new Date().toISOString(), message: `Review failed: ${error}`, level: 'error' }); } };
  const exportEvents = () => { const blob = new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'wristband-events.json'; anchor.click(); URL.revokeObjectURL(url); };

  const probability = data?.probability ?? null;
  const activeSensors = data?.coverage.active ?? 0;
  const packetAge = lastPacketAt ? Math.max(0, now - Date.parse(lastPacketAt)) : null;
  const dataFlowing = packetAge !== null && packetAge < 1500 && packetRate > 0;
  const liveDataFlowing = mode === 'live' && dataFlowing;
  const transportTone = mode === 'demo' ? 'simulated' : liveDataFlowing && activeTransport === 'wifi' ? 'wifi' : liveDataFlowing && activeTransport === 'serial' ? 'usb' : 'waiting';
  const transportLabel = mode === 'demo' ? 'DEMO · SIMULATED' : liveDataFlowing && activeTransport === 'wifi' ? 'LIVE · WI-FI' : liveDataFlowing && activeTransport === 'serial' ? 'LIVE · USB SERIAL' : 'WAITING FOR WRISTBAND';
  const transportDetail = mode === 'demo'
    ? 'Simulated stream · not live hardware data'
    : liveDataFlowing && activeTransport === 'wifi'
      ? deviceTransport === 'auto' ? 'Phone hotspot active · USB remains backup' : 'Phone hotspot active'
      : liveDataFlowing && activeTransport === 'serial'
        ? deviceTransport === 'auto' ? 'USB cable active · Wi-Fi remains preferred' : 'USB cable active'
        : deviceTransport === 'auto' ? 'Wi-Fi preferred · USB backup · no recent packets' : deviceTransport === 'wifi' ? 'Waiting for telemetry over Wi-Fi' : 'Waiting for telemetry over USB';
  const transportIcon = mode === 'demo' ? <Activity size={18}/> : liveDataFlowing && activeTransport === 'wifi' ? <Wifi size={18}/> : liveDataFlowing && activeTransport === 'serial' ? <Usb size={18}/> : <WifiOff size={18}/>;
  const pipelineInputLabel = mode === 'demo' ? 'Simulated data' : liveDataFlowing && activeTransport === 'wifi' ? 'Wi-Fi hotspot' : liveDataFlowing && activeTransport === 'serial' ? 'USB serial' : 'Waiting for device';
  const chartPoints = samples.current;
  const points = useMemo(() => [
    { label: 'Magnitude', color: SENSOR_COLOR.motion, values: chartPoints.map((x) => x.acceleration) },
    { label: 'Dynamic acceleration', color: '#9cadd5', values: chartPoints.map((x) => x.dynamic) },
  ], [data]);
  const confirmedCount = events.filter((event) => event.reviewStatus === 'confirmed' && event.mode === mode).length;
  const locationFromLastKnown = data?.location.reason === 'LAST_KNOWN_LOCATION';
  const locationHasCurrentFix = Boolean(data?.sensors.location.available && !locationFromLastKnown);

  return <div className="app-shell">
    <header className="topbar"><a className="brand" href="#top"><span className="brand-mark"><Activity size={19}/></span><span>Wristband <small>/ sensing lab</small></span></a><nav><a href="#signals">Signals</a><a href="#evidence">Evidence</a><a href="#events">Events</a><a href="#diagnostics">Diagnostics</a></nav><div className="top-actions"><span className={`connection ${socketConnected ? 'good' : 'waiting'}`}>{socketConnected ? 'BACKEND ONLINE' : 'BACKEND OFFLINE'}</span><span className={`connection ${transportTone}`}>{transportLabel}</span><span className="clock"><Clock3 size={14}/>{new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span></div></header>
    <main id="top">
      <section className="intro"><div><span className="eyebrow">LOCAL TELEMETRY · SCHEMA V2</span><h1>Wristband signal monitor</h1><p>Sensor evidence and data quality, processed locally on this Mac.</p></div><div className="mode-tools"><label className="select-label">DATA SOURCE<select value={mode} disabled={commandBusy} onChange={(event) => void requestMode(event.target.value as Mode)}><option value="demo">Demo · simulated</option><option value="live">Live ESP32</option></select></label>{mode === 'demo' ? <div className="demo-scenario-control"><label className="select-label">DEMO SCENARIO<select value={scenario} onChange={(event) => void changeScenario(event.target.value)}>{(scenarios.length ? scenarios : SCENARIO_NAMES.map((id) => ({ id, label: id }))).map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label><button className="icon-button reset-demo" onClick={() => void resetDemo()} title="Reset demo data and history"><RotateCcw size={14}/></button></div> : deviceTransport === 'wifi' ? <span className="subtle-tag">WIRELESS · SHARED WI-FI</span> : <div className="demo-scenario-control"><label className="select-label">{deviceTransport === 'auto' ? 'USB BACKUP PORT' : 'SERIAL PORT'}<select value={selectedPort} onChange={(event) => { const path = event.target.value; setSelectedPort(path); if (mode === 'live') void requestMode('live', path); }}><option value="">Automatic detection</option>{ports.map((port) => <option key={port.path} value={port.path}>{port.path}{port.manufacturer ? ` · ${port.manufacturer}` : ''}</option>)}</select></label>{deviceTransport === 'auto' && <span className="subtle-tag">WI-FI PREFERRED · USB BACKUP</span>}</div>}</div></section>

      {!serialConnected && mode === 'live' && serialError && <div className="inline-alert"><AlertCircle size={17}/><span>{serialError}</span></div>}
      {!serialConnected && mode === 'live' && !serialError && <div className="inline-alert info"><WifiOff size={17}/><span>{deviceTransport === 'wifi' ? 'Waiting for telemetry from the wristband on the shared Wi-Fi hotspot.' : deviceTransport === 'auto' ? 'Waiting for the wristband over Wi-Fi or USB serial.' : 'Live mode selected. Connect the board and close Arduino Serial Monitor if it owns the USB port.'}</span></div>}

      <section className="hero-grid">
        <article className="probability-panel"><div className="section-head"><div><span className="eyebrow">CURRENT WEIGHTED EVIDENCE</span><h2>{mode === 'demo' ? 'Simulated pattern score' : 'Live evidence score'}</h2></div><span className={`pill alert-${(data?.alert ?? 'unavailable').toLowerCase()}`}>{data?.alert ?? 'WAITING'}</span></div>
          <div className="probability-row"><div className="probability-number">{probability === null ? <span className="unavailable-value">—</span> : <>{probability}<small>%</small></>}</div><div className="probability-summary"><b>{probability === null ? data?.predictionReason === 'NO_ACTIVE_CONFIGURED_WEIGHT' ? 'NO ACTIVE CONFIGURED WEIGHT' : 'INSUFFICIENT SENSOR DATA' : data?.eventState ?? 'ANALYZING'}</b><span>Rule-based evidence score · not a validated probability of smoking.</span><div className="progress"><i style={{ width: `${probability ?? 0}%` }}/></div></div></div>
          <div className="hero-stats"><div><small>CONFIDENCE</small><b>{data ? `${data.confidence}%` : '—'}</b><span>Input quality, not model accuracy</span></div><div><small>AVAILABLE INPUTS</small><b>{activeSensors} / 4</b><span>Healthy sensor signals</span></div><div><small>PACKET RATE</small><b>{packetRate || '—'} <em>Hz</em></b><span>{lastPacketAt ? `Last packet ${Math.max(0, Math.round((now - Date.parse(lastPacketAt)) / 1000))} s ago` : 'No packet yet'}</span></div></div>
        </article>
        <article className="pipeline-panel"><div className="section-head"><div><span className="eyebrow">LIVE DATA PATH</span><h2>Processing pipeline</h2></div><div className={`transport-readout ${transportTone}`} role="status" aria-live="polite"><span className="transport-icon">{transportIcon}</span><span className="transport-copy"><small>DATA SOURCE</small><b>{transportLabel}</b><em>{transportDetail}</em></span></div></div><div className={`pipeline ${dataFlowing ? 'active' : ''}`}><div className="pipeline-sensors" aria-label="Sensor inputs">{SENSOR_ORDER.map((key) => <span className={data?.sensors[key].available ? 'on' : ''} key={key}>{SENSOR_LABEL[key]}</span>)}</div><span className="pipe-branch" aria-hidden="true">↓</span><div className="pipeline-flow"><div className={`pipe-node input-node ${transportTone}`}>ESP32-C3<br/><b>{pipelineInputLabel}</b></div><span className="pipe-arrow" aria-hidden="true">→</span><div className="pipe-node">Filtering<br/>and temporal features</div><span className="pipe-arrow" aria-hidden="true">→</span><div className="pipe-node">Evidence scoring<br/>and weight redistribution</div><span className="pipe-arrow" aria-hidden="true">→</span><div className="pipe-node">Local dashboard</div></div></div><small className="pipeline-foot">{dataFlowing ? `${packetRate} packets/s · ${activeTransport === 'wifi' ? 'Wi-Fi' : activeTransport === 'serial' ? 'USB serial' : 'source unknown'} · received ${packetAge ?? 0} ms ago` : transportDetail}</small></article>
      </section>

      <section className="sensor-grid" id="signals">
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon blue"><Activity size={18}/></span><div><b>MPU6050</b><small>Motion sensor</small></div><Status health={data?.sensors.motion} label="MOTION"/></div><div className="primary-reading"><strong>{data?.scores.motion ?? '—'}</strong><span>smoking-motion evidence /100</span></div><div className="readings-3">{[['AX', data?.sensors.motion.available ? data.raw.motion.ax.toFixed(3) : '—'], ['AY', data?.sensors.motion.available ? data.raw.motion.ay.toFixed(3) : '—'], ['AZ', data?.sensors.motion.available ? data.raw.motion.az.toFixed(3) : '—'], ['GX', data?.sensors.motion.available ? data.raw.motion.gx.toFixed(1) : '—'], ['GY', data?.sensors.motion.available ? data.raw.motion.gy.toFixed(1) : '—'], ['GZ', data?.sensors.motion.available ? data.raw.motion.gz.toFixed(1) : '—']].map(([label, value]) => <div key={label}><small>{label}</small><b>{value}</b></div>)}</div><div className="sensor-detail"><span>Gesture <b>{data?.sensors.motion.available ? data.motion.state : '—'}</b></span><span>Current <b>{data?.sensors.motion.available ? data.motion.currentGestureScore : '—'}/100</b></span><span>Repeats <b>{data?.sensors.motion.available ? data.motion.gestureCount : '—'}</b></span><span>Similarity <b>{data?.sensors.motion.available ? data.motion.patternSimilarity : '—'}%</b></span></div><QualityBar quality={data?.sensors.motion.quality ?? 0}/></article>
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon rose"><HeartPulse size={18}/></span><div><b>MAX30102</b><small>Optical pulse signal</small></div><Status health={data?.sensors.heart} label="HEART"/></div><div className="primary-reading"><strong>{data?.heart.bpm ?? '—'}</strong><span>beats per minute</span></div><div className="sensor-detail"><span>Baseline <b>{data?.heart.baselineBpm ?? 'Calibrating'} BPM</b></span><span>Change <b>{data?.heart.deltaBpm === null || data?.heart.deltaBpm === undefined ? '—' : `${data.heart.deltaBpm > 0 ? '+' : ''}${data.heart.deltaBpm} BPM`}</b></span><span>IR <b>{data?.raw.heart.ir.toLocaleString() ?? '—'}</b></span><span>Signal <b>{data?.raw.heart.fingerDetected ? 'Finger detected' : 'No finger'}</b></span></div><button className="text-action" onClick={() => void action('/api/heart/recalibrate')}><RotateCcw size={13}/> Recalibrate personal baseline</button><QualityBar quality={data?.sensors.heart.quality ?? 0}/></article>
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon orange"><Flame size={18}/></span><div><b>MQ-2</b><small>Gas / environment evidence</small></div><Status health={data?.sensors.smoke} label="MQ-2"/></div><div className="primary-reading"><strong>{data?.smoke.score ?? '—'}</strong><span>environmental evidence /100</span></div><div className="sensor-detail"><span>Raw ADC <b>{data?.smoke.raw ?? '—'}</b></span><span>Smoothed <b>{data?.smoke.smoothed ?? '—'}</b></span><span>Baseline <b>{data?.smoke.baseline ?? '—'}</b></span><span>Change <b>{data?.smoke.relative === null || data?.smoke.relative === undefined ? '—' : `${(data.smoke.relative * 100).toFixed(1)}%`}</b></span><span>State <b>{data?.smoke.state ?? '—'}</b></span></div><button className="text-action" onClick={() => void action('/api/smoke/recalibrate')}><RotateCcw size={13}/> Restart baseline calibration</button><QualityBar quality={data?.sensors.smoke.quality ?? 0}/><small className="sensor-disclaimer">Multiple gases affect MQ-2; it cannot identify cigarette smoke specifically.</small></article>
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon green"><MapPin size={18}/></span><div><b>NEO-6M</b><small>Location context</small></div><span className={`status-pill ${data?.sensors.location.available ? 'active' : 'inactive'}`}><i/>{locationHasCurrentFix ? 'GPS FIX' : data?.location.lastKnown ? 'LAST KNOWN' : 'NO FIX'}</span></div><div className="primary-reading"><strong>{data?.location.score ?? '—'}</strong><span>location history score /100</span></div><div className="sensor-detail"><span>Fix <b>{locationHasCurrentFix ? 'CURRENT' : data?.location.lastKnown ? 'REFERENCE' : 'NO FIX'}</b></span><span>Satellites <b>{locationHasCurrentFix ? data!.raw.gps.satellites : data?.location.lastKnown?.satellites ?? '—'}</b></span><span>HDOP <b>{locationHasCurrentFix ? data!.raw.gps.hdop : data?.location.lastKnown?.hdop?.toFixed(2) ?? '—'}</b></span><span>Fix age <b>{locationHasCurrentFix ? `${Math.round(data!.location.fixAgeMs / 1000)} s` : data?.location.lastKnown?.fixAgeMs !== undefined ? `${Math.round(data.location.lastKnown.fixAgeMs / 1000)} s` : '—'}</b></span><span>Fix quality <b>{locationHasCurrentFix ? data!.raw.gps.fixQuality : data?.location.lastKnown?.fixQuality ?? '—'}</b></span><span>Nearby history <b>{data?.location.confirmedNearby ?? 0}</b></span></div><div className="gps-values">{locationHasCurrentFix && data ? <><span>{data.raw.gps.latitude?.toFixed(6)}</span><span>{data.raw.gps.longitude?.toFixed(6)}</span></> : data?.location.lastKnown ? <><span>{data.location.lastKnown.latitude.toFixed(6)}, {data.location.lastKnown.longitude.toFixed(6)}</span><span>{data.location.lastKnown.fixAt ? new Date(data.location.lastKnown.fixAt).toLocaleString() : 'Fix time unavailable'}</span></> : <b>NO LOCATION DATA</b>}</div><QualityBar quality={data?.sensors.location.quality ?? 0}/></article>
      </section>

      <section className="charts-section"><div className="section-head"><div><span className="eyebrow">TIME SERIES · PACKET DATA</span><h2>Signals over time</h2></div><span className="subtle-tag">Rolling 30-second window</span></div><div className="charts-grid"><Chart title="Acceleration" unit="g" series={points}/><Chart title="Gyroscope magnitude" unit="°/s" series={[{ label: 'Magnitude', color: SENSOR_COLOR.motion, values: chartPoints.map((x) => x.gyro) }]}/><Chart title="MQ-2 with baseline" unit="ADC" series={[{ label: 'Smoothed', color: SENSOR_COLOR.smoke, values: chartPoints.map((x) => x.smoke) }, { label: 'Baseline', color: '#a9b1ae', values: chartPoints.map((x) => x.smokeBaseline) }]}/><Chart title="Heart rate with baseline" unit="BPM" series={[{ label: 'BPM', color: SENSOR_COLOR.heart, values: chartPoints.map((x) => x.heart) }, { label: 'Baseline', color: '#a9b1ae', values: chartPoints.map((x) => x.heartBaseline) }]}/></div></section>

      <section className="analysis-grid" id="evidence"><article className="panel contribution-panel"><div className="section-head"><div><span className="eyebrow">BACKEND CALCULATION</span><h2>Actual weighted contributions</h2></div><span className="subtle-tag">Configured total {Object.values(weights).reduce((a, b) => a + b, 0)}%</span></div><div className="table-wrap"><table><thead><tr><th>INPUT</th><th>SCORE</th><th>CONFIGURED</th><th>EFFECTIVE</th><th>CONTRIBUTION</th><th>STATUS</th></tr></thead><tbody>{SENSOR_ORDER.map((key) => { const contribution = data?.contributions[key]; const health = data?.sensors[key]; return <tr key={key}><td><i className="table-dot" style={{ background: SENSOR_COLOR[key] }}/>{SENSOR_LABEL[key]}</td><td>{contribution?.score ?? '—'}</td><td>{data?.configuredWeights[key] ?? weights[key]}%</td><td className={health?.available ? 'effective' : 'excluded'}>{data?.effectiveWeights[key] ?? 0}%</td><td>{contribution?.contribution === null || contribution?.contribution === undefined ? 'Excluded' : contribution.contribution.toFixed(2)}</td><td><Status health={health} label=""/></td></tr>; })}</tbody></table></div><div className="weight-controls"><div className="section-head compact"><div><h3>Configured preferences</h3><span>Slider changes remain at 100%; excluded sensors retain their preference.</span></div></div><div className="sliders">{SENSOR_ORDER.map((key) => <label key={key}><span>{SENSOR_LABEL[key]} <b>{weights[key]}%</b></span><input aria-label={`${SENSOR_LABEL[key]} configured weight`} type="range" min="0" max="100" step="1" value={weights[key]} style={{ accentColor: SENSOR_COLOR[key] }} onChange={(event) => changeWeight(key, Number(event.target.value))}/></label>)}</div></div></article>
        <article className="panel why-panel"><div className="section-head"><div><span className="eyebrow">TRANSPARENT HEURISTIC</span><h2>Why this score?</h2></div><CircleHelp size={18} className="muted-icon"/></div><div className="why-list">{data ? SENSOR_ORDER.map((key) => { const contribution = data.contributions[key], health = data.sensors[key]; return <div className="why-item" key={key}><i style={{ background: SENSOR_COLOR[key] }}/><div><b>{SENSOR_LABEL[key]} {health.available ? `${contribution.score}/100 · ${contribution.effectiveWeight}% → ${contribution.contribution?.toFixed(2)}` : 'excluded'}</b><span>{health.available ? explanation(key, data) : unavailableReason(key, health.reason)}</span></div></div>; }) : <div className="empty-state">Waiting for backend telemetry. The dashboard remains usable while disconnected.</div>}</div><div className="final-score"><span>Final weighted evidence</span><b>{probability === null ? 'Unavailable' : `${probability}%`}</b></div><p className="model-note">Confidence ({data?.confidence ?? 0}%) reflects participating input quality and freshness. It is not a probability that the inference is correct.</p></article></section>

      <section className="map-history-grid"><MapPanel data={data} events={events} hotspots={highScoreEvents} mode={mode}/><section className="panel events-panel" id="events"><div className="section-head"><div><span className="eyebrow">EXPLICIT EVENT LIFECYCLE</span><h2>Candidate and reviewed events</h2></div><div className="history-tools"><select aria-label="History time range" value={hours} onChange={(event) => setHours(Number(event.target.value))}><option value={1}>1 hour</option><option value={6}>6 hours</option><option value={24}>24 hours</option><option value={168}>7 days</option></select><button className="icon-button" onClick={exportEvents} title="Export events JSON"><Download size={15}/></button></div></div><div className="event-summary">{events.filter((event) => event.mode === mode).length} reviewed candidates · {confirmedCount} confirmed · {mode === 'live' ? `${highScoreEvents.length} saved high-score episodes` : 'simulated context'}</div>{events.filter((event) => event.mode === mode).length ? <div className="event-list">{events.filter((event) => event.mode === mode).slice(0, 20).map((event) => <article className="event-row" key={event.id}><div className="event-top"><b>{event.state}</b><span className={`review-state ${event.reviewStatus}`}>{event.reviewStatus}</span><time>{new Date(event.timestamp).toLocaleString()}</time></div><div className="event-meta"><span>{event.probability}% evidence</span><span>{event.confidence}% quality</span><span>{Math.round(event.durationMs / 1000)} s</span><span>{event.activeSensors.length}/4 inputs</span><span className={`mode-label ${event.mode}`}>{event.mode === 'demo' ? 'SIMULATED' : 'LIVE'}</span></div><div className="event-details"><span>Motion {event.scores.motion ?? '—'}</span><span>MQ-2 {event.scores.smoke ?? '—'}</span><span>Heart {event.scores.heart ?? '—'}</span><span>GPS {event.scores.location ?? '—'}</span><span>Effective weights M/S/H/G: {event.effectiveWeights.motion}/{event.effectiveWeights.smoke}/{event.effectiveWeights.heart}/{event.effectiveWeights.location}%</span>{event.latitude !== null && event.longitude !== null && <span>{event.latitude.toFixed(6)}, {event.longitude.toFixed(6)}</span>}</div>{event.reviewStatus === 'candidate' && <div className="review-actions"><button onClick={() => void review(event.id, 'confirmed')}>Confirm</button><button onClick={() => void review(event.id, 'false-positive')}>False positive</button><button onClick={() => void review(event.id, 'dismissed')}>Dismiss</button></div>}</article>)}</div> : <div className="empty-state">No event candidates for this mode. A candidate requires sustained evidence from motion and an independent supporting signal.</div>}<HighScoreTable events={highScoreEvents}/><p className="sensor-disclaimer">Candidates and sustained high-score episodes are heuristic patterns, not scientifically confirmed smoking events. Both can inform location-history context.</p></section></section>

      <section className="panel diagnostics-panel" id="diagnostics"><button className="diagnostics-toggle" onClick={() => setRawOpen((open) => !open)}><div><span className="eyebrow">TRANSPORT AND QUALITY</span><h2>Raw packet and backend diagnostics</h2></div><ChevronDown className={rawOpen ? 'rotated' : ''} size={18}/></button>{rawOpen && <div className="diagnostics-content"><div><h3>Latest versioned packet</h3><pre>{data ? JSON.stringify(data.raw, null, 2) : 'No packet received. Start the backend, then choose Demo or Live.'}</pre></div><div><h3>Sensor availability</h3><div className="availability-list">{SENSOR_ORDER.map((key) => <div key={key}><span><i className={data?.sensors[key].available ? 'dot-active' : 'dot-off'}/>{SENSOR_LABEL[key]}</span><b>{data?.sensors[key].available ? `ACTIVE · ${data.sensors[key].quality}%` : data?.sensors[key].reason ?? 'WAITING'}</b></div>)}</div><h3 className="log-heading">Backend log</h3><div className="log-list">{logs.length ? logs.slice(0, 40).map((entry, index) => <div className={`log-line ${entry.level}`} key={`${entry.time}-${index}`}><time>{new Date(entry.time).toLocaleTimeString()}</time><span>{entry.message}</span></div>) : <div className="empty-state">No backend log messages.</div>}</div></div></div>}</section>
    </main>

    <footer><span>WRISTBAND V2 · LOCAL MVP</span><span>Rule-based experimental indicator · not scientifically validated for cigarette-smoking detection.</span><span>Local processing only</span></footer>
  </div>;
}

function Status({ health, label }: { health?: { available: boolean; reason: string | null }; label: string }) {
  return <span className={`status-pill ${health?.available ? 'active' : 'inactive'}`}><i/>{health?.available ? 'ACTIVE' : health?.reason ? reasonLabel(health.reason) : 'WAITING'}{label ? ` · ${label}` : ''}</span>;
}
function QualityBar({ quality }: { quality: number }) { return <div className="quality-row"><span>Signal quality</span><div className="quality-track"><i style={{ width: `${quality}%` }}/></div><b>{quality}%</b></div>; }
function reasonLabel(reason: string) {
  return ({ NO_FINGER_SIGNAL: 'NO FINGER', CALIBRATING_BASELINE: 'CALIBRATING', NO_GPS_FIX: 'NO FIX', STALE_GPS_FIX: 'STALE FIX', POOR_GPS_QUALITY: 'POOR FIX', MPU_NOT_INITIALIZED: 'NOT FOUND', MAX30102_NOT_INITIALIZED: 'NOT FOUND', MOTION_STREAM_FROZEN: 'FROZEN', STALE_TELEMETRY: 'STALE', BASELINE_CALIBRATING: 'CALIBRATING', MQ2_WARMING: 'WARMING', INVALID_ADC_READING: 'FAULT', ADC_SATURATED: 'SATURATED', LOW_SIGNAL_QUALITY: 'LOW QUALITY', INVALID_BPM: 'INVALID BPM' } as Record<string, string>)[reason] ?? reason.replace(/_/g, ' ');
}
function unavailableReason(key: SensorKey, reason: string | null) {
  if (key === 'location') return `GPS unavailable — excluded from scoring (${reasonLabel(reason ?? 'NO_GPS_FIX')}).`;
  if (key === 'heart') return `Heart input excluded (${reasonLabel(reason ?? 'NO_FINGER_SIGNAL')}). Missing BPM is not treated as zero.`;
  if (key === 'smoke') return `MQ-2 input excluded during ${reasonLabel(reason ?? 'BASELINE_CALIBRATING').toLowerCase()} state.`;
  return `Motion input excluded (${reasonLabel(reason ?? 'NO_DATA')}).`;
}
function explanation(key: SensorKey, data: Telemetry) {
  if (key === 'motion') return `${data.motion.gestureCount} completed gestures; sequence similarity ${data.motion.patternSimilarity}%, interval consistency ${data.motion.temporalConsistency}%. Rule-based pattern score.`;
  if (key === 'smoke') return `Smoothed ADC ${data.smoke.smoothed}; baseline ${data.smoke.baseline}; relative change ${data.smoke.relative === null ? '—' : `${(data.smoke.relative * 100).toFixed(1)}%`}. MQ-2 is non-specific.`;
  if (key === 'heart') return `Current ${data.heart.bpm} BPM versus personal baseline ${data.heart.baselineBpm} BPM; motion reduces optical evidence weight.`;
  return `${data.location.confirmedNearby} manually confirmed same-mode event(s) within the location radius; GPS is context only.`;
}
