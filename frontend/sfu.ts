/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// LiveKit の SFU の選び方と、トークンの取り方 (Elythia-Network/elythia#4491)。
// Element Call (sdk/src/media-backend/livekit/auth) に合わせる。
//
// transport には 2 つの形がある:
// - 新しい形 (MSC4195): SFU の wss の `url`。トークンは自分の homeserver の
//   /rtc/livekit/get_token で取る (client-server API)。相手の homeserver の SFU なら、
//   server_name を付けて、自分の homeserver に連合で取ってきてもらう
// - 旧形式: lk-jwt-service の `livekit_service_url`。トークンは OpenID のトークンを
//   渡して、その service から直接取る。matrix.org は今もこちらだけを広告している
//
// このファイルは SDK を読み込まない (node --test で試す)。

import type { IOpenIDToken } from 'matrix-js-sdk';
import type { LivekitGetTokenRequest, LivekitGetTokenResponse } from 'matrix-js-sdk/lib/matrixrtc/index.js';

/** A LiveKit transport, as advertised by a homeserver or published in a membership. */
export type CallTransport = {
	type: string;
	/** The WebSocket URL of the SFU (wss). */
	url?: string;
	/** The base URL of the LiveKit JWT service (https), for the OpenID flow. */
	livekit_service_url?: string;
	/** The homeserver that operates the SFU at `url`. */
	server_name?: string;
};

/** How a token for an SFU is obtained. */
export type SfuAuth =
	| { kind: 'csApi'; url: string; serverName: string }
	| { kind: 'openID'; serviceUrl: string };

/** Our own membership, as the JWT service wants it. */
export type OwnIdentity = { userId: string; deviceId: string; memberId: string };

const TRANSPORT_TYPES = ['m.livekit', 'livekit'];

/**
 * Picks the transport to use from a list (advertised or published), or null.
 * Prefers `m.livekit` over `livekit`, like the SDK's selectLivekitTransport.
 * **使えない URL は落とす。** 画面は https なので、SFU は wss、JWT service は https
 * でないとつなげない。どちらも残らなければ使わない。
 */
export function pickTransport(transports: unknown): CallTransport | null {
	if (!Array.isArray(transports)) return null;
	for (const type of TRANSPORT_TYPES) {
		for (const t of transports) {
			const usable = usableTransport(t);
			if (usable != null && usable.type === type) return usable;
		}
	}
	return null;
}

function usableTransport(t: unknown): CallTransport | null {
	if (typeof t !== 'object' || t == null) return null;
	const o = t as Record<string, unknown>;
	if (typeof o.type !== 'string' || !TRANSPORT_TYPES.includes(o.type)) return null;
	const out: CallTransport = { type: o.type };
	if (typeof o.url === 'string' && o.url.startsWith('wss://')) {
		out.url = o.url;
		if (typeof o.server_name === 'string' && o.server_name !== '') out.server_name = o.server_name;
	}
	if (typeof o.livekit_service_url === 'string' && o.livekit_service_url.startsWith('https://')) {
		out.livekit_service_url = o.livekit_service_url.replace(/\/+$/, '');
	}
	return out.url == null && out.livekit_service_url == null ? null : out;
}

/**
 * Chooses how to get a token for `transport`, published by a member of
 * `senderServer`. With both kinds of URL, the client-server API is used when
 * `csApiUsable`, like Element Call.
 */
export function chooseAuth(transport: CallTransport, senderServer: string, csApiUsable: boolean): SfuAuth | null {
	const csApi = transport.url != null ? { kind: 'csApi' as const, url: transport.url, serverName: transport.server_name ?? senderServer } : null;
	const openID = transport.livekit_service_url != null ? { kind: 'openID' as const, serviceUrl: transport.livekit_service_url } : null;
	if (csApi != null && (csApiUsable || openID == null)) return csApi;
	return openID;
}

/**
 * A key for the way a token is obtained. Members whose transports give the same
 * key share one subscriber connection. **同じキーなら同じ LiveKit のルームだが、逆は
 * 成り立たない。** 同じ lk-jwt-service の url と livekit_service_url は、別のキーで同じ
 * ルームに行き着く。ルームの重複は、トークンの中身 (tokenTarget) で除く。
 */
export function authKey(auth: SfuAuth): string {
	return JSON.stringify(auth.kind === 'csApi' ? ['csApi', auth.url, auth.serverName] : ['openID', auth.serviceUrl]);
}

/** The server name part of a Matrix user ID. */
export function serverOf(userId: string): string {
	return userId.slice(userId.indexOf(':') + 1);
}

/**
 * The LiveKit room a token admits to, and our name there, read from the JWT
 * payload (`video.room` and `sub`), or null when it cannot be read.
 */
