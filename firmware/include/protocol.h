// The parts of the door protocol with no hardware in them, so they can be tested on a computer.
#pragma once

#include <mbedtls/md.h>
#include <stdint.h>
#include <string.h>

#include <string>
#include <vector>

namespace protocol {

// Lowercase hex HMAC-SHA256. The key is the string's raw bytes, not hex-decoded.
inline std::string hmacHex(const std::string& key, const std::string& msg) {
  unsigned char out[32];
  mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256),
                  (const unsigned char*)key.data(), key.size(),
                  (const unsigned char*)msg.data(), msg.size(), out);
  static const char digits[] = "0123456789abcdef";
  std::string hex;
  for (unsigned char b : out) {
    hex += digits[b >> 4];
    hex += digits[b & 15];
  }
  return hex;
}

// Takes the same time wherever the first difference is.
inline bool sameSecret(const std::string& a, const std::string& b) {
  if (a.size() != b.size()) return false;
  unsigned char diff = 0;
  for (size_t i = 0; i < a.size(); i++) diff |= (unsigned char)(a[i] ^ b[i]);
  return diff == 0;
}

inline uint32_t crc32(const std::string& s) {
  uint32_t crc = 0xFFFFFFFF;
  for (unsigned char c : s) {
    crc ^= c;
    for (int i = 0; i < 8; i++) crc = (crc >> 1) ^ (0xEDB88320 & (0u - (crc & 1)));
  }
  return ~crc;
}

// "Push and pull back", with the Bot's password if it has one.
inline std::vector<uint8_t> pressCommand(const std::string& password) {
  if (password.empty()) return {0x57, 0x01, 0x00};
  uint32_t c = crc32(password);
  return {0x57, 0x11, (uint8_t)(c >> 24), (uint8_t)(c >> 16), (uint8_t)(c >> 8), (uint8_t)c, 0x00};
}

enum class Verdict { Accept, BadMac, ClockNotSet, Expired, Replayed };

// Decides whether a signed command may run. Remembers the last 32 accepted IDs.
class CommandGate {
 public:
  // Opens the door.
  Verdict check(const std::string& key, const std::string& id, int64_t exp, const std::string& mac, int64_t now) {
    return verify(key, "open|" + id + "|" + std::to_string(exp), id, exp, mac, now);
  }

  // Changes a setting. The signature covers the exact text of `body`.
  Verdict checkControl(const std::string& key, const std::string& id, int64_t exp, const std::string& body,
                       const std::string& mac, int64_t now) {
    return verify(key, "cmd|" + id + "|" + std::to_string(exp) + "|" + body, id, exp, mac, now);
  }

  // The ESP32 clock starts at 1970 and jumps to the real time after the first SNTP reply.
  static bool clockIsSet(int64_t now) { return now > 1750000000; }

 private:
  Verdict verify(const std::string& key, const std::string& signedText, const std::string& id, int64_t exp,
                 const std::string& mac, int64_t now) {
    // An empty key would accept commands anyone could sign.
    if (key.empty() || id.empty() || id.size() > 36) return Verdict::BadMac;
    if (!sameSecret(hmacHex(key, signedText), mac)) return Verdict::BadMac;
    if (!clockIsSet(now)) return Verdict::ClockNotSet;
    if (now > exp) return Verdict::Expired;
    for (const auto& s : seen_) if (s == id) return Verdict::Replayed;
    seen_[next_] = id;
    next_ = (next_ + 1) % 32;
    return Verdict::Accept;
  }

  std::string seen_[32];
  int next_ = 0;
};

// Can this network be joined? Empty password = open network.
inline bool validWifi(const std::string& ssid, const std::string& password) {
  return !ssid.empty() && ssid.size() <= 32 && (password.empty() || (password.size() >= 8 && password.size() <= 63));
}

// Decides when a new Wi-Fi network has proved itself. Until it has, the old one stays saved,
// so a typo or a power cut can't strand the device.
class WifiTrial {
 public:
  enum class Step { Wait, Keep, Revert };
  static constexpr uint32_t LIMIT = 45000;

  // `overUsb`: whoever asked is next to the device with a cable, so joining is enough. Over the
  // internet, the network must also reach the server, or nobody could undo it from afar.
  void begin(uint32_t now, bool overUsb) { active_ = true; start_ = now; overUsb_ = overUsb; }
  bool active() const { return active_; }

  Step step(uint32_t now, bool joined, bool serverUp) {
    if (!active_) return Step::Wait;
    if (joined && serverUp) return finish(Step::Keep);
    if (now - start_ < LIMIT) return Step::Wait;
    return finish(joined && overUsb_ ? Step::Keep : Step::Revert);
  }

 private:
  Step finish(Step s) { active_ = false; return s; }
  bool active_ = false, overUsb_ = false;
  uint32_t start_ = 0;
};

}  // namespace protocol
