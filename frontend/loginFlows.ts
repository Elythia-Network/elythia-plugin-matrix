/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// homeserver のログインの方法 (GET /login の flows) の読み方 (Elythia-Network/elythia-plugin-matrix#8)。
// SDK を import しない (node --test で試す)。

/** An identity provider of a legacy SSO login. */
export type SsoProvider = { id: string; name: string };

/** What the login flows of a homeserver offer, besides OAuth 2.0. */
export type LoginFlows = {
	password: boolean;
	/**
	 * Legacy SSO (`m.login.sso`): the identity providers to offer, empty when
	 * the homeserver names none (one button for its own choice). null when not offered.
	 */
	sso: SsoProvider[] | null;
	/**
	 * The redirect to use for {@link LoginFlows.sso}: `cas` only for a homeserver
	 * that offers `m.login.cas` and not `m.login.sso`.
	 */
	ssoType: 'sso' | 'cas';
};

/** At most this many identity providers are offered. */
export const MAX_SSO_PROVIDERS = 20;
/** Identity provider names longer than this are cut. */
export const MAX_SSO_NAME_LENGTH = 64;

/** Reads the `flows` of `GET /_matrix/client/v3/login`. */
export function readLoginFlows(flows: unknown): LoginFlows {
	const list = Array.isArray(flows) ? flows as unknown[] : [];
	let password = false;
	let sso: SsoProvider[] | null = null;
	let hasSso = false;
	// 値は homeserver が決める。数万件を返されても、画面を固まらせない
	const seen = new Set<string>();
	for (const f of list) {
		if (typeof f !== 'object' || f == null) continue;
		const o = f as Record<string, unknown>;
		if (o.type === 'm.login.password') password = true;
		// m.login.cas は m.login.sso の古い形。cas しか出さない古い実装は /login/cas/redirect しか持たない
		if (o.type !== 'm.login.sso' && o.type !== 'm.login.cas') continue;
		if (o.type === 'm.login.sso') hasSso = true;
		sso ??= [];
		// IdP を選べるのは /login/sso/redirect/<idp> だけ
		const idps = o.type === 'm.login.sso' && Array.isArray(o.identity_providers) ? o.identity_providers as unknown[] : [];
		for (const p of idps) {
			if (sso.length >= MAX_SSO_PROVIDERS) break;
			if (typeof p !== 'object' || p == null) continue;
			const { id, name } = p as Record<string, unknown>;
			if (typeof id !== 'string' || id === '' || seen.has(id)) continue;
			seen.add(id);
			sso.push({ id, name: (typeof name === 'string' && name.trim() !== '' ? name.trim() : id).slice(0, MAX_SSO_NAME_LENGTH) });
		}
	}
	return { password, sso, ssoType: sso != null && !hasSso ? 'cas' : 'sso' };
}

/**
 * Which of the legacy SSO providers to offer on the login form.
 *
 * IdP を挙げる SSO は、OAuth があっても並べて出す。Tuwunel のように OAuth の
 * 委任先が homeserver 自身で、SSO の先に外部の IdP (fedimtx-bridge など) が
 * ある場合、SSO を消すとその IdP ではログインできなくなる。
 * IdP を挙げない SSO は OAuth と並べない。行き先が OAuth と同じログインの
 * 画面になり、同じ行き先のボタンが2つ並ぶだけになるため。
 */
export function offeredSsoProviders(hasOAuth: boolean, sso: SsoProvider[] | null): SsoProvider[] | null {
	if (!hasOAuth) return sso;
	return sso != null && sso.length > 0 ? sso : null;
}
