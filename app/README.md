# Stem iOS app + relay

A native SwiftUI iPhone app for the Stem soil sensor, plus the small server ("relay") it needs.
It uses the sensor's HTTPS POST JSON report and its setup hotspot. App 1.2 and relay 1.2 go with **firmware 1.7.0**,
which only makes encrypted, certificate-checked connections.

```
app/
  ios/      Xcode project "Stem" (SwiftUI, iOS 17+, no third-party packages)
  relay/    Python server (FastAPI + SQLite + Apple push), Docker / docker-compose
```

## 1. Why a relay (architecture)

The sensor sleeps ~99.9 % of the time. It wakes every 15 min to measure and only turns Wi-Fi on to
**push** a report (every 2 h, sooner when moisture moves 5 %, when the plant needs water, or when the battery
gets low). Nothing can connect *to* it, so the phone can't poll it. Something always-on must receive the
reports. That is the relay:

```
Stem sensor --HTTPS POST /api/stem (X-Device-Token)--> relay (SQLite) <--HTTPS /api/v1 (app key)-- iPhone app
                                                         |
                                                         +--Apple push--> "Monstera needs water"
```

* The relay stores every reading (the firmware sends all 15-min measurements since the last report in
  `history`, so the app gets a 15-min-resolution graph from 2-hourly reports), de-duplicates resends, and
  sends a push notification when a plant starts needing water, when a battery gets low, and when a sensor
  has been silent for 6.5 h (3 missed reports).
* The app reads the relay, shows the plants, graphs, battery and signal, and does the whole sensor setup.
* Home Assistant users can keep using the MQTT path in parallel; the app doesn't need it.

Alternatives considered: app talks MQTT directly (no history beyond the last value, no notifications when
the app is closed, needs a broker reachable from outside); a hosted cloud backend (best for a product, but
needs an account system and costs money per month). The relay is the self-hosted version of that cloud backend
with the same API, so it can later become the hosted one.

## 2. What the app does

* **Plants**: card per sensor with a moisture ring (tick = "needs water" level), status, battery, last report.
  Plants that need attention come first. Pull to refresh; refreshes when the app opens.
* **Plant detail**: 24 h / 7 d / 30 d moisture chart with the threshold line and detected waterings
  (drop icons), battery chart, signal, firmware, rename, remove.
* **Add sensor** (guided, ~2 min): plug in USB-C -> type plant name + type (succulent 12 %, most plants
  30 %, fern 40 %) and the setup password from the label -> the app gets a device token from the relay, joins
  the sensor's `Stem-XXXXXX` WPA2 hotspot itself, writes server URL + token + threshold into the sensor,
  resets its automatic calibration for the new pot, lets you pick your home Wi-Fi from the sensor's own scan,
  then waits until the first report arrives at the relay. "Sensor is already on my Wi-Fi" skips the Wi-Fi
  step (use it to change settings; it keeps what the sensor learned).
* **No calibration step** (firmware 1.6.0+): the sensor calibrates itself from the first watering (firmware README
  section 3). Until then the plant page says "Calibrating itself, water the plant once" and the card says
  "Calibrating". Older firmware shows "Not calibrated".
* **Debug screen** (Settings > Developer Mode, on by default while prototyping): per plant, raw detector mV with
  the dry/wet points in use, calibration state, every field of the last report exactly as sent, a log of the last
  100 reports, copy as JSON and export as CSV.
* **Light and dark mode**, Dynamic Type, locale-aware percentages, haptic on success.
* **Notifications**: needs water, battery low, offline. Tapping one opens that plant.
* **Demo mode**: three fake plants (one still calibrating), so the app can be tried (and reviewed by Apple) without hardware.
* **Pairing**: the relay prints a QR code at start-up; scan it with the iPhone camera and the app connects.
  Or type the server address and app key.

## 3. Run the relay

Pick one:

* **Small VPS with a domain (recommended, works away from home)**: copy `relay/` to the server,
  `cp .env.example .env`, fill in your domain, `docker compose up -d`. Caddy gets an HTTPS certificate
  automatically. Any €4-5/month VPS is plenty (Hetzner, DigitalOcean, ...).
