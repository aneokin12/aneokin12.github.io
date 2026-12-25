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
// The control page talks to this same port when the Atom is plugged into a computer. It sends one
// JSON object per line, and answers start with '@' so it can skip the log lines meant for people:
//   {"id":"1","c":"info","host":"Alienware"}  ->  @{"t":"reply","id":"1","ok":true,"data":{...}}
// The server sends the same commands, but signed. USB ones aren't: whoever holds the Atom could
// press its button or reflash it anyway.
//
// LED: dim green = ready, dim blue = Bot saved but not connected to the server,
//      amber = no Bot saved yet, bright blue = talking to the Bot,
//      bright green = pressed, red = failed.
//
// Three tasks, so a slow one never blocks the others:
//   loop()   button and serial commands
//   botTask  everything Bluetooth, and the only owner of the saved Bot
//   netTask  everything Wi-Fi, and the server connection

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
#if __has_include("secrets.h") && !defined(NO_SECRETS)  // NO_SECRETS = the build the control page flashes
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

static const char FIRMWARE_VERSION[] = "2.0.0";

// Atom Lite hardware
constexpr int BUTTON_PIN = 39;  // active low, has an external pull-up
constexpr int LED_PIN = 27;     // one SK6812 RGB LED
constexpr uint8_t DIM = 12;
constexpr uint8_t BRIGHT = 60;

constexpr uint32_t PING_EVERY = 30000;
constexpr uint32_t PONG_TIMEOUT = 75000;
constexpr uint32_t OFFLINE_REBOOT = 15 * 60000;
constexpr uint32_t WIFI_RETRY = 60000;
constexpr uint32_t USB_STALE = 75000;  // the control page says hello every 5 s, or every minute in a background tab
constexpr uint32_t WATCHDOG_SECONDS = 150;  // a stalled TLS handshake can legitimately take 120

// ---- Shared between tasks ----

// Who asked for something, and so where the answer goes.
enum class From : uint8_t { Nobody, Door, Server, Usb };
struct Caller {
  From from = From::Nobody;
  char id[40] = "";
};

enum class JobType : uint8_t { Scan, SetBot, Press, Status, Identify };
struct Job {
  JobType type;
  Caller caller;
  int64_t exp;
  bool setPassword;
  char mac[20];
  char password[24];
};
struct NetJob {
  bool change;  // false = just look for networks
  Caller caller;
  char ssid[33];
  char password[64];
};
struct Outgoing {
  char* json;  // freed by netTask
  uint32_t at;
};

QueueHandle_t jobs;
QueueHandle_t netJobs;
QueueHandle_t outbox;
SemaphoreHandle_t textLock;  // guards the Strings below, which more than one task reads
std::atomic<bool> botBusy{false};
std::atomic<bool> botSaved{false};
std::atomic<bool> serverUp{false};
std::atomic<bool> tlsTestWanted{false};
std::atomic<bool> wifiBusy{false};
std::atomic<uint32_t> restartAt{0};
std::atomic<uint32_t> usbSeenAt{0};
std::atomic<uint32_t> lastPressAt{0};
std::atomic<bool> lastPressOk{false};

struct Config {
  String ssid, password;              // changed only by netTask
  String backupSsid, backupPassword;  // the network before that, tried when the first is missing
  String host, deviceSecret, cmdKey;  // fixed after boot
  String botPassword;                 // changed only by botTask
  bool hasServer() const { return host.length() && deviceSecret.length() && cmdKey.length(); }
} config;
String botMac;    // changed only by botTask
String usbHost;   // the computer the control page is open on
String trialSsid, trialError;  // how the last Wi-Fi change went

struct Lock {
  Lock() { xSemaphoreTake(textLock, portMAX_DELAY); }
  ~Lock() { xSemaphoreGive(textLock); }
};

bool usbAttached() { return usbSeenAt && millis() - usbSeenAt < USB_STALE; }

// ---- Answers ----

void sendToServer(const String& json) {
  Outgoing o{strdup(json.c_str()), millis()};
  if (o.json && xQueueSend(outbox, &o, 0) != pdTRUE) free(o.json);
}
// One write per line, so lines from different tasks don't mix.
void sendToUsb(const String& json) { Serial.print("\n@" + json + "\n"); }

