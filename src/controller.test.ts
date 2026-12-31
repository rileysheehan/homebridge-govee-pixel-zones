import assert from 'node:assert/strict';
import test from 'node:test';

import type { SnapshotCatalog } from './catalog.js';
import { PixelController, type DeliveryEvent, type PixelTransport } from './controller.js';
import { encodeFingerSketch } from './protocol/finger-sketch.js';
import { encodeBase64, packet } from './protocol/packet.js';

class FakeTransport implements PixelTransport {
  readonly calls: Array<{ type: string; value: unknown }> = [];
  async sendPackets(value: readonly string[]) { this.calls.push({ type: 'packets', value }); }
  async setBrightness(value: number) { this.calls.push({ type: 'brightness', value }); }
  async setPower(value: boolean) { this.calls.push({ type: 'power', value }); }
  async setColorTemperature(value: number) { this.calls.push({ type: 'kelvin', value }); }
  async ready() {}
  async settle(_brightness: number, _kelvin?: number) {}
}

/** Unreachable for the first `outages` tries. */
class FlakyTransport extends FakeTransport {
  tries = 0;
  constructor(public outages: number) { super(); }
  override async ready() {
    this.tries += 1;
    if (this.tries <= this.outages) throw new Error('no answer');
  }
}

function deliveries(controller: PixelController) {
  const events: DeliveryEvent[] = [];
  let landed!: () => void;
  const done = new Promise<void>(resolve => { landed = resolve; });
  controller.onDelivery = event => {
    events.push(event);
    if (!event.error) landed();
  };
  return { events, done };
}

function snapshot(name: string, brightness: number, color: { red: number; green: number; blue: number }, speed = 1) {
  const frame = {
    speed,
    background: { red: 1, green: 1, blue: 1 },
    groups: [{ color, pixels: [0, 1, 2, 3] }],
  };
  return {
    name,
    brightness,
    frame,
    packets: [
      ...encodeFingerSketch(frame),
      packet([0x33, 0x05, 0x0a, 0x25, 0x00, 0x03]),
    ].map(encodeBase64),
  };
}

const catalog: SnapshotCatalog = {
  schemaVersion: 1,
  sku: 'H706A',
  pixelCount: 4,
  snapshots: [
    snapshot('Default', 50, { red: 255, green: 152, blue: 41 }),
    snapshot('Christmas', 100, { red: 255, green: 0, blue: 0 }),
  ],
};

const lateNightCatalog: SnapshotCatalog = {
  ...catalog,
  snapshots: [
    catalog.snapshots[0],
    snapshot('Late Night', 5, { red: 255, green: 152, blue: 41 }),
  ],
};

// The live catalogue's Late Night differs from Default only in its speed byte.
const seasonalCatalog: SnapshotCatalog = {
  ...catalog,
  snapshots: [
    catalog.snapshots[0],
    snapshot('Halloween', 100, { red: 255, green: 60, blue: 0 }, 100),
    snapshot('Late Night', 5, { red: 255, green: 152, blue: 41 }, 30),
  ],
};

function halloweenController(transport: FakeTransport) {
  return new PixelController(seasonalCatalog, [], transport, 'Default', 0, 2, 1, {
    schemaVersion: 1,
    power: true,
    brightness: 100,
    activeSnapshot: 'Halloween',
  });
}

test('reaches late night from another layout through the base packets, then dims', async () => {
  const transport = new FakeTransport();
  const controller = halloweenController(transport);
  assert.equal(await controller.activateSnapshot('Late Night'), 'Default');
  const [base, , lateNight] = seasonalCatalog.snapshots;
  const frames = transport.calls.filter(call => call.type === 'packets');
  assert.deepEqual(frames.at(-1)?.value, base.packets);
  assert.equal(frames.some(call => JSON.stringify(call.value) === JSON.stringify(lateNight.packets)), false);
  // The final frame is the base's packets, sent at the base's own brightness
  // (never lower, never the 100% Halloween level); only then does it dim.
  const types = transport.calls.map(call => call.type);
  const lastPackets = types.lastIndexOf('packets');
  const atFinalFrame = transport.calls.slice(0, lastPackets).filter(call => call.type === 'brightness').at(-1)?.value;
  assert.equal(atFinalFrame, 50);
  const brightness = transport.calls.filter(call => call.type === 'brightness').map(call => call.value as number);
  assert.equal(brightness.at(-1), 5);
  assert.ok(brightness.every((value, index) => index === 0 || value <= brightness[index - 1]));
  assert.equal(controller.state.activeSnapshot, 'Late Night');
  assert.equal(controller.state.brightness, 5);
  assert.equal(controller.persistedState.activeSnapshot, 'Late Night');
});

