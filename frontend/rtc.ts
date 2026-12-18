/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話 (MatrixRTC) のうち、LiveKit を使わない部分: SFU の見つけ方と、参加者の一覧
// (Elythia-Network/elythia#4488)。livekit-client は通話に入るときに初めて読む (call.ts)。

import { selectLivekitTransport } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { MatrixClient } from 'matrix-js-sdk';

/** The LiveKit SFU a call connects to. */
export type CallTransport = {
	type: string;
	/** The WebSocket URL of the SFU (wss). */
	url: string;
};

/**
 * Picks the transport to use from what the homeserver advertises, or null.
 * **wss の URL を持つものだけを使う。** 画面は https なので、ws:// にはつなげない。
 * URL を持たない旧形式 (livekit_service_url だけ) は、まだ扱わない (#4491)。
 */
export function pickTransport(transports: unknown[]): CallTransport | null {
	const t = selectLivekitTransport(transports as Parameters<typeof selectLivekitTransport>[0]) as Record<string, unknown> | undefined;
	if (t == null || typeof t.url !== 'string' || !t.url.startsWith('wss://')) return null;
	return { type: String(t.type), url: t.url };
}

/**
 * Finds the SFU the homeserver advertises (/_matrix/client/v1/rtc/transports),
 * or null when it has none.
 */
export async function findCallTransport(client: MatrixClient): Promise<CallTransport | null> {
	try {
		return pickTransport(await client.getRTCTransports());
	} catch {
		// エンドポイントが無い (404) homeserver は、通話に対応していない
		return null;
	}
}
