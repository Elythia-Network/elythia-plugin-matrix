/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// マイクの音を RNNoise でノイズ除去する (Elythia-Network/elythia#4496)。自分の端末で、
// LiveKit が暗号化して送る前にかける。**通話でノイズ除去を使うときに初めて読み込む**
// (call.ts から動的に import する)。WASM (約 150KB) も、そのときに取りに行く。

import { RnnoiseWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import workletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import wasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import simdUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';

// WASM はタブで 1 回だけ取りに行く。失敗したら、次は取り直す
let wasm: Promise<ArrayBuffer> | null = null;

function loadWasm(): Promise<ArrayBuffer> {
	wasm ??= (async () => {
		const binary = await loadRnnoise({ url: wasmUrl, simdUrl });
		// ライブラリは応答の status を見ない。作り直して消えたファイル (404 や SPA の HTML) を
		// そのまま渡すと、worklet は黙って無音を出す
		if (!WebAssembly.validate(binary)) throw new Error('RNNoise の WebAssembly を読み込めませんでした');
		return binary;
	})().catch((err: unknown) => {
		wasm = null;
		throw err;
	});
	return wasm;
}

// 利用者の操作が無いと、resume() は許されるまで終わらない。待ち続けると参加が終わらない
async function resumeOrThrow(ctx: AudioContext): Promise<void> {
	if (ctx.state === 'running') return;
	let timer = 0;
	await Promise.race([ctx.resume(), new Promise(r => {
		timer = window.setTimeout(r, 500);
	})]).finally(() => window.clearTimeout(timer));
	// resume() の間に state は変わる (TypeScript は最初の判定で絞り込んでしまう)
	if ((ctx.state as AudioContextState) !== 'running') throw new Error('音声の処理を始められませんでした');
}

/**
 * A LiveKit audio processor that runs the microphone through RNNoise.
 *
 * RNNoise は 48kHz を前提にするので、LiveKit の AudioContext (端末の既定の周波数) は
 * 使わず、48kHz の自前の AudioContext で処理する。
 */
export class RnnoiseProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
	readonly name = 'rnnoise';
	processedTrack?: MediaStreamTrack;
	private ctx: AudioContext | null = null;
	private source: MediaStreamAudioSourceNode | null = null;
	private node: RnnoiseWorkletNode | null = null;
	private destroyed = false;

	/**
	 * @param onFailed called when the worklet throws (processorerror) or a
	 * restart fails. 読み込んだ WASM の初期化に worklet の中で失敗しても、ライブラリは
	 * 知らせない (無音になる)。WASM の中身は、渡す前にメインスレッドで確かめている
	 */
	constructor(private readonly onFailed: () => void = () => {}) {}

	async init(opts: AudioProcessorOptions): Promise<void> {
		const binary = await loadWasm();
		// マイクを切り替えたとき (restart) も同じ AudioContext を使う。作り直すと、利用者の
		// 操作の無いときに作った AudioContext は止まったまま (音が出ない) になりうる
		const ctx = this.ctx ?? new AudioContext({ sampleRate: 48_000 });
		this.ctx = ctx;
		try {
			this.assertAlive();
			if (this.node == null) {
				await ctx.audioWorklet.addModule(workletUrl);
				this.assertAlive();
				const node = new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: binary });
				// RNNoise は 1ch だけを処理する。2ch のマイクは入力の時点で 1ch にまとめる
				node.channelCount = 1;
				node.channelCountMode = 'explicit';
				node.onprocessorerror = () => this.onFailed();
				this.node = node;
				// 着信などで止められたら、戻す (LiveKit はこの AudioContext を知らない)
				ctx.onstatechange = () => {
					if (ctx.state !== 'running' && ctx.state !== 'closed') void ctx.resume().catch(() => {});
				};
			}
			this.source = ctx.createMediaStreamSource(new MediaStream([opts.track]));
			const dest = ctx.createMediaStreamDestination();
			this.source.connect(this.node);
			this.node.disconnect();
			this.node.connect(dest);
			await resumeOrThrow(ctx);
			this.assertAlive();
			this.processedTrack = dest.stream.getAudioTracks()[0];
		} catch (err) {
			await this.destroy();
			throw err;
		}
	}

	// LiveKit が自分で呼ぶ (マイクが抜けた、アプリが前面に戻った、など)。失敗すると、この
	// 処理は破棄され、送る音は止めたトラックのまま無音になるので、呼んだ側に戻してもらう
	async restart(opts: AudioProcessorOptions): Promise<void> {
		this.disconnectSource();
		try {
			await this.init(opts);
		} catch (err) {
			this.onFailed();
			throw err;
		}
	}

	async destroy(): Promise<void> {
		this.destroyed = true;
		this.disconnectSource();
		this.node?.destroy();
		this.node?.disconnect();
		this.node = null;
		const ctx = this.ctx;
		this.ctx = null;
		if (ctx != null && ctx.state !== 'closed') await ctx.close();
	}

	// 待っている間に破棄された (トラックが止まった)。作った AudioContext を残さない
	private assertAlive(): void {
		if (this.destroyed) throw new Error('RNNoise の処理は破棄されました');
	}

	private disconnectSource(): void {
		this.source?.disconnect();
		this.source = null;
		this.processedTrack?.stop();
		this.processedTrack = undefined;
	}
}