test('late night after the base route then back to default only fades brightness', async () => {
  const transport = new FakeTransport();
  const controller = halloweenController(transport);
  await controller.activateSnapshot('Late Night');
  transport.calls.length = 0;
  assert.equal(await controller.activateSnapshot('Default'), undefined);
  assert.equal(transport.calls.some(call => call.type === 'packets'), false);
  assert.equal(controller.state.brightness, 50);
});

test('activating the base look itself from another layout is unchanged', async () => {
  const transport = new FakeTransport();
  const controller = halloweenController(transport);
  await controller.activateSnapshot('Default');
  const [base] = seasonalCatalog.snapshots;
  const types = transport.calls.map(call => call.type);
  // Brightness ramps alongside the crossfade, ending on Default's own packets.
  assert.deepEqual(types, ['brightness', 'packets', 'brightness', 'packets']);
  assert.deepEqual(transport.calls.at(-1)?.value, base.packets);
  assert.equal(controller.state.brightness, 50);
});

test('a different layout still loads its own packets', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(seasonalCatalog, [], transport, 'Default', 0, 2, 1);
  assert.equal(await controller.activateSnapshot('Halloween'), 'Halloween');
  assert.deepEqual(transport.calls.filter(call => call.type === 'packets').at(-1)?.value,
    seasonalCatalog.snapshots[1].packets);
  assert.equal(controller.state.brightness, 100);
});

test('activates a snapshot locally and refreshes logical zone state', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [
    { name: 'Left', pixels: [0, 1] },
    { name: 'Right', pixels: [2, 3] },
  ], transport, 'Default', 0, 0);
  await controller.activateSnapshot('Christmas');
  assert.deepEqual(transport.calls.map(call => call.type), ['brightness', 'packets']);
  assert.equal(controller.state.activeSnapshot, 'Christmas');
  assert.equal(controller.state.brightness, 100);
  assert.equal(controller.state.zones.get('Left')?.hue, 0);
  assert.equal(controller.state.zones.get('Left')?.brightness, 100);
});

test('reports snapshot brightness as each zone effective brightness', () => {
  const transport = new FakeTransport();
  const controller = new PixelController(lateNightCatalog, [
    { name: 'Left', pixels: [0, 1] },
    { name: 'Right', pixels: [2, 3] },
  ], transport, 'Late Night', 0, 0);
  assert.equal(controller.state.brightness, 5);
  assert.equal(controller.state.zones.get('Left')?.brightness, 5);
  assert.equal(controller.state.zones.get('Right')?.brightness, 5);
});

test('debounces HomeKit characteristic writes into one complete frame', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [
    { name: 'Left', pixels: [0, 1] },
    { name: 'Right', pixels: [2, 3] },
  ], transport, 'Default', 5, 0);
  await Promise.all([
    controller.updateZone('Left', { hue: 300 }),
    controller.updateZone('Left', { saturation: 100 }),
    controller.updateZone('Left', { brightness: 75 }),
  ]);
  assert.equal(transport.calls.filter(call => call.type === 'packets').length, 1);
  assert.equal(controller.state.activeSnapshot, undefined);
  assert.equal(controller.state.zones.get('Left')?.hue, 300);
  assert.equal(controller.state.zones.get('Left')?.brightness, 75);
  assert.equal(controller.state.zones.get('Right')?.brightness, 50);
  assert.equal(controller.state.brightness, 100);
});

test('materializes snapshot master brightness before independent zone control', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [
    { name: 'Left', pixels: [0, 1] },
    { name: 'Right', pixels: [2, 3] },
  ], transport, 'Default', 0, 0);
  await controller.updateZone('Left', { brightness: 75 });
  assert.deepEqual(transport.calls.map(call => call.type), ['brightness', 'packets']);
  assert.equal(transport.calls[0].value, 100);
  assert.equal(controller.state.zones.get('Left')?.brightness, 75);
  assert.equal(controller.state.zones.get('Right')?.brightness, 50);
});

test('turning every zone off fades all pucks and powers down the controller', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [
    { name: 'Left', pixels: [0] },
    { name: 'Right', pixels: [1] },
  ], transport, 'Default', 5, 0);
  await Promise.all([
    controller.updateZone('Left', { on: false }),
    controller.updateZone('Right', { on: false }),
  ]);
  assert.equal(transport.calls.at(-1)?.type, 'power');
  assert.equal(transport.calls.at(-1)?.value, false);
  assert.equal(controller.state.power, false);
  assert.equal(controller.state.zones.get('Left')?.on, false);
  assert.equal(controller.state.zones.get('Right')?.on, false);
});

