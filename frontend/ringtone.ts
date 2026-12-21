/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 着信音 (Elythia-Network/elythia#4507)。DM の呼び出しが鳴っている間だけ鳴らす。音は
// WebAudio で作り、音のファイルは持たない (読み込みも CSP の緩和も要らない)。
//
// **ブラウザが音を止めていれば、すぐには鳴らせない。** 自動再生の制限で、そのタブを一度も
// 操作していないと AudioContext が動かない。Chrome はそのとき resume() を返さずに保留する
// ので、待ち切らずに 'blocked' にし、動き出したら (画面を操作したら) 鳴らし始める。
//
// vue を import しない (単体で試せるように)。状態は onStatus で知らせる。

/** What the ringtone is doing: silent, ringing, or kept silent by the browser. */
export type RingtoneStatus = 'off' | 'playing' | 'blocked';

/** One tone of a ring cycle, in seconds from the start of the cycle. */
export type RingTone = { at: number; length: number };

/** The length of one ring cycle, in seconds. */
export const RING_CYCLE_S = 3;

/** The tones of one cycle: two short rings, then silence until the next cycle. */
export const RING_TONES: readonly RingTone[] = [
	{ at: 0, length: 0.4 },
	{ at: 0.6, length: 0.4 },
];

// 2 つの音を重ねる (電話の呼び出し音でよく使われる組)
const FREQUENCIES = [440, 480];
const VOLUME = 0.08;
// 音の頭と尻を、ぷつっと鳴らさないための傾き
const RAMP_S = 0.02;
// resume() を待つ上限。Chrome は止められている間、返さない
const RESUME_WAIT_MS = 300;
// 最初の周を、今より少し後に置く (組む間に過ぎないように)
const LEAD_S = 0.05;

/**
 * The start times of the cycles to schedule now: from `next` (but never in the
 * past) until two cycles ahead of `now`. Returns them and the next start.
 * タイマーが遅れて next が過去に残っても、過去の時刻に何周も組んで同時に鳴らさない。
 */
export function cyclesToSchedule(next: number, now: number, cycle = RING_CYCLE_S): { starts: number[]; next: number } {
	let t = Math.max(next, now + LEAD_S);
	const starts: number[] = [];
	while (t < now + cycle * 2) {
		starts.push(t);
		t += cycle;
	}
	return { starts, next: t };
}

/** The parts of AudioContext the ringtone uses. */
export type RingContext = Pick<AudioContext, 'state' | 'currentTime' | 'destination' | 'createGain' | 'createOscillator' | 'resume' | 'close'> & {
	setSinkId?: (id: string) => Promise<void>;
	onstatechange: ((this: AudioContext, ev: Event) => unknown) | null;
};

/** What the ringtone needs from the browser (replaced in the tests). */
export type RingEnv = {
	createContext(): RingContext;
	setInterval(fn: () => void, ms: number): number;
	clearInterval(id: number | undefined): void;
	setTimeout(fn: () => void, ms: number): number;
	/** Calls `fn` on every user gesture (a key, a click, a touch) until stopped, and returns how to stop. */
	onGesture(fn: () => void): () => void;
};

function browserEnv(): RingEnv {
	return {
		createContext: () => new AudioContext() as unknown as RingContext,
		setInterval: (fn, ms) => window.setInterval(fn, ms),
		clearInterval: id => window.clearInterval(id),
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		// ブラウザが音を許す操作は、キー・マウスの押下・タッチを離したとき (タッチの押下は
		// 数えない)。**1 回で外さない。** 許されない合図で外すと、それきり鳴らない。外すのは
		// 鳴り始めたときと止めたとき (戻り値)
		onGesture: fn => {
			const events = ['keydown', 'pointerdown', 'pointerup', 'touchend', 'click'] as const;
			const h = (): void => fn();
			for (const ev of events) window.addEventListener(ev, h, { capture: true });
			return () => {
				for (const ev of events) window.removeEventListener(ev, h, { capture: true });
			};
		},
	};
}

/** A ringtone that rings until stopped. One per tab (see `ringtone`). */
export class Ringtone {
	private ctx: RingContext | null = null;
	private timer: number | undefined;
	private next = 0;
	// 始め直すたびに進める。待っている間に止められた (始め直された) 古い起動は、何もしない
	private generation = 0;
	private stopGesture: (() => void) | null = null;
	private listeners = new Set<(s: RingtoneStatus) => void>();
	status: RingtoneStatus = 'off';
	private readonly env: () => RingEnv;

	constructor(env: () => RingEnv = browserEnv) {
		this.env = env;
	}

	/** Registers a callback for status changes, and returns how to unregister it. */
	onStatus(fn: (s: RingtoneStatus) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private setStatus(s: RingtoneStatus): void {
		if (this.status === s) return;
		this.status = s;
		for (const fn of this.listeners) fn(s);
	}

	/**
	 * Starts ringing through `sinkId` (null: the default output) where the
	 * browser can choose the output. Starting again restarts with the new output.
	 */
	async start(sinkId: string | null): Promise<void> {
		// 鳴らし直すときは、状態を一度 off にしない (表示がちらつく)
		this.halt();
		const gen = ++this.generation;
		const env = this.env();
		let c: RingContext;
		try {
			c = env.createContext();
		} catch (err) {
			console.warn('[matrix] could not play the ringtone', err);
			this.setStatus('blocked');
			return;
		}
		this.ctx = c;
		if (sinkId != null && typeof c.setSinkId === 'function') {
			// 選んだスピーカーを使えなければ、既定で鳴らす
			await c.setSinkId(sinkId).catch(() => {});
			if (gen !== this.generation) return;
		}
		const ring = (): void => {
			if (gen !== this.generation || this.timer !== undefined) return;
			this.stopGesture?.();
			this.stopGesture = null;
			this.setStatus('playing');
			this.next = 0;
			this.ahead(c);
			this.timer = env.setInterval(() => this.ahead(c), RING_CYCLE_S * 1000);
		};
		// 動き出したら鳴らす (画面を操作して、ブラウザが音を許したとき)
		c.onstatechange = () => {
			if (c.state === 'running') ring();
		};
		await Promise.race([
			c.resume().catch(() => {}),
			new Promise<void>(r => env.setTimeout(r, RESUME_WAIT_MS)),
		]);
		if (gen !== this.generation) return;
		if (c.state === 'running') {
			ring();
			return;
		}
		this.setStatus('blocked');
		this.stopGesture = env.onGesture(() => {
			if (gen === this.generation) void c.resume().catch(() => {});
		});
	}

	private ahead(c: RingContext): void {
		const { starts, next } = cyclesToSchedule(this.next, c.currentTime);
		this.next = next;
		for (const s of starts) scheduleCycle(c, s);
	}

	/** Stops ringing. */
	stop(): void {
		this.halt();
		this.setStatus('off');
	}

	private halt(): void {
		this.generation++;
		this.env().clearInterval(this.timer);
		this.timer = undefined;
		this.stopGesture?.();
		this.stopGesture = null;
		const c = this.ctx;
		this.ctx = null;
		if (c != null) {
			c.onstatechange = null;
			void c.close().catch(() => {});
		}
	}
}

function scheduleCycle(c: RingContext, start: number): void {
	const gain = c.createGain();
	gain.gain.value = 0;
	gain.connect(c.destination);
	for (const t of RING_TONES) {
		const from = start + t.at;
		const to = from + t.length;
		gain.gain.setValueAtTime(0, from);
		gain.gain.linearRampToValueAtTime(VOLUME, from + RAMP_S);
		gain.gain.setValueAtTime(VOLUME, to - RAMP_S);
		gain.gain.linearRampToValueAtTime(0, to);
	}
	for (const f of FREQUENCIES) {
		const osc = c.createOscillator();
		osc.frequency.value = f;
		osc.connect(gain);
		osc.start(start);
		osc.stop(start + RING_CYCLE_S);
	}
}

/** The ringtone of this tab. */
export const ringtone = new Ringtone();