* **At home (Raspberry Pi / NAS / always-on PC), no domain needed**: in `relay/`, `pip install -r requirements.txt`, then
  `STEM_PUBLIC_URL=https://<pi-ip>:8443 python stem_relay.py`. The relay makes its own certificate for that address.
  Pair the app by scanning the QR code (it carries the certificate's fingerprint); the app gives the certificate to each
  sensor during setup. Give the Pi a fixed IP address in your router: a new address needs a new certificate, and then
  the app and every sensor have to be set up again. From outside your home use a VPN such as Tailscale. Push
  notifications still arrive anywhere (Apple delivers them).
  Docker: `docker build -t stem-relay . && docker run -d -p 8443:8443 -v $PWD/data:/data -e STEM_PUBLIC_URL=https://<pi-ip>:8443 stem-relay python stem_relay.py`.

**Encrypted connections only.** The sensor (firmware 1.7.0+) and the app refuse `http://`, and nothing can switch the
certificate check off. A server needs either
* a certificate from a public authority on a real domain name. Caddy's automatic certificates work: Let's Encrypt chains
  to ISRG Root X1/X2 and its fallback ZeroSSL to USERTrust/Sectigo, all in the sensor's list. Or
* its own certificate that the sensor was given during setup (the home option above, the *Own server certificate* field
  in the setup page, or `set url_cert` on the USB console).

The name or IP address in the URL must be in the certificate. The sensor has no clock, so it doesn't check expiry dates.

**Firmware updates.** Put the two files made by the firmware's `tools/sign_firmware.py sign` in `data/firmware/`. Every
sensor with an older version gets the update offered in the reply to its next report, checks the signature, installs it
(on USB power, or with the battery above 3.7 V) and goes back to the old version if the new one can't deliver a report.
The app's Debug screen shows the result in the field `update`. The relay can't make a sensor install anything that isn't
signed with your key.

On start it logs the pairing link + QR code (`docker compose logs relay`). The app key is saved in
`data/app_key`. Tests: `pip install pytest && python -m pytest relay/tests` (12 tests, including the exact payload
from the firmware README).

Sensors set up over USB instead of the app: set `STEM_SHARED_TOKEN` and use `set url https://<domain>/api/stem`
and `set token <that token>` in the sensor console.

## 4. Build the app

Needs a Mac with **Xcode 16 or newer** and an iPhone on iOS 17+.

1. Open `ios/Stem.xcodeproj`. Target Stem > Signing & Capabilities: choose your Team. Change the bundle id
   (`nl.hardwire.stem`) if it's taken.
2. The project already has the two capabilities it needs: **Hotspot Configuration** (to join the sensor's setup
   Wi-Fi) and **Push Notifications**. Both need a **paid Apple Developer account** (€99/year); with a free
   account, remove both entitlements from `Config/Stem.entitlements`: the app then works except that
   the setup flow can't join the hotspot by itself (join `Stem-XXXXXX` in iOS Settings first, then use the
   setup flow) and there are no notifications.
3. Run on the iPhone (the hotspot join does not work in the Simulator; demo mode does).
4. Push notifications: in developer.apple.com > Keys create an APNs key, put the `.p8` file in `relay/apns/`,
   fill `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC` (= bundle id) in `.env`. Debug builds from Xcode register as
   sandbox tokens automatically; TestFlight / App Store builds as production.

If the project file gives trouble on an older Xcode: `brew install xcodegen && cd ios && xcodegen` regenerates
it from `project.yml`.

## 5. Assumptions

* The phone never talks to a sleeping sensor; everything goes through the relay. Readings are therefore up to 2 h old
  (sooner when something changes). Plugging in USB-C forces a report.
* Automatic calibration starts from estimated factory values (dry mix 1500 mV, soaked mix 1000 mV, air above 1750 mV,
  watering = a 150 mV drop). These come from the design estimates, not from measurements: confirm them on the first
  prototype with the Debug screen (raw mV in dry mix, soaked mix and air) and adjust firmware config.h.
* Settings (thresholds, intervals, calibration) can only be changed through the setup portal (USB-C plugged in),
  because the sensor ignores the server's reply. The app's setup flow does this; remote changes would need a firmware
  change (e.g. the relay answering with new settings), which was out of scope.
* One household per relay, protected by one app key. Several phones can pair with the same key; all get notifications.
* The setup-portal automation uses the same web pages as a browser (WiFiManager 2.0.17 routes `/param`,
  `/paramsave`, `/wifi`, `/wifisave`, `/exit` and Stem's `/cal`). If WiFiManager is upgraded, re-run
  `ios/Tests/ParserCheck`.
* Firmware 1.7.0+ only connects over TLS and checks the certificate (section 3). The per-sensor token still
  authenticates the sensor, and the relay binds each token to the first sensor that uses it.
* The app talks to the sensor's setup page over plain HTTP inside the sensor's own WPA2-encrypted hotspot, which has a
  random password per sensor. HTTPS there would only add a certificate warning in browsers.
* Matter / HomeKit is not part of this app (discussed separately).

## 6. What was tested, and what not

* Relay: 12 automated tests pass (ingest with the firmware's exact payload and headers, token binding, history
  de-duplication, needs-water re-alert after watering, low battery, offline detection, app API auth). Started with
  uvicorn and answered requests.
* App logic (models, relay client, portal HTML parsing against WiFiManager 2.0.17's real templates and the Stem
  `/cal` page, pairing links, demo data) compiles with Swift 6.0 and all checks in `ios/Tests/ParserCheck` pass.
* 1.2 (certificate pinning for a home relay, `PinnedSession.swift`): the fingerprint check itself needs iOS and has
  **not been compiled in Xcode or tried on a phone yet**. The rest of the changed logic passes the checks on Linux.
* App 1.1 compiled in Xcode 27.3 and ran in the iPhone 17 Simulator with demo data (22 Dec). Not yet run on a real
  iPhone or against real sensor hardware (none built yet).

Recording: `ios/scripts/record-tour.sh out.mp4 [light|dark]` builds the app, records a ~1 min automatic tour in
the iPhone Simulator (launch argument `-StemDemo YES -StemScreen tour`) and saves stills of each screen.

## 7. Next steps (not done)

Home Screen widget (moisture of all plants), watering log / "I watered" button, per-plant photo, hosted relay
for other households (accounts + sign in with Apple), App Store listing.