void answer(const Caller& to, const char* err, JsonDocument* data = nullptr) {
  if (to.from == From::Nobody) return;
  JsonDocument doc;
  doc["t"] = to.from == From::Door ? "result" : "reply";
  doc["id"] = to.id;
  doc["ok"] = err == nullptr;
  if (err) doc["err"] = err;
  if (data) doc["data"] = *data;
  String out;
  serializeJson(doc, out);
  if (to.from == From::Usb) sendToUsb(out);
  else sendToServer(out);
}

const char* resetReason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: case ESP_RST_EXT: return "power";
    case ESP_RST_SW: return "restart";
    case ESP_RST_PANIC: return "crash";
    case ESP_RST_INT_WDT: case ESP_RST_TASK_WDT: case ESP_RST_WDT: return "frozen";
    case ESP_RST_BROWNOUT: return "low power";
    default: return "unknown";
  }
}

void fillInfo(JsonDocument& d) {
  Lock lock;
  d["v"] = FIRMWARE_VERSION;
  bool joined = WiFi.isConnected();
  d["wifi"] = joined;
  d["ssid"] = joined ? WiFi.SSID() : config.ssid;
  if (joined) {
    d["rssi"] = WiFi.RSSI();
    d["ip"] = WiFi.localIP().toString();
  }
  if (config.backupSsid.length()) d["backup"] = config.backupSsid;
  d["server"] = serverUp.load();
  d["ready"] = config.hasServer();
  d["bot"] = botMac;
  d["botPw"] = config.botPassword.length() > 0;
  d["up"] = (uint32_t)(esp_timer_get_time() / 1000000);
  d["heap"] = ESP.getFreeHeap();
  d["minHeap"] = ESP.getMinFreeHeap();
  d["reset"] = resetReason();
  if (usbAttached()) d["usb"] = usbHost;
  if (lastPressAt) {
    d["press"]["ok"] = lastPressOk.load();
    d["press"]["ago"] = (millis() - lastPressAt) / 1000;
  }
  if (trialSsid.length()) {
    d["trial"]["ssid"] = trialSsid;
    d["trial"]["ok"] = trialError.isEmpty();
    if (trialError.length()) d["trial"]["err"] = trialError;
  }
}

String infoMessage() {
  JsonDocument info, doc;
  fillInfo(info);
  doc["t"] = "info";
  doc["data"] = info;
  String out;
  serializeJson(doc, out);
  return out;
}

bool queueJob(JobType type, const Caller& caller = {}, int64_t exp = 0) {
  Job job{};
  job.type = type;
  job.caller = caller;
  job.exp = exp;
  return xQueueSend(jobs, &job, 0) == pdTRUE;
}

bool looksLikeMac(const String& s) {
  if (s.length() != 17) return false;
  for (int i = 0; i < 17; i++) {
    if (i % 3 == 2 ? s[i] != ':' : !isxdigit((unsigned char)s[i])) return false;
  }
  return true;
}

// ---- LED ----

void led(uint8_t r, uint8_t g, uint8_t b) { neopixelWrite(LED_PIN, r, g, b); }

void showIdle() {
  if (!botSaved) led(DIM, DIM / 2, 0);
  else if (config.hasServer() && !serverUp) led(0, 0, DIM);
  else led(0, DIM, 0);
}

// ---- Bluetooth (botTask only) ----

Preferences botPrefs;
uint8_t botAddrType = BLE_ADDR_RANDOM;  // corrected automatically after the first connection

volatile bool gotReply = false;
volatile uint8_t replyStatus = 0;

void onNotify(NimBLERemoteCharacteristic*, uint8_t* data, size_t len, bool) {
  if (len > 0) {
    replyStatus = data[0];
    gotReply = true;
  }
}

