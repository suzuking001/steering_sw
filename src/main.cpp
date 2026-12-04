#include <Arduino.h>
#include <WebServer.h>
#include <WiFi.h>
#include <esp_wifi.h>
#include <ESPmDNS.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <algorithm>
#include "config.h"
#include "connection.h"
#include "access.h"
#include "network_state.h"
#include "ota_release.h"
#include "ota_update.h"
#include "runtime.h"
#include "web_assets.h"
#ifdef SW_BLE_TRACE
#include "ble_trace.h"
#endif

using namespace sw;
namespace {
class SetupWebServer : public WebServer {
 public:
  using WebServer::WebServer;

  void handleClient() override {
    // A browser may open connections before it has a request to send. The
    // single-client WebServer otherwise waits up to 5 s on each idle socket.
    if (_currentStatus == HC_WAIT_READ && millis() - _statusChange >= 750 &&
        !_currentClient.available() && _currentClient.connected()) {
      _currentClient.stop();
      ++idleTimeouts;
    }
    WebServer::handleClient();
  }

  uint32_t idleTimeouts = 0;
};
SetupWebServer server(80);
DNSServer portalDns;
SetupButton setupButton;
String apPassword, apName, webCsrf, githubToken;
String inputModeClient;
uint32_t inputModeUpdatedAt = 0;
constexpr uint32_t inputModeTimeoutMs = 15000;
uint32_t rebootAt = 0;
uint32_t firmwareBootAt = 0;
uint32_t lastHidResumeAt = 0;
bool verifyFirmware = false, otaOutputPaused = false, bleEnabled = true;
uint32_t lastApAttempt = 0;
bool apStarted = false, mdnsStarted = false, wasConnected = false, networkChanged = false;
NetworkSchedule networkSchedule;
std::string networkSsid;
struct WifiProfile {
  std::string ssid, password;
};
constexpr size_t maxWifiProfiles = 8;
constexpr size_t maxWifiProfileBytes = maxWifiProfiles * 600 + 2;
constexpr const char* wifiProfilesKey = "wifi-profiles";
std::vector<WifiProfile> wifiProfiles;
std::atomic<int> wifiFailureReason{0};
std::atomic<int> wifiLastDisconnectReason{0};
std::atomic<uint32_t> wifiDisconnectCount{0};
std::atomic<bool> wifiAssociated{false};
unsigned wifiAttempts = 0;
bool wifiTimedOut = false;
String announcedIp;
enum class WifiScanState { Idle, Waiting, Running, Ready, Failed };
WifiScanState wifiScanState = WifiScanState::Idle;
uint32_t wifiScanRequestedAt = 0, wifiScanRetryAt = 0;
constexpr uint32_t wifiScanTimeoutMs = 8000;
String wifiScanRequestId;
JsonDocument wifiScanResult;
void headers();

bool pauseHidForFirmware() {
  if (otaOutputPaused) return true;
  otaOutputPaused = runtime.stopHidForFirmware();
  if (!otaOutputPaused) setHidSuspended(!bleEnabled);
  return otaOutputPaused;
}

void printSetupInfo(const std::string& bleName) {
  Serial.println("\n=== EASY CONNECTION ===");
  Serial.printf("1. Wi-Fi: %s\n   Password: %s\n", apName.c_str(), apPassword.c_str());
  Serial.println("2. Open the setup page (or http://192.168.4.1/)");
  Serial.println("   Web page: opens directly. No Web login or password.");
  if (WiFi.status() == WL_CONNECTED) Serial.printf("   PC on the router network: http://%s/\n", WiFi.localIP().toString().c_str());
  Serial.printf("3. On your device > Settings > Bluetooth > %s\n", bleName.c_str());
  Serial.println("Setup Wi-Fi starts at power-on. Hold BOOT for 3 seconds to retry if needed.");
  Serial.println("=======================\n");
}

bool onSetupNetwork() {
  return apStarted && server.client().localIP() == WiFi.softAPIP();
}
bool canonicalSetupHost() {
  const String ip = WiFi.softAPIP().toString();
  return server.hostHeader() == ip || server.hostHeader() == ip + ":80";
}
void redirectToSetup() {
  headers();
  server.sendHeader("Location", "http://" + WiFi.softAPIP().toString() + "/");
  server.send(302, "text/plain; charset=utf-8", "設定画面を開いています");
}

bool saveSecret(const char* key, const String& value) {
  Preferences p; if (!p.begin("sw-secrets", false)) return false;
  p.putString(key, value);
  bool ok = p.getString(key, "\x01") == value; p.end(); return ok;
}
bool validWifiSsid(const std::string& ssid) {
  return !ssid.empty() && ssid.size() <= 32 && ssid.find('\0') == std::string::npos;
}
bool validWifiPassword(const std::string& password) {
  return password.empty() ||
    (password.size() >= 8 && password.size() <= 63 && password.find('\0') == std::string::npos);
}
std::string wifiString(JsonString value) {
  return value.isNull() ? std::string() : std::string(value.c_str(), value.size());
}
void loadWifiProfiles(Preferences& p, const std::string& legacySsid) {
  if (!p.isKey(wifiProfilesKey)) {
    if (validWifiSsid(legacySsid)) {
      wifiProfiles.push_back({legacySsid, p.getString("wifi", "").c_str()});
    }
    return;
  }
  const size_t size = p.getBytesLength(wifiProfilesKey);
  if (!size || size > maxWifiProfileBytes) return;
  std::vector<char> data(size);
  JsonDocument doc;
  if (p.getBytes(wifiProfilesKey, data.data(), size) != size ||
      deserializeJson(doc, data.data(), size) || !doc.is<JsonArray>() || doc.size() > maxWifiProfiles) return;
  for (JsonObjectConst entry : doc.as<JsonArrayConst>()) {
    auto ssid = wifiString(entry["ssid"].as<JsonString>());
    auto password = wifiString(entry["password"].as<JsonString>());
    if (validWifiSsid(ssid) && entry["password"].is<const char*>() && validWifiPassword(password)) {
      wifiProfiles.push_back({std::move(ssid), std::move(password)});
    }
  }
}
bool saveWifiProfiles(std::vector<WifiProfile> profiles) {
  JsonDocument doc;
  auto entries = doc.to<JsonArray>();
  for (const auto& profile : profiles) {
    auto entry = entries.add<JsonObject>();
    entry["ssid"] = profile.ssid;
    entry["password"] = profile.password;
  }
  std::string data;
  if (doc.overflowed() || !serializeJson(doc, data) || data.size() > maxWifiProfileBytes) return false;
  // Commit the SSIDs and their passwords together. An empty list also overrides the legacy entry.
  Preferences p;
  if (!p.begin("sw-secrets", false) ||
      p.putBytes(wifiProfilesKey, data.data(), data.size()) != data.size()) return false;
  if (p.isKey("wifi") && !p.remove("wifi")) runtime.log("旧Wi-Fiパスワードを削除できませんでした");
  wifiProfiles = std::move(profiles);
  networkChanged = true;
  return true;
}
const char* primaryWifiSsid() {
  return wifiProfiles.empty() ? "" : wifiProfiles.front().ssid.c_str();
}
void writeWifiProfiles(JsonObject out) {
  auto entries = out["wifiProfiles"].to<JsonArray>();
  for (const auto& profile : wifiProfiles) {
    auto entry = entries.add<JsonObject>();
    entry["ssid"] = profile.ssid;
    entry["passwordSet"] = !profile.password.empty();
  }
}
void response(int code, const String& message) {
  JsonDocument d; d[code < 400 ? "message" : "error"] = message;
  String json; serializeJson(d, json); server.send(code, "application/json; charset=utf-8", json);
}
void jsonResponse(JsonDocument& d) {
  String json; serializeJson(d, json); server.send(200, "application/json; charset=utf-8", json);
}
void wifiSettingsResponse(const char* message) {
  JsonDocument d;
  d["message"] = message;
  writeWifiProfiles(d.as<JsonObject>());
  jsonResponse(d);
}
void configResponse(const Config& config, bool includeDefaults = true) {
  JsonDocument document;
  toJson(config, document.to<JsonObject>(), includeDefaults);
  jsonResponse(document);
}
void currentConfigResponse(Config config, bool includeDefaults = true) {
  config.ssid = primaryWifiSsid();
  configResponse(config, includeDefaults);
}
void headers() {
  server.sendHeader("Cache-Control", "no-store");
  server.sendHeader("X-Content-Type-Options", "nosniff");
  server.sendHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'");
}
bool allowRequest(bool write = false) {
  headers();
  String host = server.hostHeader(); host.toLowerCase();
  const bool canonical = canonicalLocalHost(host.c_str(), server.client().localIP().toString().c_str());
  const bool tokenMatches = !webCsrf.isEmpty() && server.header("X-CSRF-Token") == webCsrf;
  if (!checkAccess(canonical, write, tokenMatches)) {
    response(403, "設定画面を開き直してください"); return false;
  }
  if (write && (firmwareBusy() || otaOutputPaused)) {
    response(409, "ファームウェアの処理中です。完了後にもう一度操作してください");
    return false;
  }
  return true;
}
bool body(JsonDocument& d, size_t max = 24576) {
  String plain = server.arg("plain");
  if (plain.length() > max) { response(413, "リクエストが大きすぎます"); return false; }
  if (deserializeJson(d, plain, DeserializationOption::NestingLimit(12)) || !d.is<JsonObject>()) {
    response(400, "JSONの形式が不正です"); return false;
  }
  return true;
}
void startAP() {
  if (apStarted && WiFi.AP.started()) return;
  lastApAttempt = millis();
  if (apStarted) portalDns.stop();
  apStarted = WiFi.softAP(apName.c_str(), apPassword.c_str());
  if (!apStarted) {
    runtime.log("設定用Wi-Fiの起動に失敗しました。もう一度試します");
    return;
  }
  if (!portalDns.start(53, "*", WiFi.softAPIP())) runtime.log("設定画面の自動案内を開始できません。IPアドレスから開いてください");
  runtime.log("設定用APを起動: " + apName);
  Serial.printf("Setup Wi-Fi ready: %s / http://%s/\n", apName.c_str(), WiFi.softAPIP().toString().c_str());
}
void connectNetwork() {
  networkSsid.clear();
  networkSchedule.configure(millis(), wifiProfiles.size());
  wifiAttempts = 0; wifiFailureReason = 0; wifiAssociated = false; wifiTimedOut = false;
  WiFi.disconnectAsync(false, false);
}
void updateNetwork() {
  if (networkChanged) { networkChanged = false; connectNetwork(); }
  const bool hasIp = WiFi.status() == WL_CONNECTED && WiFi.localIP() != IPAddress(0, 0, 0, 0) && WiFi.SSID() == networkSsid.c_str();
  const bool failed = wifiFailureReason.load() != 0;
  const bool wasConnecting = networkSchedule.phase() == NetworkPhase::Connecting;
  const auto action = networkSchedule.update(millis(), hasIp, failed);
  if (action == NetworkAction::Disconnect) {
    wifiTimedOut = wasConnecting && !failed;
    wifiAssociated = false;
    WiFi.disconnectAsync(false, false);
  }
  if (action == NetworkAction::Begin) {
    const auto& profile = wifiProfiles[networkSchedule.candidate()];
    networkSsid = profile.ssid;
    wifiFailureReason = 0; wifiAssociated = false; wifiTimedOut = false; ++wifiAttempts;
    if (!WiFi.STA.connect(profile.ssid.c_str(), profile.password.c_str())) wifiFailureReason = WIFI_REASON_UNSPECIFIED;
    runtime.log(String("Wi-Fiへ接続を試みています: ") + networkSsid.c_str());
  }
  const bool connected = networkSchedule.phase() == NetworkPhase::Connected && hasIp;
  String ip = connected ? WiFi.localIP().toString() : String();
  if (connected && (!wasConnected || ip != announcedIp)) {
    wifiFailureReason = 0;
    if (mdnsStarted) MDNS.end();
    mdnsStarted = MDNS.begin("steering-sw");
    if (mdnsStarted) MDNS.addService("http", "tcp", 80);
    announcedIp = ip;
    runtime.log("Wi-Fi接続成功。PCから開くURL: http://" + ip + "/");
    Serial.printf("PC URL: http://%s/ (SSID: %s)\n", ip.c_str(), networkSsid.c_str());
  }
  if (!connected && wasConnected) {
    if (mdnsStarted) MDNS.end();
    mdnsStarted = false; announcedIp = "";
    runtime.log("Wi-Fi切断。設定用Wi-Fiから接続状態を確認できます");
  }
  wasConnected = connected;
}
bool wifiScanActive() {
  return wifiScanState == WifiScanState::Waiting || wifiScanState == WifiScanState::Running;
}
void updateWifiScan() {
  const uint32_t now = millis();
  if (wifiScanState == WifiScanState::Waiting) {
    if (int32_t(now - wifiScanRetryAt) < 0) return;
    if (WiFi.scanNetworks(true, false, false, 90) == WIFI_SCAN_RUNNING) {
      wifiScanState = WifiScanState::Running;
    } else if (now - wifiScanRequestedAt >= 5000) {
      wifiScanState = WifiScanState::Failed;
    } else {
      // The driver cannot start a scan during a station connection attempt.
      wifiScanRetryAt = now + 500;
    }
    return;
  }
  if (wifiScanState != WifiScanState::Running) return;
  const int16_t count = WiFi.scanComplete();
  if (count == WIFI_SCAN_RUNNING) return;
  if (count < 0) {
    esp_wifi_scan_stop();
    esp_wifi_clear_ap_list();
    WiFi.scanDelete();
    wifiScanState = WifiScanState::Failed;
    return;
  }
  wifiScanResult["state"] = "ready";
  auto networks = wifiScanResult["networks"].to<JsonArray>();
  // The driver supplies records in descending RSSI order. Keep the strongest
  // result for each SSID, within the Arduino WiFi API's 8-bit index range.
  for (int index = 0; index < count && index <= UINT8_MAX && networks.size() < 20; ++index) {
    const String ssid = WiFi.SSID(index);
    if (ssid.isEmpty() || ssid == apName) continue;
    bool duplicate = false;
    for (JsonObjectConst network : networks) {
      if (ssid == network["ssid"].as<const char*>()) { duplicate = true; break; }
    }
    if (duplicate) continue;
    auto network = networks.add<JsonObject>();
    network["ssid"] = ssid;
    network["rssi"] = WiFi.RSSI(index);
    network["open"] = WiFi.encryptionType(index) == WIFI_AUTH_OPEN;
  }
  WiFi.scanDelete();
  wifiScanState = WifiScanState::Ready;
}
void networkStatus(JsonObject out) {
  const bool connected = !networkChanged && networkSchedule.phase() == NetworkPhase::Connected && WiFi.status() == WL_CONNECTED;
  const int reason = networkChanged ? 0 : wifiFailureReason.load();
  const bool configured = !wifiProfiles.empty();
  writeWifiProfiles(out);
  out["wifiConfigured"] = configured; out["wifiSavedSsid"] = primaryWifiSsid();
  out["wifiPasswordSet"] = configured && !wifiProfiles.front().password.empty(); out["wifiConnected"] = connected;
  out["wifiAttemptSsid"] = networkChanged ? "" : networkSsid.c_str();
  out["wifiConnectedSsid"] = connected ? WiFi.SSID() : String();
  out["ip"] = connected ? WiFi.localIP().toString() : String("0.0.0.0");
  out["wifiLanUrl"] = connected ? String("http://") + WiFi.localIP().toString() + "/" : String();
  out["wifiGateway"] = connected ? WiFi.gatewayIP().toString() : String();
  out["rssi"] = connected ? WiFi.RSSI() : 0;
  out["mdnsReady"] = connected && mdnsStarted; out["wifiAttempts"] = wifiAttempts;
  out["wifiFailureReason"] = reason;
  out["wifiDisconnectCount"] = wifiDisconnectCount.load();
  out["wifiLastDisconnectReason"] = wifiLastDisconnectReason.load();
  out["wifiState"] = !configured ? "unconfigured" : connected ? "connected" :
    networkChanged ? "connecting" : (reason || wifiTimedOut) ? "failed" : wifiAssociated ? "getting_ip" : "connecting";
  String error;
  if (reason == WIFI_REASON_NO_AP_FOUND) error = "Wi-Fiが見つかりません。SSID・2.4GHz設定・電波の届く場所を確認してください";
  else if (reason == WIFI_REASON_AUTH_FAIL || reason == WIFI_REASON_HANDSHAKE_TIMEOUT || reason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT)
    error = "認証に失敗しました。Wi-Fiパスワードとルーターの接続設定を確認してください";
  else if (reason) error = "接続できませんでした。電波とルーターの設定を確認してください";
  else if (!networkChanged && wifiTimedOut) error = "IPアドレスの取得を含む接続処理が時間内に完了しませんでした";
  out["wifiError"] = error;
}
bool readHistoryCursor(uint32_t& after) {
  const String cursor = server.arg("after");
  if (cursor.isEmpty() || cursor.length() > 10) return false;
  uint64_t value = 0;
  for (char digit : cursor) {
    if (digit < '0' || digit > '9') return false;
    value = value * 10 + (digit - '0');
  }
  if (value > UINT32_MAX) return false;
  after = value;
  return true;
}
void setupRoutes() {
  const char* keys[] = {"X-CSRF-Token"}; server.collectHeaders(keys, 1);
  server.on("/", HTTP_GET, [] {
    if (onSetupNetwork() && !canonicalSetupHost()) { redirectToSetup(); return; }
    headers(); server.sendHeader("Content-Encoding", "gzip");
    server.send_P(200, "text/html; charset=utf-8", reinterpret_cast<const char*>(web_index), sizeof(web_index));
  });
  server.on("/app.js", HTTP_GET, [] {
    headers(); server.sendHeader("Content-Encoding", "gzip");
    server.send_P(200, "text/javascript; charset=utf-8", reinterpret_cast<const char*>(web_js), sizeof(web_js));
  });
  server.on("/style.css", HTTP_GET, [] {
    headers(); server.sendHeader("Content-Encoding", "gzip");
    server.send_P(200, "text/css; charset=utf-8", reinterpret_cast<const char*>(web_css), sizeof(web_css));
  });
  server.on("/api/session", HTTP_GET, [] {
    if (!allowRequest()) return;
    JsonDocument d; d["csrf"] = webCsrf; jsonResponse(d);
  });
#ifdef SW_BLE_TRACE
  server.on("/api/ble/trace", HTTP_GET, [] {
    if (!allowRequest()) return;
    JsonDocument d;
    d["uptimeMs"] = millis();
    writeBleTrace(d["events"].to<JsonArray>());
    jsonResponse(d);
  });
#endif
  server.on("/api/readings", HTTP_GET, [] {
    if (!allowRequest()) return;
    if (firmwareBusy()) { response(409, "ファームウェアの処理中です"); return; }
    const bool includeHistory = server.hasArg("after");
    uint32_t after = 0;
    if (includeHistory && !readHistoryCursor(after)) { response(400, "測定時刻が不正です"); return; }
    JsonDocument d;
    runtime.liveReadings(d.to<JsonObject>(), includeHistory, after);
    jsonResponse(d);
  });
  server.on("/api/status", HTTP_GET, [] {
    if (!allowRequest()) { return; }
    JsonDocument d;
    auto firmware = d["firmware"].to<JsonObject>();
    firmwareStatus(firmware); firmware["tokenSet"] = !githubToken.isEmpty(); firmware["bootChecking"] = verifyFirmware;
    if (firmwareBusy()) {
      // Leave heap available to TLS while the browser polls update progress.
      d["wifiConnected"] = WiFi.status() == WL_CONNECTED;
      jsonResponse(d);
      return;
    }
    const bool includeHistory = server.hasArg("after");
    uint32_t after = 0;
    if (includeHistory && !readHistoryCursor(after)) { response(400, "測定時刻が不正です"); return; }
    runtime.status(d.as<JsonObject>(), server.arg("logs") != "0");
    runtime.liveReadings(d.as<JsonObject>(), includeHistory, after);
    networkStatus(d.as<JsonObject>());
    d["apActive"] = apStarted && WiFi.AP.started(); d["apName"] = apName;
    d["apIp"] = WiFi.softAPIP().toString(); d["freeHeap"] = ESP.getFreeHeap();
    d["httpIdleTimeouts"] = server.idleTimeouts;
    jsonResponse(d);
  });
  server.on("/api/firmware/check", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    if (rebootAt || verifyFirmware) { response(409, "本体の起動確認が完了してから再試行してください"); return; }
    if (wifiScanActive()) { response(409, "Wi-Fiの検索が完了してから再試行してください"); return; }
    const char* error = nullptr;
    if (!startFirmwareCheck(githubToken, pauseHidForFirmware, error)) { response(409, error); return; }
    response(202, "更新の確認を開始しました");
  });
  server.on("/api/firmware/install", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    if (rebootAt || verifyFirmware) { response(409, "本体の起動確認が完了してから再試行してください"); return; }
    if (wifiScanActive()) { response(409, "Wi-Fiの検索が完了してから再試行してください"); return; }
    JsonDocument d; if (!body(d, 128)) return;
    if (!d["version"].is<const char*>()) { response(400, "更新するバージョンを指定してください"); return; }
    const char* error = nullptr;
    if (!startFirmwareInstall(githubToken, d["version"].as<String>(), pauseHidForFirmware, error)) { response(409, error); return; }
    response(202, "ファームウェア更新を開始しました");
  });
  server.on("/api/config", HTTP_GET, [] {
    if (allowRequest()) currentConfigResponse(runtime.config());
  });
  auto save = [](bool partial) {
    if (!allowRequest(true)) { return; }
    const auto old = runtime.config();
    Config c;
    JsonDocument d; if (!body(d)) return;
    std::string parseError;
    const bool valid = partial ? patchConfig(d.as<JsonObjectConst>(), old, c, parseError) :
      fromJson(d.as<JsonVariantConst>(), c, parseError);
    if (!valid) { response(400, parseError.c_str()); return; }
    if (!partial && d["ble"].isUnbound()) c.ble = old.ble;
    if (!partial && c.ssid != primaryWifiSsid()) {
      response(400, "SSIDはWi-Fi設定から変更してください。復元時は現在のSSIDを使用してください"); return;
    }
    // Keep the legacy SSID on disk for migration until the Wi-Fi list is first saved.
    c.ssid = old.ssid;
    String error;
    if (!saveConfig(c, error)) { response(507, error); return; }
    if (partial && d.size() == 1 && (d["buttonOrder"].is<const char*>() || d["functionOrder"].is<const char*>())) {
      runtime.setAssignmentOrder(std::move(c.buttonOrder), std::move(c.functionOrder));
      response(200, "設定を保存・適用しました");
      return;
    }
    runtime.apply(c);
    bleEnabled = c.ble.enabled;
    if (c.ble.name != old.ble.name && !runtime.reconnectHid()) {
      response(200, "設定は保存済みです。Bluetooth名を適用するため、本体を再起動してください"); return;
    }
    setHidSuspended(!bleEnabled);
    if (c.ble.enabled != old.ble.enabled) {
      runtime.log(bleEnabled ? "Bluetoothの再接続を待っています" : "Bluetoothを設定で停止しました");
    }
    response(200, "設定を保存・適用しました");
  };
  server.on("/api/config", HTTP_PUT, [save] { save(false); });
  server.on("/api/config", HTTP_PATCH, [save] { save(true); });
  server.on("/api/functions/defaults", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    auto c = runtime.config();
    resetFunctionPresets(c);
    String error;
    if (!saveConfig(c, error)) { response(507, error); return; }
    runtime.apply(c);
    currentConfigResponse(std::move(c));
  });
  server.on("/api/backup", HTTP_GET, [] {
    if (!allowRequest()) { return; }
    server.sendHeader("Content-Disposition", "attachment; filename=steering-config.json");
    currentConfigResponse(runtime.config(), false);
  });
  server.on("/api/restore", HTTP_POST, [save] { save(false); });
  server.on("/api/validate", HTTP_POST, [] {
    if (!allowRequest(true)) { return; }
    JsonDocument d; if (!body(d)) return;
    Config c; std::string error;
    if (!fromJson(d.as<JsonVariantConst>(), c, error)) { response(400, error.c_str()); return; }
    if (d["ble"].isUnbound()) c.ble = runtime.config().ble;
    configResponse(c);
  });
  server.on("/api/defaults", HTTP_GET, [] {
    if (!allowRequest()) { return; }
    const auto current = runtime.config();
    auto c = defaults(); c.ble = current.ble;
    currentConfigResponse(std::move(c));
  });
  server.on("/api/learn/start", HTTP_POST, [] {
    if (!allowRequest(true)) { return; }
    JsonDocument d; if (!body(d, 128)) return;
    if (!d["channel"].is<int>()) { response(400, "入力系統を指定してください"); return; }
    String error;
    if (!runtime.startLearning(d["channel"], error)) { response(409, error); return; }
    response(200, "400ms後から2秒間、対象の状態を保持してください");
  });
  server.on("/api/learn/stop", HTTP_POST, [] { if (!allowRequest(true)) { return; } runtime.stopLearning(); response(200, "学習を中止しました"); });
  server.on("/api/test", HTTP_POST, [] {
    if (!allowRequest(true)) { return; } JsonDocument d; if (!body(d, 6144)) return;
    String error;
    bool started;
    if (d["action"].isUnbound()) {
      std::vector<Step> steps;
      if (!readMacroSteps(d["steps"].as<JsonArrayConst>(), steps)) { response(400, "マクロの形式が不正です"); return; }
      if (const auto* invalid = validateMacroSteps(steps)) { response(400, invalid); return; }
      started = runtime.testMacro(std::move(steps), error);
    } else {
      if (!d["action"].is<const char*>() || !d["steps"].isUnbound()) { response(400, "操作を指定してください"); return; }
      started = runtime.test(d["action"].as<std::string>(), error);
    }
    if (!started) { response(409, error); return; }
    response(200, "操作を開始しました。接続先の端末で結果を確認してください");
  });
  server.on("/api/stop", HTTP_POST, [] { if (!allowRequest(true)) { return; } runtime.cancel(); response(200, "送信を停止しました"); });
  server.on("/api/ble/input-mode", HTTP_PUT, [] {
    if (!allowRequest(true)) { return; }
    JsonDocument d; if (!body(d, 128)) return;
    if (!d["enabled"].is<bool>()) { response(400, "文字入力モードを指定してください"); return; }
    const bool enabled = d["enabled"].as<bool>();
    String client;
    if (!d["client"].isNull()) {
      if (!d["client"].is<const char*>()) { response(400, "入力元が不正です"); return; }
      client = d["client"].as<String>();
      if (client.length() != 16) { response(400, "入力元が不正です"); return; }
    }
    if (enabled) {
      inputModeClient = client;
      inputModeUpdatedAt = millis();
      runtime.setInputMode(true);
    } else if (client.isEmpty() || client == inputModeClient) {
      inputModeClient = "";
      runtime.setInputMode(false);
    }
    response(200, "文字入力の状態を更新しました");
  });
  server.on("/api/wifi", HTTP_PUT, [] {
    if (!allowRequest(true)) return;
    JsonDocument d; if (!body(d, 640)) return;
    if (!d["ssid"].is<const char*>() || (!d["password"].isNull() && !d["password"].is<const char*>())) {
      response(400, "SSIDとパスワードの形式を確認してください"); return;
    }
    auto ssid = wifiString(d["ssid"].as<JsonString>());
    if (ssid.empty()) {
      if (!saveWifiProfiles({})) { response(507, "Wi-Fi設定を保存できません"); return; }
      wifiSettingsResponse("Wi-Fiの接続先をすべて削除しました");
      return;
    }
    auto password = wifiString(d["password"].as<JsonString>());
    if (!validWifiSsid(ssid) || !validWifiPassword(password)) {
      response(400, "SSIDは32バイト以内、パスワードは空または8〜63バイトです。NUL文字は使用できません"); return;
    }
    auto profiles = wifiProfiles;
    auto profile = std::find_if(profiles.begin(), profiles.end(), [&](const auto& entry) { return entry.ssid == ssid; });
    const bool passwordSupplied = d["password"].is<const char*>();
    if (profile == profiles.end()) {
      if (!passwordSupplied) {
        response(400, "新しいWi-Fiのパスワードを入力するか、「パスワードなし」を選んでください"); return;
      }
      if (profiles.size() >= maxWifiProfiles) { response(400, "Wi-Fiの接続先は8件まで登録できます"); return; }
      profiles.push_back({std::move(ssid), std::move(password)});
    } else if (passwordSupplied) {
      profile->password = std::move(password);
    }
    if (!saveWifiProfiles(std::move(profiles))) { response(507, "Wi-Fi設定を保存できません"); return; }
    wifiSettingsResponse("Wi-Fi設定を保存しました。登録順に接続を試します");
  });
  server.on("/api/wifi", HTTP_DELETE, [] {
    if (!allowRequest(true)) return;
    JsonDocument d; if (!body(d, 256)) return;
    const auto ssid = wifiString(d["ssid"].as<JsonString>());
    if (!validWifiSsid(ssid)) { response(400, "削除するSSIDを指定してください"); return; }
    auto profiles = wifiProfiles;
    auto profile = std::find_if(profiles.begin(), profiles.end(), [&](const auto& entry) { return entry.ssid == ssid; });
    if (profile != profiles.end()) {
      profiles.erase(profile);
      if (!saveWifiProfiles(std::move(profiles))) { response(507, "Wi-Fi設定を保存できません"); return; }
    }
    wifiSettingsResponse("指定のWi-Fiを削除しました");
  });
  server.on("/api/wifi/reconnect", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    networkChanged = true; response(200, "保存済みのWi-Fi設定で接続をやり直します");
  });
  server.on("/api/wifi/scan", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    const String requestId = server.arg("id");
    if (requestId.length() > 32) { response(400, "検索要求の形式が不正です"); return; }
    if (!wifiScanActive() && (requestId.isEmpty() || requestId != wifiScanRequestId)) {
      wifiScanResult.clear();
      wifiScanRequestId = requestId;
      wifiScanRequestedAt = millis();
      // Give the client time to receive the HTTP acknowledgment on the current channel.
      wifiScanRetryAt = wifiScanRequestedAt + 250;
      wifiScanState = WifiScanState::Waiting;
    }
    response(202, "周囲のWi-Fiを検索しています");
  });
  server.on("/api/wifi/scan", HTTP_GET, [] {
    if (!allowRequest()) return;
    if (wifiScanState == WifiScanState::Failed) {
      response(503, "周囲のWi-Fiを検索できませんでした。時間をおいて再検索してください。");
      return;
    }
    if (wifiScanState == WifiScanState::Ready) { jsonResponse(wifiScanResult); return; }
    JsonDocument d;
    d["state"] = wifiScanActive() ? "scanning" : "idle";
    jsonResponse(d);
  });
  server.on("/api/reset", HTTP_POST, [] {
    if (!allowRequest(true)) { return; } JsonDocument d; if (!body(d, 128)) return;
    if (d["confirm"].as<String>() != "RESET") { response(400, "初期化の確認文字が不正です"); return; }
    auto c = defaults(); String error;
    c.ble = runtime.config().ble;
    if (!saveConfig(c, error)) { response(507, error); return; }
    runtime.apply(c);
    bool ok = saveWifiProfiles({});
    ok = saveSecret("passcode", "") && ok; // Clear the old credential during an explicit reset.
    response(ok ? 200 : 507, ok ? "入力・Wi-Fi設定を初期化しました。設定用APのパスワードとBLEペアリングは維持します" : "設定は初期化しましたが秘密情報の削除に失敗しました。再度初期化してください");
  });
  server.on("/api/ble/reconnect", HTTP_POST, [] {
    if (!allowRequest(true)) return;
    if (!bleEnabled || rebootAt) {
      response(409, "Bluetoothを有効にし、再起動中は完了してから再接続してください"); return;
    }
    if (!runtime.reconnectHid()) { response(503, "Bluetoothの再接続を開始できませんでした"); return; }
    runtime.log("Bluetoothの再接続を待っています");
    response(200, "Bluetoothを再接続できる状態にしました");
  });
  server.on("/api/ble/forget", HTTP_POST, [] {
    if (!allowRequest(true)) { return; } runtime.cancel();
    // Reboot immediately after bond deletion. A live connection must not keep using stale keys.
    if (!NimBLEDevice::deleteAllBonds()) { response(500, "ペアリング情報を削除できませんでした"); return; }
    response(200, "ペアリング情報を削除しました。再起動後、接続先の端末側でも登録を解除して再ペアリングしてください");
    rebootAt = millis() + 700;
  });
  server.on("/api/reboot", HTTP_POST, [] {
    if (!allowRequest(true)) { return; } runtime.cancel(); response(200, "再起動します"); rebootAt = millis() + 700;
  });
  // Captive-network probes must lead to the canonical IP so the page
  // and its relative assets use one origin. Never redirect an unknown API request.
  const char* probes[] = {"/hotspot-detect.html", "/library/test/success.html", "/generate_204",
                         "/gen_204", "/connecttest.txt", "/ncsi.txt", "/redirect"};
  for (const char* path : probes) server.on(path, HTTP_GET, [] {
    if (onSetupNetwork()) redirectToSetup();
    else { headers(); response(404, "ページまたはAPIがありません"); }
  });
  server.onNotFound([] {
    if (onSetupNetwork() && server.method() == HTTP_GET && !server.uri().startsWith("/api/")) { redirectToSetup(); return; }
    headers(); response(404, "ページまたはAPIがありません");
  });
  server.begin();
}
void serialCommand() {
  static String line;
  static bool overflow = false;
  for (int i = 0; i < 64 && Serial.available(); ++i) {
    char ch = Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (overflow) { line = ""; overflow = false; Serial.println("Command too long."); continue; }
      line.trim();
      // Keep older USB commands as harmless aliases for the connection guide.
      if (line == "SETUP" || line == "EASY_SETUP" || line == "RESET_ADMIN") {
        startAP(); printSetupInfo(runtime.config().ble.name);
      }
      if (line == "HELP") {
        Serial.println("SETUP: show/start setup Wi-Fi; GITHUB_TOKEN <fine-grained PAT>: save read-only release access; GITHUB_TOKEN_CLEAR: remove it; HELP");
      }
      if (line.startsWith("GITHUB_TOKEN ") || line == "GITHUB_TOKEN_CLEAR") {
        String token = line == "GITHUB_TOKEN_CLEAR" ? String() : line.substring(13);
        if (firmwareBusy()) Serial.println("Firmware update in progress. Try after it completes.");
        else if (!token.isEmpty() && !isGithubToken({token.c_str(), token.length()})) Serial.println("Use a fine-grained GitHub personal access token.");
        else if (!saveSecret("github", token)) Serial.println("Could not save GitHub token.");
        else { githubToken = token; Serial.println(token.isEmpty() ? "GitHub token cleared." : "GitHub token registered."); }
      }
      line = "";
    } else if (line.length() < 192) line += ch;
    else overflow = true;
  }
}

