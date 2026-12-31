import { createSocket, type Socket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

export const GOVEE_CONTROL_PORT = 4003;

export interface GoveeLanMessage {
  msg: {
    cmd: string;
    data: Record<string, unknown>;
  };
}

export function ptRealMessage(packets: readonly string[]): GoveeLanMessage {
  return { msg: { cmd: 'ptReal', data: { command: [...packets] } } };
}

export function brightnessMessage(value: number): GoveeLanMessage {
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new RangeError('Brightness must be an integer from 0 through 100');
  }
  return { msg: { cmd: 'brightness', data: { value } } };
}

/**
 * Lights the controller's own white LEDs at a colour temperature. The colour is
 * all zero, as in the `colorwc` command tested on the H706A (MER-1652): a
 * nonzero `colorTemInKelvin` selects the white LEDs and leaves brightness as is.
 */
export function colorTemperatureMessage(kelvin: number): GoveeLanMessage {
  if (!Number.isInteger(kelvin) || kelvin < 2000 || kelvin > 9000) {
    throw new RangeError('Colour temperature must be a whole number of kelvin from 2000 through 9000');
  }
  return { msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: kelvin } } };
}

export function powerMessage(on: boolean): GoveeLanMessage {
  return { msg: { cmd: 'turn', data: { value: on ? 1 : 0 } } };
}

export interface ControllerStatus {
  power: boolean;
  brightness?: number;
}

export interface AddressSource {
  resolve(): Promise<string>;
  forget(): void;
}

export interface PowerConfirmOptions {
  /** How long to wait for devStatus to report the commanded power state. */
  confirmMs?: number;
  /** Resend `turn` this often while the controller still reports the old state. */
  resendMs?: number;
  /** Delay between devStatus readbacks after the first (150 ms) one. */
  pollMs?: number;
  /** Called once the controller reports the commanded state. */
  onConfirmed?: (on: boolean, elapsedMs: number, sends: number) => void;
  /** How long `settle` waits for devStatus to report the commanded brightness. */
  settleMs?: number;
  /** Called when the controller answers but keeps reporting another brightness. */
  onMismatch?: (wanted: number, reported?: number) => void;
}

export class GoveeLanClient {
  private readonly socket: Socket;

  constructor(
    private readonly address: string | AddressSource,
    socket?: Socket,
    private readonly power: PowerConfirmOptions = {},
  ) {
    this.socket = socket ?? createSocket('udp4');
  }

  private async locate(): Promise<string> {
    return typeof this.address === 'string' ? this.address : this.address.resolve();
  }

