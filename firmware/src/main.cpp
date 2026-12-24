// Door bridge
// M5Stack Atom Lite (ESP32-PICO-D4) presses a SwitchBot Bot over Bluetooth LE when the
// door API tells it to. Without include/secrets.h it still works from the button and serial.
//
// Commands in the serial monitor at 115200 baud:
//   scan              list nearby SwitchBot devices
//   mac AA:BB:..:FF   save which Bot to use (kept across reboots)
//   press             press the Bot (so does the Atom's front button, the whole top face)
//   status            show the saved Bot, Wi-Fi, server connection and memory
//   tlstest           prove that a server with the wrong certificate is refused
//
// LED: dim green = ready, dim blue = Bot saved but not connected to the server,
//      amber = no Bot saved yet, bright blue = talking to the Bot,
//      bright green = pressed, red = failed.
//
// Three tasks, so a slow one never blocks the others:
//   loop()   button and serial commands
//   botTask  everything Bluetooth, and the only owner of the saved Bot
//   netTask  Wi-Fi and the server connection

#include <Arduino.h>
#include <ArduinoJson.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_task_wdt.h>
#include <time.h>

#include <atomic>

#include "protocol.h"
#include "root_cas.h"
#if __has_include("secrets.h")
#include "secrets.h"
#define HAVE_SECRETS 1
#endif

// SwitchBot Bot BLE protocol (OpenWonderLabs/SwitchBotAPI-BLE)
static const NimBLEUUID BOT_SERVICE("cba20d00-224d-11e6-9fb8-0002a5d5c51b");
static const NimBLEUUID BOT_WRITE("cba20002-224d-11e6-9fb8-0002a5d5c51b");   // we write commands here
static const NimBLEUUID BOT_NOTIFY("cba20003-224d-11e6-9fb8-0002a5d5c51b");  // the Bot replies here
static const NimBLEUUID SB_DATA_NEW((uint16_t)0xFD3D);  // service data UUID on newer firmware
static const NimBLEUUID SB_DATA_OLD((uint16_t)0x0D00);  // service data UUID on older firmware

// Reply codes. pySwitchbot treats both 0x01 and 0x05 as a successful press.
static bool replyIsOk(uint8_t s) { return s == 0x01 || s == 0x05; }
static const uint8_t REPLY_PASSWORD_REQUIRED = 0x07;
static const uint8_t REPLY_PASSWORD_WRONG = 0x09;

// Atom Lite hardware
constexpr int BUTTON_PIN = 39;  // active low, has an external pull-up
constexpr int LED_PIN = 27;     // one SK6812 RGB LED
constexpr uint8_t DIM = 12;
constexpr uint8_t BRIGHT = 60;

constexpr uint32_t PING_EVERY = 30000;
constexpr uint32_t PONG_TIMEOUT = 75000;
constexpr uint32_t OFFLINE_REBOOT = 15 * 60000;
constexpr uint32_t WATCHDOG_SECONDS = 150;  // a stalled TLS handshake can legitimately take 120

// ---- Shared between tasks ----

enum class JobType : uint8_t { Scan, SaveMac, Press, Status };
struct Job {
  JobType type;
  char text[40];  // MAC address for SaveMac, command ID for a Press from the server
  int64_t exp;
};
struct Result {
  char id[40];
  const char* err;  // nullptr = pressed
  uint32_t at;
};

QueueHandle_t jobs;
QueueHandle_t results;
std::atomic<bool> botBusy{false};
std::atomic<bool> botSaved{false};
std::atomic<bool> serverUp{false};
std::atomic<bool> tlsTestWanted{false};

struct Config {
  String ssid, password, host, deviceSecret, cmdKey, botPassword;
  bool canConnect() const {
    return ssid.length() && host.length() && deviceSecret.length() && cmdKey.length();
  }
} config;

bool queueJob(JobType type, const char* text = "", int64_t exp = 0) {
  Job job{type, "", exp};
  strlcpy(job.text, text, sizeof(job.text));
  return xQueueSend(jobs, &job, 0) == pdTRUE;
}

// ---- LED ----

void led(uint8_t r, uint8_t g, uint8_t b) { neopixelWrite(LED_PIN, r, g, b); }

void showIdle() {
  if (!botSaved) led(DIM, DIM / 2, 0);
  else if (config.canConnect() && !serverUp) led(0, 0, DIM);
  else led(0, DIM, 0);
}

