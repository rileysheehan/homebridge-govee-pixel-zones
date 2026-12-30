import { decodeBase64, encodeBase64 } from './protocol/packet.js';
import { encodeFingerSketch, frameToPixels, pixelsToFrame, type RgbColor } from './protocol/finger-sketch.js';
import { hsvToRgb, interpolateRgb, rgbToHsv, type HsvColor } from './color.js';
import type { SnapshotCatalog, SnapshotDefinition } from './catalog.js';

export interface ZoneDefinition {
  name: string;
  pixels: number[];
}

export interface ZoneState extends HsvColor {
  on: boolean;
}

export interface PixelTransport {
  sendPackets(packets: readonly string[]): Promise<void>;
  setBrightness(value: number): Promise<void>;
  setPower(on: boolean): Promise<void>;
  setColorTemperature(kelvin: number): Promise<void>;
  /** Resolves once the controller answers; rejects if it can't be reached. */
  ready(): Promise<void>;
  /** Makes sure the end state of a change arrived. */
  settle(brightness: number, kelvin?: number): Promise<void>;
}

/** A command the controller has not taken yet: a snapshot, or the zones when unnamed. */
export interface PendingCommand {
  snapshot?: string;
  since: number;
}

export interface DeliveryEvent {
  command: PendingCommand;
  /** Tries so far. */
  tries: number;
  /** Set when a try failed; otherwise a retry got through. */
  error?: unknown;
  /** What a snapshot activation loaded (see `activateSnapshot`). */
  loaded?: string;
}

/** Waits between tries; the last one repeats until the command lands or a newer one replaces it. */
const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000, 120000];
/** After a restart, an undelivered command older than this belongs to another part of the day. */
const RESUME_WITHIN_MS = 12 * 60 * 60 * 1000;

export interface ControllerState {
  power: boolean;
  brightness: number;
  activeSnapshot?: string;
  zones: ReadonlyMap<string, ZoneState>;
}

export interface PersistedControllerState {
  schemaVersion: 1;
  power: boolean;
  brightness: number;
  activeSnapshot?: string;
  pixels?: RgbColor[];
  speed?: number;
  background?: RgbColor;
  activationPacket?: string;
  pending?: PendingCommand;
}

type StateListener = (state: ControllerState) => void;

function sameColor(left: RgbColor, right: RgbColor): boolean {
  return left.red === right.red && left.green === right.green && left.blue === right.blue;
}

function scaleColorBrightness(color: RgbColor, factor: number): RgbColor {
  const hsv = rgbToHsv(color);
  return hsvToRgb({ ...hsv, brightness: hsv.brightness * factor });
}

export class PixelController {
  private readonly snapshots = new Map<string, SnapshotDefinition>();
  private readonly zones = new Map<string, ZoneDefinition>();
  private readonly zoneStates = new Map<string, ZoneState>();
  private readonly listeners = new Set<StateListener>();
  private pixels: RgbColor[];
  private renderedPixels: RgbColor[];
  private speed: number;
  private background: RgbColor;
  private renderedBackground: RgbColor;
  private activationPacket: string;
  /** The colour temperature the white LEDs show, or undefined while an RGB frame is lit. */
  private litKelvin?: number;
  private renderTimer?: NodeJS.Timeout;
  private renderWaiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
  private pendingRenderBrightness?: number;
  private operation = Promise.resolve();
  private latestCommand = 0;
  private pending?: PendingCommand;
  private retryTimer?: NodeJS.Timeout;
  onDelivery?: (event: DeliveryEvent) => void;
  private _power = true;
  private _brightness: number;
  private _activeSnapshot?: string;

