/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 鍵の登録などで homeserver が求める追加の認証 (User-Interactive Authentication) の
// 進め方。SDK を import しない (エラーは形で見分ける)。

/** What the user has to do to continue. */
export type AuthPrompt =
	| { kind: 'password' }
	/** Approve in the browser, on the page of the authorization server (OAuth). */
	| { kind: 'approve'; url: string };

/** Answers a prompt: the password, true for an approval, or null to give up. */
export type Ask = (prompt: AuthPrompt) => Promise<string | true | null>;

type Stage = { prompt: AuthPrompt; type: string; session: string | undefined };

// OAuth の homeserver (MSC3861) は、鍵の登録を UIA ではなくブラウザでの承認で認める。
// 仕様に入った名前 (m.oauth) と、それまでの名前の両方を受ける
const APPROVE_STAGES = ['m.oauth', 'org.matrix.cross_signing_reset'];

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v != null;
}

/**
 * Picks the stage to complete from a 401 UIA response body, or returns null when
 * there is none this client can do.
 */
export function pickStage(data: unknown): Stage | null {
	if (!isRecord(data) || !Array.isArray(data.flows)) return null;
	const session = typeof data.session === 'string' ? data.session : undefined;
	const singles = data.flows
		.map(f => (isRecord(f) && Array.isArray(f.stages) && f.stages.length === 1 ? f.stages[0] : null))
		.filter((s): s is string => typeof s === 'string');
	for (const type of APPROVE_STAGES) {
		if (!singles.includes(type)) continue;
		const params = isRecord(data.params) ? data.params[type] : null;
		const url = isRecord(params) ? params.url : null;
		// 承認の画面の URL は https のものだけを開く
		if (typeof url === 'string' && url.startsWith('https://')) return { prompt: { kind: 'approve', url }, type, session };
	}
	if (singles.includes('m.login.password')) return { prompt: { kind: 'password' }, type: 'm.login.password', session };
	return null;
}

function uiaBody(err: unknown): unknown {
	if (!isRecord(err) || err.httpStatus !== 401) return null;
	return err.data;
}

/**
 * Runs a request that may need UIA (the SDK's `UIAuthCallback`). 認証が要らなければ
 * そのまま通る (MSC3967: 初めての鍵の登録には求めないサーバーが多い)。
 */
export async function runUIA<T>(makeRequest: (auth: Record<string, unknown> | null) => Promise<T>, userId: string, ask: Ask): Promise<T> {
	try {
		return await makeRequest(null);
	} catch (err) {
		const stage = pickStage(uiaBody(err));
		if (stage == null) throw err;
		const answer = await ask(stage.prompt);
		if (answer == null) throw new Error('認証を取りやめました');
		if (stage.prompt.kind === 'password') {
			if (typeof answer !== 'string') throw new Error('パスワードがありません');
			return makeRequest({ type: 'm.login.password', identifier: { type: 'm.id.user', user: userId }, password: answer, session: stage.session });
		}
		// 承認した後は、同じ session で送り直す
		return makeRequest({ type: stage.type, session: stage.session });
	}
}
