/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/ringtone.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RING_CYCLE_S, Ringtone, cyclesToSchedule } from './ringtone.ts';
import type { RingContext, RingEnv, RingtoneStatus } from './ringtone.ts';

// 偽の AudioContext。resume を許すか (自動再生の制限) と、作った発振器の数を覚える
class FakeContext {
	state: AudioContextState = 'suspended';
	currentTime = 10;
	destination = {} as AudioDestinationNode;
	closed = false;
	oscillators = 0;
	sinkId: string | null = null;
	onstatechange: ((ev: Event) => unknown) | null = null;
	private readonly allowed: () => boolean;
	private readonly hang: boolean;
	constructor(allowed: () => boolean, hang: boolean) {
		this.allowed = allowed;
		this.hang = hang;
	}
	createGain() {
		const param = { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {} };
		return { gain: param, connect() {} } as unknown as GainNode;
	}
	createOscillator() {
		this.oscillators++;
		return { frequency: { value: 0 }, connect() {}, start() {}, stop() {} } as unknown as OscillatorNode;
	}
	async setSinkId(id: string) {
		this.sinkId = id;
	}
	resume(): Promise<void> {
		if (this.allowed()) {
			// ブラウザと同じく、動き出したら statechange を出す
			if (this.state !== 'running') this.unblock();
			return Promise.resolve();
		}
		// Chrome は止められている間、resume を返さない
		return this.hang ? new Promise(() => {}) : Promise.resolve();
	}
	// ブラウザが音を許した (画面を操作した)
	unblock() {
		this.state = 'running';
		this.onstatechange?.(new Event('statechange'));
	}
	async close() {
		this.closed = true;
		this.state = 'closed';
	}
}

function env(opts: { allowed?: () => boolean; hang?: boolean } = {}) {
	const contexts: FakeContext[] = [];
	const intervals = new Map<number, () => void>();
	// 登録中の合図の待ち。外し忘れると積み上がるので、数で見る
	const gestures = new Set<() => void>();
	let seq = 0;
	const e: RingEnv = {
		createContext: () => {
			const c = new FakeContext(opts.allowed ?? (() => true), opts.hang ?? true);
			contexts.push(c);
			return c as unknown as RingContext;
		},
		setInterval: fn => {
			intervals.set(++seq, fn);
			return seq;
		},
		clearInterval: id => {
			if (id !== undefined) intervals.delete(id);
		},
		// resume を待つ上限はすぐに来る (テストを待たせない)
		setTimeout: fn => {
			queueMicrotask(fn);
			return ++seq;
		},
		onGesture: fn => {
			gestures.add(fn);
			return () => {
				gestures.delete(fn);
			};
		},
	};
	// 合図を 1 つ送る (登録中のものを全部呼ぶ)。登録が無ければ null
	const gesture = () => (gestures.size === 0 ? null : () => { for (const fn of [...gestures]) fn(); });
	return { env: () => e, contexts, intervals, gesture, waiting: () => gestures.size };
}

function track(r: Ringtone): RingtoneStatus[] {
	const seen: RingtoneStatus[] = [];
	r.onStatus(s => seen.push(s));
	return seen;
}

test('cyclesToSchedule fills two cycles ahead and never schedules in the past', () => {
	assert.deepEqual(cyclesToSchedule(0, 10), { starts: [10.05, 10.05 + RING_CYCLE_S], next: 10.05 + RING_CYCLE_S * 2 });
	// 前に組んだ続きから
	assert.deepEqual(cyclesToSchedule(16, 12).starts, [16]);
	// タイマーが大きく遅れて next が過去に残っても、今から組む (同時に何周も鳴らさない)
	const late = cyclesToSchedule(5, 100);
	assert.ok(late.starts.every(s => s >= 100), String(late.starts));
	assert.equal(late.starts.length, 2);
});

test('a ringtone rings through the chosen output and stops by closing its context', async () => {
	const h = env();
	const r = new Ringtone(h.env);
	const seen = track(r);
	await r.start('speaker-1');
	assert.equal(r.status, 'playing');
	const c = h.contexts[0];
	assert.equal(c.sinkId, 'speaker-1');
	assert.ok(c.oscillators > 0, 'tones are scheduled');
	assert.equal(h.intervals.size, 1);
	r.stop();
	assert.equal(r.status, 'off');
	assert.equal(c.closed, true);
	assert.equal(h.intervals.size, 0, 'no timer is left');
	assert.deepEqual(seen, ['playing', 'off']);
});

test('when the browser keeps audio off, it is blocked and rings once a gesture lets it', async () => {
	let allowed = false;
	const h = env({ allowed: () => allowed });
	const r = new Ringtone(h.env);
	// resume が返らなくても、待ち切らずに blocked にする
	await r.start(null);
	assert.equal(r.status, 'blocked');
	const c = h.contexts[0];
	assert.equal(c.oscillators, 0);
	assert.notEqual(h.gesture(), null, 'waits for a gesture');
	// ブラウザが許さない合図 (スマートフォンのタッチの押下など) の後も、待ち続ける
	h.gesture()!();
	assert.equal(r.status, 'blocked');
	assert.notEqual(h.gesture(), null, 'still waits after a gesture that did not unlock audio');
	// 許される合図で resume し直して、動き出したら鳴る。鳴り始めたら、もう待たない
	allowed = true;
	h.gesture()!();
	assert.equal(r.status, 'playing');
	assert.ok(c.oscillators > 0);
	assert.equal(h.gesture(), null, 'stops waiting for a gesture once ringing');
	r.stop();
	assert.equal(r.status, 'off');
});

test('a context that starts by itself later (statechange) rings, unless stopped first', async () => {
	const h = env({ allowed: () => false });
	const r = new Ringtone(h.env);
	await r.start(null);
	assert.equal(r.status, 'blocked');
	h.contexts[0].unblock();
	assert.equal(r.status, 'playing');
	r.stop();

	await r.start(null);
	const c = h.contexts[1];
	assert.equal(h.waiting(), 1);
	r.stop();
	assert.equal(h.waiting(), 0, 'stopping stops waiting for a gesture');
	c.unblock();
	assert.equal(r.status, 'off', 'a stopped ringtone does not start again');
	assert.equal(c.oscillators, 0);
});

test('stopping while waiting for resume or the output leaves nothing behind, and starting again restarts', async () => {
	const h = env();
	const r = new Ringtone(h.env);
	const p = r.start('speaker-1');
	r.stop();
	await p;
	assert.equal(r.status, 'off');
	assert.equal(h.contexts[0].closed, true);
	assert.equal(h.intervals.size, 0);

	await r.start('speaker-1');
	const seen = track(r);
	await r.start('speaker-2');
	assert.equal(r.status, 'playing');
	// 鳴らし直す間、off にしない (表示がちらつかない)
	assert.deepEqual(seen, []);
	assert.equal(h.contexts[1].closed, true, 'the previous ring is closed');
	assert.equal(h.contexts[2].sinkId, 'speaker-2');
	assert.equal(h.intervals.size, 1, 'one timer only');
	r.stop();
});

test('starting again while blocked keeps a single wait for a gesture', async () => {
	const h = env({ allowed: () => false });
	const r = new Ringtone(h.env);
	await r.start('speaker-1');
	await r.start('speaker-2');
	await r.start(null);
	assert.equal(r.status, 'blocked');
	assert.equal(h.waiting(), 1, 'the earlier waits are removed');
	r.stop();
	assert.equal(h.waiting(), 0);
});
