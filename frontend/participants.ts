/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話の参加者の一覧 (Elythia-Network/elythia#4500)。誰が通話にいるかは MatrixRTC の
// 参加の印で決め、話しているか・マイクを切っているかは LiveKit の接続から読む。
// livekit-client を import しない (単体で試せるように、読む口は呼ぶ側が渡す)。
// カメラと画面の共有の映像も、ここに載せる (#4492)。

/** What the call screen shows for one device in the call. */
export type CallParticipant = {
	userId: string;
	deviceId: string;
	/** Whether this is this device. */
	self: boolean;
	/** Whether the participant's media connection is seen on its SFU. */
	connected: boolean;
	speaking: boolean;
	/** Whether the microphone is muted or not published. Meaningless while not connected. */
	muted: boolean;
	/** The camera video to show, or null when it is off (#4492). */
	camera: MediaStreamTrack | null;
	/** The shared screen to show, or null when not sharing. */
	screen: MediaStreamTrack | null;
};

/** The media state of a participant as read from LiveKit. */
export type MediaState = { speaking: boolean; muted: boolean; camera?: MediaStreamTrack | null; screen?: MediaStreamTrack | null };

type Member = { userId: string; deviceId: string };

/**
 * Lists the devices in the call: this device first, then the others in the
 * order of their memberships, once each. `media` reads the LiveKit state of a
 * membership, or null while it is not connected.
 */
export function listParticipants<M extends Member>(memberships: readonly M[], self: Member, selfMedia: MediaState, media: (m: M) => MediaState | null): CallParticipant[] {
	const out: CallParticipant[] = [{ ...pick(self), self: true, connected: true, speaking: selfMedia.speaking && !selfMedia.muted, muted: selfMedia.muted, camera: selfMedia.camera ?? null, screen: selfMedia.screen ?? null }];
	const seen = new Set([deviceKey(self)]);
	for (const m of memberships) {
		const key = deviceKey(m);
		if (seen.has(key)) continue;
		seen.add(key);
		const state = media(m);
		out.push({ ...pick(m), self: false, connected: state != null, speaking: state != null && state.speaking && !state.muted, muted: state?.muted ?? false, camera: state?.camera ?? null, screen: state?.screen ?? null });
	}
	return out;
}

/**
 * Finds the LiveKit participant of a membership among the participants of the
 * connection its transport leads to. `identities` are the identities the
 * membership may have there (CallMembership.backendIdentities and the legacy one).
 */
export function findByIdentity<P>(identities: readonly string[], participants: ReadonlyMap<string, P>): P | null {
	for (const id of identities) {
		const p = participants.get(id);
		if (p !== undefined) return p;
	}
	return null;
}

function pick(m: Member): Member {
	return { userId: m.userId, deviceId: m.deviceId };
}

// userId に ':' が入るので、区切りには入らない文字を使う
function deviceKey(m: Member): string {
	return `${m.userId}\n${m.deviceId}`;
}
