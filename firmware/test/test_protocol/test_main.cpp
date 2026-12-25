#include <unity.h>

#include "../../include/protocol.h"

using namespace protocol;

static const std::string KEY = "test-key";
static const std::string ID = "11111111-2222-4333-8444-555555555555";
static const int64_t EXP = 1800000000;
static const char* MAC = "6cae0492f48cd7b61f9bd08f67e9161c1c974dd20b5a9dbbb7ef5e52fc0f5a27";

void setUp() {}
void tearDown() {}

static void expectVerdict(Verdict want, Verdict got) { TEST_ASSERT_EQUAL((int)want, (int)got); }

void shared_signature_vector() {
  TEST_ASSERT_EQUAL_STRING(MAC, hmacHex(KEY, "open|" + ID + "|" + std::to_string(EXP)).c_str());
}

void bot_password_vector() {
  const uint8_t locked[] = {0x57, 0x11, 0xb8, 0x59, 0x37, 0x46, 0x00};
  auto cmd = pressCommand("A1b2");
  TEST_ASSERT_EQUAL(7, cmd.size());
  TEST_ASSERT_EQUAL_HEX8_ARRAY(locked, cmd.data(), 7);
  const uint8_t open[] = {0x57, 0x01, 0x00};
  TEST_ASSERT_EQUAL(3, pressCommand("").size());
  TEST_ASSERT_EQUAL_HEX8_ARRAY(open, pressCommand("").data(), 3);
}

void accepts_once_then_rejects_replay() {
  CommandGate g;
  expectVerdict(Verdict::Accept, g.check(KEY, ID, EXP, MAC, EXP - 5));
  expectVerdict(Verdict::Replayed, g.check(KEY, ID, EXP, MAC, EXP - 4));
}

void rejects_bad_commands() {
  CommandGate g;
  std::string bad = MAC;
  bad[63] = '0';
  expectVerdict(Verdict::BadMac, g.check(KEY, ID, EXP, bad, EXP - 5));
  expectVerdict(Verdict::BadMac, g.check(KEY, ID, EXP, "", EXP - 5));
  expectVerdict(Verdict::BadMac, g.check(KEY, ID, EXP + 1, MAC, EXP - 5));
  expectVerdict(Verdict::BadMac, g.check("other", ID, EXP, MAC, EXP - 5));
  expectVerdict(Verdict::BadMac, g.check("", ID, EXP, hmacHex("", "open|" + ID + "|1800000000"), EXP - 5));
  expectVerdict(Verdict::Expired, g.check(KEY, ID, EXP, MAC, EXP + 1));
  expectVerdict(Verdict::ClockNotSet, g.check(KEY, ID, EXP, MAC, 12));
  // None of those used up the ID.
  expectVerdict(Verdict::Accept, g.check(KEY, ID, EXP, MAC, EXP));
}

void remembers_32_ids() {
  CommandGate g;
  auto run = [&](int i) {
    std::string id = "id-" + std::to_string(i);
    return g.check(KEY, id, EXP, hmacHex(KEY, "open|" + id + "|" + std::to_string(EXP)), EXP - 1);
  };
  for (int i = 0; i < 32; i++) expectVerdict(Verdict::Accept, run(i));
  for (int i = 0; i < 32; i++) expectVerdict(Verdict::Replayed, run(i));
}

void control_commands_have_their_own_signature() {
  CommandGate g;
  const std::string body = "{\"c\":\"wifi\",\"ssid\":\"Home\",\"password\":\"p\xc3\xa4ssword\"}";
  const char* mac = "3b69772ce494623bd9e9b871b1a07fe1720fd9c7a2d333d59dd5365434ebe3ec";
  expectVerdict(Verdict::BadMac, g.checkControl(KEY, ID, EXP, body, MAC, EXP - 5));  // an "open" signature
  expectVerdict(Verdict::BadMac, g.check(KEY, ID, EXP, mac, EXP - 5));                // and the reverse
  expectVerdict(Verdict::BadMac, g.checkControl(KEY, ID, EXP, body + " ", mac, EXP - 5));
  expectVerdict(Verdict::Expired, g.checkControl(KEY, ID, EXP, body, mac, EXP + 1));
  expectVerdict(Verdict::Accept, g.checkControl(KEY, ID, EXP, body, mac, EXP - 5));
  expectVerdict(Verdict::Replayed, g.checkControl(KEY, ID, EXP, body, mac, EXP - 5));
}

void wifi_change_rolls_back() {
  using Step = WifiTrial::Step;
  const uint32_t t0 = 0xFFFFFF00;  // millis() is about to wrap around
  const uint32_t end = t0 + WifiTrial::LIMIT;
  WifiTrial t;
  auto expect = [&](Step want, uint32_t now, bool joined, bool server) {
    TEST_ASSERT_EQUAL((int)want, (int)t.step(now, joined, server));
  };
  t.begin(t0, false);
  expect(Step::Wait, t0 + 1000, false, false);
  expect(Step::Wait, t0 + 5000, true, false);
  expect(Step::Keep, t0 + 8000, true, true);
  TEST_ASSERT_FALSE(t.active());
  t.begin(t0, false);  // joined, but no internet behind it
  expect(Step::Wait, end - 1, true, false);
  expect(Step::Revert, end, true, false);
  t.begin(t0, true);  // the same is fine over USB
  expect(Step::Keep, end, true, false);
  t.begin(t0, true);  // wrong password
  expect(Step::Revert, end, false, false);
}

void wifi_limits() {
  TEST_ASSERT_TRUE(validWifi("Home", "12345678"));
  TEST_ASSERT_TRUE(validWifi("Cafe", ""));
  TEST_ASSERT_FALSE(validWifi("", "12345678"));
  TEST_ASSERT_FALSE(validWifi("Home", "1234567"));
  TEST_ASSERT_FALSE(validWifi("Home", std::string(64, 'x')));
  TEST_ASSERT_FALSE(validWifi(std::string(33, 'x'), ""));
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(shared_signature_vector);
  RUN_TEST(bot_password_vector);
  RUN_TEST(accepts_once_then_rejects_replay);
  RUN_TEST(rejects_bad_commands);
  RUN_TEST(remembers_32_ids);
  RUN_TEST(control_commands_have_their_own_signature);
  RUN_TEST(wifi_change_rolls_back);
  RUN_TEST(wifi_limits);
  return UNITY_END();
}