export function tokenTarget(url: string, jwt: string): { room: string; identity: string } | null {
	try {
		const part = jwt.split('.')[1];
		if (part == null) return null;
		const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)))) as { sub?: unknown; video?: { room?: unknown } };
		if (typeof json.sub !== 'string' || typeof json.video?.room !== 'string') return null;
		return { room: `${sameUrl(url)}\n${json.video.room}`, identity: json.sub };
	} catch {
		return null;
	}
}

// URL の書き方の違い (大文字のホスト名、既定のポート、末尾の /) をそろえる
function sameUrl(url: string): string {
	try {
		const u = new URL(url);
		return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
	} catch {
		return url;
	}
}

/**
 * The host to fetch the client `.well-known` of a server name from: the server
 * name without its port (the client discovery uses the hostname).
 */
export function wellKnownHost(server: string): string {
	if (server.startsWith('[')) return server.slice(0, server.indexOf(']') + 1);
	return server.split(':')[0];
}

/** The JWT services (`livekit_service_url`) among the `rtc_foci` of a `.well-known`. */
export function advertisedServiceUrls(foci: unknown[]): string[] {
	return foci.flatMap(f => {
		const t = pickTransport([f]);
		return t?.livekit_service_url != null ? [t.livekit_service_url] : [];
	});
}

/**
 * Whether our OpenID token may be sent to the JWT service at `serviceUrl`, which
 * another member published: only when the member's homeserver advertises it, or
 * advertises no JWT service at all (`advertised` is null).
 * **印は参加者が自由に書ける。** 書かれた先へそのままトークンを送ると、トークンを
 * 集められ、その人として SFU のトークンを取られうる。広告の無い homeserver の利用者は、
 * クライアントの既定の service を使っているので、聞けるように残す。
 */
export function mayShareOpenId(serviceUrl: string, advertised: string[] | null): boolean {
	return advertised == null || advertised.includes(serviceUrl.replace(/\/+$/, ''));
}

/** How long to wait before connecting again after `failures` failures in a row. */
export function retryDelay(failures: number): number {
	return Math.min(10_000 * 2 ** Math.max(0, failures - 1), 300_000);
}

// トークンを取る要求を待つ上限。応答しない service で、接続がいつまでも決まらないようにする
const TOKEN_TIMEOUT_MS = 10_000;

// homeserver への要求には時間の上限が無いので、応答しないときは待つのをやめる
// (node --test でも動かすので、window ではなく globalThis のタイマーを使う)
function withTimeout<T>(p: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = globalThis.setTimeout(() => reject(new Error('通話のサーバーのトークンを取れませんでした (時間切れ)')), TOKEN_TIMEOUT_MS);
	});
	return Promise.race([p, timeout]).finally(() => globalThis.clearTimeout(timer));
}

type TokenClient = {
	getLivekitToken(body: LivekitGetTokenRequest): Promise<LivekitGetTokenResponse>;
	getOpenIdToken(): Promise<IOpenIDToken>;
};

/**
 * Gets a token for an SFU. A publisher of the OpenID flow uses the legacy
 * `/sfu/get`, which names us `<user id>:<device id>` on the SFU: the name
 * clients predating MSC4195 look for, and the one the media keys of a
 * `livekit_service_url` transport are given for. A subscriber uses `/get_token`,
 * whose name nobody looks for.
 */
export async function getSfuToken(
	client: TokenClient,
	auth: SfuAuth,
	call: { roomId: string; slotId: string; own: OwnIdentity; ownServer: string },
	role: 'publisher' | 'subscriber',
	fetchImpl: typeof fetch = window.fetch.bind(window),
): Promise<{ url: string; jwt: string }> {
	if (auth.kind === 'csApi') {
		const { jwt } = await withTimeout(client.getLivekitToken({
			url: auth.url,
			room_id: call.roomId,
			slot_id: call.slotId,
			member_id: call.own.memberId,
			// 自分の homeserver の SFU なら省く (自分の homeserver が答える)
			...(auth.serverName === call.ownServer ? {} : { server_name: auth.serverName }),
		}));
		return { url: auth.url, jwt };
	}
	const openidToken = await withTimeout(client.getOpenIdToken());
	const body = role === 'publisher'
		? { room: call.roomId, openid_token: openidToken, device_id: call.own.deviceId }
		: {
			room_id: call.roomId,
			slot_id: call.slotId,
			openid_token: openidToken,
			member: { id: call.own.memberId, claimed_user_id: call.own.userId, claimed_device_id: call.own.deviceId },
		};
	const res = await fetchImpl(`${auth.serviceUrl}/${role === 'publisher' ? 'sfu/get' : 'get_token'}`, {
		method: 'POST',
		signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`通話のサーバーのトークンを取れませんでした (${res.status})`);
	const json = await res.json() as Record<string, unknown>;
	// 返ってきた SFU の URL も確かめる (https の画面からは wss にしかつなげない)
	if (typeof json.url !== 'string' || !json.url.startsWith('wss://') || typeof json.jwt !== 'string') {
		throw new Error('通話のサーバーのトークンの形が違います');
	}
	return { url: json.url, jwt: json.jwt };
}
