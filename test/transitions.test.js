import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.js';
import { DevicesMonitor } from '../src/monitor.js';
import { AliveTransitions, BridgeTransitions } from '../src/transitions.js';
import { parseBridgeDevices } from '../src/z2m/payloads.js';
import {
  BRIDGE_DEVICES_PAYLOAD,
  MOTION_IEEE,
  PLUG_IEEE,
  createClock,
} from './helpers/z2mFixtures.js';

/**
 * A monitor fed with the fixture network, both devices just heard from.
 * @param {Record<string, unknown>} [overrides] - Configuration overrides.
 * @returns {{monitor: DevicesMonitor, clock: object}} The monitor and its clock.
 */
function createMonitor(overrides = {}) {
  const clock = createClock();
  const monitor = new DevicesMonitor({ config: normalizeConfig(overrides), now: clock.now });
  monitor.setZ2mDevices(parseBridgeDevices(BRIDGE_DEVICES_PAYLOAD));
  monitor.setBridgeOnline(true);
  monitor.recordActivity('kitchen/motion');
  monitor.recordActivity('office plug');
  return { monitor, clock };
}

/**
 * Summarize flips as "type:name" strings, for readable assertions.
 * @param {Array<{type: string, device: object}>} flips - Result of `diff`.
 * @returns {string[]} One string per flip.
 */
function describe(flips) {
  return flips.map(({ type, device }) => `${type}:${device.friendlyName}`);
}

// Installing the integration, or upgrading to the first version carrying the
// triggers, must not announce every device already known to be dead.
test('the first evaluation is a baseline, never a flip', () => {
  const { monitor, clock } = createMonitor();
  clock.advanceMinutes(121);
  const transitions = new AliveTransitions();
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);
  assert.deepEqual(transitions.serialize(), { [MOTION_IEEE]: true, [PLUG_IEEE]: false });
});

test('a device crossing its threshold fires once, then once again when it speaks', () => {
  const { monitor, clock } = createMonitor();
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());

  clock.advanceMinutes(121);
  assert.deepEqual(describe(transitions.diff(monitor.snapshot())), ['silent:office plug']);
  // Still silent on the next tick: that is not news.
  clock.advanceMinutes(1);
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);

  monitor.recordActivity('office plug');
  assert.deepEqual(describe(transitions.diff(monitor.snapshot())), ['back:office plug']);
});

// The whole point over the summary counter: a second death while the first is
// still unresolved gets its own event.
test('each device fires on its own, even while another one is already silent', () => {
  const { monitor, clock } = createMonitor();
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());
  clock.advanceMinutes(121);
  transitions.diff(monitor.snapshot());
  clock.advanceMinutes(1440);
  assert.deepEqual(describe(transitions.diff(monitor.snapshot())), ['silent:kitchen/motion']);
});

// Otherwise a device dead last week is "newly silent" on every container
// update — and one that died while the container was down is never announced.
test('restored verdicts carry the flips across a restart', () => {
  const { monitor, clock } = createMonitor();
  const before = new AliveTransitions();
  before.diff(monitor.snapshot());
  const saved = before.serialize();

  clock.advanceMinutes(121);
  const after = new AliveTransitions();
  after.restore(saved);
  assert.deepEqual(describe(after.diff(monitor.snapshot())), ['silent:office plug']);

  const again = new AliveTransitions();
  again.restore(after.serialize());
  assert.deepEqual(again.diff(monitor.snapshot()), [], 'already announced before the restart');
});

test('a corrupted verdict file is ignored entry by entry', () => {
  const transitions = new AliveTransitions();
  transitions.restore({ [PLUG_IEEE]: 'yes', [MOTION_IEEE]: false });
  transitions.restore(null);
  assert.deepEqual(transitions.serialize(), { [MOTION_IEEE]: false });
});

// Broker down or Zigbee2MQTT stopped: every device goes quiet together, and one
// event per device would be a notification storm about a single failure.
test('nothing fires while the network cannot be heard, and the verdicts wait', () => {
  const { monitor, clock } = createMonitor();
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());

  clock.advanceMinutes(121);
  assert.deepEqual(transitions.diff(monitor.snapshot(), { listening: false }), []);
  monitor.setBridgeOnline(false);
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);

  // Back up: the plug is still dead, and that is now worth saying.
  monitor.setBridgeOnline(true);
  assert.deepEqual(describe(transitions.diff(monitor.snapshot())), ['silent:office plug']);
});

test('an outage that ends before anything is announced leaves nothing to say', () => {
  const { monitor, clock } = createMonitor();
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());
  monitor.setBridgeOnline(false);
  clock.advanceMinutes(121);
  transitions.diff(monitor.snapshot());
  monitor.setBridgeOnline(true);
  monitor.recordActivity('office plug');
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);
});

