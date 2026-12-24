// Copy to secrets.h (gitignored), or let `npm run configure` in api/ write it for you.
// Values are copied to flash on boot, so later builds work without this file.
#pragma once

#define WIFI_SSID "your 2.4 GHz network"
#define WIFI_PASSWORD "your password"
#define API_HOST "door-api.neo-sud.workers.dev"
#define DEVICE_SECRET "same value as the Worker's"
#define CMD_HMAC_KEY "same value as the Worker's"
#define BOT_PASSWORD ""  // set after you add one in the SwitchBot app
