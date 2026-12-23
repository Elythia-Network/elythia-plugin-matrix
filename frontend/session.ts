/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// ログインした Matrix のセッションの保存。SDK を import しない (入口から読まれても
// 軽いように)。
//
// **トークンは Elythia の origin の localStorage に置く。** Elythia で XSS が起きると、
// Matrix のアカウントまで漏れる (README に書いてある)。

/** A logged-in Matrix session. */
export type MatrixSession = {
	homeserverUrl: string;
	userId: string;
	deviceId: string;
	accessToken: string;
	refreshToken?: string;
	/** The OAuth client ID, for a session logged in with OAuth 2.0. */
	oauthClientId?: string;
};

const SESSION_KEY = 'elythia-plugin-matrix:session';

/** Storage that may be missing or throw (private mode, blocked site data). */
type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(kind: 'local' | 'session'): KV | null {
	try {
		return kind === 'local' ? window.localStorage : window.sessionStorage;
	} catch {
		return null;
	}
}

function isString(v: unknown): v is string {
	return typeof v === 'string' && v !== '';
}

/**
 * Parses a stored session, or returns null for anything that is not a complete
 * session (壊れた値で起動して、半端なクライアントを作らない).
 */
export function parseSession(raw: string | null): MatrixSession | null {
	if (raw == null) return null;
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof v !== 'object' || v == null) return null;
	const o = v as Record<string, unknown>;
	if (!isString(o.homeserverUrl) || !isString(o.userId) || !isString(o.deviceId) || !isString(o.accessToken)) return null;
	const s: MatrixSession = { homeserverUrl: o.homeserverUrl, userId: o.userId, deviceId: o.deviceId, accessToken: o.accessToken };
	if (isString(o.refreshToken)) s.refreshToken = o.refreshToken;
	if (isString(o.oauthClientId)) s.oauthClientId = o.oauthClientId;
	return s;
}

export function loadSession(kv: KV | null = storage('local')): MatrixSession | null {
	try {
		return parseSession(kv?.getItem(SESSION_KEY) ?? null);
	} catch {
		return null;
	}
}

export function saveSession(s: MatrixSession, kv: KV | null = storage('local')): void {
	if (kv == null) throw new Error('このブラウザでは、ログインの状態を保存できません');
	kv.setItem(SESSION_KEY, JSON.stringify(s));
}

export function clearSession(kv: KV | null = storage('local')): void {
	try {
		kv?.removeItem(SESSION_KEY);
	} catch {
		// 消せなくても、次のログインで上書きする
	}
}

/** What the OAuth login keeps across the redirect to the authorization server. */
export type PendingOAuth = {
	state: string;
	homeserverUrl: string;
	clientId: string;
	deviceId: string;
	codeVerifier: string;
	redirectUri: string;
	/** The validated authorization server metadata, as JSON. */
	metadata: unknown;
};

const PENDING_KEY = 'elythia-plugin-matrix:oauth-pending';

export function savePending(p: PendingOAuth, kv: KV | null = storage('session')): void {
	if (kv == null) throw new Error('このブラウザでは、ログインの途中の状態を保存できません');
	kv.setItem(PENDING_KEY, JSON.stringify(p));
}

/**
 * Takes the pending OAuth login out of storage. 1 回だけ使えるよう、読んだら消す
 * (戻る操作で同じ code を 2 度使わない)。
 */
export function takePending(kv: KV | null = storage('session')): PendingOAuth | null {
	try {
		const raw = kv?.getItem(PENDING_KEY) ?? null;
		kv?.removeItem(PENDING_KEY);
		if (raw == null) return null;
		const o = JSON.parse(raw) as Record<string, unknown>;
		for (const k of ['state', 'homeserverUrl', 'clientId', 'deviceId', 'codeVerifier', 'redirectUri']) {
			if (!isString(o[k])) return null;
		}
		return o as unknown as PendingOAuth;
	} catch {
		return null;
	}
}

/** A legacy SSO login (`m.login.sso`) on its way to the homeserver's login page. */
export type PendingSso = {
	/** Sent in the redirect URL, and compared when it comes back. */
	state: string;
	homeserverUrl: string;
	/** When the login started (ms since the epoch). */
	createdAt: number;
};

const SSO_PENDING_KEY = 'elythia-plugin-matrix:sso-pending';
/** A pending SSO login older than this is not accepted. */
export const SSO_PENDING_TTL_MS = 10 * 60 * 1000;