// The false alert pair this used to produce: after an outage longer than the
// threshold, every mains device "went silent" on the first tick, then "came
// back" with its next report.
test('an outage longer than the threshold announces nothing on reconnection', () => {
  const { monitor, clock } = createMonitor();
  monitor.setListening(true);
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());

  monitor.setListening(false);
  clock.advanceMinutes(300);
  assert.deepEqual(transitions.diff(monitor.snapshot(), { listening: false }), []);
  monitor.setListening(true);
  assert.deepEqual(transitions.diff(monitor.snapshot()), [], 'no silent on the first tick');

  clock.advanceMinutes(2);
  monitor.recordActivity('office plug');
  assert.deepEqual(transitions.diff(monitor.snapshot()), [], 'and therefore no back either');
});

test('a device that really died during the outage is announced once its grace is over', () => {
  const { monitor, clock } = createMonitor();
  monitor.setListening(true);
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());

  monitor.setListening(false);
  clock.advanceMinutes(300);
  monitor.setListening(true);
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);
  clock.advanceMinutes(121);
  assert.deepEqual(describe(transitions.diff(monitor.snapshot())), ['silent:office plug']);
});

// Right after a restart the inventory has not arrived yet: an empty snapshot
// must not wipe the verdicts restored from disk.
test('the verdicts survive until the inventory arrives', () => {
  const clock = createClock();
  const monitor = new DevicesMonitor({ config: normalizeConfig(), now: clock.now });
  const transitions = new AliveTransitions();
  transitions.restore({ [PLUG_IEEE]: true });
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);
  assert.deepEqual(transitions.serialize(), { [PLUG_IEEE]: true });
});

test('an excluded device leaves the tracking, and comes back as a baseline', () => {
  const { monitor, clock } = createMonitor();
  const transitions = new AliveTransitions();
  transitions.diff(monitor.snapshot());

  monitor.setConfig(normalizeConfig({ ignored_devices: 'office plug' }));
  transitions.diff(monitor.snapshot());
  assert.deepEqual(Object.keys(transitions.serialize()), [MOTION_IEEE]);

  clock.advanceMinutes(121);
  monitor.setConfig(normalizeConfig());
  assert.deepEqual(transitions.diff(monitor.snapshot()), []);
});

/**
 * A snapshot carrying only a bridge state, which is all `BridgeTransitions` reads.
 * @param {boolean|null} bridgeOnline - Bridge state.
 * @returns {{summary: {bridgeOnline: boolean|null}}} A minimal snapshot.
 */
function bridgeSnapshot(bridgeOnline) {
  return { summary: { bridgeOnline } };
}

// Installing the integration while Zigbee2MQTT is down must not announce it.
test('the first bridge state heard is a baseline, never a flip', () => {
  const bridge = new BridgeTransitions();
  assert.equal(bridge.diff(bridgeSnapshot(null)), null);
  assert.equal(bridge.diff(bridgeSnapshot(false)), null);
  assert.equal(bridge.serialize(), false);
});

test('the bridge fires once when it goes offline, and once when it is back', () => {
  const bridge = new BridgeTransitions();
  bridge.diff(bridgeSnapshot(true));
  assert.equal(bridge.diff(bridgeSnapshot(false)), 'offline');
  assert.equal(bridge.diff(bridgeSnapshot(false)), null, 'still offline is not news');
  assert.equal(bridge.diff(bridgeSnapshot(true)), 'online');
  assert.equal(bridge.diff(bridgeSnapshot(true)), null);
});

// After a restart the monitor knows nothing until the broker replays the
// retained `bridge/state`: that wait must not erase the saved state.
test('the saved bridge state carries the flip across a restart', () => {
  const bridge = new BridgeTransitions();
  bridge.restore(true);
  assert.equal(bridge.diff(bridgeSnapshot(null)), null);
  assert.equal(bridge.serialize(), true);
  // Zigbee2MQTT went down while the container was stopped.
  assert.equal(bridge.diff(bridgeSnapshot(false)), 'offline');

  const again = new BridgeTransitions();
  again.restore(bridge.serialize());
  assert.equal(again.diff(bridgeSnapshot(false)), null, 'already announced before the restart');
});

test('a corrupted bridge state is ignored', () => {
  const bridge = new BridgeTransitions();
  bridge.restore('online');
  bridge.restore(undefined);
  assert.equal(bridge.serialize(), null);
});

// The snapshot the monitor really builds carries the state the router fed it.
test('the bridge transitions read the monitor snapshot as it is', () => {
  const { monitor } = createMonitor();
  const bridge = new BridgeTransitions();
  bridge.diff(monitor.snapshot());
  monitor.setBridgeOnline(false);
  assert.equal(bridge.diff(monitor.snapshot()), 'offline');
});