void scanForBots(const Caller& caller) {
  Serial.println("Scanning for 8 seconds. Keep the Bot within a few meters...");
  NimBLEScan* scan = NimBLEDevice::getScan();
  scan->setActiveScan(true);
  scan->setInterval(100);
  scan->setWindow(60);  // leaves the shared radio some time for Wi-Fi
  NimBLEScanResults found = scan->getResults(8000, false);

  int count = 0;
  JsonDocument data;
  JsonArray bots = data["bots"].to<JsonArray>();
  for (int i = 0; i < found.getCount(); i++) {
    const NimBLEAdvertisedDevice* d = found.getDevice(i);
    std::string sd = d->getServiceData(SB_DATA_NEW);
    if (sd.empty()) sd = d->getServiceData(SB_DATA_OLD);
    if (sd.empty() && !d->isAdvertisingService(BOT_SERVICE)) continue;

    char model = sd.empty() ? '?' : (char)(sd[0] & 0x7F);  // 'H' means Bot
    Serial.printf("  %s  rssi %4d dBm  model '%c'%s\n",
                  d->getAddress().toString().c_str(), d->getRSSI(), model,
                  model == 'H' ? "   <- Bot" : "");
    if (count++ < 12) {
      JsonObject b = bots.add<JsonObject>();
      b["mac"] = d->getAddress().toString();
      b["rssi"] = d->getRSSI();
      b["bot"] = model == 'H';
    }
  }
  scan->clearResults();
  answer(caller, nullptr, &data);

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
    Serial.println("The Bot's password doesn't match the saved one.");
  } else {
    Serial.printf("Bot replied with status 0x%02X. Check that it's in Press mode.\n", replyStatus);
  }
  return Press::BadStatus;
}

void pressBot(const Caller& caller) {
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

  lastPressOk = ok;
  lastPressAt = millis();

  // With no reply from the Bot we don't know if the door opened. Saying nothing
  // makes the server report "unconfirmed" instead of claiming a failure.
  const char* err = outcome == Press::ConnectFailed ? "ble_connect"
                    : outcome == Press::WriteFailed ? "ble_write"
                    : outcome == Press::BadStatus   ? "ble_status"
                    : outcome == Press::NoReply     ? "no_reply"
                                                    : nullptr;
  if (outcome != Press::NoReply || caller.from == From::Usb) answer(caller, err);

  if (ok) led(0, BRIGHT, 0);
  else led(BRIGHT, 0, 0);
  delay(800);
}

void setBot(const Job& job) {
  {
    Lock lock;
    botMac = job.mac;
    if (job.setPassword) config.botPassword = job.password;
  }
  botPrefs.putString("botMac", botMac);
  if (job.setPassword) {
    Preferences p;
    p.begin("config", false);
    p.putString("botPw", config.botPassword);
    p.end();
  }
  botSaved = true;
  Serial.printf("Saved Bot %s\n", botMac.c_str());
  answer(job.caller, nullptr);
}

void identify(const Caller& caller) {
  answer(caller, nullptr);
  for (int i = 0; i < 12; i++) {
    if (i % 2) led(0, 0, 0);
    else led(BRIGHT, BRIGHT, BRIGHT);
    delay(250);
  }
}

