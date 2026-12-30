import assert from 'node:assert/strict';
import test from 'node:test';

import { GoveeLanClient, type AddressSource, type ControllerStatus, type GoveeLanMessage, type PowerConfirmOptions } from './lan.js';

/** A controller whose devStatus keeps reporting the old power state for a while. */
class LaggingClient extends GoveeLanClient {
  readonly sent: GoveeLanMessage[] = [];
  reads = 0;

  constructor(private readonly staleReads: number, private readonly physical: boolean, options: PowerConfirmOptions) {
    super('192.0.2.1', { close() {} } as never, options);
  }

  override async send(message: GoveeLanMessage): Promise<void> {
    this.sent.push(message);
  }

  override async readPower(): Promise<boolean> {
    this.reads += 1;
    return this.reads <= this.staleReads ? !this.physical : this.physical;
  }
}

test('waits out a controller that still reports on after off, resending as it goes', async () => {
  const confirmed: Array<[boolean, number]> = [];
  const client = new LaggingClient(6, false, {
    confirmMs: 1000,
    resendMs: 50,
    pollMs: 20,
    onConfirmed: (on, _elapsed, sends) => confirmed.push([on, sends]),
  });
  await client.setPower(false);
  assert.equal(client.reads, 7);
  assert.ok(client.sent.length >= 2, `expected a resend, got ${client.sent.length}`);
  assert.ok(client.sent.every(message => message.msg.cmd === 'turn' && message.msg.data.value === 0));
  assert.deepEqual(confirmed, [[false, client.sent.length]]);
});

test('confirms on the first readback without resending when the controller agrees', async () => {
  const client = new LaggingClient(0, true, { confirmMs: 1000, resendMs: 500, pollMs: 20 });
  await client.setPower(true);
  assert.equal(client.reads, 1);
  assert.equal(client.sent.length, 1);
});

test('reports failure only after the whole confirmation window', async () => {
  const client = new LaggingClient(Number.POSITIVE_INFINITY, false, { confirmMs: 200, resendMs: 60, pollMs: 20 });
  const started = Date.now();
  await assert.rejects(client.setPower(false), /power off not confirmed within 200 ms \(\d+ sends\)/);
  assert.ok(Date.now() - started >= 200);
  assert.ok(client.sent.length >= 2);
});

/** Answers devStatus from a script; `undefined` is a lost packet. The last entry repeats. */
class ScriptedClient extends GoveeLanClient {
  readonly sent: GoveeLanMessage[] = [];
  reads = 0;

  constructor(private readonly answers: Array<ControllerStatus | undefined>, options: PowerConfirmOptions = {}, address: string | AddressSource = '192.0.2.1') {
    super(address, { close() {} } as never, { pollMs: 2, settleMs: 40, ...options });
  }

  override async send(message: GoveeLanMessage): Promise<void> {
    this.sent.push(message);
  }

  override async readStatus(): Promise<ControllerStatus> {
    const answer = this.answers[Math.min(this.reads, this.answers.length - 1)];
    this.reads += 1;
    if (!answer) throw new Error('timed out');
    return answer;
  }

  commands() {
    return this.sent.map(message => message.msg.cmd);
  }
}

test('ready asks again after a lost packet, and searches only when the controller stays quiet', async () => {
  const calls: string[] = [];
  const source: AddressSource = {
    async resolve() { calls.push('resolve'); return '192.0.2.1'; },
    forget() { calls.push('forget'); },
  };
  await new ScriptedClient([undefined, { power: true }], {}, source).ready();
  assert.deepEqual(calls, ['resolve']);
  await new ScriptedClient([undefined], {}, source).ready();
  assert.deepEqual(calls, ['resolve', 'resolve', 'forget', 'resolve']);
  await assert.rejects(new ScriptedClient([undefined]).ready(), /not answering/);
});

test('settle repeats a lost final brightness until the controller shows it', async () => {
  const client = new ScriptedClient([{ power: true, brightness: 9 }, undefined, { power: true, brightness: 5 }]);
  await client.settle(5);
  assert.deepEqual(client.commands(), ['brightness', 'brightness', 'brightness']);
});

test('settle sends the white LEDs at least twice, because devStatus cannot show them', async () => {
  const client = new ScriptedClient([{ power: true, brightness: 5 }]);
  await client.settle(5, 2700);
  assert.deepEqual(client.commands(), ['brightness', 'colorwc', 'brightness', 'colorwc']);
});

test('settle turns on lights that were switched off outside the plugin', async () => {
  const client = new ScriptedClient([{ power: false, brightness: 50 }, { power: true, brightness: 50 }]);
  await client.settle(50);
  assert.deepEqual(client.commands(), ['brightness', 'brightness', 'turn']);
});

test('settle fails when the controller goes silent, but only reports a brightness it refuses', async () => {
  await assert.rejects(new ScriptedClient([undefined]).settle(50), /stopped answering/);
  const mismatches: unknown[] = [];
  await new ScriptedClient([{ power: true, brightness: 48 }], { onMismatch: (...values) => mismatches.push(values) }).settle(50);
  assert.deepEqual(mismatches, [[50, 48]]);
});
