#include <Wire.h>
#include <MAX30105.h>
#include "heartRate.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <string.h>

// Fill these in locally before uploading. Do not share the hotspot password or token.
const char *WIFI_SSID = "YOUR_PHONE_HOTSPOT_NAME";
const char *WIFI_PASSWORD = "YOUR_PHONE_HOTSPOT_PASSWORD";
// The laptop's hotspot-network IP can change. Find it on the Mac and update this URL if needed.
const char *WIFI_INGEST_URL = "http://YOUR_MAC_HOTSPOT_IP:8787/api/device/telemetry";
const char *WIFI_INGEST_TOKEN = "PASTE_WIFI_INGEST_TOKEN_FROM_BACKEND_ENV";

// Confirmed ESP32-C3 SuperMini wiring; GPIO3 remains software-only.
#define SDA_PIN 8
#define SCL_PIN 9
#define MQ2_PIN 4
#define BUZZER_PIN 3 // Reserved only. No physical buzzer driver is implemented.
#define GPS_RX_PIN 20
#define GPS_TX_PIN 21
#define MPU_ADDR 0x68
#define TELEMETRY_BAUD 460800
#define SAMPLE_INTERVAL_MS 23UL       // Preserves the current ~43 Hz sampling interval.
#define GPS_STALE_TIMEOUT_MS 4000UL
#define DEBUG_LOGS 0

// The acquisition loop never waits for Wi-Fi. This small queue keeps only recent packets
// when the network is slower than sampling; USB serial continues to receive every packet.
static constexpr size_t WIFI_PACKET_CAPACITY = 4;
static constexpr size_t WIFI_PACKET_SIZE = 512;
struct WifiPacket {
  uint16_t length;
  char body[WIFI_PACKET_SIZE];
};
QueueHandle_t wifiPacketQueue = nullptr;

MAX30105 particleSensor;
HardwareSerial GPSSerial(1);
int16_t accelX = 0, accelY = 0, accelZ = 0, gyroX = 0, gyroY = 0, gyroZ = 0;
float ax = 0, ay = 0, az = 0, gx = 0, gy = 0, gz = 0;
long irValue = 0;
float bpm = 0, beatAvg = 0;
const byte RATE_SIZE = 8;
float rates[RATE_SIZE] = {0};
byte rateCount = 0, rateSpot = 0;
long lastBeat = 0;
String gpsLine;
bool gpsEverFixed = false;
float gpsLat = 0, gpsLon = 0, gpsAlt = 0;
int gpsSatellites = 0, gpsFixQuality = 0;
float gpsHDOP = 99.99;
unsigned long lastGpsFixMs = 0, lastMpuReadMs = 0, lastPrint = 0;
uint32_t sequenceNumber = 0;
bool mpuAvailable = false, maxAvailable = false;

void wifiSenderTask(void *parameter);
void enqueueWifiPacket(const char *packet, size_t length);

