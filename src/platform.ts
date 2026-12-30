import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';

import type {
  API,
  Characteristic,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { applyWhiteSnapshots, validateCatalog, type SnapshotCatalog, type WhiteSnapshotConfig } from './catalog.js';
import {
  PixelController,
  type ControllerState,
  type PersistedControllerState,
  type ZoneDefinition,
} from './controller.js';
import { GoveeLanClient } from './lan.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { discoverAddress, IdentityResolver, normalizeIdentity } from './discovery.js';

interface PixelZonesConfig extends PlatformConfig {
  deviceId?: string;
  deviceIp?: string;
  catalogPath?: string;
  baseSnapshot?: string;
  zones?: ZoneDefinition[];
  whiteSnapshots?: WhiteSnapshotConfig[];
  debounceMs?: number;
  transitionMs?: number;
}

type AccessoryKind = 'snapshot' | 'zone';

interface PixelAccessoryContext {
  kind: AccessoryKind;
  key: string;
  name: string;
}

export class GoveePixelZonesPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  private readonly accessories = new Map<string, PlatformAccessory>();
  private readonly configured = new Set<string>();
  private controller?: PixelController;
  private catalog?: SnapshotCatalog;
  private lanClient?: GoveeLanClient;
  private statePath?: string;
  private stateWriteTimer?: NodeJS.Timeout;
  private stateWrite = Promise.resolve();

  constructor(
    readonly log: Logging,
    readonly config: PixelZonesConfig,
    readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.api.on('didFinishLaunching', () => {
      this.start().catch(error => this.log.error('Unable to start Govee Pixel Zones:', String(error)));
    });
    this.api.on('shutdown', () => {
      if (this.stateWriteTimer) {
        clearTimeout(this.stateWriteTimer);
        this.stateWriteTimer = undefined;
        this.queueStateWrite();
      }
      this.controller?.stop();
      this.lanClient?.close();
    });
  }

  /**
   * HomeKit gives a write 9 seconds. Report a failure that shows up sooner; past
   * that, let the controller finish (or keep trying) on its own.
   */
  private async withinHomeKitTime(work: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, 8000); });
    work.catch(() => { /* Reported by onDelivery when it fails after the limit. */ });
    try {
      await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  private async start(): Promise<void> {
    const deviceIp = this.config.deviceIp;
    const identity = this.config.deviceId ? normalizeIdentity(this.config.deviceId) : undefined;
    if (!identity && !deviceIp) throw new Error('Configure deviceId or deviceIp');
    const catalogPath = this.requireConfigString('catalogPath');
    const baseSnapshot = this.requireConfigString('baseSnapshot');
    const path = isAbsolute(catalogPath) ? catalogPath : resolve(this.api.user.storagePath(), catalogPath);
    this.catalog = applyWhiteSnapshots(
      validateCatalog(JSON.parse(await readFile(path, 'utf8'))),
      this.config.whiteSnapshots,
    );
    this.statePath = resolve(this.api.user.storagePath(), 'govee-pixel-zones', `${this.catalog.sku}.state.json`);
    const initialState = await this.readPersistedState();
    let lastAddress: string | undefined;
    const resolver = identity ? new IdentityResolver(async (hint) => {
      const address = await discoverAddress(identity, this.catalog!.sku, hint);
      if (address !== lastAddress) this.log.info('Located matching Govee controller at %s.', address);
      lastAddress = address;
      return address;
    }, deviceIp) : undefined;
    this.lanClient = new GoveeLanClient(resolver ?? deviceIp!, undefined, {
      onConfirmed: (on, elapsedMs, sends) => this.log.info(
        'Controller confirmed power %s after %d ms (%d %s).', on ? 'on' : 'off', elapsedMs, sends, sends === 1 ? 'send' : 'sends'),
      onMismatch: (wanted, reported) => this.log.warn('Controller reports brightness %s after being set to %d.', reported, wanted),
    });
    this.controller = new PixelController(
      this.catalog,
      this.config.zones ?? [],
      this.lanClient,
      baseSnapshot,
      this.config.debounceMs ?? 80,
      this.config.transitionMs ?? 1500,
      200,
      initialState,
    );
    this.discoverAccessories();
    this.controller.onState(state => {
      this.updateCharacteristics(state);
      this.scheduleStateWrite();
    });
    this.controller.onDelivery = event => {
      const what = event.command.snapshot ?? 'The zone change';
      if (!event.error) {
        const late = Math.round((Date.now() - event.command.since) / 1000);
        this.log.info('%s reached the controller on try %d, %d s late.', what, event.tries, late);
        if (event.command.snapshot) this.logActivation(event.command.snapshot, event.loaded);
      } else if (event.tries === 1) {
        this.log.warn('%s did not reach the controller; trying again until it does. %s', what, String(event.error));
      }
    };
    this.updateCharacteristics(this.controller.state);
    this.scheduleStateWrite();
    const resumed = this.controller.resume(initialState?.pending);
    if (resumed) {
      this.log.info('Resuming %s, undelivered when the plugin stopped.', initialState!.pending!.snapshot ?? 'a zone change');
      resumed.catch(() => { /* Reported by onDelivery. */ });
    } else if (resolver) void resolver.resolve().catch(error => this.log.warn('Initial LAN discovery failed: %s', String(error)));
    this.log.info(
      'Ready for %s at %s with %d pucks, %d zones, and %d snapshots.',
      this.catalog.sku,
      identity ? 'automatic LAN discovery' : deviceIp,
      this.catalog.pixelCount,
      this.config.zones?.length ?? 0,
      this.catalog.snapshots.length,
    );
  }

  private discoverAccessories(): void {
    for (const snapshot of this.catalog!.snapshots) {
      this.configureSnapshot(this.accessory('snapshot', snapshot.name, snapshot.name), snapshot.name);
    }
    for (const zone of this.config.zones ?? []) {
      this.configureZone(this.accessory('zone', zone.name, zone.name), zone.name);
    }

    const stale = [...this.accessories.values()].filter(accessory => !this.configured.has(accessory.UUID));
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      stale.forEach(accessory => this.accessories.delete(accessory.UUID));
    }
  }

  private accessory(kind: AccessoryKind, key: string, name: string): PlatformAccessory {
    const uuid = this.api.hap.uuid.generate(`govee-pixel-zones:${this.catalog!.sku}:${kind}:${key}`);
    this.configured.add(uuid);
    let accessory = this.accessories.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.set(uuid, accessory);
      this.log.info('Added HomeKit accessory: %s', name);
    }
    accessory.context.pixelZones = { kind, key, name } satisfies PixelAccessoryContext;
    accessory.getService(this.Service.AccessoryInformation)!
      .setCharacteristic(this.Characteristic.Manufacturer, 'Govee (unofficial local control)')
      .setCharacteristic(this.Characteristic.Model, this.catalog!.sku)
      .setCharacteristic(this.Characteristic.SerialNumber, `${this.catalog!.sku}-${kind}-${key}`);
    return accessory;
  }

  private configureSnapshot(accessory: PlatformAccessory, name: string): void {
    const service = accessory.getService(this.Service.Switch)
      ?? accessory.addService(this.Service.Switch, accessory.displayName);
    service.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.controller!.state.activeSnapshot === name)
      .onSet(async value => {
        if (Boolean(value)) {
          await this.withinHomeKitTime(this.controller!.activateSnapshot(name)
            .then(loaded => this.logActivation(name, loaded)));
        }
      });
  }

  private logActivation(name: string, loaded?: string): void {
    const snapshot = this.catalog!.snapshots.find(candidate => candidate.name === name);
    if (snapshot?.kelvin !== undefined) {
      this.log.info('Activated snapshot %s: %dK white LEDs at %d%%.', name, snapshot.kelvin, snapshot.brightness);
    } else if (loaded === undefined) {
      this.log.info('Activated snapshot %s by fading brightness only.', name);
    } else if (loaded === name) {
      this.log.info('Activated snapshot %s.', name);
    } else {
      this.log.info('Activated snapshot %s: loaded the %s frame, then dimmed.', name, loaded);
    }
  }

  private configureZone(accessory: PlatformAccessory, name: string): void {
    const service = accessory.getService(this.Service.Lightbulb)
      ?? accessory.addService(this.Service.Lightbulb, accessory.displayName);
    const state = () => this.controller!.state.zones.get(name)!;
    service.getCharacteristic(this.Characteristic.On)
      .onGet(() => state().on)
      .onSet(value => this.withinHomeKitTime(this.controller!.updateZone(name, { on: Boolean(value) })));
    service.getCharacteristic(this.Characteristic.Brightness)
      .onGet(() => state().brightness)
      .onSet(value => this.withinHomeKitTime(this.controller!.updateZone(name, { brightness: Number(value), on: Number(value) > 0 })));
    service.getCharacteristic(this.Characteristic.Hue)
      .onGet(() => state().hue)
      .onSet(value => this.withinHomeKitTime(this.controller!.updateZone(name, { hue: Number(value), on: true })));
    service.getCharacteristic(this.Characteristic.Saturation)
      .onGet(() => state().saturation)
      .onSet(value => this.withinHomeKitTime(this.controller!.updateZone(name, { saturation: Number(value), on: true })));
  }

  private updateCharacteristics(state: ControllerState): void {
    for (const accessory of this.accessories.values()) {
      const context = accessory.context.pixelZones as PixelAccessoryContext | undefined;
      if (!context) {
        continue;
      }
      if (context.kind === 'snapshot') {
        accessory.getService(this.Service.Switch)
          ?.updateCharacteristic(this.Characteristic.On, state.activeSnapshot === context.key);
      } else {
        const zone = state.zones.get(context.key);
        if (zone) {
          accessory.getService(this.Service.Lightbulb)
            ?.updateCharacteristic(this.Characteristic.On, zone.on)
            .updateCharacteristic(this.Characteristic.Brightness, zone.brightness as CharacteristicValue)
            .updateCharacteristic(this.Characteristic.Hue, zone.hue as CharacteristicValue)
            .updateCharacteristic(this.Characteristic.Saturation, zone.saturation as CharacteristicValue);
        }
      }
    }
  }

  private requireConfigString(key: 'deviceIp' | 'catalogPath' | 'baseSnapshot'): string {
    const value = this.config[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`Missing required configuration: ${key}`);
    }
    return value;
  }

  private async readPersistedState(): Promise<PersistedControllerState | undefined> {
    try {
      return JSON.parse(await readFile(this.statePath!, 'utf8')) as PersistedControllerState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.warn('Ignoring unreadable saved pixel state: %s', String(error));
      }
      return undefined;
    }
  }

  private scheduleStateWrite(): void {
    if (this.stateWriteTimer) {
      clearTimeout(this.stateWriteTimer);
    }
    this.stateWriteTimer = setTimeout(() => {
      this.stateWriteTimer = undefined;
      this.queueStateWrite();
    }, 300);
  }

  private queueStateWrite(): void {
    if (!this.controller || !this.statePath) {
      return;
    }
    const state = this.controller.persistedState;
    const statePath = this.statePath;
    this.stateWrite = this.stateWrite.then(async () => {
      await mkdir(dirname(statePath), { recursive: true });
      const temporaryPath = `${statePath}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await rename(temporaryPath, statePath);
    }).catch(error => this.log.warn('Unable to save pixel state: %s', String(error)));
  }
}
