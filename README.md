# IoT Wristband V2

An experimental local prototype: ESP32-C3 SuperMini → USB CDC serial **or shared-Wi-Fi telemetry** → TypeScript/Node backend → WebSocket → React/Vite dashboard. Sensor processing, temporal scoring, history, and demo scenarios run on the Mac. No cloud API is used. OpenStreetMap tiles are fetched by the browser for the map; font assets are local/system fonts.

**This is a rule-based engineering prototype, not a scientifically validated cigarette-smoking detector.** The score is weighted heuristic evidence, not a probability of guilt or a measure of model accuracy. MQ-2 responds to multiple gases and cannot identify cigarette smoke. GPS is optional context and cannot prove behavior. No machine-learning model has been trained. The software alert is only a state; GPIO3 is reserved and no physical buzzer driver is implemented.

## Project structure

- `firmware/wristband/wristband.ino` — version 2 newline-delimited JSON firmware.
- `backend/src/` — strict parser, sensor health, temporal scorers, event review, local REST/WebSocket server, and tests.
- `frontend/src/` — white monitoring dashboard, signal plots, map heat layer, event controls, and diagnostics.
- `backup/v1-before-v2-20261201/` — pre-V2 source snapshot. It is a backup; work from the top-level project folders.

## Hardware and preserved wiring

| Device | ESP32-C3 SuperMini |
|---|---|
| MPU6050 + MAX30102 I²C | SDA GPIO8, SCL GPIO9; addresses 0x68 and 0x57 |
| MQ-2 analog output | GPIO4 through the existing 10 kΩ / 15 kΩ divider; MQ-2 powered at 5 V |
| NEO-6M UART | Module TX → GPIO20 (ESP32 RX); module RX → GPIO21 (ESP32 TX); 9600 baud |
| Future software alert | GPIO3 reserved only; not configured or driven |

Install the **SparkFun MAX3010x Pulse and Proximity Sensor Library** in Arduino IDE. Use **Nologo ESP32C3 Super Mini**, FQBN `esp32:esp32:nologo_esp32c3_super_mini`, with **Hardware CDC and JTAG** and **USB CDC On Boot** enabled. Use the native USB port. Telemetry is 460800 baud, newline-delimited JSON, schema version 2. On native USB CDC the configured baud may not represent a physical UART rate; host/board throughput still must be measured on the actual board.

Firmware requests a 25 Hz packet interval. A typical JSON packet is expected to be under 400 bytes, or under about 10 kB/s at that interval; 460800 8-N-1 has a theoretical byte budget around 46 kB/s. This is a sizing estimate, not a measured hardware result. The backend logs measured live packet sizes and byte throughput after it has received enough serial packets. Verify actual rate, packet loss, and USB behavior on the connected board before relying on the target rate.

The current connected board was flashed successfully and streamed valid V2 packets through the backend. Motion and MQ-2 were active in that short run; the heart sensor reported no finger contact and GPS had no fix indoors, so their physical response and outdoor GPS reacquisition remain unverified. The existing sensor setup and pin mapping are preserved. Firmware reports sequence/uptime, accelerometer/gyroscope, MAX30102 IR and valid rolling BPM, MQ-2 ADC, GPS fix quality/age, and sensor initialization state. GPS coordinates are emitted only with a fresh GGA fix. The fix expires after four seconds; backend checks freshness, satellites, HDOP, and coordinate validity independently. MQ-2's software state machine has a five-second warm-up gate followed by baseline collection; this is not an electrical health check or a substitute for the MQ-2 heater's physical conditioning/calibration requirements. A plausible ADC value alone does not prove that the sensor is electrically connected.

## Mac setup and run

Use Node.js 22 LTS (22.12+; tested with 22.19) and npm. Open two Terminal tabs.

**Terminal 1 — backend:**

