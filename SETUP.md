# Door setup

These steps need your hands, your Wi-Fi or your Cloudflare login. Do them in order, on the
computer you'll plug the Atom Lite into. You need Node 22+, Python 3 and a USB-C **data** cable.

## 1. Get the code

```bash
git clone https://github.com/aneokin12/aneokin12.github.io.git door && cd door
```

```bash
git checkout claude/compassionate-heisenberg-06jp06
```

```bash
python3 -m pip install --user platformio
```

If `pio` isn't found afterwards, use `python3 -m platformio` in its place.

## 2. Find the SwitchBot and press it

This needs no Wi-Fi or Cloudflare. In the SwitchBot app, set the Bot to **Press mode**, then close
the app, because the Bot only talks to one device at a time. Plug in the Atom.

```bash
cd firmware && pio run -t upload && pio device monitor
```

In the monitor, type:

1. `scan`. Your Bot is the line ending in `<- Bot`. If there are several, it's the one with the RSSI closest to 0.
2. `mac aa:bb:cc:dd:ee:ff`, using its address.
3. `press`. The arm should move and the light should flash green.

Put the Atom where it will live and press its top button 20 times. If any press fails, move it
closer before going on. Leave the monitor with Ctrl+C.

| Light | Meaning |
|---|---|
| Amber | No Bot saved yet |
| Dim blue | Bot saved, not connected to the server |
| Dim green | Ready |
| Bright blue | Talking to the Bot |
| Bright green / red | Pressed / failed |

## 3. Create the Turnstile widget

In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/turnstile), add a widget with
hostname `aneokin12.github.io` and mode **Managed**. Keep the page open for its two keys.

## 4. Deploy the backend

```bash
cd ../api && npm ci && npx wrangler login
```

```bash
npm run configure
```

It asks for the Turnstile keys and your Wi-Fi, generates the other secrets, deploys the Worker, and
writes the Atom's settings. **Save the owner link it prints** for step 7, and don't share it.

## 5. Put the Atom online

```bash
cd ../firmware && pio run -t upload && pio device monitor
```

Wait for `Connected to the server` and a dim green light. Then type `tlstest`. It must say `PASS`,
which proves the Atom refuses a fake server. Unplug the Atom and plug it back in, and restart your
router once, to see it reconnect by itself.

## 6. Publish the page

```bash
cd .. && git add 154jasper && git commit -m "Set the live API and Turnstile key" && git push
```

Merge the branch into `main`. In the repo's **Settings > Pages**, check that **Custom domain** is empty:
passkeys only work at `aneokin12.github.io`. The page appears at <https://aneokin12.github.io/154jasper/>
within a few minutes.

## 7. Become the owner

Open the owner link on your phone and set up Face ID. Then try **Unlock with Face ID**, make a guest
pass, and use it from another phone. Invite roommates from the bottom of the guest passes screen.

For one-tap access, open the page in Safari and choose **Share > Add to Home Screen** (Chrome: **menu > Add to Home screen**).
It opens straight to the Face ID screen.

## 8. Set a Bot password

In the SwitchBot app, set a password on the Bot. Put the same one in `BOT_PASSWORD` in
`firmware/include/secrets.h`, then flash again. Without it, anyone within Bluetooth range can press the Bot.

## Later

- **Lost every passkey:** run `npm run configure -- setup-link` in `api/` for a new owner link.
- **New Wi-Fi:** edit `firmware/include/secrets.h` and flash again.
- **Something's wrong:** type `status` in the monitor, or run `npx wrangler tail` in `api/`.

## Working on it locally

Run each in its own terminal, inside `api/`, then open <http://localhost:8000/154jasper/>.
The local owner link ends in `#setup=local-setup-token-0123456789abcdef`.

```bash
cp .dev.vars.example .dev.vars && npm run dev
```

```bash
npm run web
```

```bash
npm run device -- ok
```

`fail` and `silent` instead of `ok` simulate a broken or unresponsive Bot. Tests: `npm test` and
`npm run typecheck` in `api/`, `pio test -e native` in `firmware/` (needs mbedtls 2.x headers).