// ---- Bluetooth (botTask only) ----

Preferences botPrefs;
String botMac;
uint8_t botAddrType = BLE_ADDR_RANDOM;  // corrected automatically after the first connection

volatile bool gotReply = false;
volatile uint8_t replyStatus = 0;

void onNotify(NimBLERemoteCharacteristic*, uint8_t* data, size_t len, bool) {
  if (len > 0) {
    replyStatus = data[0];
    gotReply = true;
  }
}

void scanForBots() {
  Serial.println("Scanning for 8 seconds. Keep the Bot within a few meters...");
  NimBLEScan* scan = NimBLEDevice::getScan();
  scan->setActiveScan(true);
  scan->setInterval(100);
  scan->setWindow(60);  // leaves the shared radio some time for Wi-Fi
  NimBLEScanResults found = scan->getResults(8000, false);

  int count = 0;
  for (int i = 0; i < found.getCount(); i++) {
    const NimBLEAdvertisedDevice* d = found.getDevice(i);
    std::string sd = d->getServiceData(SB_DATA_NEW);
    if (sd.empty()) sd = d->getServiceData(SB_DATA_OLD);
    if (sd.empty() && !d->isAdvertisingService(BOT_SERVICE)) continue;

    char model = sd.empty() ? '?' : (char)(sd[0] & 0x7F);  // 'H' means Bot
    Serial.printf("  %s  rssi %4d dBm  model '%c'%s\n",
                  d->getAddress().toString().c_str(), d->getRSSI(), model,
                  model == 'H' ? "   <- Bot" : "");
    count++;
  }
  scan->clearResults();

  if (count == 0) {
    Serial.println("No SwitchBot devices found. Move closer, make sure the Bot");
    Serial.println("isn't connected to your phone's SwitchBot app, and try again.");
  } else {
    Serial.println("Save yours with:  mac <address>");
  }
}

enum class Press { Ok, ConnectFailed, WriteFailed, BadStatus, NoReply };

Press pressOnce(NimBLEClient* client) {
  // The address type (random or public) can differ between units, so try the
  // one that worked last time, then the other, and remember the winner.
  std::string mac(botMac.c_str());
  uint8_t otherType = botAddrType == BLE_ADDR_RANDOM ? BLE_ADDR_PUBLIC : BLE_ADDR_RANDOM;
  bool connected = client->connect(NimBLEAddress(mac, botAddrType));
  if (!connected && client->connect(NimBLEAddress(mac, otherType))) {
    connected = true;
    botAddrType = otherType;
    botPrefs.putUChar("botType", botAddrType);
  }
  if (!connected) {
    Serial.println("Couldn't connect. Is the Bot in range and not connected to your phone?");
    return Press::ConnectFailed;
  }
  NimBLERemoteService* svc = client->getService(BOT_SERVICE);
  NimBLERemoteCharacteristic* writeChr = svc ? svc->getCharacteristic(BOT_WRITE) : nullptr;
  NimBLERemoteCharacteristic* notifyChr = svc ? svc->getCharacteristic(BOT_NOTIFY) : nullptr;
  if (!writeChr || !notifyChr) {
    Serial.println("Connected, but this device doesn't look like a SwitchBot Bot.");
    return Press::ConnectFailed;
  }

  gotReply = false;
  if (notifyChr->canNotify()) notifyChr->subscribe(true, onNotify);

  std::vector<uint8_t> cmd = protocol::pressCommand(config.botPassword.c_str());
  if (!writeChr->writeValue(cmd.data(), cmd.size(), true)) {
    Serial.println("Write failed.");
    return Press::WriteFailed;
  }

  uint32_t t0 = millis();
  while (!gotReply && millis() - t0 < 3000) delay(10);

  if (!gotReply) {
    Serial.println("No reply from the Bot (it may still have pressed).");
    return Press::NoReply;
  }
  if (replyIsOk(replyStatus)) return Press::Ok;
  if (replyStatus == REPLY_PASSWORD_REQUIRED || replyStatus == REPLY_PASSWORD_WRONG) {
    Serial.println("The Bot's password doesn't match BOT_PASSWORD in secrets.h.");
  } else {
    Serial.printf("Bot replied with status 0x%02X. Check that it's in Press mode.\n", replyStatus);
  }
  return Press::BadStatus;
}

