/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// homeserver の発見とログイン。SDK を使うので、画面からだけ読み込む。

import { AutoDiscovery, AutoDiscoveryAction, OAuth2, createClient, isValidAuthMetadata } from 'matrix-js-sdk';
import type { ValidatedAuthMetadata } from 'matrix-js-sdk';
import { offeredSsoProviders, readLoginFlows } from './loginFlows.js';
import type { SsoProvider } from './loginFlows.js';
import { savePending, savePendingSso, takePending, takePendingSso } from './session.js';
import type { MatrixSession } from './session.js';

/** The path the authorization server redirects back to. */
export const CALLBACK_PATH = '/plugin/matrix/callback';

function deviceName(): string {
	return `Elythia (${window.location.host})`;
}

function randomString(n: number): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
	const buf = new Uint8Array(n);
	crypto.getRandomValues(buf);
	return Array.from(buf, b => chars[b % chars.length]).join('');
}

/**
 * Normalizes a homeserver base URL. **https だけを受け付ける。** プラグインが
 * 緩める CSP は https: だけで、http の homeserver にはブラウザが繋がない。
 */
export function normalizeBaseUrl(raw: string): string {
	const u = new URL(raw);
	if (u.protocol !== 'https:') throw new Error('https のアドレスだけを使えます');
	u.hash = '';
	u.search = '';
	return u.href.replace(/\/+$/, '');
}

/**
 * Finds the homeserver for what the user typed: a server name (`matrix.org`),
 * a user ID (`@alice:matrix.org`), or a URL.
 *
 * サーバー名は `.well-known/matrix/client` で homeserver を探す。見つからなければ、
 * そのサーバー名そのものを homeserver として試す (小さな homeserver は
 * .well-known を置いていないことが多い)。
 */