```sh
cd "/Users/manmeetrahi/Desktop/IoT Wristband MVP/backend"
nvm use 22
npm ci
npm run build
npm test
HOST=0.0.0.0 npm run dev
```

The backend starts in clearly labelled **Demo** mode. With `HOST=0.0.0.0`, it accepts connections from devices on the local network at port `8787` (API and WebSocket). Without this setting it remains laptop-only. To use the board, switch to **Live ESP32** in the dashboard and select a port. Alternatively, set the serial port at startup:

```sh
SERIAL_PORT=/dev/tty.usbmodem11301 SERIAL_BAUD=460800 npm run dev
```

Replace the example port with the path listed by `GET /api/ports` (on this Mac it is `/dev/tty.usbmodem11301`). The dashboard can select it automatically. Close Arduino Serial Monitor before connecting. The backend also scans USB serial devices and retries after disconnects. Do not run the serial monitor and backend against the same port at once.

### Shared phone-hotspot Wi-Fi transport

The Mac and ESP32 must join the **same phone hotspot**. The frontend remains on the Mac, and the Mac backend receives each version-2 raw telemetry JSON packet from the wristband. Use the Mac's hotspot-network IP as the device destination; `localhost` is only valid on the Mac itself. Find the IP with `ipconfig getifaddr en0` or in System Settings → Wi-Fi → Details.

Configure the backend's `.env` with:

```dotenv
HOST=0.0.0.0
PORT=8787
DEVICE_TRANSPORT=auto
WIFI_INGEST_TOKEN=replace-with-a-long-random-secret
```

Generate a token locally with `openssl rand -hex 32`. Put the same token in the firmware's HTTP `Authorization: Bearer <token>` header; put the hotspot name and password in the firmware's Wi-Fi settings. Keep the token private and do not commit `.env`. Restart the backend after changing these values. `DEVICE_TRANSPORT=auto` prefers active Wi-Fi packets and keeps USB serial as a fallback; choose `wifi` to disable serial telemetry or `serial` to disable Wi-Fi ingestion. In auto mode the dashboard shows both the wireless preference and USB backup selector.

The firmware sender must `POST` one raw schema-v2 JSON object per packet to `http://<MAC-HOTSPOT-IP>:8787/api/device/telemetry` with `Content-Type: application/json` and the bearer token. The dashboard must be switched to **Live ESP32**. The receiver validates schema/sequence, runs the same scoring and event pipeline, writes the normal CSV windows, and broadcasts processed telemetry to the dashboard. Wi-Fi packets are accepted when `DEVICE_TRANSPORT=auto` or `wifi`, a token is configured, and the backend is in Live mode. In auto mode, a fresh Wi-Fi stream takes priority; if it stops, USB serial can reconnect as a fallback. This project change adds the receiver, but does not modify or flash the Arduino sketch; wireless hardware streaming remains unverified until the firmware sender is added and tested on the board.

Keep the laptop and ESP32 on the same hotspot and allow Node.js through the macOS private-network firewall prompt if shown. A hotspot setting that isolates clients will prevent delivery. Do not port-forward the receiver or expose it to the public internet. The dashboard works without internet, but OpenStreetMap tiles need internet access.

**Terminal 2 — dashboard:**

```sh
cd "/Users/manmeetrahi/Desktop/IoT Wristband MVP/frontend"
nvm use 22
npm ci
npm run build
npm run dev
```

The Vite dashboard listens on the local network. On the Mac, open `http://localhost:5173`; on a phone connected to the same Wi-Fi, open `http://<Mac-Wi-Fi-IP>:5173`. The frontend automatically uses the same host at port `8787` for its API and WebSocket, so you do not need a separate phone-specific API setting. Demo telemetry is never represented as live hardware data.

Run only one frontend dev server at a time. Port `5173` is strict: if it is already occupied, Vite reports that instead of silently moving to `5174`. Return to the Terminal tab running the old frontend and press **Ctrl+C**, then start it again once.