// Another broker or base topic is another bridge: its first state is a baseline.
test('after a switch to another bridge, its first state is not a flip', () => {
  const { monitor } = createMonitor();
  const bridge = new BridgeTransitions();
  monitor.setBridgeOnline(false);
  bridge.diff(monitor.snapshot());

  monitor.forgetBridge();
  bridge.reset();
  assert.equal(bridge.diff(monitor.snapshot()), null, 'not heard yet');
  assert.equal(bridge.serialize(), null);
  monitor.setBridgeOnline(true);
  assert.equal(bridge.diff(monitor.snapshot()), null, 'the new bridge being online is no news');
  monitor.setBridgeOnline(false);
  assert.equal(bridge.diff(monitor.snapshot()), 'offline');
});

// The old bridge being offline must not keep the monitor deaf to the new one.
test('forgetBridge clears the bridge state and version, and lifts the deafness', () => {
  const { monitor } = createMonitor();
  monitor.setBridgeVersion('2.7.1');
  monitor.setBridgeOnline(false);
  monitor.setListening(true);
  assert.equal(monitor.hearing, false);

  monitor.forgetBridge();
  const { summary } = monitor.snapshot();
  assert.equal(summary.bridgeOnline, null);
  assert.equal(summary.bridgeVersion, null);
  assert.equal(monitor.hearing, true);
});

// A Zigbee2MQTT restart (an update) is offline for a few seconds: no
// notification at all, neither `offline` nor `online`.
test('a bridge back within the delay announces nothing', () => {
  const { monitor, clock } = createMonitor();
  const bridge = new BridgeTransitions();
  const delayMs = 60_000;
  const diff = () => bridge.diff(monitor.snapshot(), { now: clock.now(), delayMs });
  diff();

  monitor.setBridgeOnline(false);
  assert.equal(diff(), null, 'maybe only a restart');
  clock.advanceMinutes(0.5);
  assert.equal(diff(), null);
  monitor.setBridgeOnline(true);
  assert.equal(diff(), null, 'back in time: nothing happened');
  assert.equal(bridge.serialize(), true);
});

test('a bridge offline past the delay is announced, then its return', () => {
  const { monitor, clock } = createMonitor();
  const bridge = new BridgeTransitions();
  const delayMs = 60_000;
  const diff = () => bridge.diff(monitor.snapshot(), { now: clock.now(), delayMs });
  diff();

  monitor.setBridgeOnline(false);
  clock.advanceMinutes(0.5);
  assert.equal(diff(), null);
  // Repeated `offline` messages do not restart the clock.
  monitor.setBridgeOnline(false);
  clock.advanceMinutes(0.5);
  assert.equal(diff(), 'offline');
  assert.equal(diff(), null, 'announced once');
  clock.advanceMinutes(10);
  monitor.setBridgeOnline(true);
  assert.equal(diff(), 'online', 'the return is never delayed');
});

test('a delay of 0 announces offline at once', () => {
  const { monitor, clock } = createMonitor();
  const bridge = new BridgeTransitions();
  bridge.diff(monitor.snapshot(), { now: clock.now(), delayMs: 0 });
  monitor.setBridgeOnline(false);
  assert.equal(bridge.diff(monitor.snapshot(), { now: clock.now(), delayMs: 0 }), 'offline');
});

// The offline clock is not persisted: a bridge found offline at start is
// counted from then, and announced one delay later.
test('a bridge found offline at start is announced one delay later', () => {
  const clock = createClock();
  const monitor = new DevicesMonitor({ config: normalizeConfig(), now: clock.now });
  const bridge = new BridgeTransitions();
  bridge.restore(true);
  const diff = () => bridge.diff(monitor.snapshot(), { now: clock.now(), delayMs: 60_000 });

  monitor.setBridgeOnline(false); // the retained `offline`
  assert.equal(diff(), null);
  clock.advanceMinutes(1);
  assert.equal(diff(), 'offline');
});

test('the monitor records when the bridge went offline, and clears it', () => {
  const { monitor, clock } = createMonitor();
  assert.equal(monitor.snapshot().summary.bridgeOfflineSince, null);
  monitor.setBridgeOnline(false);
  const since = clock.now();
  clock.advanceMinutes(1);
  monitor.setBridgeOnline(false);
  assert.equal(monitor.snapshot().summary.bridgeOfflineSince, since, 'kept on a repeat');
  monitor.setBridgeOnline(true);
  assert.equal(monitor.snapshot().summary.bridgeOfflineSince, null);
  monitor.setBridgeOnline(false);
  monitor.forgetBridge();
  assert.equal(monitor.snapshot().summary.bridgeOfflineSince, null);
});
