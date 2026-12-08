# Local IoT Wristband MVP

A local ESP32-C3 → USB Serial → Node.js → WebSocket → React dashboard for a college prototype. Telemetry processing and scoring run on the Mac; the firmware only samples sensors and emits newline-delimited JSON.

**This is an experimental heuristic demonstration, not a scientifically validated smoking detector.** MQ-2 readings are environmental gas evidence and are not cigarette-specific. Probabilities and alert thresholds are illustrative. Demo mode is generated data and is labeled throughout the UI; it is never read from or written to the live serial connection. Physical hardware behavior has not been verified from this workspace.

## Project contents

- `firmware/wristband/wristband.ino` — ESP32-C3 Super Mini sketch, preserving the supplied sensor setup and pin map.
- `backend/` — TypeScript API, WebSocket, serial reader, temporal scoring modules, and in-memory event history.
- `frontend/` — white React/Vite dashboard, live map tiles from OpenStreetMap, weights, history, and diagnostics.

## Hardware and firmware

Confirmed mapping retained:

| Device | ESP32-C3 connection |
| --- | --- |
| MPU6050 + MAX30102 | SDA GPIO8, SCL GPIO9; addresses 0x68 and 0x57 |
| MQ-2 analog out | GPIO4 through the specified 10 kΩ / 15 kΩ divider; sensor powered at 5 V |
| NEO-6M GPS | TX → GPIO20 (ESP32 RX), RX → GPIO21 (ESP32 TX), 9600 baud |
| Future buzzer | GPIO3 reserved; no buzzer driver or pin output is implemented |

The sketch expects Arduino libraries `SparkFun MAX3010x Pulse and Proximity Sensor Library` (for `MAX30105.h` and `heartRate.h`). Select **Nologo ESP32C3 Super Mini** in Arduino IDE (FQBN `esp32:esp32:nologo_esp32c3_super_mini`) and enable **Hardware CDC and JTAG** plus **USB CDC On Boot**. Choose the ESP32 USB port, install the SparkFun library, then open and flash `firmware/wristband/wristband.ino`. The generic ESP32-C3 Dev Module profile defaults USB CDC off, so `Serial` telemetry will not appear over the native USB port with that profile. Use 115200 baud. It sends one JSON object per line at 10 Hz. Acceleration stays in g and angular velocity in degrees/second, matching the supplied working sketch. `timestamp` is device uptime in seconds; the backend records wall-clock receive time separately. An invalid GPS fix omits latitude/longitude rather than reporting 0,0 as a position.

The attached working sketch was provided as text and reviewed, but no existing project source was present in the project directory. The sketch was compiled and flashed to the connected ESP32-C3 Super Mini using the installed Arduino CLI. Live JSON telemetry was verified at about 9 packets/second. MPU6050 and MQ-2 values are arriving; the latest observed packet reported no finger signal and no GPS fix indoors. GPS acquisition outdoors was not re-tested in this run.

## Run on macOS

Requirements: Node.js 20.19+ (or Node.js 22.12+) and npm. Open two Terminal tabs.

Backend:

```sh
cd backend
cp .env.example .env
npm install
npm run dev
```

Frontend:

```sh
cd frontend
npm install
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). The dashboard starts in **Demo mode** with clearly simulated telemetry. Select **Live ESP32** when the board is attached. The backend scans for a likely USB serial device every five seconds. The backend auto-detects USB CDC/serial ports. To select a port explicitly on macOS, start it with `SERIAL_PORT=/dev/cu.usbmodem11301 npm run dev` (use the exact device shown in Arduino IDE → Tools → Port, or `ls /dev/cu.*`). Serial speed defaults to 115200 and can be changed with `SERIAL_BAUD`.

Local endpoints: API `http://localhost:8787`, WebSocket `ws://localhost:8787`. `GET /api/health`, `/api/ports`, `/api/history?hours=24`, `/api/logs`; `POST /api/mode`, `/api/weights`, and `/api/baseline/reset`.

## Scoring notes

The modular rule engine calculates four 0–100 scores and applies 40/30/20/10 default weights. Motion uses an eight-second sample window, gesture phases, acceleration/gyro magnitude, jerk, gesture duration, and recent repetition consistency. Smoke uses a smoothed rolling baseline that can be reset from the dashboard. Heart score is unavailable without finger signal and a plausible BPM. Location score only reflects recent high-probability events near a valid fix; the reference coordinate (30.706735, 76.754538) is a demo reference, not a fabricated event history. Confidence measures sensor availability and packet freshness, not the correctness of the smoking inference.

Alerts are software state only: below 50 OFF, 50–74 WARNING, 75+ ALERT. GPIO3 is reserved but is not configured or driven.

## Build checks

```sh
cd backend && npm run build
cd ../frontend && npm run build
```

All event history is held in memory and clears when the backend restarts. OpenStreetMap tiles require internet access; sensor data and scoring stay local. The dashboard uses OpenStreetMap attribution. Demo telemetry can generate demo-tagged history entries; filter or identify them by the mode column before interpreting any data.