void printStatus() {
  Serial.printf("Firmware:  %s\n", FIRMWARE_VERSION);
  Serial.printf("Saved Bot: %s\n", botMac.isEmpty() ? "(none yet, run 'scan')" : botMac.c_str());
  if (WiFi.isConnected()) Serial.printf("Wi-Fi:     %s, %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
  else Serial.printf("Wi-Fi:     %s\n", config.ssid.length() ? "not connected" : "no network saved");
  if (!config.hasServer()) Serial.println("Server:    not set up (no secrets.h), button and USB only");
  else Serial.printf("Server:    %s\n", serverUp ? "connected" : "not connected");
  Serial.printf("Clock:     %s\n", protocol::CommandGate::clockIsSet(time(nullptr)) ? "set" : "not set yet");
  Serial.printf("Free heap: %u bytes (lowest %u)\n", ESP.getFreeHeap(), ESP.getMinFreeHeap());
}

void botTask(void*) {
  Job job;
  for (;;) {
    xQueueReceive(jobs, &job, portMAX_DELAY);
    botBusy = true;
    switch (job.type) {
      case JobType::Scan: scanForBots(job.caller); break;
      case JobType::Status: printStatus(); break;
      case JobType::SetBot: setBot(job); break;
      case JobType::Identify: identify(job.caller); break;
      case JobType::Press:
        // `exp` limits when a press may start, so check again after any wait in the queue.
        if (job.exp && time(nullptr) > job.exp) Serial.println("Command expired while waiting.");
        else pressBot(job.caller);
        break;
    }
    botBusy = false;
    showIdle();
  }
}

// ---- Control commands, from the server (already checked) or over USB ----

void handleControl(JsonDocument& cmd, const Caller& caller) {
  const char* c = cmd["c"] | "";
  if (!strcmp(c, "info")) {
    if (caller.from == From::Usb) {
      Lock lock;
      usbHost = String(cmd["host"] | "a computer").substring(0, 40);
      usbSeenAt = usbHost.length() ? max<uint32_t>(millis(), 1) : 0;  // empty = the page is closing
    }
    JsonDocument info;
    fillInfo(info);
    return answer(caller, nullptr, &info);
  }
  if (!strcmp(c, "restart")) {
    answer(caller, nullptr);
    restartAt = millis() + 1500;  // time for the answer to get out
    return;
  }
  if (!strcmp(c, "wifi") || !strcmp(c, "wifi_scan")) {
    NetJob job{};
    job.change = c[4] == '\0';
    job.caller = caller;
    if (job.change) {
      const char* ssid = cmd["ssid"] | "";
      const char* password = cmd["password"] | "";
      if (!protocol::validWifi(ssid, password)) return answer(caller, "invalid");
      strlcpy(job.ssid, ssid, sizeof(job.ssid));
      strlcpy(job.password, password, sizeof(job.password));
    }
    // Leaving the network mid-press would lose the answer the person at the door is waiting for.
    if (wifiBusy || botBusy || xQueueSend(netJobs, &job, 0) != pdTRUE) answer(caller, "busy");
    return;
  }

  Job job{};
  job.caller = caller;
  if (!strcmp(c, "bot_scan")) job.type = JobType::Scan;
  else if (!strcmp(c, "identify")) job.type = JobType::Identify;
  else if (!strcmp(c, "press") && caller.from == From::Usb) job.type = JobType::Press;
  else if (!strcmp(c, "bot")) {
    String mac = cmd["mac"] | "";
    mac.toLowerCase();
    const char* password = cmd["password"] | "";
    if (!looksLikeMac(mac) || strlen(password) >= sizeof(job.password)) return answer(caller, "invalid");
    job.type = JobType::SetBot;
    strlcpy(job.mac, mac.c_str(), sizeof(job.mac));
    job.setPassword = cmd["password"].is<const char*>();
    strlcpy(job.password, password, sizeof(job.password));
  } else {
    return answer(caller, "unsupported");
  }
  if (botBusy || xQueueSend(jobs, &job, 0) != pdTRUE) answer(caller, "busy");
}

// ---- Network (netTask only) ----

WebSocketsClient ws;
protocol::CommandGate gate;
uint32_t lastPong = 0;
uint32_t retryDelay = 1000;

bool accepted(protocol::Verdict v) {
  using protocol::Verdict;
  switch (v) {
    case Verdict::Accept: return true;
    case Verdict::BadMac: Serial.println("Ignored a command with a bad signature."); break;
    case Verdict::ClockNotSet: Serial.println("Ignored a command: clock not set yet."); break;
    case Verdict::Expired: Serial.println("Ignored an expired command."); break;
    case Verdict::Replayed: Serial.println("Ignored a repeated command."); break;
  }
  return false;
}

void handleServerMessage(JsonDocument& doc) {
  const char* id = doc["id"] | "";
  int64_t exp = doc["exp"] | (int64_t)0;
  const char* mac = doc["mac"] | "";
  Caller caller;
  strlcpy(caller.id, id, sizeof(caller.id));
  if (doc["t"] == "open") {
    if (!accepted(gate.check(config.cmdKey.c_str(), id, exp, mac, time(nullptr)))) return;
    Serial.println("Open command accepted");
    caller.from = From::Door;
    if (botBusy || uxQueueMessagesWaiting(jobs) || !queueJob(JobType::Press, caller, exp)) answer(caller, "busy");
  } else if (doc["t"] == "cmd") {
    const char* body = doc["body"] | "";
    if (!accepted(gate.checkControl(config.cmdKey.c_str(), id, exp, body, mac, time(nullptr)))) return;
    JsonDocument cmd;
    if (deserializeJson(cmd, body)) return;
    Serial.printf("Control command: %s\n", cmd["c"] | "?");
    caller.from = From::Server;
    handleControl(cmd, caller);
  }
}

void onSocket(WStype_t type, uint8_t* payload, size_t len) {
  if (type == WStype_CONNECTED) {
    Serial.println("Connected to the server");
    serverUp = true;
    lastPong = millis();
    retryDelay = 1000;
    ws.setReconnectInterval(retryDelay);
    ws.sendTXT("ping");
    String info = infoMessage();
    ws.sendTXT(info);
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
    handleServerMessage(doc);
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

// Why the last attempt to join failed, so a wrong password doesn't look like a missing network.
std::atomic<uint8_t> joinError{0};

void onWifiLost(WiFiEvent_t, WiFiEventInfo_t info) {
  uint8_t why = info.wifi_sta_disconnected.reason;
  if (why != WIFI_REASON_ASSOC_LEAVE) joinError = why;  // that one is us leaving
}

const char* trialFailure(bool joined) {
  if (joined) return "no_internet";
  switch (joinError) {
    case WIFI_REASON_NO_AP_FOUND: return "not_found";
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_AUTH_FAIL:
    case WIFI_REASON_AUTH_EXPIRE: return "password";
    default: return "failed";
  }
}

void join(const String& ssid, const String& password) {
  WiFi.disconnect();
  if (ssid.length()) WiFi.begin(ssid.c_str(), password.length() ? password.c_str() : nullptr);
}

void scanNetworks(const Caller& caller) {
  bool joined = WiFi.isConnected();
  if (!joined) WiFi.disconnect();  // a scan fails while it's busy trying to join
  int n = WiFi.scanNetworks();
  JsonDocument data;
  JsonArray nets = data["nets"].to<JsonArray>();
  // Results come strongest first. Routers with several radios repeat a name.
  for (int i = 0; i < n && nets.size() < 15; i++) {
    String ssid = WiFi.SSID(i);
    bool repeat = ssid.isEmpty();
    for (JsonObject seen : nets) repeat = repeat || seen["ssid"] == ssid;
    if (repeat) continue;
    JsonObject net = nets.add<JsonObject>();
    net["ssid"] = ssid;
    net["rssi"] = WiFi.RSSI(i);
    wifi_auth_mode_t auth = WiFi.encryptionType(i);
    if (auth == WIFI_AUTH_OPEN) net["open"] = true;
    if (auth == WIFI_AUTH_WPA2_ENTERPRISE) net["login"] = true;  // needs a username, not supported
  }
  WiFi.scanDelete();
  if (!joined) join(config.ssid, config.password);
  answer(caller, n < 0 ? "failed" : nullptr, &data);
}

void saveWifi() {
  Preferences p;
  p.begin("config", false);
  p.putString("ssid", config.ssid);
  p.putString("password", config.password);
  p.putString("ssid2", config.backupSsid);
  p.putString("password2", config.backupPassword);
  p.end();
}

void drainOutbox() {
  Outgoing o;
  while (serverUp && xQueueReceive(outbox, &o, 0) == pdTRUE) {
    if (millis() - o.at < 60000) ws.sendTXT(o.json);
    free(o.json);
  }
}

void netTask(void*) {
  esp_task_wdt_add(nullptr);
  WiFi.persistent(false);  // we keep our own copy, and only of networks that work
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.onEvent(onWifiLost, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  join(config.ssid, config.password);
  configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");

  String auth = "Authorization: Bearer " + config.deviceSecret;
  bool started = false, usingBackup = false, wasJoined = false, wasUsb = false;
  uint32_t lastPing = 0, lastOnline = millis(), lastWifi = millis(), lastLog = 0;
  protocol::WifiTrial trial;
  String newSsid, newPassword;

  for (;;) {
    esp_task_wdt_reset();
    uint32_t now = millis();
    bool joined = WiFi.isConnected();
    if (joined && !wasJoined) Serial.printf("Wi-Fi connected: %s\n", WiFi.localIP().toString().c_str());
    wasJoined = joined;

    if (joined) {
      lastWifi = now;
      if (config.hasServer()) {
        if (!started) {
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
      }
    } else if (!trial.active() && config.ssid.length() && now - lastWifi > WIFI_RETRY) {
      usingBackup = !usingBackup && config.backupSsid.length();
      Serial.printf("No Wi-Fi. Trying %s.\n", (usingBackup ? config.backupSsid : config.ssid).c_str());
      if (usingBackup) join(config.backupSsid, config.backupPassword);
      else join(config.ssid, config.password);
      lastWifi = now;
    }

    now = millis();  // ws.loop() can block while connecting
    joined = WiFi.isConnected();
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
      bool usb = usbAttached();
      if (usb != wasUsb) {
        wasUsb = usb;
        sendToServer(infoMessage());
      }
      drainOutbox();
    } else if (config.hasServer() && now - lastOnline > OFFLINE_REBOOT && !botBusy && !trial.active() && !usbAttached()) {
      Serial.println("Offline for 15 minutes. Restarting.");
      ESP.restart();
    }

    NetJob job;
    if (!trial.active() && xQueueReceive(netJobs, &job, 0) == pdTRUE) {
      wifiBusy = true;
      if (!job.change) {
        scanNetworks(job.caller);
        wifiBusy = false;
      } else {
        answer(job.caller, nullptr);  // "trying it now". The outcome follows in the next info message.
        drainOutbox();
        delay(300);
        Serial.printf("Trying Wi-Fi network %s\n", job.ssid);
        newSsid = job.ssid;
        newPassword = job.password;
        joinError = 0;
        {
          Lock lock;
          trialSsid = "";
          trialError = "";
        }
        ws.disconnect();
        serverUp = false;
        retryDelay = 1000;
        ws.setReconnectInterval(retryDelay);
        join(newSsid, newPassword);
        trial.begin(millis(), job.caller.from == From::Usb);
      }
    }

    // Only trust "joined" for the new network, not the old one still hanging up.
    bool onNew = trial.active() && joined && WiFi.SSID() == newSsid;
    using Step = protocol::WifiTrial::Step;
    Step step = trial.step(now, onNew, onNew && (serverUp || !config.hasServer()));
    if (step != Step::Wait) {
      bool keep = step == Step::Keep;
      {
        Lock lock;
        trialSsid = newSsid;
        trialError = keep ? "" : trialFailure(onNew);
        if (keep) {
          if (newSsid != config.ssid) {
            config.backupSsid = config.ssid;
            config.backupPassword = config.password;
          }
          config.ssid = newSsid;
          config.password = newPassword;
        }
      }
      if (keep) saveWifi();
      else join(config.ssid, config.password);
      Serial.printf("Wi-Fi change %s\n", keep ? "saved" : "failed, going back");
      usingBackup = false;
      wifiBusy = false;
      lastWifi = lastOnline = millis();
      String info = infoMessage();
      sendToUsb(info);
      if (serverUp) sendToServer(info);  // otherwise it goes out on the next connection
    }

    if (now - lastLog > 60000) {
      lastLog = now;
      Serial.printf("Free heap: %u (lowest %u)\n", ESP.getFreeHeap(), ESP.getMinFreeHeap());
    }
    delay(5);
  }
}

// ---- Setup, button and serial ----

// True once for each new value of a group of settings in secrets.h.
bool isNew(Preferences& p, const char* stampKey, const char* text) {
  uint32_t stamp = protocol::crc32(text);
  if (p.isKey(stampKey) && p.getUInt(stampKey) == stamp) return false;
  p.putUInt(stampKey, stamp);
  return true;
}

// Copies secrets.h to flash when it's new or changed. Builds without it use what's saved.
// Each group is separate, so editing one doesn't undo what the control page changed in another.
void loadConfig() {
  Preferences p;
  p.begin("config", false);
#ifdef HAVE_SECRETS
  if (isNew(p, "wifiStamp", WIFI_SSID "\n" WIFI_PASSWORD)) {
    p.putString("ssid", WIFI_SSID);
    p.putString("password", WIFI_PASSWORD);
    Serial.println("Saved new Wi-Fi settings from secrets.h");
  }
  if (isNew(p, "serverStamp", API_HOST "\n" DEVICE_SECRET "\n" CMD_HMAC_KEY)) {
    p.putString("host", API_HOST);
    p.putString("device", DEVICE_SECRET);
    p.putString("cmdKey", CMD_HMAC_KEY);
    Serial.println("Saved new server settings from secrets.h");
  }
  if (isNew(p, "botStamp", BOT_PASSWORD)) p.putString("botPw", BOT_PASSWORD);
#endif
  config.ssid = p.getString("ssid", "");
  config.password = p.getString("password", "");
  config.backupSsid = p.getString("ssid2", "");
  config.backupPassword = p.getString("password2", "");
  config.host = p.getString("host", "");
  config.deviceSecret = p.getString("device", "");
  config.cmdKey = p.getString("cmdKey", "");
  config.botPassword = p.getString("botPw", "");
  p.end();
}

void handleCommand(String line) {
  line.trim();
  if (line.isEmpty()) return;
  if (line[0] == '{') {
    JsonDocument cmd;
    if (deserializeJson(cmd, line)) return;
    Caller caller;
    caller.from = From::Usb;
    strlcpy(caller.id, cmd["id"] | "", sizeof(caller.id));
    return handleControl(cmd, caller);
  }
  bool queued = true;

  if (line == "scan") {
    queued = queueJob(JobType::Scan);
  } else if (line.startsWith("mac ")) {
    String mac = line.substring(4);
    mac.trim();
    mac.toLowerCase();
    if (looksLikeMac(mac)) {
      Job job{};
      job.type = JobType::SetBot;
      strlcpy(job.mac, mac.c_str(), sizeof(job.mac));
      queued = xQueueSend(jobs, &job, 0) == pdTRUE;
    } else Serial.println("That doesn't look like an address. Use the format aa:bb:cc:dd:ee:ff.");
  } else if (line == "press") {
    queued = queueJob(JobType::Press);
  } else if (line == "status") {
    queued = queueJob(JobType::Status);
  } else if (line == "tlstest") {
    if (WiFi.isConnected() && config.hasServer()) tlsTestWanted = true;
    else Serial.println("Connect to Wi-Fi first.");
  } else {
    Serial.println("Commands: scan | mac <address> | press | status | tlstest");
  }
  if (!queued) Serial.println("Still busy. Try again in a moment.");
}

void setup() {
  Serial.setRxBufferSize(1024);
  Serial.begin(115200);
  pinMode(BUTTON_PIN, INPUT);
  led(0, 0, 0);
  delay(500);

  textLock = xSemaphoreCreateMutex();
  loadConfig();
  // Same names as the first version of this firmware, so a saved Bot carries over.
  botPrefs.begin("door", false);
  botMac = botPrefs.getString("botMac", "");
  botAddrType = botPrefs.getUChar("botType", BLE_ADDR_RANDOM);
  botSaved = !botMac.isEmpty();

  jobs = xQueueCreate(2, sizeof(Job));
  netJobs = xQueueCreate(1, sizeof(NetJob));
  outbox = xQueueCreate(8, sizeof(Outgoing));

  NimBLEDevice::init("door-bridge");
  NimBLEDevice::setPower(9);  // max TX power (dBm) for better range through walls

  Serial.println("\nDoor bridge. Commands: scan | mac <address> | press | status | tlstest");
  printStatus();
  showIdle();

  esp_task_wdt_init(WATCHDOG_SECONDS, true);
  esp_task_wdt_add(nullptr);
  xTaskCreatePinnedToCore(botTask, "bot", 8192, nullptr, 2, nullptr, 1);
  xTaskCreatePinnedToCore(netTask, "net", 12288, nullptr, 1, nullptr, 1);
}

void loop() {
  esp_task_wdt_reset();

  static String buf;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      handleCommand(buf);
      buf = "";
    } else if (buf.length() < 512) {
      buf += c;
    }
  }

  if (restartAt && (int32_t)(millis() - restartAt) >= 0) ESP.restart();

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
