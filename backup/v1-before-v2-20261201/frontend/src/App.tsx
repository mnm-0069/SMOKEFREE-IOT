import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertCircle, Check, ChevronDown, CircleHelp, Clock3, Cloud, Download, Flame, HeartPulse, MapPin, Radio, RotateCcw, Wifi, WifiOff, Zap } from 'lucide-react';
import { CircleMarker, MapContainer, TileLayer, Tooltip, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet.heat';
import { API, api, connect } from './services/socket';
import type { DemoScenario, Event, LogEntry, Mode, SensorKey, Telemetry, Weights } from './types';

const SENSOR_ORDER: SensorKey[] = ['motion', 'smoke', 'heart', 'location'];
const SENSOR_LABEL: Record<SensorKey, string> = { motion: 'Motion', smoke: 'MQ-2 environment', heart: 'Heart rate', location: 'GPS context' };
const SENSOR_COLOR: Record<SensorKey, string> = { motion: '#5278c9', smoke: '#d88638', heart: '#c35875', location: '#368d70' };
const SCENARIO_NAMES = ['normal', 'walking', 'drinking', 'eating', 'phone', 'random', 'smoking-like', 'gas-spike', 'gps-unavailable', 'no-finger', 'degraded'];
type Sample = { time: number; acceleration: number; dynamic: number; gyro: number; smoke: number | null; smokeBaseline: number | null; heart: number | null; heartBaseline: number | null };

function Chart({ title, unit, series }: { title: string; unit: string; series: { label: string; color: string; values: (number | null)[] }[] }) {
  const all = series.flatMap((item) => item.values.filter((v): v is number => v !== null && Number.isFinite(v)));
  if (!all.length) return <article className="chart-card"><div className="chart-heading"><h3>{title}</h3><span>{unit}</span></div><div className="chart-unavailable">Waiting for an available sensor signal</div></article>;
  const min = Math.min(...all), max = Math.max(...all), span = Math.max(max - min, 1);
  const pathFor = (values: (number | null)[]) => values.map((v, i) => v === null ? null : `${i ? 'L' : 'M'} ${values.length <= 1 ? 50 : i / (values.length - 1) * 100} ${38 - ((v - min) / span) * 30}`).filter(Boolean).join(' ');
  return <article className="chart-card"><div className="chart-heading"><h3>{title}</h3><span>{unit} · last 30 s</span></div><svg className="chart-svg" viewBox="0 0 100 42" preserveAspectRatio="none" role="img" aria-label={`${title} time series`}><path className="grid-line" d="M0 8H100M0 22H100M0 36H100"/>{series.map((item) => item.values.some((v) => v !== null) && <path key={item.label} d={pathFor(item.values)} fill="none" stroke={item.color} strokeWidth="1.45" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round"/> )}</svg><div className="chart-legend">{series.map((item) => <span key={item.label}><i style={{ background: item.color }}/>{item.label}</span>)}</div></article>;
}

function DensityLayer({ events }: { events: Event[] }) {
  const map = useMap();
  useEffect(() => {
    const points = events.filter((event) => event.reviewStatus === 'confirmed' && event.latitude !== null && event.longitude !== null)
      .map((event) => [event.latitude!, event.longitude!, Math.max(0.1, Math.min(1, event.confidence / 100))] as [number, number, number]);
    const layer = (L as any).heatLayer(points, { radius: 34, blur: 24, maxZoom: 17, minOpacity: 0.24, gradient: { 0.2: '#72bba5', 0.55: '#e9ba65', 1: '#d15b4c' } });
    layer.addTo(map);
    return () => { map.removeLayer(layer); };
  }, [events, map]);
  return null;
}

function Recenter({ point }: { point: [number, number] }) { const map = useMap(); useEffect(() => { map.setView(point, map.getZoom(), { animate: false }); }, [point[0], point[1], map]); return null; }

function MapPanel({ data, events, mode }: { data: Telemetry | null; events: Event[]; mode: Mode }) {
  const active = Boolean(data?.sensors.location.available && data.raw.gps.valid && data.raw.gps.latitude !== undefined && data.raw.gps.longitude !== undefined);
  const stale = data?.location.lastKnown;
  const center: [number, number] | null = active ? [data!.raw.gps.latitude!, data!.raw.gps.longitude!] : stale ? [stale.latitude, stale.longitude] : null;
  return <section className="panel map-panel"><div className="section-head"><div><span className="eyebrow">LOCATION CONTEXT</span><h2>GPS and confirmed density</h2></div><span className={`pill ${active ? 'good' : 'muted'}`}><MapPin size={14}/>{active ? 'CURRENT FIX' : stale ? 'STALE FIX' : 'NO FIX'}</span></div>
    {center ? <><div className="map-wrap"><MapContainer center={center} zoom={15} scrollWheelZoom={false}><TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"/><Recenter point={center}/><DensityLayer events={events.filter((event) => event.mode === mode)}/>{active ? <CircleMarker center={center} radius={8} pathOptions={{ color: mode === 'demo' ? '#6880b6' : '#2b9b70', fillColor: mode === 'demo' ? '#6880b6' : '#2b9b70', fillOpacity: 0.9 }}><Tooltip>{mode === 'demo' ? 'SIMULATED reference fix' : 'Current valid GPS fix'}</Tooltip></CircleMarker> : stale ? <CircleMarker center={center} radius={7} pathOptions={{ color: '#87918e', fillColor: '#b9c0bd', fillOpacity: 0.7, dashArray: '3 4' }}><Tooltip>LAST KNOWN POSITION — STALE</Tooltip></CircleMarker> : <CircleMarker center={center} radius={7} pathOptions={{ color: '#6880b6', fillColor: '#6880b6', fillOpacity: 0.7 }}><Tooltip>SIMULATED demo reference</Tooltip></CircleMarker>}</MapContainer><div className="map-overlay"><i className="heat-key"/>Confirmed event density</div></div><p className="muted-copy">{active ? mode === 'demo' ? 'SIMULATED demo reference coordinate; not a live fix.' : 'Current fix is used as optional contextual input.' : stale ? 'LAST KNOWN POSITION — STALE. Excluded from scoring and event location.' : mode === 'demo' ? 'SIMULATED demo reference. Not a device measurement.' : 'No current or last-known fix. Location is excluded from scoring.'}</p></> : <div className="no-map"><MapPin size={24}/><b>GPS UNAVAILABLE — EXCLUDED</b><span>No position has been acquired during this live session.</span></div>}
  </section>;
}

export default function App() {
  const [data, setData] = useState<Telemetry | null>(null);
  const [mode, setMode] = useState<Mode>('demo');
  const [connected, setConnected] = useState(false);
  const [packetRate, setPacketRate] = useState(0);
  const [scenario, setScenario] = useState('normal');
  const [scenarios, setScenarios] = useState<DemoScenario[]>([]);
  const [ports, setPorts] = useState<{ path: string; manufacturer?: string | null }[]>([]);
  const [selectedPort, setSelectedPort] = useState('');
  const [serialError, setSerialError] = useState<string | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [hours, setHours] = useState(24);
  const [weights, setWeights] = useState<Weights>({ motion: 45, smoke: 30, heart: 15, location: 10 });
  const [rawOpen, setRawOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [commandBusy, setCommandBusy] = useState(false);
  const [lastPacketAt, setLastPacketAt] = useState<string | null>(null);
  const samples = useRef<Sample[]>([]);
  const lastUiSample = useRef(0);

  const addLog = useCallback((entry: LogEntry) => setLogs((current) => [entry, ...current].slice(0, 100)), []);
  useEffect(() => {
    const socket = connect((message) => {
      if (message.type === 'telemetry') {
        const next = message as Telemetry;
        setMode(next.mode); setWeights(next.configuredWeights); setLastPacketAt(next.receivedAt);
        const time = Date.parse(next.receivedAt);
        if (time - lastUiSample.current >= 140 || !lastUiSample.current) {
          lastUiSample.current = time; setData(next);
          samples.current = [...samples.current, { time, acceleration: next.motion.accelerationMagnitude, dynamic: next.motion.dynamicAcceleration, gyro: next.motion.gyroscopeMagnitude, smoke: next.smoke.smoothed, smokeBaseline: next.smoke.baseline, heart: next.heart.bpm, heartBaseline: next.heart.baselineBpm }].slice(-180);
        }
      } else if (message.type === 'status') {
        setMode(message.mode); setConnected(!!message.connected); setSerialError(message.serialError ?? null); setLastPacketAt(message.lastPacketAt ?? null);
        if (message.latest === null) { setData(null); samples.current = []; lastUiSample.current = 0; }
      } else if (message.type === 'metrics') { setPacketRate(message.packetRate ?? 0); setLastPacketAt(message.lastPacketAt ?? null); }
      else if (message.type === 'log') addLog(message.entry);
      else if (message.type === 'event:reviewed') setEvents((current) => current.map((event) => event.id === message.event.id ? message.event : event));
    }, setConnected);
    return () => socket.close();
  }, [addLog]);

  const refresh = useCallback(async () => {
    const [portList, eventList, logList, scenarioList, health] = await Promise.allSettled([
      api<typeof ports>('/api/ports'), api<Event[]>(`/api/events?hours=${hours}`), api<LogEntry[]>('/api/logs'), api<{ selected: string; scenarios: DemoScenario[] }>('/api/demo/scenarios'), api<any>('/api/health'),
    ]);
    if (portList.status === 'fulfilled') { setPorts(portList.value); if (!selectedPort && portList.value.length === 1) setSelectedPort(portList.value[0]!.path); }
    if (eventList.status === 'fulfilled') setEvents(eventList.value);
    if (logList.status === 'fulfilled') setLogs(logList.value);
    if (scenarioList.status === 'fulfilled') { setScenarios(scenarioList.value.scenarios); setScenario(scenarioList.value.selected); }
    if (health.status === 'fulfilled') { setMode(health.value.mode); setPacketRate(health.value.packetRate); setLastPacketAt(health.value.lastPacketAt); if (health.value.configuredWeights) setWeights(health.value.configuredWeights); }
  }, [hours, selectedPort]);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 5000); return () => window.clearInterval(timer); }, [refresh]);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);

  const requestMode = async (next: Mode, portOverride = selectedPort) => {
    setCommandBusy(true); setSerialError(null);
    try { const status = await api<any>('/api/mode', { method: 'POST', body: JSON.stringify({ mode: next, serialPort: next === 'live' ? portOverride || undefined : undefined }) }); setMode(next); setConnected(!!status.connected); setSerialError(status.serialError ?? null); }
    catch (error) { setSerialError(String(error)); }
    finally { setCommandBusy(false); }
  };
  const changeScenario = async (next: string) => {
    setScenario(next); samples.current = []; setData(null);
    try { await api('/api/demo/scenario', { method: 'POST', body: JSON.stringify({ scenario: next }) }); } catch (error) { addLog({ time: new Date().toISOString(), message: String(error), level: 'error' }); }
  };
  const changeWeight = (key: SensorKey, value: number) => {
    const next: Weights = { ...weights, [key]: value };
    const others = SENSOR_ORDER.filter((item) => item !== key), remaining = 100 - value;
    const total = others.reduce((sum, item) => sum + weights[item], 0); let assigned = 0;
    others.forEach((item, index) => { const amount = index === others.length - 1 ? remaining - assigned : total ? Math.round(remaining * weights[item] / total) : Math.floor(remaining / others.length); next[item] = amount; assigned += amount; });
    setWeights(next); void api('/api/weights', { method: 'POST', body: JSON.stringify(next) }).catch((error) => addLog({ time: new Date().toISOString(), message: `Weight update failed: ${error}`, level: 'error' }));
  };
  const action = async (path: string, body?: unknown) => { try { await api(path, body ? { method: 'POST', body: JSON.stringify(body) } : { method: 'POST' }); addLog({ time: new Date().toISOString(), message: path.includes('smoke') ? 'MQ-2 baseline calibration restarted' : 'Heart baseline calibration restarted', level: 'info' }); } catch (error) { addLog({ time: new Date().toISOString(), message: String(error), level: 'error' }); } };
  const review = async (id: string, status: 'confirmed' | 'false-positive' | 'dismissed') => { try { const event = await api<Event>(`/api/events/${encodeURIComponent(id)}/review`, { method: 'POST', body: JSON.stringify({ status }) }); setEvents((current) => current.map((item) => item.id === id ? event : item)); } catch (error) { addLog({ time: new Date().toISOString(), message: `Review failed: ${error}`, level: 'error' }); } };
  const exportEvents = () => { const blob = new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'wristband-events.json'; anchor.click(); URL.revokeObjectURL(url); };

  const probability = data?.probability ?? null;
  const activeSensors = data?.coverage.active ?? 0;
  const packetAge = lastPacketAt ? Math.max(0, now - Date.parse(lastPacketAt)) : null;
  const dataFlowing = packetAge !== null && packetAge < 1500 && packetRate > 0;
  const chartPoints = samples.current;
  const points = useMemo(() => [
    { label: 'Magnitude', color: SENSOR_COLOR.motion, values: chartPoints.map((x) => x.acceleration) },
    { label: 'Dynamic acceleration', color: '#9cadd5', values: chartPoints.map((x) => x.dynamic) },
  ], [data]);
  const confirmedCount = events.filter((event) => event.reviewStatus === 'confirmed' && event.mode === mode).length;

  return <div className="app-shell">
    <header className="topbar"><a className="brand" href="#top"><span className="brand-mark"><Activity size={19}/></span><span>Wristband <small>/ sensing lab</small></span></a><nav><a href="#signals">Signals</a><a href="#evidence">Evidence</a><a href="#events">Events</a><a href="#diagnostics">Diagnostics</a></nav><div className="top-actions"><span className={`connection ${mode === 'demo' ? 'simulated' : connected ? 'good' : 'waiting'}`}>{mode === 'demo' ? 'SIMULATED' : connected ? 'ESP32 CONNECTED' : 'WAITING FOR SERIAL'}</span><span className="clock"><Clock3 size={14}/>{new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span></div></header>
    <main id="top">
      <section className="intro"><div><span className="eyebrow">LOCAL TELEMETRY · SCHEMA V2</span><h1>Wristband signal monitor</h1><p>Sensor evidence and data quality, processed locally on this Mac.</p></div><div className="mode-tools"><label className="select-label">DATA SOURCE<select value={mode} disabled={commandBusy} onChange={(event) => void requestMode(event.target.value as Mode)}><option value="demo">Demo · simulated</option><option value="live">Live ESP32</option></select></label>{mode === 'demo' ? <label className="select-label">DEMO SCENARIO<select value={scenario} onChange={(event) => void changeScenario(event.target.value)}>{(scenarios.length ? scenarios : SCENARIO_NAMES.map((id) => ({ id, label: id }))).map((item) => <option value={item.id} key={item.id}>{item.label}</option>)}</select></label> : <label className="select-label">SERIAL PORT<select value={selectedPort} onChange={(event) => { const path = event.target.value; setSelectedPort(path); if (mode === 'live') void requestMode('live', path); }}><option value="">Automatic detection</option>{ports.map((port) => <option key={port.path} value={port.path}>{port.path}{port.manufacturer ? ` · ${port.manufacturer}` : ''}</option>)}</select></label>}</div></section>

      {!connected && mode === 'live' && serialError && <div className="inline-alert"><AlertCircle size={17}/><span>{serialError}</span></div>}
      {!connected && mode === 'live' && !serialError && <div className="inline-alert info"><WifiOff size={17}/><span>Live mode selected. Connect the board and close Arduino Serial Monitor if it owns the USB port.</span></div>}

      <section className="hero-grid">
        <article className="probability-panel"><div className="section-head"><div><span className="eyebrow">CURRENT WEIGHTED EVIDENCE</span><h2>{mode === 'demo' ? 'Simulated pattern score' : 'Live evidence score'}</h2></div><span className={`pill alert-${(data?.alert ?? 'unavailable').toLowerCase()}`}>{data?.alert ?? 'WAITING'}</span></div>
          <div className="probability-row"><div className="probability-number">{probability === null ? <span className="unavailable-value">—</span> : <>{probability}<small>%</small></>}</div><div className="probability-summary"><b>{probability === null ? data?.predictionReason === 'NO_ACTIVE_CONFIGURED_WEIGHT' ? 'NO ACTIVE CONFIGURED WEIGHT' : 'INSUFFICIENT SENSOR DATA' : data?.eventState ?? 'ANALYZING'}</b><span>Rule-based evidence score · not a validated probability of smoking.</span><div className="progress"><i style={{ width: `${probability ?? 0}%` }}/></div></div></div>
          <div className="hero-stats"><div><small>CONFIDENCE</small><b>{data ? `${data.confidence}%` : '—'}</b><span>Input quality, not model accuracy</span></div><div><small>ACTIVE INPUTS</small><b>{activeSensors} / 4</b><span>Available and weighted</span></div><div><small>PACKET RATE</small><b>{packetRate || '—'} <em>Hz</em></b><span>{lastPacketAt ? `Last packet ${Math.max(0, Math.round((now - Date.parse(lastPacketAt)) / 1000))} s ago` : 'No packet yet'}</span></div></div>
        </article>
        <article className="pipeline-panel"><div className="section-head"><div><span className="eyebrow">LIVE DATA PATH</span><h2>Processing pipeline</h2></div><span className={`flow-status ${dataFlowing ? 'flowing' : ''}`}><i/>{dataFlowing ? 'RECEIVING' : 'WAITING'}</span></div><div className={`pipeline ${dataFlowing ? 'active' : ''}`}><div className="pipeline-sensors">{SENSOR_ORDER.map((key) => <span className={data?.sensors[key].available ? 'on' : ''} key={key}>{SENSOR_LABEL[key]}</span>)}</div><span className="pipe-arrow">↓</span><div className="pipe-node">ESP32-C3 · USB SERIAL</div><span className="pipe-arrow">↓</span><div className="pipe-node">FILTER · TEMPORAL FEATURES</div><span className="pipe-arrow">↓</span><div className="pipe-node">EVIDENCE · WEIGHT REDISTRIBUTION</div><span className="pipe-arrow">↓</span><div className="pipe-node">LOCAL DASHBOARD</div></div><small className="pipeline-foot">{dataFlowing ? `${packetRate} packets/s · data received ${packetAge ?? 0} ms ago` : 'Pipeline animation reflects incoming telemetry only.'}</small></article>
      </section>

      <section className="sensor-grid" id="signals">
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon blue"><Activity size={18}/></span><div><b>MPU6050</b><small>Motion sensor</small></div><Status health={data?.sensors.motion} label="MOTION"/></div><div className="primary-reading"><strong>{data?.motion.score ?? '—'}</strong><span>smoking-motion evidence /100</span></div><div className="readings-3">{[['AX', data?.raw.motion.ax.toFixed(3) ?? '—'], ['AY', data?.raw.motion.ay.toFixed(3) ?? '—'], ['AZ', data?.raw.motion.az.toFixed(3) ?? '—'], ['GX', data?.raw.motion.gx.toFixed(1) ?? '—'], ['GY', data?.raw.motion.gy.toFixed(1) ?? '—'], ['GZ', data?.raw.motion.gz.toFixed(1) ?? '—']].map(([label, value]) => <div key={label}><small>{label}</small><b>{value}</b></div>)}</div><div className="sensor-detail"><span>Gesture <b>{data?.motion.state ?? '—'}</b></span><span>Current <b>{data?.motion.currentGestureScore ?? '—'}/100</b></span><span>Repeats <b>{data?.motion.gestureCount ?? 0}</b></span><span>Similarity <b>{data?.motion.patternSimilarity ?? 0}%</b></span></div><QualityBar quality={data?.sensors.motion.quality ?? 0}/></article>
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon rose"><HeartPulse size={18}/></span><div><b>MAX30102</b><small>Optical pulse signal</small></div><Status health={data?.sensors.heart} label="HEART"/></div><div className="primary-reading"><strong>{data?.heart.bpm ?? '—'}</strong><span>beats per minute</span></div><div className="sensor-detail"><span>Baseline <b>{data?.heart.baselineBpm ?? 'Calibrating'} BPM</b></span><span>Change <b>{data?.heart.deltaBpm === null || data?.heart.deltaBpm === undefined ? '—' : `${data.heart.deltaBpm > 0 ? '+' : ''}${data.heart.deltaBpm} BPM`}</b></span><span>IR <b>{data?.raw.heart.ir.toLocaleString() ?? '—'}</b></span><span>Signal <b>{data?.raw.heart.fingerDetected ? 'Finger detected' : 'No finger'}</b></span></div><button className="text-action" onClick={() => void action('/api/heart/recalibrate')}><RotateCcw size={13}/> Recalibrate personal baseline</button><QualityBar quality={data?.sensors.heart.quality ?? 0}/></article>
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon orange"><Flame size={18}/></span><div><b>MQ-2</b><small>Gas / environment evidence</small></div><Status health={data?.sensors.smoke} label="MQ-2"/></div><div className="primary-reading"><strong>{data?.smoke.score ?? '—'}</strong><span>environmental evidence /100</span></div><div className="sensor-detail"><span>Raw ADC <b>{data?.smoke.raw ?? '—'}</b></span><span>Smoothed <b>{data?.smoke.smoothed ?? '—'}</b></span><span>Baseline <b>{data?.smoke.baseline ?? '—'}</b></span><span>Change <b>{data?.smoke.relative === null || data?.smoke.relative === undefined ? '—' : `${(data.smoke.relative * 100).toFixed(1)}%`}</b></span><span>State <b>{data?.smoke.state ?? '—'}</b></span></div><button className="text-action" onClick={() => void action('/api/smoke/recalibrate')}><RotateCcw size={13}/> Restart baseline calibration</button><QualityBar quality={data?.sensors.smoke.quality ?? 0}/><small className="sensor-disclaimer">Multiple gases affect MQ-2; it cannot identify cigarette smoke specifically.</small></article>
        <article className="sensor-card"><div className="sensor-heading"><span className="sensor-icon green"><MapPin size={18}/></span><div><b>NEO-6M</b><small>Location context</small></div><Status health={data?.sensors.location} label="GPS"/></div><div className="primary-reading"><strong>{data?.location.score ?? '—'}</strong><span>confirmed history context /100</span></div><div className="sensor-detail"><span>Fix <b>{data?.sensors.location.available ? 'Current' : 'No fix / stale'}</b></span><span>Satellites <b>{data?.raw.gps.satellites ?? '—'}</b></span><span>HDOP <b>{data?.raw.gps.hdop ?? '—'}</b></span><span>Fix age <b>{data ? `${Math.round(data.location.fixAgeMs / 1000)} s` : '—'}</b></span><span>Nearby confirmed <b>{data?.location.confirmedNearby ?? 0}</b></span></div><div className="gps-values">{data?.sensors.location.available ? <><span>{data.raw.gps.latitude?.toFixed(6)}</span><span>{data.raw.gps.longitude?.toFixed(6)}</span></> : <b>GPS UNAVAILABLE — EXCLUDED FROM SCORING</b>}</div><QualityBar quality={data?.sensors.location.quality ?? 0}/></article>
      </section>

      <section className="charts-section"><div className="section-head"><div><span className="eyebrow">TIME SERIES · PACKET DATA</span><h2>Signals over time</h2></div><span className="subtle-tag">Rolling 30-second window</span></div><div className="charts-grid"><Chart title="Acceleration" unit="g" series={points}/><Chart title="Gyroscope magnitude" unit="°/s" series={[{ label: 'Magnitude', color: SENSOR_COLOR.motion, values: chartPoints.map((x) => x.gyro) }]}/><Chart title="MQ-2 with baseline" unit="ADC" series={[{ label: 'Smoothed', color: SENSOR_COLOR.smoke, values: chartPoints.map((x) => x.smoke) }, { label: 'Baseline', color: '#a9b1ae', values: chartPoints.map((x) => x.smokeBaseline) }]}/><Chart title="Heart rate with baseline" unit="BPM" series={[{ label: 'BPM', color: SENSOR_COLOR.heart, values: chartPoints.map((x) => x.heart) }, { label: 'Baseline', color: '#a9b1ae', values: chartPoints.map((x) => x.heartBaseline) }]}/></div></section>

      <section className="analysis-grid" id="evidence"><article className="panel contribution-panel"><div className="section-head"><div><span className="eyebrow">BACKEND CALCULATION</span><h2>Actual weighted contributions</h2></div><span className="subtle-tag">Configured total {Object.values(weights).reduce((a, b) => a + b, 0)}%</span></div><div className="table-wrap"><table><thead><tr><th>INPUT</th><th>SCORE</th><th>CONFIGURED</th><th>EFFECTIVE</th><th>CONTRIBUTION</th><th>STATUS</th></tr></thead><tbody>{SENSOR_ORDER.map((key) => { const contribution = data?.contributions[key]; const health = data?.sensors[key]; return <tr key={key}><td><i className="table-dot" style={{ background: SENSOR_COLOR[key] }}/>{SENSOR_LABEL[key]}</td><td>{contribution?.score ?? '—'}</td><td>{data?.configuredWeights[key] ?? weights[key]}%</td><td className={health?.available ? 'effective' : 'excluded'}>{data?.effectiveWeights[key] ?? 0}%</td><td>{contribution?.contribution === null || contribution?.contribution === undefined ? 'Excluded' : contribution.contribution.toFixed(2)}</td><td><Status health={health} label=""/></td></tr>; })}</tbody></table></div><div className="weight-controls"><div className="section-head compact"><div><h3>Configured preferences</h3><span>Slider changes remain at 100%; excluded sensors retain their preference.</span></div></div><div className="sliders">{SENSOR_ORDER.map((key) => <label key={key}><span>{SENSOR_LABEL[key]} <b>{weights[key]}%</b></span><input aria-label={`${SENSOR_LABEL[key]} configured weight`} type="range" min="0" max="100" step="1" value={weights[key]} style={{ accentColor: SENSOR_COLOR[key] }} onChange={(event) => changeWeight(key, Number(event.target.value))}/></label>)}</div></div></article>
        <article className="panel why-panel"><div className="section-head"><div><span className="eyebrow">TRANSPARENT HEURISTIC</span><h2>Why this score?</h2></div><CircleHelp size={18} className="muted-icon"/></div><div className="why-list">{data ? SENSOR_ORDER.map((key) => { const contribution = data.contributions[key], health = data.sensors[key]; return <div className="why-item" key={key}><i style={{ background: SENSOR_COLOR[key] }}/><div><b>{SENSOR_LABEL[key]} {health.available ? `${contribution.score}/100 · ${contribution.effectiveWeight}% → ${contribution.contribution?.toFixed(2)}` : 'excluded'}</b><span>{health.available ? explanation(key, data) : unavailableReason(key, health.reason)}</span></div></div>; }) : <div className="empty-state">Waiting for backend telemetry. The dashboard remains usable while disconnected.</div>}</div><div className="final-score"><span>Final weighted evidence</span><b>{probability === null ? 'Unavailable' : `${probability}%`}</b></div><p className="model-note">Confidence ({data?.confidence ?? 0}%) reflects participating input quality and freshness. It is not a probability that the inference is correct.</p></article></section>

      <section className="map-history-grid"><MapPanel data={data} events={events} mode={mode}/><section className="panel events-panel" id="events"><div className="section-head"><div><span className="eyebrow">EXPLICIT EVENT LIFECYCLE</span><h2>Candidate and reviewed events</h2></div><div className="history-tools"><select aria-label="History time range" value={hours} onChange={(event) => setHours(Number(event.target.value))}><option value={1}>1 hour</option><option value={6}>6 hours</option><option value={24}>24 hours</option><option value={168}>7 days</option></select><button className="icon-button" onClick={exportEvents} title="Export events JSON"><Download size={15}/></button></div></div><div className="event-summary">{events.filter((event) => event.mode === mode).length} events · {confirmedCount} confirmed for {mode === 'demo' ? 'demo context' : 'live context'}</div>{events.filter((event) => event.mode === mode).length ? <div className="event-list">{events.filter((event) => event.mode === mode).slice(0, 20).map((event) => <article className="event-row" key={event.id}><div className="event-top"><b>{event.state}</b><span className={`review-state ${event.reviewStatus}`}>{event.reviewStatus}</span><time>{new Date(event.timestamp).toLocaleString()}</time></div><div className="event-meta"><span>{event.probability}% evidence</span><span>{event.confidence}% quality</span><span>{Math.round(event.durationMs / 1000)} s</span><span>{event.activeSensors.length}/4 inputs</span><span className={`mode-label ${event.mode}`}>{event.mode === 'demo' ? 'SIMULATED' : 'LIVE'}</span></div>{event.reviewStatus === 'candidate' && <div className="review-actions"><button onClick={() => void review(event.id, 'confirmed')}>Confirm</button><button onClick={() => void review(event.id, 'false-positive')}>False positive</button><button onClick={() => void review(event.id, 'dismissed')}>Dismiss</button></div>}</article>)}</div> : <div className="empty-state">No event candidates for this mode. A candidate requires sustained evidence from motion and an independent supporting signal.</div>}<p className="sensor-disclaimer">Candidates are potential patterns, not scientifically confirmed smoking events. Only manually confirmed events can affect same-mode location context.</p></section></section>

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
  return ({ NO_FINGER_SIGNAL: 'NO FINGER', CALIBRATING_BASELINE: 'CALIBRATING', NO_GPS_FIX: 'NO FIX', STALE_GPS_FIX: 'STALE FIX', POOR_GPS_QUALITY: 'POOR FIX', MPU_NOT_INITIALIZED: 'NOT FOUND', MAX30102_NOT_INITIALIZED: 'NOT FOUND', MOTION_STREAM_FROZEN: 'FROZEN', STALE_TELEMETRY: 'STALE', BASELINE_CALIBRATING: 'CALIBRATING', MQ2_WARMING: 'WARMING', INVALID_ADC_READING: 'FAULT', ADC_SATURATED: 'SATURATED', LOW_SIGNAL_QUALITY: 'LOW QUALITY', INVALID_BPM: 'INVALID BPM' } as Record<string, string>)[reason] ?? reason.replaceAll('_', ' ');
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
