# Z2M Devices Monitor — a Gladys Assistant integration

Watches your [Zigbee2MQTT](https://www.zigbee2mqtt.io/) devices and tells you
when one of them **stops giving signs of life**.

Built on the official
[JavaScript integration template](https://github.com/GladysAssistant/integration-template-js)
and the [`@gladysassistant/integration-sdk`](https://github.com/GladysAssistant/integration-sdk-js).

> User documentation: [English](docs/en.md) · [Français](docs/fr.md) · [Deutsch](docs/de.md) ·
> [Español](docs/es.md)
>
> Requires **Gladys ≥ 5.3.0**: the manifest declares a dashboard widget and scene
> blocks (5.1.0), catalog search keywords (5.3.0) and its catalog category,
> `network`, fields older cores reject outright.

## Why

The battery level of a Zigbee device cannot tell you that it died. It is a
coarse, rarely refreshed and often plainly wrong estimate — a CR2032 sensor
commonly reads 100% right up to the day it stops answering — and it says nothing
about the other ways a device dies: unplugged, dropped off the network, route
lost, parent router down.

A Zigbee device that is alive **talks**. So the only reliable fact is _when did I
last hear from this device?_, and the only useful question is _has it been silent
for longer than it should?_

## How it works

The integration subscribes to `<base_topic>/#` on the MQTT broker Zigbee2MQTT
publishes on, reads the device inventory from `<base_topic>/bridge/devices`, and
records when each device last spoke. It publishes nothing to your Zigbee network:
it only listens.

The whole subtlety is deciding what actually counts as a sign of life — see
[`src/messageRouter.js`](src/messageRouter.js):

| Message                                                    | Sign of life?                     |
| ---------------------------------------------------------- | --------------------------------- |
| A report published **by** the device                       | ✅ it just spoke                  |
| The same report **replayed by the broker** (retained flag) | ❌ it may be days old             |
| A report carrying its own `last_seen`                      | ✅ and we know exactly when       |
| A `set` / `get` command sent **to** the device             | ❌ that is us talking             |
| A `device_announce` bridge event                           | ✅ it just (re)joined the network |

The retained case is the one that matters most: on every reconnection a broker
replays the last message of every device. Counting those as fresh would reset the
whole network to "seen just now", including the sensor that died last week — the
exact lie this integration exists to prevent.

## What it publishes to Gladys

One Gladys device per Zigbee device (keyed on the IEEE address, so renaming in
Zigbee2MQTT keeps the history), carrying:

- **Alive** — `input` + `binary`, history kept. The feature to build the alert
  on. (Not `presence-sensor`: up to Gladys 4.85.0 the front draws a
  `presence-sensor` + `binary` feature as an empty tag.)
- **Silence** — how many minutes the device has been quiet, to size the
  thresholds.

The link quality is deliberately left out: Gladys already publishes the LQI of
every device through its own Zigbee2MQTT integration.

Plus one **Zigbee2MQTT monitor** device summarizing the network, with five
features — silent count, silent names (the notification text), alive count,
watched count, and the bridge state. One scene on its `Silent devices > 0`
covers every device, including the ones paired next year.

On top of the devices (Gladys >= 5.1.0):

- a **Zigbee health** dashboard widget — silent/alive/watched counters, the bridge
  state and version, and the silent devices with their silence, working before any device is
  created in Gladys;
- two **scene triggers**, _A Zigbee device went silent_ and _A Zigbee device is
  back_ — one event per device, carrying its name, so the alert scene is one
  trigger and one message;
- two more for Zigbee2MQTT itself, _The Zigbee2MQTT bridge went offline_ and
  _The Zigbee2MQTT bridge is back online_, following `bridge/state`;
- two **scene actions**, _Get the silent Zigbee devices_ and _Check a Zigbee
  device_.

Note that Gladys shows the standard label of a feature's category
(`Text`, `State of input`…) instead of the name given here whenever that feature
is the only one of its type on its device — see
[`front/src/utils/device.js`](https://github.com/GladysAssistant/Gladys/blob/master/front/src/utils/device.js).
The user documentation lists both names side by side.

## Project structure

```
.
├─ index.js                          # SDK bootstrap + wiring (no decision logic)
├─ src/
│  ├─ monitor.js                     # the watchdog: last-seen, thresholds, verdict
│  ├─ messageRouter.js               # what counts as a sign of life
│  ├─ mqttClient.js                  # the broker connection
│  ├─ statePublisher.js              # deduplicated, rate-aware state publishing
│  ├─ singleFlight.js                # one publish pass at a time
│  ├─ lastSeenStore.js               # /data persistence, so a restart forgets nothing
│  ├─ transitions.js                 # alive/silent and bridge flips, the source of the scene triggers
│  ├─ scenes.js                      # scene trigger events + scene action handlers
│  ├─ widget.js                      # the dashboard widget content
│  ├─ actions.js                     # the Configuration screen buttons
│  ├─ connectionStatus.js            # the status shown on the Configuration screen
│  ├─ format.js                      # wording shared by the buttons and the widget
│  ├─ config.js                      # config defaults, normalization, parsing
│  ├─ devices/                       # the Gladys device payloads
│  │  ├─ index.js                    #   registry: discovery list + states
│  │  ├─ zigbeeDevice.js             #   one device per Zigbee device
│  │  └─ monitorSummary.js           #   the network summary device
│  └─ z2m/
│     ├─ topics.js                   # Zigbee2MQTT topic parsing
│     └─ payloads.js                 # Zigbee2MQTT payload parsing
├─ docs/{en,fr,de,es}.md             # user documentation (re-hosted by Gladys)
├─ gladys-assistant-integration.json # manifest (name, config schema, image…)
├─ Dockerfile                        # Node 24 Alpine, read-only rootfs ready
└─ .github/workflows/                # CI, multi-arch build, UI-driven release
```

## Design notes

**Rate limiting.** The host API accepts 300 states per minute per integration,
sized for state _changes_. `Silence` is a gauge that moves on its own every
minute, so [`src/statePublisher.js`](src/statePublisher.js) deduplicates and
throttles it, while `Alive` — the alert — is never held back. A full pass (after
a reconnection) is still capped to 250 states per sliding minute, alerts first,
a 429 is waited out and retried once, and the 30-minute refresh of unchanged
values is jittered per feature. Every publication goes through one single-flight
pass ([`src/singleFlight.js`](src/singleFlight.js)), so the tick, a reconnection
and a button never interleave.

**Persistence.** The last-seen map is written to `/data`, the single writable
volume of the sandbox. Without it, a container restart would hand a device that
died last month a brand new threshold and the alert would never fire. It is
saved every 5 minutes whether Gladys is reachable or not (MQTT keeps recording
through a Gladys outage), and on shutdown.

**Never-seen devices** are measured from the moment the monitor started, so a
fresh install does not declare the whole network dead on its first tick.

**Outages are forgiven, not counted.** After the broker, the bridge or the
container itself was down for longer than a threshold, every mains device would
be declared silent on the first tick and "back" right after. A device that was
alive when the outage began is given one full threshold from the end of the
outage to speak again; one already dead before it stays dead.

**Scene triggers fire on a flip, not on a state.** The last verdict of each device
is persisted next to the last-seen map: a device seen for the first time is a
baseline (installing or upgrading announces nothing), and the verdicts are frozen
while the broker is unreachable or the bridge offline, so a Zigbee2MQTT outage is
not one notification per device — the bridge triggers announce it once. The last
bridge state is persisted the same way.

## Run it locally

```bash
npm install
GLADYS_HOST_API_URL="http://localhost:1443" \
GLADYS_INTEGRATION_TOKEN="<token>" \
GLADYS_INTEGRATION_SELECTOR="z2m-devices-monitor" \
LOG_LEVEL=debug \
npm start
```

The three `GLADYS_*` variables are injected by the Gladys supervisor when the
integration runs inside its sandboxed container. The SDK reads them
automatically.

## Quality checks

The same three gates run on every push and pull request
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)):

```bash
npm run format:check   # Prettier
npm run lint           # ESLint
npm test               # node --test
```

The MQTT layer is tested against a **real broker** (`aedes`, in-process), so the
retained flag — the linchpin of the whole design — is verified rather than
assumed. See [`test/mqttClient.test.js`](test/mqttClient.test.js).

## Validate before publishing

```bash
npx github:GladysAssistant/integration-store .
```

Runs the exact checks the store indexer applies — manifest schema, Docker image
availability, cover image, mandatory documentation — and reports everything at
once.

## Publishing

Push a multi-arch image and bump the version: **Actions → Release → Run
workflow**, pick patch/minor/major. It bumps `package.json` and the manifest,
tags, and builds `ghcr.io/<owner>/<repo>:<version>` for amd64 and arm64. Add the
`gladys-assistant-integration` GitHub topic to the repository and the store
indexer picks it up on its next run.

## License

[Apache-2.0](LICENSE)
