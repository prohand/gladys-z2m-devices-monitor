// -----------------------------------------------------------------------------
// Alive/silent transitions, the source of the scene triggers.
//
// The `Alive` feature already tells a scene that a device went quiet, and the
// summary device that "something" did. What neither can do is fire once PER
// device: a scene on "Silent devices > 0" runs when the first sensor dies and
// stays quiet when a second one follows. A scene trigger is an event — "this
// device just went silent" — so this module remembers the last verdict of each
// device and reports the flips, nothing else.
//
// Three rules keep it from crying wolf:
//   - a device seen for the first time is a baseline, never a flip: without it,
//     installing the integration (or upgrading to the first version carrying
//     the triggers) would fire one event per dead device already known;
//   - the verdicts survive a restart (`serialize`/`restore`, next to the
//     last-seen map): otherwise a device that died last week would be
//     "newly silent" again on every container update — and one that died
//     while the container was down would never be announced at all;
//   - while the monitor cannot hear the network (broker unreachable, bridge
//     offline) the verdicts are frozen: every device goes silent together
//     then, and the bridge feature already says why. Frozen rather than
//     skipped, so a device still dead once the network is back is announced
//     at that point, and one that came back is not announced at all.
//
// The bridge itself gets the same treatment in `BridgeTransitions`: its
// online/offline state is what Zigbee2MQTT publishes on `bridge/state`, and a
// scene wants the moment it changes, not the value.
//
// No I/O here either: `index.js` turns the flips into `publishSceneEvent`.
// -----------------------------------------------------------------------------

export class AliveTransitions {
  constructor() {
    /** @type {Map<string, boolean>} IEEE address -> last verdict (true = alive). */
    this.verdicts = new Map();
  }

  /**
   * Compare a snapshot with the last verdicts and advance them.
   * @param {object} snapshot - A `DevicesMonitor.snapshot()` result.
   * @param {object} [options] - Options.
   * @param {boolean} [options.listening] - False while the MQTT session is down.
   * @returns {Array<{type: 'silent'|'back', device: object}>} The flips, in snapshot order.
   */
  diff(snapshot, { listening = true } = {}) {
    // An empty inventory is "not received yet", not "every device left": keep
    // the verdicts restored from disk until Zigbee2MQTT tells us who is there.
    if (!snapshot.summary.inventoryReceived) {
      return [];
    }
    if (!listening || snapshot.summary.bridgeOnline === false) {
      return [];
    }

    const flips = [];
    const watched = new Set();
    for (const device of snapshot.devices) {
      if (!device.monitored) {
        continue;
      }
      watched.add(device.ieeeAddress);
      const previous = this.verdicts.get(device.ieeeAddress);
      if (previous !== undefined && previous !== device.alive) {
        flips.push({ type: device.alive ? 'back' : 'silent', device });
      }
      this.verdicts.set(device.ieeeAddress, device.alive);
    }

    // A device that left the network, or that the user excluded, starts from a
    // fresh baseline if it ever comes back.
    for (const ieee of this.verdicts.keys()) {
      if (!watched.has(ieee)) {
        this.verdicts.delete(ieee);
      }
    }
    return flips;
  }

  /**
   * Replay the verdicts persisted by a previous run.
   * @param {Record<string, unknown>} saved - Persisted map, keyed by IEEE address.
   */
  restore(saved) {
    if (!saved || typeof saved !== 'object') {
      return;
    }
    for (const [ieee, alive] of Object.entries(saved)) {
      if (typeof alive === 'boolean') {
        this.verdicts.set(ieee, alive);
      }
    }
  }

  /**
   * Build the payload to persist, so `restore()` can replay it after a restart.
   * @returns {Record<string, boolean>} Last verdicts, keyed by IEEE address.
   */
  serialize() {
    return Object.fromEntries(this.verdicts);
  }
}

/**
 * Online/offline flips of the Zigbee2MQTT bridge, the source of the bridge
 * scene triggers.
 *
 * Same rules as the devices, for the same reasons:
 *   - the first state ever heard is a baseline: installing the integration
 *     while Zigbee2MQTT is down announces nothing;
 *   - the last state survives a restart (`serialize`/`restore`): the broker
 *     replays the retained `bridge/state` on every subscription, and without
 *     the saved value a bridge that went down while the container was stopped
 *     would read as a baseline and never be announced;
 *   - "not heard yet" (`null`, right after a restart) is not a state: the
 *     saved one is kept until the retained message arrives.
 *
 * One difference: going offline is only announced once the bridge has stayed
 * offline for `delayMs` (`bridge_offline_delay_seconds`). A Zigbee2MQTT restart
 * — an update, a configuration change — is offline for a few seconds then back,
 * and two notifications about it would teach the user to ignore the third. A
 * bridge back within the delay announces nothing at all; one back after it
 * announces `online` as usual. The clock is `bridgeOfflineSince` from the
 * snapshot, i.e. when the monitor heard `offline`, not when a pass ran. It is
 * not persisted: a bridge already offline when the container starts is counted
 * from the start, so it is announced one delay after it.
 *
 * Evaluated once per publish pass, like the devices: a flip and its reverse
 * that both land before the next pass cancel out — a pass is asked the moment
 * the state changes, so that window is short, except while Gladys is
 * unreachable (no pass runs then; the reconnection compares with the last
 * state announced).
 */
export class BridgeTransitions {
  constructor() {
    /** @type {boolean|null} Last state announced, or taken as the baseline. */
    this.online = null;
  }

  /**
   * Compare the bridge state of a snapshot with the last one announced, and
   * advance it — except while an `offline` is still within its delay, which
   * leaves the announced state as it is (so a quick return is no flip).
   * @param {object} snapshot - A `DevicesMonitor.snapshot()` result.
   * @param {object} [options] - Options.
   * @param {number} [options.now] - Current time (ms since epoch).
   * @param {number} [options.delayMs] - How long `offline` must last to be announced.
   * @returns {'online'|'offline'|null} The flip, or null when there is none.
   */
  diff(snapshot, { now = Date.now(), delayMs = 0 } = {}) {
    const { bridgeOnline: current, bridgeOfflineSince } = snapshot.summary;
    if (typeof current !== 'boolean') {
      return null;
    }
    if (this.online === null) {
      this.online = current; // baseline
      return null;
    }
    if (this.online === current) {
      return null;
    }
    if (!current && now - (bridgeOfflineSince ?? now) < delayMs) {
      return null; // maybe only a restart: wait
    }
    this.online = current;
    return current ? 'online' : 'offline';
  }

  /**
   * Back to "never heard": the next state heard is a baseline. For a switch to
   * another Zigbee2MQTT (broker or base topic), whose state compared with the
   * old one's would announce a flip that never happened.
   */
  reset() {
    this.online = null;
  }

  /**
   * Replay the state persisted by a previous run.
   * @param {unknown} saved - Persisted state.
   */
  restore(saved) {
    if (typeof saved === 'boolean') {
      this.online = saved;
    }
  }

  /**
   * Build the value to persist, so `restore()` can replay it after a restart.
   * @returns {boolean|null} The last state, null when never heard.
   */
  serialize() {
    return this.online;
  }
}