  constructor(
    readonly catalog: SnapshotCatalog,
    zones: readonly ZoneDefinition[],
    private readonly transport: PixelTransport,
    private readonly baseSnapshotName: string,
    private readonly debounceMs = 80,
    private readonly transitionMs = 1500,
    private readonly frameIntervalMs = 200,
    initialState?: PersistedControllerState,
    private readonly retryDelaysMs: readonly number[] = RETRY_DELAYS_MS,
  ) {
    for (const snapshot of catalog.snapshots) {
      this.snapshots.set(snapshot.name, snapshot);
    }
    const base = this.requireSnapshot(baseSnapshotName);
    this.pixels = frameToPixels(base.frame, catalog.pixelCount);
    this.renderedPixels = this.pixels.map(color => ({ ...color }));
    this.speed = base.frame.speed;
    this.background = { ...base.frame.background };
    this.renderedBackground = { ...base.frame.background };
    this.activationPacket = this.activationFrom(base);
    this.litKelvin = base.kelvin;
    this._brightness = base.brightness;
    this._activeSnapshot = base.name;
    this.restoreInitialState(initialState);
    this.validateZones(zones);
    for (const zone of zones) {
      this.zones.set(zone.name, { name: zone.name, pixels: [...zone.pixels] });
    }
    this.refreshZoneStates();
  }

  get state(): ControllerState {
    return {
      power: this._power,
      brightness: this._brightness,
      activeSnapshot: this._activeSnapshot,
      zones: new Map(this.zoneStates),
    };
  }

  get persistedState(): PersistedControllerState {
    const state: PersistedControllerState = {
      schemaVersion: 1,
      power: this._power,
      brightness: this.pendingRenderBrightness ?? this._brightness,
      activeSnapshot: this._activeSnapshot,
    };
    if (this.pending) {
      state.pending = { ...this.pending };
    }
    if (!this._activeSnapshot) {
      state.pixels = this.pixels.map(color => ({ ...color }));
      state.speed = this.speed;
      state.background = { ...this.background };
      state.activationPacket = this.activationPacket;
    }
    return state;
  }

