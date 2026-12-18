/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話のメディアの暗号化で、鍵と相手の音声を受け入れるかの判定 (Elythia-Network/elythia#4489)。
// livekit-client と SDK を使わないので、node --test で確かめる。

/** The parts of a call membership that identify a device. */
export type MemberIdentity = { userId: string; deviceId: string };

/**
 * Whether a media key is our own key from an earlier join of the same session.
 *
 * The SDK hands our own keys over with the very membership object given to
 * `session.join`, so an own-device key with another object comes from the
 * encryption manager of a previous join, which keeps rotating keys after we
 * left. 退出の直後に入り直すと、その鍵が今の鍵を古い系列で上書きする。
 */
export function isStaleOwnKey(membership: MemberIdentity, own: MemberIdentity): boolean {
	return membership !== own && membership.userId === own.userId && membership.deviceId === own.deviceId;
}

/**
 * Whether to play a remote track. In an encrypted call, a track published
 * unencrypted (an older client, or one that ignores the room's encryption) is
 * not played: its audio crossed the SFU in the clear.
 */
export function mayPlayRemoteTrack(callEncrypted: boolean, trackEncrypted: boolean): boolean {
	return !callEncrypted || trackEncrypted;
}