void pressBot(const char* commandId) {
  Press outcome = Press::ConnectFailed;
  led(0, 0, BRIGHT);
  uint32_t started = millis();
  if (botMac.isEmpty()) {
    Serial.println("No Bot saved yet. Run 'scan', then 'mac <address>'.");
  } else {
    // Created only while pressing. Bluetooth, Wi-Fi and TLS are tight on memory together.
    NimBLEClient* client = NimBLEDevice::createClient();
    if (client) {
      client->setConnectTimeout(5000);  // milliseconds in NimBLE-Arduino 2.x
      outcome = pressOnce(client);
      if (client->isConnected()) client->disconnect();
      NimBLEDevice::deleteClient(client);
    }
  }
  bool ok = outcome == Press::Ok;
  Serial.printf("%s in %lu ms\n", ok ? "Pressed" : "Press failed", millis() - started);

  // With no reply from the Bot we don't know if the door opened. Saying nothing
  // makes the server report "unconfirmed" instead of claiming a failure.
  if (commandId[0] && outcome != Press::NoReply) {
    Result r{"", nullptr, millis()};
    strlcpy(r.id, commandId, sizeof(r.id));
    if (outcome == Press::ConnectFailed) r.err = "ble_connect";
    if (outcome == Press::WriteFailed) r.err = "ble_write";
    if (outcome == Press::BadStatus) r.err = "ble_status";
    xQueueSend(results, &r, 0);
  }

  if (ok) led(0, BRIGHT, 0);
  else led(BRIGHT, 0, 0);
  delay(800);
}

void printStatus() {
  Serial.printf("Saved Bot: %s\n", botMac.isEmpty() ? "(none yet, run 'scan')" : botMac.c_str());
  if (!config.canConnect()) {
    Serial.println("Network:   not set up (no secrets.h), button and serial only");
  } else {
    Serial.printf("Wi-Fi:     %s\n", WiFi.isConnected() ? WiFi.localIP().toString().c_str() : "not connected");
    Serial.printf("Server:    %s\n", serverUp ? "connected" : "not connected");
    Serial.printf("Clock:     %s\n", protocol::CommandGate::clockIsSet(time(nullptr)) ? "set" : "not set yet");
  }
  Serial.printf("Free heap: %u bytes (lowest %u)\n", ESP.getFreeHeap(), ESP.getMinFreeHeap());
}

void botTask(void*) {
  Job job;
  for (;;) {
    xQueueReceive(jobs, &job, portMAX_DELAY);
    botBusy = true;
    switch (job.type) {
      case JobType::Scan: scanForBots(); break;
      case JobType::Status: printStatus(); break;
      case JobType::SaveMac:
        botMac = job.text;
        botPrefs.putString("botMac", botMac);
        botSaved = true;
        Serial.printf("Saved Bot %s\n", botMac.c_str());
        break;
      case JobType::Press:
        // `exp` limits when a press may start, so check again after any wait in the queue.
        if (job.exp && time(nullptr) > job.exp) Serial.println("Command expired while waiting.");
        else pressBot(job.text);
        break;
    }
    botBusy = false;
    showIdle();
  }
}

// ---- Network (netTask only) ----

WebSocketsClient ws;
protocol::CommandGate gate;
uint32_t lastPong = 0;
uint32_t retryDelay = 1000;

void sendResult(const char* id, const char* err) {
  JsonDocument doc;
  doc["t"] = "result";
  doc["id"] = id;
  doc["ok"] = err == nullptr;
  if (err) doc["err"] = err;
  String out;
  serializeJson(doc, out);
  ws.sendTXT(out);
}

void handleOpen(JsonDocument& doc) {
  const char* id = doc["id"] | "";
  int64_t exp = doc["exp"] | (int64_t)0;
  const char* mac = doc["mac"] | "";
  using protocol::Verdict;
  switch (gate.check(config.cmdKey.c_str(), id, exp, mac, time(nullptr))) {
    case Verdict::Accept: break;
    case Verdict::BadMac: Serial.println("Ignored a command with a bad signature."); return;
    case Verdict::ClockNotSet: Serial.println("Ignored a command: clock not set yet."); return;
    case Verdict::Expired: Serial.println("Ignored an expired command."); return;
    case Verdict::Replayed: Serial.println("Ignored a repeated command."); return;
  }
  Serial.println("Open command accepted");
  if (botBusy || uxQueueMessagesWaiting(jobs) || !queueJob(JobType::Press, id, exp)) sendResult(id, "busy");
}

