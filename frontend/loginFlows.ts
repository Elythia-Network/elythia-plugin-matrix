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
	/**
	 * The `m.login.sso` flow declares delegated OIDC (OAuth) the preferred way
	 * in (MSC3824): `oauth_aware_preferred`, unstable name
	 * `org.matrix.msc3824.delegated_oidc_compatibility`. Only then is a bare
	 * SSO (no identity provider named) known to lead to the same login page
	 * as OAuth. The field sits on the `m.login.sso` flow object itself.
	 */
	delegatedOidcPreferred: boolean;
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
	let delegatedOidcPreferred = false;
	// 値は homeserver が決める。数万件を返されても、画面を固まらせない
	const seen = new Set<string>();
	for (const f of list) {
		if (typeof f !== 'object' || f == null) continue;
		const o = f as Record<string, unknown>;
		if (o.type === 'm.login.password') password = true;
		// m.login.cas は m.login.sso の古い形。cas しか出さない古い実装は /login/cas/redirect しか持たない
		if (o.type !== 'm.login.sso' && o.type !== 'm.login.cas') continue;
		if (o.type === 'm.login.sso') {
			hasSso = true;
			// MSC3824 の宣言は m.login.sso の flow 自身に付く (安定名と不安定名の両方を見る)。
			// m.login.cas には付かないので、CAS だけの homeserver では常に false
			if (o.oauth_aware_preferred === true || o['org.matrix.msc3824.delegated_oidc_compatibility'] === true) delegatedOidcPreferred = true;
		}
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
	return { password, sso, ssoType: sso != null && !hasSso ? 'cas' : 'sso', delegatedOidcPreferred };
}

/**
 * Which of the legacy SSO providers to offer on the login form.
 *
 * IdP を挙げる SSO は、OAuth があっても並べて出す。Tuwunel のように OAuth の
 * 委任先が homeserver 自身で、SSO の先に外部の IdP (fedimtx-bridge など) が
 * ある場合、SSO を消すとその IdP ではログインできなくなる。
 * IdP を挙げない SSO を OAuth と並べないのは、委任 OIDC が優先と宣言されて
 * いるとき (MAS の形) だけ。その宣言がある場合に限り、SSO の行き先が OAuth
 * と同じログインの画面になると分かる。宣言が無ければ行き先が同じとは限ら
 * ないので、汎用の SSO ボタンを救済として並べて出す (OAuth の画面で完結
 * しない homeserver で、SSO が唯一の入口になる場合を締め出さないため)。
 * CAS (IdP を挙げない) も同じ扱いにする: MSC3824 の宣言は m.login.sso に
 * しか付かないので、CAS だけの homeserver では宣言なしとして出る。
 */
export function offeredSsoProviders(hasOAuth: boolean, sso: SsoProvider[] | null, delegatedOidcPreferred = false): SsoProvider[] | null {
	if (!hasOAuth) return sso;
	if (sso == null || sso.length > 0) return sso;
	// IdP を挙げない SSO: 委任 OIDC 優先の宣言があるときだけ隠す
	return delegatedOidcPreferred ? null : sso;
}
