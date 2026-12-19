/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話 (MatrixRTC) のうち、LiveKit を使わない部分: SFU の見つけ方 (Elythia-Network/elythia#4488)。
// livekit-client は通話に入るときに初めて読む (call.ts)。

import type { MatrixClient } from 'matrix-js-sdk';
import { advertisedServiceUrls, pickTransport, wellKnownHost } from './sfu.js';
import type { CallTransport } from './sfu.js';

export type { CallTransport } from './sfu.js';

// .well-known を待つ上限。応答しないサーバーで、通話の欄がいつまでも決まらないようにする
const WELL_KNOWN_TIMEOUT_MS = 10_000;

/**
 * Finds the SFU the homeserver advertises, or null when it has none: the
 * transports endpoint (MSC4143), else `org.matrix.msc4143.rtc_foci` in the
 * client `.well-known` of the server name (#4491). matrix.org advertises its
 * SFU only in the latter.
 */
export async function findCallTransport(client: MatrixClient): Promise<CallTransport | null> {
	try {
		const t = pickTransport(await client.getRTCTransports());
		if (t != null) return t;
	} catch {
		// エンドポイントが無い (404) homeserver は、.well-known を見る
	}
	const server = client.getDomain();
	if (server == null) return null;
	const w = await readWellKnown(server);
	return w.kind === 'foci' ? pickTransport(w.foci) : null;
}

// サーバー名の .well-known の rtc_foci。無い (404 か、項目が無い) のと、読めなかったのとを分ける
type WellKnownFoci = { kind: 'foci'; foci: unknown[] } | { kind: 'none' } | { kind: 'error' };

async function readWellKnown(server: string): Promise<WellKnownFoci> {
	try {
		const res = await window.fetch(`https://${wellKnownHost(server)}/.well-known/matrix/client`, { signal: AbortSignal.timeout(WELL_KNOWN_TIMEOUT_MS) });
		if (res.status === 404) return { kind: 'none' };
		if (!res.ok) return { kind: 'error' };
		const foci = (await res.json() as Record<string, unknown> | null)?.['org.matrix.msc4143.rtc_foci'];
		return Array.isArray(foci) ? { kind: 'foci', foci } : { kind: 'none' };
	} catch {
		return { kind: 'error' };
	}
}

// 通話の間に何度も聞かないよう、サーバーごとに覚える (ページを開き直すまで)
const advertisedCache = new Map<string, Promise<string[] | null>>();

/**
 * The JWT services (`livekit_service_url`) that `server` advertises in its
 * `.well-known`, or null when it has no `rtc_foci` at all. When the
 * `.well-known` cannot be read, an empty list: no service is trusted.
 * **読めないときは、広告が無いのと同じにしない。** 相手のサーバーの一時的な障害だけで、
 * 印に書かれた任意の先へトークンを渡すことになる。読めなかった結果は覚えない
 */
export function advertisedServices(server: string): Promise<string[] | null> {
	const cached = advertisedCache.get(server);
	if (cached != null) return cached;
	const p = readWellKnown(server).then(w => {
		if (w.kind === 'error') {
			advertisedCache.delete(server);
			return [];
		}
		// rtc_foci があれば、旧形式が 1 つも無くても「広告している」(どの service も信頼しない)
		return w.kind === 'foci' ? advertisedServiceUrls(w.foci) : null;
	});
	advertisedCache.set(server, p);
	return p;
}

/**
 * Like advertisedServices, but for our own homeserver also counts what its
 * transports endpoint advertises: a homeserver may advertise its SFU only there.
 * **自分の homeserver の利用者が、広告の無いのを利用できないようにする。** エンドポイントは
 * 認証が要るので、ほかの homeserver の分は読めない (.well-known だけで判断する)
 */
export async function advertisedServicesFor(client: MatrixClient, server: string): Promise<string[] | null> {
	const wellKnown = await advertisedServices(server);
	if (server !== client.getDomain()) return wellKnown;
	let transports: unknown[];
	try {
		transports = await client.getRTCTransports();
	} catch (err) {
		// エンドポイントが無いなら、.well-known だけで判断する。一時的な失敗なら、何も信頼しない
		if ((err as { httpStatus?: number }).httpStatus === 404) return wellKnown;
		return wellKnown ?? [];
	}
	return [...advertisedServiceUrls(transports), ...(wellKnown ?? [])];
}