void onSocket(WStype_t type, uint8_t* payload, size_t len) {
  if (type == WStype_CONNECTED) {
    Serial.println("Connected to the server");
    serverUp = true;
    lastPong = millis();
    retryDelay = 1000;
    ws.setReconnectInterval(retryDelay);
    ws.sendTXT("ping");
  } else if (type == WStype_DISCONNECTED) {
    if (serverUp) Serial.println("Lost the server connection");
    serverUp = false;
    retryDelay = min<uint32_t>(retryDelay * 2, 60000);
    ws.setReconnectInterval(retryDelay + random(1000));
  } else if (type == WStype_TEXT) {
    if (len == 4 && memcmp(payload, "pong", 4) == 0) {
      lastPong = millis();
      return;
    }
    JsonDocument doc;
    if (deserializeJson(doc, payload, len)) return;
    if (doc["t"] == "open") handleOpen(doc);
  }
}

bool tlsConnects(const char* ca) {
  WiFiClientSecure client;
  client.setCACert(ca);
  client.setHandshakeTimeout(15);
  bool ok = client.connect(config.host.c_str(), 443);
  client.stop();
  return ok;
}

void runTlsTest() {
  Serial.println("Testing certificate checks...");
  bool wrong = tlsConnects(WRONG_CA);
  bool right = tlsConnects(ROOT_CAS);  // proves the first failure wasn't just bad Wi-Fi or low memory
  Serial.printf("  wrong authority: %s\n", wrong ? "CONNECTED (bad)" : "refused (good)");
  Serial.printf("  right authority: %s\n", right ? "connected (good)" : "FAILED (bad)");
  Serial.println(!wrong && right ? "PASS" : "FAIL: don't use this for the door until it passes");
}

void netTask(void*) {
  esp_task_wdt_add(nullptr);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(config.ssid.c_str(), config.password.c_str());
  configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");

  String auth = "Authorization: Bearer " + config.deviceSecret;
  bool started = false;
  uint32_t lastPing = 0, lastOnline = millis(), lastWifi = millis(), lastLog = 0;

  for (;;) {
    esp_task_wdt_reset();
    uint32_t now = millis();

    if (WiFi.isConnected()) {
      lastWifi = now;
      if (!started) {
        Serial.printf("Wi-Fi connected: %s\n", WiFi.localIP().toString().c_str());
        // Always pass a CA: with none, this library skips certificate checks without a word.
        ws.beginSslWithCA(config.host.c_str(), 443, "/device", ROOT_CAS, "");
        ws.setExtraHeaders(auth.c_str());
        ws.setReconnectInterval(retryDelay);
        ws.onEvent(onSocket);
        started = true;
      }
      if (tlsTestWanted.exchange(false)) {
        ws.disconnect();
        runTlsTest();
      }
      ws.loop();
    } else if (now - lastWifi > 60000) {
      Serial.println("Still no Wi-Fi. Trying again from scratch.");
      WiFi.disconnect();
      WiFi.begin(config.ssid.c_str(), config.password.c_str());
      lastWifi = now;
    }

    now = millis();  // ws.loop() can block while connecting
    if (serverUp) {
      lastOnline = now;
      if (now - lastPing > PING_EVERY) {
        lastPing = now;
        ws.sendTXT("ping");
      }
      if (now - lastPong > PONG_TIMEOUT) {
        Serial.println("Server stopped answering");
        ws.disconnect();
      }
      Result r;
      while (xQueueReceive(results, &r, 0) == pdTRUE) {
        if (now - r.at < 60000) sendResult(r.id, r.err);
      }
    } else if (now - lastOnline > OFFLINE_REBOOT && !botBusy) {
      Serial.println("Offline for 15 minutes. Restarting.");
      ESP.restart();
    }

    if (now - lastLog > 60000) {
      lastLog = now;
      Serial.printf("Free heap: %u (lowest %u)\n", ESP.getFreeHeap(), ESP.getMinFreeHeap());
    }
    delay(5);
  }
}

// ---- Setup, button and serial ----

