import { parseTelemetry, type TelemetryEngine } from './telemetry.js';
import type { Mode } from './types.js';
export type Log = (message: string, level?: 'info' | 'error' | 'warning') => void;
export async function listSerialPorts() {
  const { DarwinBinding } = await import('@serialport/bindings-cpp/dist/darwin.js');
  return (await DarwinBinding.list()).map((p) => ({ path: p.path, manufacturer: p.manufacturer ?? null, serialNumber: p.serialNumber ?? null }));
}
export function isWristbandPort(p: { path: string; manufacturer?: string | null }) {
  return /usbmodem|usbserial|ttyUSB|ttyACM|cp210|ch34|wch|ftdi|espressif|arduino/i.test(`${p.path} ${p.manufacturer ?? ''}`);
}
export async function connectSerial(engine: TelemetryEngine, mode: Mode, onTelemetry: (x: unknown) => void, onLog: Log, requestedPath?: string) {
  const [{ DarwinBinding }, { ReadlineParser }, { SerialPortStream }] = await Promise.all([
    import('@serialport/bindings-cpp/dist/darwin.js'),
    import('@serialport/parser-readline'),
    import('@serialport/stream'),
  ]);
  const ports = await listSerialPorts();
  const path = requestedPath || process.env.SERIAL_PORT || ports.find(isWristbandPort)?.path;
  if (!path) throw new Error('No serial port found. Select a port or set SERIAL_PORT.');
  const baudRate = Number(process.env.SERIAL_BAUD || 460800);
  const port = new SerialPortStream({ binding: DarwinBinding, path, baudRate, autoOpen: false });
  await new Promise<void>((resolve, reject) => port.open((error) => error ? reject(error) : resolve()));
  const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
  let measuredPackets = 0, measuredBytes = 0, batchStartedAt = 0;
  parser.on('data', (line: string) => {
    const text = String(line).trim();
    if (!text.startsWith('{')) { if (text) onLog(`SERIAL TEXT · ${text.slice(0, 120)}`, 'warning'); return; }
    try {
      const bytes = Buffer.byteLength(text) + 1;
      if (measuredPackets === 0) batchStartedAt = Date.now();
      measuredPackets++; measuredBytes += bytes;
      if (measuredPackets >= 125) {
        const elapsedSeconds = Math.max(0.001, (Date.now() - batchStartedAt) / 1000);
        onLog(`RX ${measuredPackets} packets · ${(measuredPackets / elapsedSeconds).toFixed(1)} packets/s · ${Math.round(measuredBytes / measuredPackets)} bytes/packet · ${(measuredBytes / elapsedSeconds).toFixed(0)} B/s`);
        measuredPackets = 0; measuredBytes = 0; batchStartedAt = 0;
      }
      onTelemetry(engine.process(parseTelemetry(text), mode));
    }
    catch (error) { onLog(`Rejected serial packet (${Buffer.byteLength(text)} bytes): ${error instanceof Error ? error.message : 'invalid telemetry'}`, 'error'); }
  });
  parser.on('error', (error) => onLog(`Serial parser error: ${error.message}`, 'error'));
  port.on('error', (error) => onLog(`Serial error: ${error.message}`, 'error'));
  port.on('close', () => onLog(`Serial port ${path} disconnected`, 'error'));
  onLog(`Connected to ${path} at ${baudRate} baud`);
  return port;
}
