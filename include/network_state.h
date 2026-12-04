#pragma once
#include <cstdint>

namespace sw {
enum class NetworkPhase { Disabled, Settling, Connecting, Connected };
enum class NetworkAction { None, Begin, Disconnect };

// One owner for retries. Let an association/DHCP attempt finish before starting
// another one, and allow the asynchronous disconnect to settle first.
class NetworkSchedule {
  NetworkPhase phase_ = NetworkPhase::Disabled;
  uint32_t phaseAt_ = 0;
  uint32_t waitMs_ = 300;
  unsigned count_ = 0, candidate_ = 0, failures_ = 0;
 public:
  NetworkPhase phase() const { return phase_; }
  unsigned candidate() const { return candidate_; }
  void configure(uint32_t now, unsigned count) {
    count_ = count;
    candidate_ = failures_ = 0;
    waitMs_ = 300;
    phase_ = count ? NetworkPhase::Settling : NetworkPhase::Disabled;
    phaseAt_ = now;
  }
  NetworkAction update(uint32_t now, bool hasIp, bool failed = false) {
    if (phase_ == NetworkPhase::Disabled) return NetworkAction::None;
    if (phase_ == NetworkPhase::Settling) {
      if (uint32_t(now - phaseAt_) < waitMs_) return NetworkAction::None;
      phase_ = NetworkPhase::Connecting; phaseAt_ = now; return NetworkAction::Begin;
    }
    if (hasIp) {
      failures_ = 0;
      phase_ = NetworkPhase::Connected;
      return NetworkAction::None;
    }
    waitMs_ = 300;
    if (phase_ == NetworkPhase::Connecting) {
      if (!failed && uint32_t(now - phaseAt_) < 30000) return NetworkAction::None;
      candidate_ = (candidate_ + 1) % count_;
      if (++failures_ == count_) {
        failures_ = 0;
        waitMs_ = 5000;
      }
    }
    phase_ = NetworkPhase::Settling;
    phaseAt_ = now;
    return NetworkAction::Disconnect;
  }
};
}