test('an unconfirmed power off still makes the next wake send an explicit power on', async () => {
  class UnconfirmedOff extends FakeTransport {
    override async setPower(value: boolean) {
      await super.setPower(value);
      if (!value) {
        throw new Error('Govee power off not confirmed');
      }
    }
  }
  const transport = new UnconfirmedOff();
  const controller = new PixelController(catalog, [
    { name: 'Left', pixels: [0, 1] },
    { name: 'Right', pixels: [2, 3] },
  ], transport, 'Default', 5, 0);
  const results = await Promise.allSettled([
    controller.updateZone('Left', { on: false }),
    controller.updateZone('Right', { on: false }),
  ]);
  controller.stop();
  assert.ok(results.every(result => result.status === 'rejected'));
  assert.equal(controller.state.power, false);
  assert.equal(controller.persistedState.power, false);
  transport.calls.length = 0;
  await controller.updateZone('Left', { on: true });
  assert.deepEqual(transport.calls.filter(call => call.type === 'power'), [{ type: 'power', value: true }]);
});

test('turning a grouped zone back on wakes and ramps the controller', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [
    { name: 'Left', pixels: [0, 1] },
    { name: 'Right', pixels: [2, 3] },
  ], transport, 'Default', 5, 0);
  await Promise.all([
    controller.updateZone('Left', { on: false }),
    controller.updateZone('Right', { on: false }),
  ]);
  transport.calls.length = 0;
  await controller.updateZone('Left', { on: true });
  assert.deepEqual(transport.calls.map(call => call.type), [
    'brightness',
    'power',
    'brightness',
    'packets',
  ]);
  assert.equal(controller.state.power, true);
  assert.equal(controller.state.zones.get('Left')?.on, true);
  assert.equal(controller.state.zones.get('Left')?.brightness, 50);
});

test('fades an identical late-night layout without reloading Finger Sketch', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(lateNightCatalog, [], transport, 'Default', 0, 1);
  await controller.activateSnapshot('Late Night');
  assert.equal(transport.calls.some(call => call.type === 'packets'), false);
  assert.equal(transport.calls.at(-1)?.value, 5);
  assert.equal(controller.state.brightness, 5);
  assert.equal(controller.state.activeSnapshot, 'Late Night');
});

test('crossfades a different snapshot and finishes with its exact captured packets', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [], transport, 'Default', 0, 2, 1);
  await controller.activateSnapshot('Christmas');
  const frames = transport.calls.filter(call => call.type === 'packets');
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.at(-1)?.value, catalog.snapshots[1].packets);
  assert.equal(controller.state.activeSnapshot, 'Christmas');
  assert.equal(controller.state.brightness, 100);
});

test('fades power off while retaining the requested brightness for the next wake', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [
    { name: 'All', pixels: [0, 1, 2, 3] },
  ], transport, 'Default', 0, 0);
  await controller.setPower(false);
  assert.deepEqual(transport.calls, [
    { type: 'brightness', value: 1 },
    { type: 'power', value: false },
  ]);
  assert.equal(controller.state.power, false);
  assert.equal(controller.state.brightness, 50);
  assert.equal(controller.state.zones.get('All')?.on, false);
  assert.equal(controller.state.zones.get('All')?.brightness, 50);
});

test('powers on at minimum brightness and ramps to the retained level', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(catalog, [], transport, 'Default', 0, 0);
  await controller.setPower(false);
  transport.calls.length = 0;
  await controller.setPower(true);
  assert.deepEqual(transport.calls, [
    { type: 'brightness', value: 1 },
    { type: 'power', value: true },
    { type: 'brightness', value: 50 },
  ]);
  assert.equal(controller.state.power, true);
  assert.equal(controller.state.brightness, 50);
});

test('wakes before applying a snapshot while the controller is off', async () => {
  const transport = new FakeTransport();
  const controller = new PixelController(lateNightCatalog, [], transport, 'Default', 0, 0);
  await controller.setPower(false);
  transport.calls.length = 0;
  await controller.activateSnapshot('Late Night');
  assert.deepEqual(transport.calls, [
    { type: 'brightness', value: 1 },
    { type: 'power', value: true },
    { type: 'brightness', value: 5 },
  ]);
  assert.equal(controller.state.power, true);
  assert.equal(controller.state.activeSnapshot, 'Late Night');
});