  async send(message: GoveeLanMessage): Promise<void> {
    const address = await this.locate();
    const payload = Buffer.from(JSON.stringify(message));
    await new Promise<void>((resolve, reject) => {
      this.socket.send(payload, GOVEE_CONTROL_PORT, address, error => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  sendPackets(packets: readonly string[]): Promise<void> {
    return this.send(ptRealMessage(packets));
  }

  setBrightness(value: number): Promise<void> {
    return this.send(brightnessMessage(value));
  }

  setColorTemperature(kelvin: number): Promise<void> {
    return this.send(colorTemperatureMessage(kelvin));
  }

  async readPower(): Promise<boolean> {
    return (await this.readStatus()).power;
  }

  /** Resolves once the controller answers; rejects if it can't be reached. */
  async ready(): Promise<void> {
    await this.locate();
    for (let tries = 0; tries < 3; tries += 1) {
      try {
        await this.readStatus();
        return;
      } catch { /* Ask again: single packets do get lost. */ }
    }
    if (typeof this.address === 'string') {
      throw new Error(`Govee controller at ${this.address} is not answering`);
    }
    // It may have moved to another address.
    this.address.forget();
    await this.locate();
  }

  /**
   * LAN commands are never acknowledged, so the last ones of a fade can be lost.
   * Repeat the final state until devStatus shows it.
   */
  async settle(brightness: number, kelvin?: number): Promise<void> {
    const { settleMs = 10000, pollMs = 500 } = this.power;
    const started = Date.now();
    let status: ControllerStatus | undefined;
    let sends = 0;
    do {
      await this.setBrightness(brightness);
      if (kelvin !== undefined) await this.setColorTemperature(kelvin);
      if (status?.power === false) await this.send(powerMessage(true));
      sends += 1;
      await new Promise(resolve => setTimeout(resolve, sends === 1 ? Math.min(150, pollMs) : pollMs));
      status = await this.readStatus().catch(() => undefined);
      // devStatus can't tell white LEDs from a frame, so send `colorwc` at least twice.
      if (status?.power && status.brightness === brightness && (kelvin === undefined || sends >= 2)) return;
    } while (Date.now() - started < settleMs);
    if (!status) throw new Error('Govee controller stopped answering during the change');
    if (!status.power) throw new Error('Govee controller reports it is off');
    // It is listening, so another round would change nothing.
    this.power.onMismatch?.(brightness, status.brightness);
  }

  async readStatus(): Promise<ControllerStatus> {
    const address = await this.locate();
    return new Promise((resolve, reject) => {
      const sockets: Socket[] = [];
      let done = false;
      const finish = (error?: Error, status?: ControllerStatus) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const socket of sockets) {
          try { socket.close(); } catch { /* unbound */ }
        }
        if (error) reject(error);
        else resolve(status!);
      };
      const timer = setTimeout(() => finish(new Error('Govee status readback timed out')), 900);
      for (const iface of Object.values(networkInterfaces()).flat()) {
        if (!iface || iface.internal || iface.family !== 'IPv4') continue;
        const receiver = createSocket({ type: 'udp4', reuseAddr: true });
        sockets.push(receiver);
        receiver.on('error', () => {});
        receiver.on('message', (packet, remote) => {
          if (remote.address !== address) return;
          try {
            const message = JSON.parse(packet.toString()).msg;
            if (message?.cmd === 'devStatus' && [0, 1].includes(message.data?.onOff)) {
              finish(undefined, { power: message.data.onOff === 1, brightness: message.data.brightness });
            }
          } catch { /* Ignore unrelated or malformed responses. */ }
        });
        receiver.bind(4002, iface.address, () => {
          if (done) return;
          receiver.send(Buffer.from(JSON.stringify({ msg: { cmd: 'devStatus', data: {} } })), GOVEE_CONTROL_PORT, address, () => {});
        });
      }
    });
  }

  async setPower(on: boolean): Promise<void> {
    // The controller can keep answering devStatus with its previous power state
    // for a while after `turn`, most of all straight after a fade has sent it a
    // stream of frames. Every sunrise off read back "on" three times within about
    // a second, yet the controller was found off minutes later (MER-1551). So
    // poll for the new state over a window, resending `turn` as we go, instead
    // of giving up after three back-to-back tries.
    const { confirmMs = 15000, resendMs = 3000, pollMs = 500 } = this.power;
    const started = Date.now();
    let nextSend = started;
    let sends = 0;
    let delay = 150;
    let lastError: unknown;
    for (;;) {
      if (Date.now() >= nextSend) {
        nextSend = Date.now() + resendMs;
        try {
          await this.send(powerMessage(on));
          sends += 1;
        } catch (error) {
          lastError = error;
        }
      }
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = pollMs;
      try {
        if (await this.readPower() === on) {
          this.power.onConfirmed?.(on, Date.now() - started, sends);
          return;
        }
        lastError = new Error('Controller still reports the previous power state');
      } catch (error) {
        lastError = error;
      }
      if (Date.now() - started >= confirmMs) {
        break;
      }
    }
    throw new Error(`Govee power ${on ? 'on' : 'off'} not confirmed within ${confirmMs} ms (${sends} sends): ${String(lastError)}`);
  }

  close(): void {
    this.socket.close();
  }
}