**Phone access:** On the Mac, find its Wi-Fi IP with `ipconfig getifaddr en0`. Start the backend with `HOST=0.0.0.0 npm run dev`, and start the frontend with `npm run dev` in its own Terminal tab. Then visit `http://<that-IP>:5173` on the phone. For example, if the command prints `192.168.1.42`, open `http://192.168.1.42:5173`. The backend health check is `http://<that-IP>:8787/api/health`. If macOS asks whether Node may accept incoming connections, allow it on private networks. Keep both devices on the same regular Wi-Fi (guest Wi-Fi may block device-to-device connections). This exposes the unauthenticated prototype to devices on that local network only; do not configure router port forwarding or expose it to the public internet.

Quick checks:

```sh
curl http://127.0.0.1:8787/api/health
curl http://127.0.0.1:8787/api/ports
```

Stop each dev server with **Ctrl+C** in its Terminal tab.

## Five-minute CSV handoff to a teammate

The backend exports one row per **live** telemetry packet into `backend/exports/`. The default window is five minutes (`CSV_WINDOW_MS=300000`). Demo packets are never exported. While a window is open, its file ends in `.partial.csv`; only the finished `.csv` file should be consumed by an ML watcher. The `GET /api/exports` endpoint reports the active window, completed file, and upload status. To limit disk use, the Mac keeps only the newest completed CSV and its metadata; when another five-minute window closes, the previous completed CSV is deleted. The current window remains as a `.partial.csv` while it is collecting; interrupted partial files are removed after the next complete window is written.

Each CSV contains timestamps and sequence numbers, raw motion axes/gyro, temporal motion features, MQ-2 readings and evidence, heart IR/BPM and evidence, GPS fix quality, weighted evidence and event state. Missing sensor values are blank and have availability/status fields. GPS coordinates are excluded by default; set `CSV_INCLUDE_GPS=true` if the teammate specifically needs them. `window_label_smoked` is intentionally blank for manual ground-truth labeling. Heuristic evidence and `event_state` are not ground truth and must not be treated as confirmed smoking labels.

### Set up teammate CSV delivery over Tailscale

The sender settings live in `backend/.env` (ignored by Git). The backend reads this file whenever you start it with `npm run dev` or `npm start`. Keep the shared token private. Each completed five-minute **live** CSV is sent to the receiver; demo data is never sent. The Mac keeps only the newest completed local CSV, while the receiver retains the CSVs it has received.

On your teammate’s Windows laptop:

1. Install Tailscale, accept your tailnet invitation, sign in, and confirm the Windows device appears as connected in your Tailscale **Machines** list.
2. Copy `tools/csv_receiver.py` to their laptop and install Python 3 if needed.
3. In PowerShell, set the same token as `CSV_PUSH_TOKEN` in `backend/.env`, then start the receiver:

```powershell
$env:CSV_RECEIVER_TOKEN = 'same shared token as backend/.env'
py -3 .\csv_receiver.py --directory "$env:USERPROFILE\wristband-csv" --host 0.0.0.0 --port 8788
```

If Windows Firewall prompts, allow Python on the appropriate private network. Leave the PowerShell window open while receiving files. The receiver saves each CSV into `wristband-csv` on the teammate’s laptop.

On your Mac, use the teammate’s Tailscale IP in `backend/.env` as `CSV_PUSH_URL`, and put the matching secret in `CSV_PUSH_TOKEN`. The current settings are already filled in for the provided IP and token. If you update them, restart the backend for the changes to take effect; choose **Live ESP32** in the dashboard after it restarts. A successful `tailscale ping 100.112.63.56` and `curl http://100.112.63.56:8788/health` confirm connectivity and receiver readiness. The receiver must be running for the health check to succeed.

If `tailscale ping` says `no matching peer`, the Windows laptop is not currently visible to this Mac’s tailnet. Confirm the friend accepted the external-user invitation, signed in to the invited account, and the Windows Tailscale app is connected. The Windows machine should appear in your Tailscale **Machines** list first. Do not use router port forwarding or expose the receiver to the public internet.