test('restores a persisted snapshot and brightness after a bridge restart', () => {
  const transport = new FakeTransport();
  const controller = new PixelController(lateNightCatalog, [], transport, 'Default', 0, 0, 200, {
    schemaVersion: 1,
    power: true,
    brightness: 5,
    activeSnapshot: 'Late Night',
  });
  assert.equal(controller.state.power, true);
  assert.equal(controller.state.brightness, 5);
  assert.equal(controller.state.activeSnapshot, 'Late Night');
  assert.deepEqual(controller.persistedState, {
    schemaVersion: 1,
    power: true,
    brightness: 5,
    activeSnapshot: 'Late Night',
  });
});

// MER-1691: Late Night as the controller's own 2700K white LEDs.
const whiteCatalog: SnapshotCatalog = {
  ...seasonalCatalog,
  snapshots: seasonalCatalog.snapshots.map(entry => entry.name === 'Late Night'
    ? { ...entry, kelvin: 2700, brightness: 3 }
    : entry),
};

function whiteController(transport: FakeTransport, activeSnapshot = 'Halloween', brightness = 100, power = true) {
  return new PixelController(whiteCatalog, [{ name: 'Porch', pixels: [0, 1] }], transport, 'Default', 0, 2, 1, {
    schemaVersion: 1,
    power,
    brightness,
    activeSnapshot,
  });
}

test('a white snapshot dims the current look, then switches to the white LEDs, with no frame', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport);
  assert.equal(await controller.activateSnapshot('Late Night'), 'Late Night');
  assert.equal(transport.calls.some(call => call.type === 'packets'), false);
  assert.deepEqual(transport.calls.at(-1), { type: 'kelvin', value: 2700 });
  const brightness = transport.calls.filter(call => call.type === 'brightness').map(call => call.value as number);
  assert.equal(brightness.at(-1), 3);
  assert.ok(brightness.every((value, index) => index === 0 || value <= brightness[index - 1]));
  assert.equal(controller.state.activeSnapshot, 'Late Night');
  assert.equal(controller.state.brightness, 3);
  assert.equal(controller.persistedState.activeSnapshot, 'Late Night');
});

test('a white snapshot from off wakes at minimum, switches to white, then brightens', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport, 'Halloween', 1, false);
  await controller.activateSnapshot('Late Night');
  const types = transport.calls.map(call => call.type);
  assert.deepEqual(types.slice(0, 3), ['brightness', 'power', 'kelvin']);
  assert.equal(transport.calls[0].value, 1);
  assert.equal(transport.calls.filter(call => call.type === 'brightness').at(-1)?.value, 3);
  assert.equal(types.includes('packets'), false);
});

test('leaving the white LEDs for the base look loads its frame even though the pixels match', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport);
  await controller.activateSnapshot('Late Night');
  transport.calls.length = 0;
  assert.equal(await controller.activateSnapshot('Default'), 'Default');
  assert.deepEqual(transport.calls.filter(call => call.type === 'packets').at(-1)?.value, whiteCatalog.snapshots[0].packets);
  assert.equal(controller.state.brightness, 50);
});

test('white, sunrise off, then Halloween: wakes dark and crossfades to Halloween packets', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport);
  await controller.activateSnapshot('Late Night');
  await controller.setPower(false);
  assert.deepEqual(transport.calls.at(-1), { type: 'power', value: false });
  transport.calls.length = 0;
  assert.equal(await controller.activateSnapshot('Halloween'), 'Halloween');
  assert.deepEqual(transport.calls.slice(0, 2), [{ type: 'brightness', value: 1 }, { type: 'power', value: true }]);
  assert.equal(transport.calls.some(call => call.type === 'kelvin'), false);
  assert.deepEqual(transport.calls.filter(call => call.type === 'packets').at(-1)?.value, whiteCatalog.snapshots[1].packets);
  assert.equal(controller.state.brightness, 100);
});

test('a restart on a white snapshot remembers the white LEDs are lit', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport, 'Late Night', 3);
  assert.equal(await controller.activateSnapshot('Default'), 'Default');
  assert.equal(transport.calls.some(call => call.type === 'packets'), true);
});

test('the white snapshot again resends colorwc so an outside change is corrected', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport, 'Late Night', 3);
  await controller.activateSnapshot('Late Night');
  assert.deepEqual(transport.calls, [{ type: 'brightness', value: 3 }, { type: 'kelvin', value: 2700 }]);
});

test('a zone edit while white sends a frame and leaves the white LEDs', async () => {
  const transport = new FakeTransport();
  const controller = whiteController(transport);
  await controller.activateSnapshot('Late Night');
  await controller.updateZone('Porch', { hue: 120 });
  assert.equal(controller.state.activeSnapshot, undefined);
  transport.calls.length = 0;
  // Back to the white look: colorwc again, nothing else is assumed.
  await controller.activateSnapshot('Late Night');
  assert.deepEqual(transport.calls.at(-1), { type: 'kelvin', value: 2700 });
});