// Copies secrets.h to flash when it's new or changed. Builds without it use what's saved.
void loadConfig() {
  Preferences p;
  p.begin("config", false);
#ifdef HAVE_SECRETS
  uint32_t stamp = protocol::crc32(std::string(WIFI_SSID "\n" WIFI_PASSWORD "\n" API_HOST "\n" DEVICE_SECRET
                                               "\n" CMD_HMAC_KEY "\n" BOT_PASSWORD));
  if (!p.isKey("stamp") || p.getUInt("stamp") != stamp) {
    p.putString("ssid", WIFI_SSID);
    p.putString("password", WIFI_PASSWORD);
    p.putString("host", API_HOST);
    p.putString("device", DEVICE_SECRET);
    p.putString("cmdKey", CMD_HMAC_KEY);
    p.putString("botPw", BOT_PASSWORD);
    p.putUInt("stamp", stamp);
    Serial.println("Saved new settings from secrets.h");
  }
#endif
  config.ssid = p.getString("ssid", "");
  config.password = p.getString("password", "");
  config.host = p.getString("host", "");
  config.deviceSecret = p.getString("device", "");
  config.cmdKey = p.getString("cmdKey", "");
  config.botPassword = p.getString("botPw", "");
  p.end();
}

bool looksLikeMac(const String& s) {
  if (s.length() != 17) return false;
  for (int i = 0; i < 17; i++) {
    if (i % 3 == 2 ? s[i] != ':' : !isxdigit((unsigned char)s[i])) return false;
  }
  return true;
}

void handleCommand(String line) {
  line.trim();
  if (line.isEmpty()) return;
  bool queued = true;

  if (line == "scan") {
    queued = queueJob(JobType::Scan);
  } else if (line.startsWith("mac ")) {
    String mac = line.substring(4);
    mac.trim();
    mac.toLowerCase();
    if (looksLikeMac(mac)) queued = queueJob(JobType::SaveMac, mac.c_str());
    else Serial.println("That doesn't look like an address. Use the format aa:bb:cc:dd:ee:ff.");
  } else if (line == "press") {
    queued = queueJob(JobType::Press);
  } else if (line == "status") {
    queued = queueJob(JobType::Status);
  } else if (line == "tlstest") {
    if (WiFi.isConnected()) tlsTestWanted = true;
    else Serial.println("Connect to Wi-Fi first.");
  } else {
    Serial.println("Commands: scan | mac <address> | press | status | tlstest");
  }
  if (!queued) Serial.println("Still busy. Try again in a moment.");
}

void setup() {
  Serial.begin(115200);
  pinMode(BUTTON_PIN, INPUT);
  led(0, 0, 0);
  delay(500);

  loadConfig();
  // Same names as the first version of this firmware, so a saved Bot carries over.
  botPrefs.begin("door", false);
  botMac = botPrefs.getString("botMac", "");
  botAddrType = botPrefs.getUChar("botType", BLE_ADDR_RANDOM);
  botSaved = !botMac.isEmpty();

  jobs = xQueueCreate(2, sizeof(Job));
  results = xQueueCreate(4, sizeof(Result));

  NimBLEDevice::init("door-bridge");
  NimBLEDevice::setPower(9);  // max TX power (dBm) for better range through walls

  Serial.println("\nDoor bridge. Commands: scan | mac <address> | press | status | tlstest");
  printStatus();
  showIdle();

  esp_task_wdt_init(WATCHDOG_SECONDS, true);
  esp_task_wdt_add(nullptr);
  xTaskCreatePinnedToCore(botTask, "bot", 8192, nullptr, 2, nullptr, 1);
  if (config.canConnect()) xTaskCreatePinnedToCore(netTask, "net", 12288, nullptr, 1, nullptr, 1);
}

void loop() {
  esp_task_wdt_reset();

  static String buf;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      handleCommand(buf);
      buf = "";
    } else if (buf.length() < 64) {
      buf += c;
    }
  }

  // Button: act once per press, ignore bounce and holding.
  static bool wasDown = false;
  static uint32_t lastPress = 0;
  bool down = digitalRead(BUTTON_PIN) == LOW;
  if (down && !wasDown && millis() - lastPress > 1500) {
    lastPress = millis();
    Serial.println("Button pressed");
    queueJob(JobType::Press);
  }
  wasDown = down;

  // Follow the server connection on the LED, but leave it alone during a press.
  static bool wasUp = false;
  if (serverUp != wasUp && !botBusy) {
    wasUp = serverUp;
    showIdle();
  }
  delay(10);
}