A 200 response from `/ingest` confirms a CSV arrived. Delivery retries a few times on a completed window; failed delivery is shown in `/api/exports` and the local newest CSV remains available. The backend sends on five-minute window completion, so initial delivery takes up to five minutes after Live mode starts.

## V2 scoring and data quality

Initial **configured** weights are Motion 45%, MQ-2 30%, Heart 15%, GPS 10%. Configured sliders always sum to 100%. The backend independently determines availability and normalizes only the weights for available sensors. An excluded sensor receives exactly 0% effective weight and contributes nothing; configured preference remains unchanged so it returns automatically when the sensor becomes available again. Effective weights are allocated to 0.01 percentage points using largest remainder.

Examples:

| Available inputs | Effective weights |
|---|---|
| All four | Motion 45%, MQ-2 30%, Heart 15%, GPS 10% |
| No GPS fix and no saved location | Motion 50%, MQ-2 33.33%, Heart 16.67%, GPS 0% |
| No GPS fix with a saved last-known location | Location-history scoring uses the saved coordinates and location retains a normalized share |
| No GPS and no finger, with no saved location | Motion 60%, MQ-2 40%, Heart 0%, GPS 0% |
| No configured weight among available inputs | Prediction unavailable: `NO_ACTIVE_CONFIGURED_WEIGHT` |
| No available inputs | Probability null, confidence 0, `INSUFFICIENT SENSOR DATA` |

GPS needs a fresh fix (≤4 s), valid GGA quality, at least four satellites, HDOP ≤5, and valid non-zero coordinates to be treated as a current fix. If no usable current fix exists but a saved fix is available, live mode uses those last-known coordinates as the reference point for location-history scoring and includes that score in the weighted evidence. The dashboard labels it **LAST KNOWN** and shows its age; it does not present it as a fresh hardware fix. Without either a usable fix or saved coordinates, GPS is excluded and its weight is redistributed.

The motion module maintains a 10-second device-time window, low-pass gravity estimate, dynamic acceleration, smoothed gyro magnitude, jerk, orientation change, gesture phases, and completed gesture features. It compares recent gesture shape, cadence, and timing consistency. It is a rule-based smoking-like pattern heuristic; it cannot reliably distinguish drinking, eating, scratching, or other overlapping gestures.

Heart evidence is unavailable until a finger is detected with acceptable signal and a stable personal baseline is collected. The baseline is a median of stable valid BPM samples. The bounded response uses deviation from that baseline and is reduced during intense wrist motion. The dashboard can restart calibration. Missing BPM is never treated as 0 BPM.

MQ-2 is smoothed and locally baseline-calibrated. It enters `WARMING`, `CALIBRATING`, `ACTIVE`, or `FAULT`; saturation and invalid samples are excluded. Baseline adaptation is slow and frozen during elevated readings, then drifts only during quiet recovery. Use the dashboard recalibration control after moving the device to a clean-air baseline environment. The change is relative ADC evidence, not ppm or cigarette identification.

Probability is the rounded weighted sensor evidence score. Confidence is the quality/freshness score for sensors actually contributing to that calculation; it is not model accuracy. The contribution table and `WHY THIS SCORE?` use the backend's exact component scores, effective weights, and contribution values.

## Event and location context

The event detector uses sustained weighted evidence, a motion pattern, a separate supporting signal, and a 30-second cooldown. A candidate is shown as a **potential pattern**, never as a confirmed smoking event. Candidates can be reviewed as Confirmed, False positive, or Dismissed. Location-history scoring uses manually confirmed events plus sustained live high-score episodes as heuristic evidence. Context queries use a 125 m radius, up to 90 days of history, and distance/time/score decay. These scores are heuristic context, not verified smoking locations. Demo and live histories are filtered separately. Scenario changes clear demo history. Candidate/event review history remains in memory and is cleared when the backend restarts.

