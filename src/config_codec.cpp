#include "config_codec.h"
#include <cstring>
namespace sw {
namespace {
constexpr FunctionPreset retiredFunctions[] = {
  {"mute", "消音", 0xE2},
  {"home", "ホーム", 0, 11, false, 8},
  {"switch_app", "アプリ切り替え", 0, 43, false, 8},
  {"siri_key", "Siriを起動", 0, kKeyS, true},
  {"globe", "地球儀（🌐）", 0, 0, true},
  {"eisu", "英数", 0, kKeyEisu},
};
constexpr FunctionPreset retiredMacros[] = {
  {"maps", "Googleマップ起動", 0, 30, false, 7},
  {"youtube", "YouTube起動", 0, 31, false, 7},
  {"siri", "Siri", 0, 32, false, 7},
  {"lock", "画面ロック", 0, kAccLockKey, false, kAccLockModifiers},
  {"app_list", "アプリ一覧", 0, 34, false, 7},
};
Step defaultStep(const FunctionPreset& preset) {
  Step step;
  if (preset.usage) { step.type = "media"; step.usage = preset.usage; }
  else {
    step.type = "chord"; step.key = preset.key; step.modifiers = preset.modifiers;
    step.globe = preset.globe;
  }
  return step;
}
void addMissingFunctions(Config& config) {
  for (const auto& preset : kFunctionPresets) {
    if (!findMacro(config.functions, preset.id))
      config.functions.push_back({preset.id, preset.name, {defaultStep(preset)}});
  }
}
bool isDefaultFunction(const Macro& function, const FunctionPreset& preset) {
  if (function.name != preset.name || function.steps.size() != 1) return false;
  const auto& step = function.steps.front();
  if (preset.usage) return step.type == "media" && step.usage == preset.usage;
  return step.type == "chord" && step.key == preset.key && step.modifiers == preset.modifiers && step.globe == preset.globe;
}
void replaceAction(Config& config, std::string_view oldAction, const std::string& replacement) {
  for (auto& button : config.buttons) {
    for (auto* action : {&button.shortAction, &button.doubleAction, &button.longAction}) {
      if (*action == oldAction) *action = replacement;
    }
  }
  if (config.powerOnAction == oldAction) config.powerOnAction = replacement;
  if (config.powerOffAction == oldAction) config.powerOffAction = replacement;
  auto& order = config.functionOrder;
  for (size_t start = 0; start < order.size();) {
    const auto end = order.find(',', start);
    const auto length = end == std::string::npos ? order.size() - start : end - start;
    if (std::string_view(order).substr(start, length) == oldAction) {
      order.replace(start, length, replacement);
      start += replacement.size() + 1;
    } else start += length + 1;
  }
}
void migratePresets(Config& config) {
  for (const auto& preset : retiredMacros) {
    auto& macros = config.macros;
    const auto item = std::find_if(macros.begin(), macros.end(), [&](const Macro& m) { return m.id == preset.id; });
    const std::string macroAction = std::string("macro:") + preset.id;
    if (item != macros.end() && !isDefaultFunction(*item, preset)) {
      replaceAction(config, preset.id, macroAction);
    } else {
      if (item != macros.end()) macros.erase(item);
      replaceAction(config, preset.id, "none");
      replaceAction(config, macroAction, "none");
    }
  }
  for (const auto& preset : retiredFunctions) {
    auto& functions = config.functions;
    const auto item = std::find_if(functions.begin(), functions.end(), [&](const Macro& m) { return m.id == preset.id; });
    std::string replacement = "none";
    if (item != functions.end()) {
      if (!isDefaultFunction(*item, preset)) {
        for (unsigned suffix = 1; findMacro(config.macros, item->id); ++suffix)
          item->id = std::string("legacy_") + preset.id + std::to_string(suffix);
        replacement = "macro:" + item->id;
        config.macros.push_back(std::move(*item));
      }
      functions.erase(item);
    }
    replaceAction(config, preset.id, replacement);
  }
  replaceAction(config, "passcode", "none");
}
void writeMacro(const Macro& macro, JsonArray array) {
  auto item = array.add<JsonObject>(); item["id"] = macro.id; item["name"] = macro.name;
  auto steps = item["steps"].to<JsonArray>();
  for (const auto& step : macro.steps) {
    auto value = steps.add<JsonObject>(); value["type"] = step.type;
    if (step.type == "wait") value["ms"] = step.ms;
    if (step.type == "text") value["text"] = step.text;
    if (step.type == "chord") {
      value["key"] = step.key; value["modifiers"] = step.modifiers;
      if (step.globe) value["globe"] = true;
    }
    if (step.type == "media") value["usage"] = step.usage;
  }
}
}
Config defaults() {
  Config c;
  addMissingFunctions(c);
  const auto voltage = [](double ohms) { return std::round(3300 * ohms / (ohms + 330)); };
  for (int i = 0; i < kChannels; ++i) {
    auto& channel = c.channels[i];
    channel.name = i == 0 ? "KEY1" : "KEY2";
    channel.mode = "mv";
    channel.idleCenter = voltage(i == 0 ? 5211 : 5187);
    channel.idleTolerance = 120;
    channel.hysteresis = 15;
  }
  auto add = [&](const char* id, const char* name, int ch, double ohms,
                 const char* tap, const char* dbl = "none", const char* hold = "none") {
    Button b; b.id = id; b.name = name; b.channel = ch; b.center = voltage(ohms); b.tolerance = 120;
    b.shortAction = tap; b.doubleAction = dbl; b.longAction = hold; c.buttons.push_back(b);
  };
  add("call", "通話", 0, 57.6, "none");
  add("phone_on", "電話ON", 0, 243.3, "none");
  add("phone_off", "電話OFF", 0, 753, "none");
  add("mute", "MUTE", 1, 57.5, "play_pause");
  add("plus", "＋", 1, 132.7, "volume_up");
  add("minus", "－", 1, 242.7, "volume_down");
  add("mode", "MODE", 1, 423.4, "none");
  add("next", "＞", 1, 754, "next");
  add("previous", "＜", 1, 1573, "previous");
  return c;
}
void resetFunctionPresets(Config& config) {
  auto initial = defaults();
  config.functions = std::move(initial.functions);
}
void toJson(const Config& c, JsonObject o, bool includeDefaults) {
  o["version"] = c.version; o["name"] = c.name; o["ssid"] = c.ssid; o["outputEnabled"] = c.outputEnabled;
  auto ble = o["ble"].to<JsonObject>();
  ble["name"] = c.ble.name;
  ble["enabled"] = c.ble.enabled;
  auto channels = o["channels"].to<JsonArray>();
  for (const auto& ch : c.channels) {
    auto a = channels.add<JsonObject>();
    a["name"] = ch.name; a["mode"] = ch.mode; a["pullup"] = ch.pullup; a["supplyMv"] = ch.supplyMv;
    a["idleCenter"] = ch.idleCenter; a["idleTolerance"] = ch.idleTolerance; a["hysteresis"] = ch.hysteresis;
  }
  auto buttons = o["buttons"].to<JsonArray>();
  for (const auto& b : c.buttons) {
    auto a = buttons.add<JsonObject>();
    a["id"] = b.id; a["name"] = b.name; a["channel"] = b.channel; a["center"] = b.center; a["tolerance"] = b.tolerance;
    a["shortAction"] = b.shortAction; a["doubleAction"] = b.doubleAction; a["longAction"] = b.longAction;
    if (!b.cycleActions.empty()) {
      auto cycle = a["cycleActions"].to<JsonArray>();
      for (const auto& action : b.cycleActions) cycle.add(action);
    }
  }
  auto macros = o["macros"].to<JsonArray>();
  for (const auto& m : c.macros) writeMacro(m, macros);
  JsonArray functions;
  for (const auto& preset : kFunctionPresets) {
    const auto* function = findMacro(c.functions, preset.id);
    if (!function || (!includeDefaults && isDefaultFunction(*function, preset))) continue;
    if (functions.isNull()) functions = o["functions"].to<JsonArray>();
    writeMacro(*function, functions);
  }
  if (includeDefaults || !c.buttonOrder.empty()) o["buttonOrder"] = c.buttonOrder;
  if (includeDefaults || !c.functionOrder.empty()) o["functionOrder"] = c.functionOrder;
  auto t = o["timing"].to<JsonObject>();
  t["debounceMs"] = c.debounceMs; t["longMs"] = c.longMs; t["doubleMs"] = c.doubleMs;
  t["repeatDelayMs"] = c.repeatDelayMs; t["repeatMs"] = c.repeatMs; t["wakeDelayMs"] = c.wakeDelayMs;
  t["wakeSpace"] = c.wakeSpace;
  auto acc = o["acc"].to<JsonObject>();
  acc["enabled"] = c.accEnabled; acc["thresholdMv"] = c.accThresholdMv; acc["debounceMs"] = c.accDebounceMs;
  auto power = o["powerActions"].to<JsonObject>();
  power["on"] = c.powerOnAction; power["off"] = c.powerOffAction;
}
namespace {
bool str(JsonVariantConst v, std::string& out, size_t max = 128) {
  if (!v.is<const char*>()) return false;
  auto s = v.as<JsonString>();
  if (s.size() > max || strlen(s.c_str()) != s.size()) return false;
  out.assign(s.c_str(), s.size()); return true;
}
bool number(JsonVariantConst v, double& out) {
  if (!v.is<double>() || v.is<bool>()) return false;
  out = v.as<double>(); return std::isfinite(out);
}
bool integer(JsonVariantConst v, int& out) {
  if (!v.is<int>() || v.is<bool>()) return false;
  out = v.as<int>(); return true;
}
bool duration(JsonVariantConst v, uint32_t& out) {
  if (!v.is<uint32_t>() || v.is<bool>()) return false;
  out = v.as<uint32_t>(); return true;
}
bool boolean(JsonVariantConst v, bool& out) {
  if (!v.is<bool>()) return false;
  out = v.as<bool>(); return true;
}
}
bool readMacroSteps(JsonArrayConst in, std::vector<Step>& steps) {
  if (in.isNull() || in.size() > 32) return false;
  for (auto v : in) {
    Step s;
    if (!str(v["type"], s.type, 8)) return false;
    if (s.type == "wait" && !duration(v["ms"], s.ms)) return false;
    if (s.type == "text" && !str(v["text"], s.text, 128)) return false;
    if (s.type == "chord") {
      if (!integer(v["key"], s.key) || !integer(v["modifiers"], s.modifiers) ||
          (!v["globe"].isUnbound() && !boolean(v["globe"], s.globe))) return false;
    }
    if (s.type == "media") {
      if (!integer(v["usage"], s.usage)) return false;
      // Older settings exposed these operations as standalone Consumer keys.
      if (s.usage == kGlobeUsage || s.usage == 0xCF) {
        s.type = "chord"; s.globe = true;
        s.key = s.usage == 0xCF ? kKeyS : 0;
      }
    }
    steps.push_back(std::move(s));
  }
  return true;
}
static bool readMacros(JsonArrayConst in, std::vector<Macro>& macros, size_t limit, bool presets = false) {
  if (in.isNull() || in.size() > limit + presets) return false;
  for (auto value : in) {
    Macro macro;
    if (!str(value["id"], macro.id, 24)) return false;
    if (presets && macro.id == "passcode") continue;
    if (!str(value["name"], macro.name, 96) ||
        !readMacroSteps(value["steps"].as<JsonArrayConst>(), macro.steps)) return false;
    macros.push_back(std::move(macro));
  }
  return true;
}
bool fromJson(JsonVariantConst in, Config& result, std::string& error) {
  Config c;
  auto fail = [&]() { error = "設定JSONの必須項目または型が不正です"; return false; };
  if (!in.is<JsonObjectConst>() || !integer(in["version"], c.version) || !str(in["name"], c.name, 96) ||
      !str(in["ssid"], c.ssid, 32) || !boolean(in["outputEnabled"], c.outputEnabled)) return fail();
  const bool legacy = c.version == 1;
  // Migrate the old preset label while preserving user-defined names.
  if (c.name == "クロスビー / 汎用") c.name = Config{}.name;
  const auto ble = in["ble"].as<JsonVariantConst>();
  if (!ble.isUnbound() && (!ble.is<JsonObjectConst>() || !str(ble["name"], c.ble.name, kMaxBleNameBytes) ||
                           !boolean(ble["enabled"], c.ble.enabled))) return fail();
  auto cs = in["channels"].as<JsonArrayConst>();
  if (cs.size() != kChannels) return fail();
  for (int i = 0; i < kChannels; ++i) {
    auto a = cs[i]; auto& ch = c.channels[i];
    if (!str(a["name"], ch.name, 48) || !str(a["mode"], ch.mode, 8) || !number(a["pullup"], ch.pullup) ||
        !number(a["supplyMv"], ch.supplyMv) || !number(a["idleCenter"], ch.idleCenter) ||
        !number(a["idleTolerance"], ch.idleTolerance) || !number(a["hysteresis"], ch.hysteresis)) return fail();
  }
  if (!in["buttons"].is<JsonArrayConst>() || in["buttons"].size() > kMaxButtons ||
      !readMacros(in["macros"].as<JsonArrayConst>(), c.macros, legacy ? 16 : kMaxMacros)) return fail();
  for (auto a : in["buttons"].as<JsonArrayConst>()) {
    Button b;
    if (!str(a["id"], b.id, 24) || !str(a["name"], b.name, 96) || !integer(a["channel"], b.channel) ||
        !number(a["center"], b.center) || !number(a["tolerance"], b.tolerance) ||
        !str(a["shortAction"], b.shortAction, 32) || !str(a["doubleAction"], b.doubleAction, 32) || !str(a["longAction"], b.longAction, 32)) return fail();
    const auto cycle = a["cycleActions"];
    if (!legacy && !cycle.isUnbound()) {
      if (!cycle.is<JsonArrayConst>() || cycle.size() > kMaxCycleActions) return fail();
      for (const auto value : cycle.as<JsonArrayConst>()) {
        std::string action;
        if (!str(value, action, 32)) return fail();
        b.cycleActions.push_back(std::move(action));
      }
    }
    c.buttons.push_back(std::move(b));
  }
  const auto functions = in["functions"];
  const auto functionLimit = std::size(kFunctionPresets) + (legacy ? std::size(retiredFunctions) : 0);
  if (!functions.isUnbound() && !readMacros(functions.as<JsonArrayConst>(), c.functions, functionLimit, legacy)) return fail();
  auto t = in["timing"];
  if (!duration(t["debounceMs"], c.debounceMs) || !duration(t["longMs"], c.longMs) || !duration(t["doubleMs"], c.doubleMs) ||
      !duration(t["repeatDelayMs"], c.repeatDelayMs) || !duration(t["repeatMs"], c.repeatMs) ||
      !duration(t["wakeDelayMs"], c.wakeDelayMs) || !boolean(t["wakeSpace"], c.wakeSpace)) return fail();
  auto acc = in["acc"];
  if (!boolean(acc["enabled"], c.accEnabled) || !integer(acc["thresholdMv"], c.accThresholdMv) || !duration(acc["debounceMs"], c.accDebounceMs)) return fail();
  const auto power = in["powerActions"];
  const auto powerOff = power["off"];
  if (!power.isUnbound() && (!power.is<JsonObjectConst>() || !str(power["on"], c.powerOnAction, 32) ||
                            (!powerOff.isUnbound() && !str(powerOff, c.powerOffAction, 32)))) return fail();
  const auto buttonOrder = in["buttonOrder"], functionOrder = in["functionOrder"];
  if ((!buttonOrder.isUnbound() && !str(buttonOrder, c.buttonOrder, 1024)) ||
      (!functionOrder.isUnbound() && !str(functionOrder, c.functionOrder, 1024))) return fail();
  if (legacy) {
    migratePresets(c);
    c.version = kVersion;
  }
  addMissingFunctions(c);
  if (powerOff.isUnbound() && c.accEnabled) {
    c.powerOffAction = findMacro(c.macros, "lock") ? "macro:lock" : kPowerLockAction;
  }
  auto msg = validate(c);
  if (!msg.empty()) { error = msg.c_str(); return false; }
  result = std::move(c); return true;
}
bool patchConfig(JsonObjectConst changes, const Config& current, Config& result, std::string& error) {
  if (changes.size() == 0) {
    error = "保存する設定を指定してください";
    return false;
  }
  JsonDocument merged;
  auto settings = merged.to<JsonObject>();
  toJson(current, settings);
  for (JsonPairConst change : changes) {
    const auto key = change.key();
    if (settings[key].isUnbound() || key == "ssid" || key == "version") {
      error = "変更できない設定項目です";
      return false;
    }
    settings[key].set(change.value());
  }
  const auto legacyEnabled = changes["acc"]["enabled"];
  if (changes["powerActions"].isUnbound() && legacyEnabled.is<bool>() && legacyEnabled.as<bool>() != current.accEnabled) {
    settings["powerActions"].as<JsonObject>().remove("off");
  }
  if (merged.overflowed()) {
    error = "設定を展開できません";
    return false;
  }
  return fromJson(merged.as<JsonVariantConst>(), result, error);
}
} // namespace sw
