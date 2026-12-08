// Use the host serving the dashboard so phones on the same Wi-Fi reach the Mac backend.
const API = import.meta.env.VITE_API_URL || `http://${window.location.hostname}:8787`;
const WS = API.replace(/^http/, 'ws');
export { API };

export function connect(onMessage: (message: any) => void, onState: (connected: boolean) => void) {
  let socket: WebSocket | null = null, stopped = false, timer = 0, attempt = 0;
  const open = () => {
    if (stopped) return;
    socket = new WebSocket(WS);
    socket.onopen = () => { attempt = 0; onState(true); };
    socket.onclose = () => { onState(false); if (!stopped) timer = window.setTimeout(open, Math.min(5000, 600 + attempt++ * 500)); };
    socket.onerror = () => socket?.close();
    socket.onmessage = (event) => { try { onMessage(JSON.parse(event.data)); } catch { /* Ignore malformed server frames; next frame can recover. */ } };
  };
  open();
  return {
    send(value: unknown) { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); },
    close() { stopped = true; window.clearTimeout(timer); socket?.close(); },
  };
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  if (!response.ok) throw new Error(await response.text());
  return response.json() as Promise<T>;
}