Separately, sustained **live** evidence scores at or above `HIGH_SCORE_THRESHOLD` (default 70) for `HIGH_SCORE_DWELL_MS` (default 3000 ms) are stored once per episode in `backend/data/live-high-score-events.json`. The episode closes below `HIGH_SCORE_RESET_BELOW` (default 60). Records include peak score, confidence, sample count, the most recent valid GPS fix, and the age of that fix. This local store retains up to 5,000 episodes across backend restarts. The last valid GPS fix is also saved to `backend/data/last-known-gps.json` and restored after restart; when needed, it is used as the last-known reference point for history scoring. Sustained high-score observations can feed back into location context but remain heuristic, not confirmed smoking events. The Leaflet heat layer combines these live observations with manually confirmed event locations; the map labels the high-score layer as heuristic. OpenStreetMap tiles require internet access and their attribution remains visible.

## Demo scenarios

Select these in the dashboard while in Demo mode: Normal/resting, Walking, Drinking, Eating, Phone use, Random wrist movement, Smoking-like repeated gesture, MQ-2 environmental spike, GPS unavailable, Heart without finger contact, and Combined sensor degradation. Each scenario creates versioned raw sensor packets and feeds them through the same parser, filters, availability checks, temporal scoring, weight normalization, event detector, and WebSocket stream as live telemetry. Scenario switching resets demo temporal calibration and demo history. All demo data is marked `SIMULATED`; it is not hardware evidence.

## API and diagnostics

- `GET /api/health` — mode, selected transport, connection state, measured packet rate, last packet, sensor availability, weights, confidence, probability, latest payload.
- `POST /api/device/telemetry` — authenticated raw schema-v2 telemetry receiver for the shared-hotspot Wi-Fi transport.
- `GET /api/ports` — serial ports for manual selection.
- `GET /api/demo/scenarios` and `POST /api/demo/scenario` — scenario options and selection.
- `GET /api/telemetry?seconds=30` — recent raw/processed telemetry for the current mode.
- `GET /api/events?hours=24&mode=live&status=candidate` — event lifecycle history.
- `GET /api/heatmap/events` — persisted live high-score episodes and their last-known GPS coordinates.
- `POST /api/events/:id/review` with `{ "status": "confirmed" | "false-positive" | "dismissed" }` — review a candidate.
- `POST /api/weights`, `/api/smoke/recalibrate`, `/api/heart/recalibrate`, `/api/mode` — controls.
- `GET /api/logs` — transport, sensor exclusion, calibration, and event messages.

Malformed, legacy (non-v2), duplicate-sequence, and non-finite packets are rejected with a diagnostic instead of silently treated as current sensor data. Serial reconnect attempts are guarded against duplicates. Demo and live scorer state is isolated.

## Tests and limitations

```sh
cd backend
npm test
npm run build
cd ../frontend
npm run build
```

Backend tests cover dynamic weights and null prediction states, GPS validity/freshness and review isolation, personal heart baselines, MQ-2 calibration and baseline freeze, motion inactivity/repetition/walking/random/irregular sequences and gaps, strict schema parsing, and end-to-end GPS/no-finger redistribution. The frontend TypeScript typecheck and Vite production build both pass. The backend esbuild bundle and test suite pass. The standalone backend TypeScript checker stalled while reading local source files in this environment, so backend static type checking remains unverified here.

Physical sensor accuracy, actual 25 Hz packet stability, serial throughput, outdoor GPS acquisition, wrist-mounted pulse quality, MQ-2 heater conditioning, and behavior while wearing the band still require hardware validation. The earlier V1 firmware was flashed and live data was observed, but this V2 firmware has not been flashed or verified unless explicitly reported in the current work session. Synthetic motion is only a software test; it is not a substitute for labelled human activity data.
