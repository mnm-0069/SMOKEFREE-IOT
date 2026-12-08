#include <Arduino.h>
#include <stdlib.h>
#include <string.h>

// Standalone GPS UART test for the confirmed ESP32-C3 SuperMini wiring.
// GPS module TX -> ESP32 GPIO20 (RX); GPS module RX -> ESP32 GPIO21 (TX).
constexpr int GPS_RX_PIN = 20;
constexpr int GPS_TX_PIN = 21;
constexpr uint32_t GPS_BAUD = 9600;

HardwareSerial GPSSerial(1);

char sentence[160];
size_t sentenceLength = 0;
uint32_t lastWaitingMessage = 0;
bool sawAnySentence = false;
bool sawGgaSentence = false;

double toDecimalDegrees(const char *nmeaValue, const char *hemisphere) {
  if (!nmeaValue || !nmeaValue[0]) return 0.0;
  const double raw = atof(nmeaValue);
  const int degrees = static_cast<int>(raw / 100.0);
  const double minutes = raw - (degrees * 100.0);
  double result = degrees + (minutes / 60.0);
  if (hemisphere && (hemisphere[0] == 'S' || hemisphere[0] == 'W')) result = -result;
  return result;
}

void inspectGga(char *line) {
  if (strncmp(line, "$GPGGA", 6) != 0 && strncmp(line, "$GNGGA", 6) != 0) return;

  // Split while preserving empty NMEA fields; strtok() would shift field indexes.
  char copy[sizeof(sentence)];
  strncpy(copy, line, sizeof(copy) - 1);
  copy[sizeof(copy) - 1] = '\0';

  char *fields[16] = {};
  size_t fieldCount = 1;
  fields[0] = copy;
  for (char *p = copy; *p && fieldCount < 16; ++p) {
    if (*p == ',') {
      *p = '\0';
      fields[fieldCount++] = p + 1;
    }
  }

  if (fieldCount < 9) {
    Serial.println("[GGA] Sentence is incomplete.");
    return;
  }

  sawGgaSentence = true;
  const int fixQuality = atoi(fields[6]);
  const int satellites = atoi(fields[7]);
  const double hdop = fields[8][0] ? atof(fields[8]) : 99.99;

  Serial.printf("[GPS] fix quality=%d | satellites=%d | HDOP=%.2f",
                fixQuality, satellites, hdop);
  if (fixQuality > 0 && fields[2][0] && fields[4][0]) {
    const double latitude = toDecimalDegrees(fields[2], fields[3]);
    const double longitude = toDecimalDegrees(fields[4], fields[5]);
    Serial.printf(" | FIXED | lat=%.6f lon=%.6f", latitude, longitude);
  } else {
    Serial.print(" | NO FIX YET");
  }
  Serial.println();
}

void handleSentence() {
  sentence[sentenceLength] = '\0';
  sawAnySentence = true;
  Serial.print("NMEA: ");
  Serial.println(sentence);
  inspectGga(sentence);
  sentenceLength = 0;
}

void setup() {
  Serial.begin(115200);  // Set Arduino Serial Monitor to 115200 baud.
  delay(800);
  GPSSerial.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);

  Serial.println();
  Serial.println("ESP32-C3 GPS UART test");
  Serial.println("GPS baud: 9600 | USB Serial Monitor: 115200");
  Serial.println("Listening on ESP32 RX GPIO20; GPS TX must connect to GPIO20.");
  Serial.println("Leave the antenna facing open sky; GPS does not use Wi-Fi.");
}

void loop() {
  while (GPSSerial.available()) {
    const char c = static_cast<char>(GPSSerial.read());
    if (c == '\n') {
      if (sentenceLength > 0) handleSentence();
    } else if (c != '\r') {
      if (sentenceLength < sizeof(sentence) - 1) {
        sentence[sentenceLength++] = c;
      } else {
        sentenceLength = 0;  // Discard an overlong/corrupt line and resync.
      }
    }
  }

  if (!sawAnySentence && millis() - lastWaitingMessage >= 3000) {
    lastWaitingMessage = millis();
    Serial.println("[WAIT] No NMEA bytes yet. Check GPS power, shared GND, TX->GPIO20, and 9600 baud.");
  } else if (sawAnySentence && !sawGgaSentence && millis() - lastWaitingMessage >= 5000) {
    lastWaitingMessage = millis();
    Serial.println("[WAIT] NMEA is arriving, but no GGA sentence has arrived yet.");
  }
}