export function savePendingSso(p: PendingSso, kv: KV | null = storage('session')): void {
	if (kv == null) throw new Error('このブラウザでは、ログインの途中の状態を保存できません');
	kv.setItem(SSO_PENDING_KEY, JSON.stringify(p));
}

/**
 * Takes the pending SSO login out of storage, once. **このブラウザで始めたログインの
 * 戻りだけを受ける。** 受けないと、ほかの人が作った loginToken 付きのリンクを踏ませる
 * だけで、その人のアカウントにログインさせられる。
 */
export function takePendingSso(kv: KV | null = storage('session'), now = Date.now()): PendingSso | null {
	try {
		const raw = kv?.getItem(SSO_PENDING_KEY) ?? null;
		kv?.removeItem(SSO_PENDING_KEY);
		if (raw == null) return null;
		const o = JSON.parse(raw) as Record<string, unknown>;
		if (!isString(o.state) || !isString(o.homeserverUrl) || typeof o.createdAt !== 'number') return null;
		// 途中でやめたログインの state を、後から使わせない (state は homeserver と IdP にも見える)
		if (!(now - o.createdAt >= 0 && now - o.createdAt < SSO_PENDING_TTL_MS)) return null;
		return { state: o.state, homeserverUrl: o.homeserverUrl, createdAt: o.createdAt };
	} catch {
		return null;
	}
}

const NOISE_SUPPRESSION_KEY = 'elythia-plugin-matrix:noise-suppression';

/**
 * Whether to run the microphone through RNNoise in calls, as set on this
 * device. On unless turned off (#4496).
 */
export function loadNoiseSuppression(kv: KV | null = storage('local')): boolean {
	try {
		return kv?.getItem(NOISE_SUPPRESSION_KEY) !== 'off';
	} catch {
		return true;
	}
}

export function saveNoiseSuppression(on: boolean, kv: KV | null = storage('local')): void {
	try {
		kv?.setItem(NOISE_SUPPRESSION_KEY, on ? 'on' : 'off');
	} catch {
		// 保存できないブラウザでは、このタブの間だけ効く
	}
}

// 着信音を鳴らすか (#4507)。既定は鳴らす。端末ごとに覚える
const RINGTONE_KEY = 'elythia-plugin-matrix:ringtone';

/** Whether this browser rings on an incoming call. On unless turned off. */
export function loadRingtone(kv: KV | null = storage('local')): boolean {
	try {
		return kv?.getItem(RINGTONE_KEY) !== 'off';
	} catch {
		return true;
	}
}

/** Remembers whether this browser rings on an incoming call. */
export function saveRingtone(on: boolean, kv: KV | null = storage('local')): void {
	try {
		kv?.setItem(RINGTONE_KEY, on ? 'on' : 'off');
	} catch {
		// 保存できないブラウザでは、このタブの間だけ効く
	}
}

// 通話に入るとき、マイクを切った状態で入るか。既定は切らない。端末ごとに覚える
const JOIN_MUTED_KEY = 'elythia-plugin-matrix:join-muted';

/** Whether to join calls with the microphone already muted, as set on this device. Off unless turned on. */
export function loadJoinMuted(kv: KV | null = storage('local')): boolean {
	try {
		return kv?.getItem(JOIN_MUTED_KEY) === 'on';
	} catch {
		return false;
	}
}

/** Remembers whether to join calls with the microphone already muted. */
export function saveJoinMuted(on: boolean, kv: KV | null = storage('local')): void {
	try {
		kv?.setItem(JOIN_MUTED_KEY, on ? 'on' : 'off');
	} catch {
		// 保存できないブラウザでは、このタブの間だけ効く
	}
}

// 通話に入るとき、カメラを入れた状態で入るか。既定は入れない。端末ごとに覚える
const JOIN_CAMERA_ON_KEY = 'elythia-plugin-matrix:join-camera-on';

/** Whether to join calls with the camera already on, as set on this device. Off unless turned on. */
export function loadJoinCameraOn(kv: KV | null = storage('local')): boolean {
	try {
		return kv?.getItem(JOIN_CAMERA_ON_KEY) === 'on';
	} catch {
		return false;
	}
}

/** Remembers whether to join calls with the camera already on. */
export function saveJoinCameraOn(on: boolean, kv: KV | null = storage('local')): void {
	try {
		kv?.setItem(JOIN_CAMERA_ON_KEY, on ? 'on' : 'off');
	} catch {
		// 保存できないブラウザでは、このタブの間だけ効く
	}
}