void setup() {
  Serial.begin(TELEMETRY_BAUD);
  delay(300);
  pinMode(MQ2_PIN, INPUT);
  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(400000);
  Wire.beginTransmission(MPU_ADDR);
  mpuAvailable = Wire.endTransmission() == 0;
  if (mpuAvailable) {
    Wire.beginTransmission(MPU_ADDR); Wire.write(0x6B); Wire.write(0); Wire.endTransmission();
    Wire.beginTransmission(MPU_ADDR); Wire.write(0x1C); Wire.write(0x10); Wire.endTransmission();
    Wire.beginTransmission(MPU_ADDR); Wire.write(0x1B); Wire.write(0x08); Wire.endTransmission();
  }
  maxAvailable = particleSensor.begin(Wire, I2C_SPEED_FAST);
  if (maxAvailable) {
    particleSensor.setup();
    particleSensor.setPulseAmplitudeRed(0x0A);
    particleSensor.setPulseAmplitudeIR(0x0A);
    particleSensor.setPulseAmplitudeGreen(0);
  }
  GPSSerial.begin(9600, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  wifiPacketQueue = xQueueCreate(WIFI_PACKET_CAPACITY, sizeof(WifiPacket));
  if (wifiPacketQueue) {
    // Separate task means Wi-Fi association and HTTP requests cannot block sensor sampling.
    xTaskCreate(wifiSenderTask, "wifi_sender", 8192, nullptr, 1, nullptr);
  }
#if DEBUG_LOGS
  Serial.printf("MPU6050=%s MAX30102=%s GPS baud=9600 telemetry=%lu\n", mpuAvailable ? "ready" : "missing", maxAvailable ? "ready" : "missing", TELEMETRY_BAUD);
#endif
}

void loop() {
  readMPU6050();
  readMAX30102();
  readGPS();
  const unsigned long now = millis();
  if ((unsigned long)(now - lastPrint) >= SAMPLE_INTERVAL_MS) {
    lastPrint = now;
    printTelemetry(analogRead(MQ2_PIN), now);
  }
}

void enqueueWifiPacket(const char *packet, size_t length) {
  if (!wifiPacketQueue || length == 0 || length >= WIFI_PACKET_SIZE) return;
  WifiPacket item;
  item.length = (uint16_t)length;
  memcpy(item.body, packet, length);
  // Prefer the newest sample if the queue is full. Never wait in the sensor loop.
  if (xQueueSend(wifiPacketQueue, &item, 0) != pdTRUE) {
    WifiPacket discarded;
    xQueueReceive(wifiPacketQueue, &discarded, 0);
    xQueueSend(wifiPacketQueue, &item, 0);
  }
}

void wifiSenderTask(void *parameter) {
  (void)parameter;
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long lastReconnectAttempt = millis();
  WifiPacket item;

  for (;;) {
    if (WiFi.status() != WL_CONNECTED) {
      // Drop stale samples while offline; the queue should not replay old telemetry later.
      while (xQueueReceive(wifiPacketQueue, &item, 0) == pdTRUE) {}
      if ((unsigned long)(millis() - lastReconnectAttempt) >= 5000UL) {
        lastReconnectAttempt = millis();
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
      }
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    if (xQueueReceive(wifiPacketQueue, &item, pdMS_TO_TICKS(250)) != pdTRUE) continue;
    WiFiClient client;
    HTTPClient http;
    http.setConnectTimeout(1000);
    http.setTimeout(1000);
    if (http.begin(client, WIFI_INGEST_URL)) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("Authorization", String("Bearer ") + WIFI_INGEST_TOKEN);
      http.POST((uint8_t *)item.body, item.length);
      http.end();
    }
    vTaskDelay(1);
  }
}

void readMPU6050() {
  if (!mpuAvailable) return;
  Wire.beginTransmission(MPU_ADDR); Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return;
  Wire.requestFrom(MPU_ADDR, 14, true);
  if (Wire.available() < 14) return;
  accelX = (int16_t)(Wire.read() << 8 | Wire.read());
  accelY = (int16_t)(Wire.read() << 8 | Wire.read());
  accelZ = (int16_t)(Wire.read() << 8 | Wire.read());
  Wire.read(); Wire.read();
  gyroX = (int16_t)(Wire.read() << 8 | Wire.read());
  gyroY = (int16_t)(Wire.read() << 8 | Wire.read());
  gyroZ = (int16_t)(Wire.read() << 8 | Wire.read());
  ax = accelX / 4096.0; ay = accelY / 4096.0; az = accelZ / 4096.0;
  gx = gyroX / 65.5; gy = gyroY / 65.5; gz = gyroZ / 65.5;
  lastMpuReadMs = millis();
}

void addValidBeat(float currentBpm) {
  if (!isfinite(currentBpm) || currentBpm < 40 || currentBpm > 200) return;
  rates[rateSpot] = currentBpm;
  rateSpot = (rateSpot + 1) % RATE_SIZE;
  if (rateCount < RATE_SIZE) rateCount++;
  float total = 0;
  for (byte i = 0; i < rateCount; i++) total += rates[i];
  beatAvg = rateCount ? total / rateCount : 0;
  bpm = currentBpm;
}

void readMAX30102() {
  if (!maxAvailable) { irValue = 0; bpm = 0; beatAvg = 0; rateCount = 0; return; }
  irValue = particleSensor.getIR();
  if (checkForBeat(irValue)) {
    const long now = millis(), delta = now - lastBeat;
    lastBeat = now;
    if (delta > 0) addValidBeat(60000.0 / delta);
  }
  if (irValue <= 5000) { bpm = 0; beatAvg = 0; rateCount = 0; rateSpot = 0; }
}

void readGPS() {
  while (GPSSerial.available()) {
    const char c = (char)GPSSerial.read();
    if (c == '\n') { gpsLine.trim(); parseGPS(gpsLine); gpsLine = ""; }
    else if (gpsLine.length() < 120) gpsLine += c;
    else gpsLine = "";
  }
}

int splitNMEA(String data, String result[], int maxFields) {
  int count = 0, start = 0;
  for (int i = 0; i < data.length() && count < maxFields; i++) if (data[i] == ',') { result[count++] = data.substring(start, i); start = i + 1; }
  if (count < maxFields) result[count++] = data.substring(start);
  return count;
}

float nmeaToDecimal(String coordinate, String direction) {
  const float raw = coordinate.toFloat();
  const int degrees = (int)(raw / 100);
  float decimal = degrees + (raw - degrees * 100) / 60.0;
  if (direction == "S" || direction == "W") decimal *= -1;
  return decimal;
}

void parseGPS(String line) {
  if (!(line.startsWith("$GPGGA") || line.startsWith("$GNGGA"))) return;
  String fields[15];
  const int count = splitNMEA(line, fields, 15);
  if (count < 10) return;
  gpsFixQuality = fields[6].toInt();
  gpsSatellites = fields[7].toInt();
  gpsHDOP = fields[8].length() ? fields[8].toFloat() : 99.99;
  if (fields[9].length()) gpsAlt = fields[9].toFloat();
  if (gpsFixQuality > 0 && fields[2].length() && fields[4].length()) {
    const float lat = nmeaToDecimal(fields[2], fields[3]);
    const float lon = nmeaToDecimal(fields[4], fields[5]);
    if (isfinite(lat) && isfinite(lon) && !(lat == 0 && lon == 0)) {
      gpsLat = lat; gpsLon = lon; gpsEverFixed = true; lastGpsFixMs = millis();
    }
  }
}

bool gpsIsFresh(unsigned long now) {
  return gpsEverFixed && gpsFixQuality > 0 && (unsigned long)(now - lastGpsFixMs) <= GPS_STALE_TIMEOUT_MS;
}
int heartQuality() {
  if (!maxAvailable || irValue <= 5000) return 0;
  return constrain((int)(45 + min(55.0f, max(0.0f, (irValue - 5000) / 25000.0f * 55.0f))), 0, 100);
}

void formatFixed(char *out, size_t capacity, float value, uint8_t digits) {
  static const long scales[] = {1, 10, 100, 1000, 10000, 100000, 1000000};
  const long scale = scales[digits];
  const bool negative = value < 0;
  const long scaled = lroundf(fabsf(value) * scale);
  snprintf(out, capacity, "%s%ld.%0*ld", negative ? "-" : "", scaled / scale, digits, scaled % scale);
}

void printTelemetry(int mq2Value, unsigned long now) {
  const bool mpuFresh = mpuAvailable && (unsigned long)(now - lastMpuReadMs) <= 200;
  const bool finger = maxAvailable && irValue > 5000;
  const bool validGps = gpsIsFresh(now);
  const int mqQuality = mq2Value > 5 && mq2Value < 4090 ? 88 : 0;
  char fax[20], fay[20], faz[20], fgx[20], fgy[20], fgz[20], fbpm[20], fbeatAvg[20], fhdop[20];
  formatFixed(fax, sizeof(fax), ax, 4); formatFixed(fay, sizeof(fay), ay, 4); formatFixed(faz, sizeof(faz), az, 4);
  formatFixed(fgx, sizeof(fgx), gx, 3); formatFixed(fgy, sizeof(fgy), gy, 3); formatFixed(fgz, sizeof(fgz), gz, 3);
  formatFixed(fbpm, sizeof(fbpm), bpm, 1); formatFixed(fbeatAvg, sizeof(fbeatAvg), beatAvg, 1); formatFixed(fhdop, sizeof(fhdop), gpsHDOP, 2);
  char flat[20] = "", flon[20] = "", falt[20] = "", locationFields[100] = "";
  if (validGps) {
    formatFixed(flat, sizeof(flat), gpsLat, 6); formatFixed(flon, sizeof(flon), gpsLon, 6); formatFixed(falt, sizeof(falt), gpsAlt, 1);
    snprintf(locationFields, sizeof(locationFields), ",\"latitude\":%s,\"longitude\":%s,\"altitude\":%s", flat, flon, falt);
  }
  char packet[WIFI_PACKET_SIZE];
  const int length = snprintf(packet, sizeof(packet),
    "{\"schemaVersion\":2,\"seq\":%lu,\"timestampMs\":%lu,"
    "\"motion\":{\"ax\":%s,\"ay\":%s,\"az\":%s,\"gx\":%s,\"gy\":%s,\"gz\":%s},"
    "\"heart\":{\"ir\":%ld,\"bpm\":%s,\"bpmAvg\":%s,\"fingerDetected\":%s,\"quality\":%d},"
    "\"smoke\":{\"raw\":%d,\"quality\":%d},\"gps\":{\"valid\":%s%s,\"satellites\":%d,\"hdop\":%s,"
    "\"fixAgeMs\":%lu,\"fixQuality\":%d},\"buzzer\":{\"state\":false},"
    "\"sensorStatus\":{\"motionInitialized\":%s,\"heartInitialized\":%s,\"smokeInitialized\":true}}\n",
    (unsigned long)sequenceNumber++, now, fax, fay, faz, fgx, fgy, fgz, irValue, fbpm, fbeatAvg,
    finger ? "true" : "false", heartQuality(), mq2Value, mqQuality, validGps ? "true" : "false",
    locationFields, gpsSatellites, fhdop, gpsEverFixed ? (unsigned long)(now - lastGpsFixMs) : 99999UL,
    gpsEverFixed ? gpsFixQuality : 0, mpuFresh ? "true" : "false", maxAvailable ? "true" : "false");
  if (length > 0 && length < (int)sizeof(packet)) {
    // USB remains the backup transport. Wi-Fi posts the identical telemetry JSON.
    Serial.write((const uint8_t *)packet, length);
    enqueueWifiPacket(packet, (size_t)length);
  }
}