  onState(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Resolves to the name of the snapshot whose packets were loaded, or
   * undefined when only the master brightness changed.
   */
  async activateSnapshot(name: string): Promise<string | undefined> {
    const snapshot = this.requireSnapshot(name);
    return this.command(async () => {
      const nextPixels = frameToPixels(snapshot.frame, this.catalog.pixelCount);
      await this.transport.ready();
      await this.ensurePoweredForTransition();
      if (snapshot.kelvin !== undefined) {
        await this.showWhite(snapshot.kelvin, snapshot.brightness);
        await this.transport.settle(snapshot.brightness, snapshot.kelvin);
        this.pendingRenderBrightness = undefined;
        this.pixels = nextPixels;
        // The white LEDs have no RGB equivalent; the snapshot's own frame is the
        // closest start for the next crossfade back to a frame look.
        this.renderedPixels = nextPixels.map(color => ({ ...color }));
        this.renderedBackground = { ...snapshot.frame.background };
        this.speed = snapshot.frame.speed;
        this.background = { ...snapshot.frame.background };
        this.activationPacket = this.activationFrom(snapshot);
        this._power = true;
        this._activeSnapshot = snapshot.name;
        this.refreshZoneStates();
        this.emit();
        return snapshot.name;
      }
      // Leaving the white LEDs always loads a frame, even one with the same pixels.
      const samePixelLayout = this.litKelvin === undefined
        && this.pixels.every((color, pixel) => sameColor(color, nextPixels[pixel]));
      // Default and Late Night are visually identical Finger Sketch frames at
      // different master brightnesses. Avoid reloading the frame in that case:
      // the Govee scene reload is the source of the visible off/on flash.
      const base = this.requireSnapshot(this.baseSnapshotName);
      const loaded = samePixelLayout || snapshot.name === base.name || !this.sameLayout(snapshot, base)
        ? snapshot
        : base;
      if (samePixelLayout) {
        await this.transitionBrightness(snapshot.brightness);
      } else if (loaded !== snapshot) {
        // A dim variant of the base look (Late Night) reached from another
        // layout (Halloween) came up orange when its own packets were loaded
        // while ramping to 5%. Crossfade to the base packets, ending at no
        // more than the base's own brightness (the route that tested warm
        // white: Halloween -> Default -> Late Night), then dim.
        // Each half takes half the transition, so the HomeKit write stays as
        // long as any other snapshot change (HAP gives up after 9 s).
        const half = this.transitionMs / 2;
        await this.transitionPixels(nextPixels, {
          brightness: Math.min(this._brightness, base.brightness),
          speed: base.frame.speed,
          background: base.frame.background,
          activationPacket: this.activationFrom(base),
          finalPackets: base.packets,
        }, half);
        await this.transitionBrightness(snapshot.brightness, half);
      } else {
        await this.transitionPixels(nextPixels, {
          brightness: snapshot.brightness,
          speed: snapshot.frame.speed,
          background: snapshot.frame.background,
          activationPacket: this.activationFrom(snapshot),
          finalPackets: snapshot.packets,
        });
      }
      await this.transport.settle(snapshot.brightness);
      this.pendingRenderBrightness = undefined;
      this.pixels = nextPixels;
      this.speed = loaded.frame.speed;
      this.background = { ...loaded.frame.background };
      this.activationPacket = this.activationFrom(loaded);
      this._brightness = snapshot.brightness;
      this._power = true;
      this._activeSnapshot = snapshot.name;
      this.refreshZoneStates();
      this.emit();
      return samePixelLayout ? undefined : loaded.name;
    }, snapshot.name);
  }

  async setPower(on: boolean): Promise<void> {
    await this.serial(async () => {
      if (on === this._power) {
        // Cached state is not proof that the physical controller obeyed.
        await this.transport.setPower(on);
        return;
      }
      if (on) {
        const targetBrightness = this._brightness;
        await this.ensurePoweredForTransition();
        await this.transitionBrightness(targetBrightness);
      } else {
        const targetBrightness = this._brightness;
        await this.transitionBrightness(1);
        try {
          await this.transport.setPower(false);
        } finally {
          // Record the commanded off even when the readback never confirmed it,
          // so the next wake sends an explicit `turn` on rather than trusting a
          // stale "on" (MER-1551).
          this._power = false;
          // HomeKit lights retain their requested brightness while off. Keeping
          // it here also gives the next power-on operation a useful ramp target.
          this._brightness = targetBrightness;
          this.refreshZoneStates();
          this.emit();
        }
      }
    });
  }

  async setBrightness(value: number): Promise<void> {
    const brightness = Math.max(1, Math.min(100, Math.round(value)));
    await this.serial(async () => {
      await this.ensurePoweredForTransition();
      await this.transitionBrightness(brightness);
    });
  }

  updateZone(name: string, patch: Partial<ZoneState>): Promise<void> {
    const current = this.zoneStates.get(name);
    const zone = this.zones.get(name);
    if (!current || !zone) {
      return Promise.reject(new Error(`Unknown pixel zone: ${name}`));
    }
    this.materializeGlobalBrightness();
    const next: ZoneState = {
      on: patch.on ?? current.on,
      hue: patch.hue ?? current.hue,
      saturation: patch.saturation ?? current.saturation,
      brightness: patch.brightness ?? current.brightness,
    };
    this.zoneStates.set(name, next);
    const color = next.on ? hsvToRgb(next) : this.background;
    for (const pixel of zone.pixels) {
      this.pixels[pixel] = { ...color };
    }
    if ([...this.zoneStates.values()].every(state => !state.on)) {
      // A HomeKit light group turns its members off one at a time. Once the
      // final zone is off, include unassigned pucks in the fade and then power
      // down the physical controller after the frame reaches darkness.
      this.pixels = this.pixels.map(() => ({ ...this.background }));
    }
    this._activeSnapshot = undefined;
    this.emit();
    return this.scheduleRender();
  }

  private scheduleRender(): Promise<void> {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
    }
    const promise = new Promise<void>((resolve, reject) => {
      this.renderWaiters.push({ resolve, reject });
    });
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      const waiters = this.renderWaiters;
      this.renderWaiters = [];
      this.command(async () => {
        await this.transport.ready();
        const allOff = [...this.zoneStates.values()].every(state => !state.on);
        if (allOff && !this._power) {
          // Already dark: don't wake the lights just to fade them out again.
          await this.transport.setPower(false);
          return;
        }
        const target = this.pixels.map(color => ({ ...color }));
        const targetBrightness = this.pendingRenderBrightness ?? this._brightness;
        await this.ensurePoweredForTransition();
        await this.transitionPixels(target, {
          brightness: targetBrightness,
          speed: this.speed,
          background: this.background,
          activationPacket: this.activationPacket,
        });
        this.pendingRenderBrightness = undefined;
        this.refreshZoneStates();
        let powerError: unknown;
        if ([...this.zoneStates.values()].every(state => !state.on)) {
          try {
            await this.transport.setPower(false);
          } catch (error) {
            powerError = error;
          }
          // Even unconfirmed, so the next wake sends an explicit power on.
          this._power = false;
        } else {
          await this.transport.settle(targetBrightness);
        }
        this.emit();
        if (powerError) {
          throw powerError;
        }
      }).then(
        () => waiters.forEach(waiter => waiter.resolve()),
        error => waiters.forEach(waiter => waiter.reject(error)),
      );
    }, this.debounceMs);
    return promise;
  }

  /** Tries again a recent command that was still undelivered when the plugin stopped. */
  resume(pending: PendingCommand | undefined, now = Date.now()): Promise<unknown> | undefined {
    if (!pending || now - pending.since > RESUME_WITHIN_MS) {
      return undefined;
    }
    return pending.snapshot === undefined ? this.scheduleRender() : this.activateSnapshot(pending.snapshot);
  }

  /** Stops trying; for shutdown. */
  stop(): void {
    this.latestCommand += 1;
    clearTimeout(this.retryTimer);
  }

  /**
   * Runs an operation, and if the controller doesn't take it, keeps trying until
   * it does or a newer command replaces it. The caller hears about the first try.
   */
  private async command<T extends string | undefined | void>(operation: () => Promise<T>, snapshot?: string): Promise<T> {
    this.latestCommand += 1;
    const id = this.latestCommand;
    const command: PendingCommand = { snapshot, since: Date.now() };
    clearTimeout(this.retryTimer);
    this.pending = command;
    this.emit();
    const attempt = async (tries: number): Promise<T> => {
      try {
        const loaded = await this.serial(async () => {
          // A retry may have been overtaken while it waited its turn.
          return tries > 1 && id !== this.latestCommand ? undefined as T : operation();
        });
        if (id === this.latestCommand) {
          this.pending = undefined;
          this.emit();
          if (tries > 1) {
            this.onDelivery?.({ command, tries, loaded: loaded ?? undefined });
          }
        }
        return loaded;
      } catch (error) {
        if (id === this.latestCommand) {
          this.onDelivery?.({ command, tries, error });
          const delay = this.retryDelaysMs[Math.min(tries, this.retryDelaysMs.length) - 1];
          this.retryTimer = setTimeout(() => void attempt(tries + 1).catch(() => {}), delay);
          // HomeKit should show what the lights do, not what was asked.
          this.emit();
        }
        throw error;
      }
    };
    return attempt(1);
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation);
    this.operation = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Switches to the white LEDs at the dimmer end of the change: dim the current
   * look first and then switch, or switch first and then brighten. `colorwc` is
   * always sent, so a look changed outside the plugin is still corrected.
   */
  private async showWhite(kelvin: number, brightness: number): Promise<void> {
    if (brightness <= this._brightness) {
      await this.transitionBrightness(brightness);
      await this.transport.setColorTemperature(kelvin);
    } else {
      await this.transport.setColorTemperature(kelvin);
      await this.transitionBrightness(brightness);
    }
    this.litKelvin = kelvin;
  }

  private async transitionBrightness(target: number, durationMs = this.transitionMs): Promise<void> {
    const start = this._brightness;
    const difference = target - start;
    const steps = durationMs <= 0 || difference === 0
      ? 1
      : Math.min(Math.abs(difference), Math.max(1, Math.ceil(durationMs / 100)));
    const interval = steps > 1 ? durationMs / steps : 0;
    let previous = start;
    for (let step = 1; step <= steps; step += 1) {
      const value = Math.round(start + (difference * step / steps));
      if (value !== previous || step === steps) {
        await this.transport.setBrightness(value);
        previous = value;
        this._brightness = value;
        this._power = true;
        this.refreshZoneStates();
        this.emit();
      }
      if (interval > 0 && step < steps) {
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    }
  }

  private async ensurePoweredForTransition(): Promise<void> {
    if (this._power) {
      return;
    }
    // Preload minimum brightness while the controller is still off, then
    // switch it on and perform the visible ramp from that near-dark state.
    await this.transport.setBrightness(1);
    await this.transport.setPower(true);
    this._brightness = 1;
    this._power = true;
    this.refreshZoneStates();
    this.emit();
  }

  private materializeGlobalBrightness(): void {
    if (this.pendingRenderBrightness === 100 || this._brightness === 100) {
      return;
    }
    const factor = this._brightness / 100;
    this.pixels = this.pixels.map(color => scaleColorBrightness(color, factor));
    this.background = scaleColorBrightness(this.background, factor);
    this.pendingRenderBrightness = 100;
  }

  private async transitionPixels(
    targetPixels: readonly RgbColor[],
    options: {
      brightness: number;
      speed: number;
      background: RgbColor;
      activationPacket: string;
      finalPackets?: readonly string[];
    },
    durationMs = this.transitionMs,
  ): Promise<void> {
    const startPixels = this.renderedPixels.map(color => ({ ...color }));
    const startBackground = { ...this.renderedBackground };
    const startBrightness = this._brightness;
    const steps = durationMs <= 0
      ? 1
      : Math.max(1, Math.ceil(durationMs / Math.max(1, this.frameIntervalMs)));
    const interval = steps > 1 ? durationMs / steps : 0;
    let previousBrightness = startBrightness;

    for (let step = 1; step <= steps; step += 1) {
      const progress = step / steps;
      const final = step === steps;
      const framePixels = final
        ? targetPixels.map(color => ({ ...color }))
        : startPixels.map((color, pixel) => interpolateRgb(color, targetPixels[pixel], progress));
      const frameBackground = final
        ? { ...options.background }
        : interpolateRgb(startBackground, options.background, progress);
      const brightness = Math.round(startBrightness + ((options.brightness - startBrightness) * progress));

      if (brightness !== previousBrightness) {
        await this.transport.setBrightness(brightness);
        previousBrightness = brightness;
        this._brightness = brightness;
        this._power = true;
        this.emit();
      }
      if (final && options.finalPackets) {
        await this.transport.sendPackets(options.finalPackets);
      } else {
        const frame = pixelsToFrame(framePixels, { speed: options.speed, background: frameBackground });
        const packets = [...encodeFingerSketch(frame).map(encodeBase64), options.activationPacket];
        await this.transport.sendPackets(packets);
      }
      this.litKelvin = undefined;
      this.renderedPixels = framePixels;
      this.renderedBackground = frameBackground;

      if (interval > 0 && !final) {
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    }
  }

  private activationFrom(snapshot: SnapshotDefinition): string {
    const activation = snapshot.packets.find(value => {
      const decoded = decodeBase64(value);
      return decoded[0] === 0x33 && decoded[1] === 0x05 && decoded[2] === 0x0a;
    });
    if (!activation) {
      throw new Error(`Snapshot ${snapshot.name} has no Finger Sketch activation packet`);
    }
    return activation;
  }

  private restoreInitialState(initialState?: PersistedControllerState): void {
    if (!initialState) {
      return;
    }
    if (initialState.schemaVersion !== 1
      || typeof initialState.power !== 'boolean'
      || !Number.isInteger(initialState.brightness)
      || initialState.brightness < 1
      || initialState.brightness > 100) {
      throw new Error('Invalid persisted controller state');
    }
    if (initialState.activeSnapshot) {
      const snapshot = this.requireSnapshot(initialState.activeSnapshot);
      this.pixels = frameToPixels(snapshot.frame, this.catalog.pixelCount);
      this.renderedPixels = this.pixels.map(color => ({ ...color }));
      this.speed = snapshot.frame.speed;
      this.background = { ...snapshot.frame.background };
      this.renderedBackground = { ...snapshot.frame.background };
      this.activationPacket = this.activationFrom(snapshot);
      this.litKelvin = snapshot.kelvin;
      this._activeSnapshot = snapshot.name;
    } else if (initialState.pixels) {
      if (initialState.pixels.length !== this.catalog.pixelCount
        || !initialState.pixels.every(color => this.validColor(color))
        || !Number.isInteger(initialState.speed)
        || !initialState.background
        || !this.validColor(initialState.background)
        || typeof initialState.activationPacket !== 'string') {
        throw new Error('Invalid persisted custom pixel state');
      }
      this.pixels = initialState.pixels.map(color => ({ ...color }));
      this.renderedPixels = this.pixels.map(color => ({ ...color }));
      this.speed = initialState.speed!;
      this.background = { ...initialState.background };
      this.renderedBackground = { ...initialState.background };
      this.activationPacket = initialState.activationPacket;
      this.litKelvin = undefined;
      this._activeSnapshot = undefined;
    }
    this._power = initialState.power;
    this._brightness = initialState.brightness;
  }

  private validColor(value: RgbColor): boolean {
    return [value.red, value.green, value.blue]
      .every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255);
  }

  private sameLayout(left: SnapshotDefinition, right: SnapshotDefinition): boolean {
    const leftPixels = frameToPixels(left.frame, this.catalog.pixelCount);
    const rightPixels = frameToPixels(right.frame, this.catalog.pixelCount);
    return sameColor(left.frame.background, right.frame.background)
      && leftPixels.every((color, pixel) => sameColor(color, rightPixels[pixel]));
  }

  private requireSnapshot(name: string): SnapshotDefinition {
    const snapshot = this.snapshots.get(name);
    if (!snapshot) {
      throw new Error(`Snapshot ${name} is not present in the catalog`);
    }
    return snapshot;
  }

  private validateZones(zones: readonly ZoneDefinition[]): void {
    const names = new Set<string>();
    const assigned = new Set<number>();
    for (const zone of zones) {
      if (!zone.name || names.has(zone.name)) {
        throw new Error(`Pixel zone names must be non-empty and unique: ${zone.name}`);
      }
      names.add(zone.name);
      if (zone.pixels.length === 0) {
        throw new Error(`Pixel zone ${zone.name} has no pixels`);
      }
      for (const pixel of zone.pixels) {
        if (!Number.isInteger(pixel) || pixel < 0 || pixel >= this.catalog.pixelCount) {
          throw new RangeError(`Pixel zone ${zone.name} contains invalid pixel ${pixel}`);
        }
        if (assigned.has(pixel)) {
          throw new Error(`Pixel ${pixel} belongs to more than one zone`);
        }
        assigned.add(pixel);
      }
    }
  }

  private refreshZoneStates(): void {
    for (const zone of this.zones.values()) {
      const colors = zone.pixels.map(pixel => this.pixels[pixel]);
      const onColor = colors.find(color => !sameColor(color, this.background));
      if (!onColor) {
        const previous = this.zoneStates.get(zone.name);
        this.zoneStates.set(zone.name, {
          on: false,
          hue: previous?.hue ?? 0,
          saturation: previous?.saturation ?? 0,
          brightness: previous?.brightness ?? 100,
        });
        continue;
      }
      const color = rgbToHsv(onColor);
      this.zoneStates.set(zone.name, {
        // Pixel colors are retained while the physical controller is off so
        // HomeKit has a useful brightness to restore on the next group wake.
        // The On characteristic must still reflect physical power, otherwise
        // an off group incorrectly appears as a collection of lit zones.
        on: this._power,
        hue: color.hue,
        saturation: color.saturation,
        brightness: Math.round(color.brightness * this._brightness / 100),
      });
    }
  }

  private emit(): void {
    const state = this.state;
    for (const listener of this.listeners) {
      listener(state);
    }
  }
}