test('keeps trying a snapshot the controller missed, and tells the caller about the first try', async () => {
  const transport = new FlakyTransport(3);
  const controller = new PixelController(catalog, [], transport, 'Default', 0, 0, 200, undefined, [1]);
  const { events, done } = deliveries(controller);
  await assert.rejects(controller.activateSnapshot('Christmas'), /no answer/);
  assert.equal(controller.state.activeSnapshot, 'Default');
  assert.equal(transport.calls.length, 0);
  assert.equal(controller.persistedState.pending?.snapshot, 'Christmas');
  await done;
  assert.equal(controller.state.activeSnapshot, 'Christmas');
  assert.equal(controller.persistedState.pending, undefined);
  assert.deepEqual(events.map(event => [event.tries, Boolean(event.error)]), [[1, true], [2, true], [3, true], [4, false]]);
  assert.equal(events.at(-1)?.loaded, 'Christmas');
});

test('tries again when the controller goes silent during the change', async () => {
  class LostEnd extends FakeTransport {
    settles = 0;
    override async settle() {
      this.settles += 1;
      if (this.settles === 1) throw new Error('stopped answering');
    }
  }
  const transport = new LostEnd();
  const controller = new PixelController(catalog, [], transport, 'Default', 0, 0, 200, undefined, [1]);
  const { done } = deliveries(controller);
  await assert.rejects(controller.activateSnapshot('Christmas'), /stopped answering/);
  await done;
  const frames = transport.calls.filter(call => call.type === 'packets');
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.at(-1)?.value, catalog.snapshots[1].packets);
  assert.equal(controller.state.activeSnapshot, 'Christmas');
});

test('a newer command replaces one that is still being retried', async () => {
  const transport = new FlakyTransport(1);
  const controller = new PixelController(lateNightCatalog, [], transport, 'Default', 0, 0, 200, undefined, [20]);
  const { events } = deliveries(controller);
  await assert.rejects(controller.activateSnapshot('Default'), /no answer/);
  await controller.activateSnapshot('Late Night');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(transport.tries, 2);
  assert.equal(events.length, 1);
  assert.equal(controller.state.activeSnapshot, 'Late Night');
});

test('a missed sunrise off still fades and powers off once the controller is back', async () => {
  const transport = new FlakyTransport(1);
  const controller = new PixelController(catalog, [
    { name: 'All', pixels: [0, 1, 2, 3] },
  ], transport, 'Default', 0, 0, 200, undefined, [1]);
  const { done } = deliveries(controller);
  await assert.rejects(controller.updateZone('All', { on: false }), /no answer/);
  await done;
  assert.deepEqual(transport.calls.map(call => call.type), ['brightness', 'packets', 'power']);
  assert.equal(transport.calls.at(-1)?.value, false);
  assert.equal(controller.state.power, false);
});

test('an off that was not confirmed is repeated without waking the lights', async () => {
  class SlowOff extends FakeTransport {
    offs = 0;
    override async setPower(value: boolean) {
      await super.setPower(value);
      this.offs += 1;
      if (this.offs === 1) throw new Error('not confirmed');
    }
  }
  const transport = new SlowOff();
  const controller = new PixelController(catalog, [
    { name: 'All', pixels: [0, 1, 2, 3] },
  ], transport, 'Default', 0, 0, 200, undefined, [1]);
  const { done } = deliveries(controller);
  await assert.rejects(controller.updateZone('All', { on: false }), /not confirmed/);
  transport.calls.length = 0;
  await done;
  assert.deepEqual(transport.calls, [{ type: 'power', value: false }]);
});

test('resumes a recent undelivered command after a restart, but not an old one', async () => {
  const transport = new FlakyTransport(1);
  const before = new PixelController(catalog, [{ name: 'All', pixels: [0, 1, 2, 3] }], transport, 'Default', 0, 0);
  await assert.rejects(before.updateZone('All', { on: false }), /no answer/);
  before.stop();
  const saved = JSON.parse(JSON.stringify(before.persistedState));
  const after = new PixelController(catalog, [{ name: 'All', pixels: [0, 1, 2, 3] }], transport, 'Default', 0, 0, 200, saved);
  assert.equal(after.resume({ ...saved.pending, since: Date.now() - 13 * 3600 * 1000 }), undefined);
  assert.equal(transport.calls.length, 0);
  await after.resume(saved.pending);
  assert.deepEqual(transport.calls.at(-1), { type: 'power', value: false });
  assert.equal(after.persistedState.pending, undefined);
});