export async function discoverHomeserver(input: string): Promise<string> {
	let s = input.trim();
	if (s === '') throw new Error('homeserver のアドレスを入れてください');
	if (s.startsWith('@') && s.includes(':')) s = s.slice(s.indexOf(':') + 1);
	if (/^https?:\/\//i.test(s)) return normalizeBaseUrl(s);

	const config = await AutoDiscovery.findClientConfig(s);
	const hs = config['m.homeserver'];
	if (hs.state === AutoDiscoveryAction.SUCCESS && hs.base_url) return normalizeBaseUrl(hs.base_url);
	if (hs.state === AutoDiscoveryAction.FAIL_ERROR) {
		throw new Error(`${s} の homeserver の設定を読めません (${hs.error ?? '不明なエラー'})`);
	}
	return normalizeBaseUrl(`https://${s}`);
}

/** How a homeserver lets us log in. */
export type LoginMethods = {
	/** OAuth 2.0 (MSC3861 / next-gen auth). null when not offered. */
	oauth: ValidatedAuthMetadata | null;
	password: boolean;
	/**
	 * Legacy SSO (`m.login.sso`): the identity providers to offer, empty when
	 * the homeserver names none (one button for its own choice). null when not
	 * offered. IdP を挙げる SSO は OAuth と並べて出す ({@link offeredSsoProviders})。
	 * IdP を挙げない SSO は、委任 OIDC が優先と宣言されているとき (MAS の形) だけ
	 * OAuth と並べない。その場合に限り、SSO の行き先が OAuth と同じログインの画面に
	 * なると分かるため。宣言が無ければ、汎用の SSO ボタンも救済として出す
	 */
	sso: SsoProvider[] | null;
	/** Which redirect {@link startSsoLogin} uses. */
	ssoType: 'sso' | 'cas';
};

export async function getLoginMethods(baseUrl: string): Promise<LoginMethods> {
	const client = createClient({ baseUrl });
	const [oauth, flows] = await Promise.all([
		client.getAuthMetadata().catch(() => null),
		client.loginFlows().catch(() => null),
	]);
	if (oauth == null && flows == null) {
		throw new Error(`${baseUrl} は Matrix の homeserver として応答しません`);
	}
	const { password, sso, ssoType, delegatedOidcPreferred } = readLoginFlows(flows?.flows);
	return { oauth, password, sso: offeredSsoProviders(oauth != null, sso, delegatedOidcPreferred), ssoType };
}

export function redirectUri(): string {
	return new URL(CALLBACK_PATH, window.location.origin).href;
}

/**
 * Registers Elythia as an OAuth client of the homeserver's authorization server
 * and moves to its login page. 戻ってくる先は {@link completeOAuthLogin}。
 */
export async function startOAuthLogin(baseUrl: string, metadata: ValidatedAuthMetadata): Promise<never> {
	const redirect = redirectUri();
	const clientId = await OAuth2.registerClient(metadata, {
		application_type: 'web',
		client_name: deviceName(),
		client_uri: new URL('/', window.location.origin).href,
		redirect_uris: [redirect],
		response_types: ['code'],
		grant_types: ['authorization_code', 'refresh_token'],
		token_endpoint_auth_method: 'none',
	});
	const oauth = new OAuth2(metadata, { clientId });
	const state = randomString(24);
	savePending({
		state,
		homeserverUrl: baseUrl,
		clientId,
		deviceId: oauth.context.deviceId,
		codeVerifier: oauth.context.codeVerifier,
		redirectUri: redirect,
		metadata,
	});
	window.location.assign(await oauth.generateAuthorizationCodeGrantUrl(state, redirect, 'fragment'));
	// window.location.assign の後もスクリプトは動き続けるので、画面を先へ進めない
	return new Promise<never>(() => {});
}

/**
 * Starts a legacy SSO login (`m.login.sso`): moves to the homeserver's login
 * page, which comes back to the callback with a `loginToken`
 * ({@link completeSsoLogin}). `idp` picks an identity provider.
 */
export async function startSsoLogin(baseUrl: string, idp: string | null, type: 'sso' | 'cas' = 'sso'): Promise<never> {
	const state = randomString(24);
	savePendingSso({ state, homeserverUrl: baseUrl, createdAt: Date.now() });
	// 戻り先に state を付け、戻ってきたときに照らし合わせる (SSO の仕様には state が無い)
	const back = new URL(CALLBACK_PATH, window.location.origin);
	back.searchParams.set('sso_state', state);
	const url = createClient({ baseUrl }).getSsoLoginUrl(back.href, type, idp == null ? undefined : encodeURIComponent(idp));
	window.location.assign(url);
	// window.location.assign の後もスクリプトは動き続けるので、画面を先へ進めない
	return new Promise<never>(() => {});
}

/** Whether the callback URL is the return of a legacy SSO login. */
export function isSsoCallback(url: string): boolean {
	// こちらが付けた sso_state でも見分ける。loginToken が欠けた戻りを OAuth の側へ回さない
	const params = new URL(url).searchParams;
	return params.has('sso_state') || params.has('loginToken');
}

/** Finishes a legacy SSO login on the callback page with the `loginToken`. */
export async function completeSsoLogin(url: string): Promise<MatrixSession> {
	const params = new URL(url).searchParams;
	const pending = takePendingSso();
	if (pending == null) throw new Error('ログインの途中の状態がありません。最初からやり直してください');
	if (params.get('sso_state') !== pending.state) throw new Error('ログインの応答が、始めたログインと一致しません');
	const token = params.get('loginToken');
	if (token == null || token === '') throw new Error('ログインの応答に loginToken がありません');
	const res = await createClient({ baseUrl: pending.homeserverUrl }).loginRequest({
		type: 'm.login.token',
		token,
		initial_device_display_name: deviceName(),
	});
	return {
		homeserverUrl: pending.homeserverUrl,
		userId: res.user_id,
		deviceId: res.device_id,
		accessToken: res.access_token,
	};
}

/** Reads the OAuth response from the callback URL (fragment, or query). */
export function parseCallback(url: string): URLSearchParams {
	const u = new URL(url);
	return new URLSearchParams(u.hash.length > 1 ? u.hash.slice(1) : u.search);
}

/** Finishes the OAuth login on the callback page. */
export async function completeOAuthLogin(params: URLSearchParams): Promise<MatrixSession> {
	const pending = takePending();
	if (pending == null) throw new Error('ログインの途中の状態がありません。最初からやり直してください');
	if (params.get('state') !== pending.state) throw new Error('ログインの応答が、始めたログインと一致しません');
	const error = params.get('error');
	if (error != null) throw new Error(`ログインできませんでした (${params.get('error_description') ?? error})`);
	const code = params.get('code');
	if (code == null) throw new Error('ログインの応答に code がありません');
	if (!isValidAuthMetadata(pending.metadata)) throw new Error('保存した認可サーバーの情報が壊れています');

	const oauth = new OAuth2(pending.metadata, {
		clientId: pending.clientId,
		deviceId: pending.deviceId,
		codeVerifier: pending.codeVerifier,
	});
	const tokens = await oauth.completeAuthorizationCodeGrant(code, pending.redirectUri);
	const client = createClient({ baseUrl: pending.homeserverUrl, accessToken: tokens.access_token });
	const me = await client.whoami();
	return {
		homeserverUrl: pending.homeserverUrl,
		userId: me.user_id,
		deviceId: me.device_id ?? pending.deviceId,
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token,
		oauthClientId: pending.clientId,
	};
}

/**
 * Logs in with a password (`m.login.password`).
 *
 * refresh token は求めない。SDK が自動で更新するのは OAuth のセッションだけで、
 * 更新しない refresh token の付いたアクセストークンは、期限で黙って切れる。
 */
export async function passwordLogin(baseUrl: string, user: string, password: string): Promise<MatrixSession> {
	const client = createClient({ baseUrl });
	const res = await client.loginRequest({
		type: 'm.login.password',
		identifier: { type: 'm.id.user', user },
		password,
		initial_device_display_name: deviceName(),
	});
	return {
		homeserverUrl: baseUrl,
		userId: res.user_id,
		deviceId: res.device_id,
		accessToken: res.access_token,
	};
}