void fatalStartup(const char* message) {
  Serial.println(message);
  if (verifyFirmware) { rollBackFirmwareBoot(); ESP.restart(); }
  for (;;) delay(1000);
}

}
void setup() {
  Serial.begin(115200); delay(200);
  verifyFirmware = pendingFirmwareBoot();
  firmwareBootAt = millis();
  pinMode(0, INPUT_PULLUP);
  Config c; bool restored = loadConfig(c);
  Preferences p;
  if (!p.begin("sw-secrets", false)) fatalStartup("FATAL: Cannot open NVS. No HID will start.");
  apPassword = p.getString("ap", "");
  loadWifiProfiles(p, c.ssid);
  githubToken = p.getString("github", "");
  bool credentialOK = true;
  if (apPassword.length() < 8) { apPassword = randomHex(6); credentialOK &= p.putString("ap", apPassword) == apPassword.length(); }
  p.end();
  if (!credentialOK) fatalStartup("FATAL: Cannot store credentials. No HID will start.");
  apName = "SteeringSW-" + String(uint32_t(ESP.getEfuseMac() >> 24) & 0xFFFFFF, HEX);
  webCsrf = randomHex(24);
  Serial.println("Steering Switch / 115200 baud. HELP for serial commands.");
  printSetupInfo(c.ble.name);
  bleEnabled = c.ble.enabled;
  hidState.suspended = !bleEnabled;
  if (!beginHid(c.ble.name)) fatalStartup("FATAL: Cannot start Bluetooth.");
  if (!runtime.begin(c)) fatalStartup("FATAL: Cannot initialize ADC or start input task.");
  runtime.log(restored ? "保存設定を復元しました" : "参考プリセットで開始。校正後に送信を有効にしてください");
  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t info) {
    if (event == ARDUINO_EVENT_WIFI_STA_CONNECTED) { wifiAssociated = true; wifiFailureReason = 0; }
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
      const int reason = info.wifi_sta_disconnected.reason;
      if (wifiAssociated.exchange(false) && reason != WIFI_REASON_ASSOC_LEAVE) {
        wifiLastDisconnectReason = reason;
        ++wifiDisconnectCount;
      }
      if (reason != WIFI_REASON_ASSOC_LEAVE) wifiFailureReason = reason;
    }
    if (event == ARDUINO_EVENT_WIFI_STA_GOT_IP) { wifiAssociated = true; wifiFailureReason = 0; }
  });
  WiFi.setHostname("steering-sw");
  WiFi.persistent(false); WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(false); WiFi.setSleep(false);
  WiFi.setScanActiveMinTime(35);
  WiFi.setScanTimeout(wifiScanTimeoutMs);
  startAP();
  connectNetwork(); setupRoutes();
}
void loop() {
  if (!rebootAt) maintainHid();
  server.handleClient();
  updateWifiScan();
  if (!wifiScanActive()) updateNetwork();
  serialCommand();
  portalDns.processNextRequest();
  if ((!apStarted || !WiFi.AP.started()) && millis() - lastApAttempt >= 2000) {
    startAP();
  }
  if (!inputModeClient.isEmpty() && millis() - inputModeUpdatedAt >= inputModeTimeoutMs) {
    inputModeClient = "";
    runtime.setInputMode(false);
  }
  if (setupButton.update(millis(), digitalRead(0) == LOW)) {
    startAP();
  }
  if (verifyFirmware && millis() - firmwareBootAt >= 2500) {
    if (apStarted && WiFi.AP.started() && runtime.hasSamples() && confirmFirmwareBoot()) {
      verifyFirmware = false;
      runtime.log("更新後の起動確認が完了しました");
    } else if (millis() - firmwareBootAt >= 15000) fatalStartup("FATAL: Updated firmware did not pass startup checks.");
  }
  if (firmwareRestartPending() && !rebootAt) rebootAt = millis() + 1400;
  if (otaOutputPaused && !firmwareBusy() && millis() - lastHidResumeAt >= 1000) {
    lastHidResumeAt = millis();
    if (runtime.resumeHidAfterFirmware()) {
      otaOutputPaused = false;
      setHidSuspended(!bleEnabled);
    }
  }
  if (rebootAt && int32_t(millis() - rebootAt) >= 0) ESP.restart();
  delay(2);
}
