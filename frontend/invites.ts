/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 招待されたルーム (membership が invite) の表示に要る情報の読み方。
// SDK を import しない (node --test で試す)。ClientView が Room から取り出した
// 値を渡し、ここで画面に出す形に整える。

/** What the view could read from an invited room. Values come from the homeserver and other users. */
export type InviteInput = {
	roomId: string;
	/** The room's display name. Empty when the room has no name of its own. */
	name: unknown;
	/** The user who sent the invite, when known. */
	inviterId: string | null;
	/** The inviter's display name, when known. */
	inviterName: unknown;
	/** Joined and invited members the client knows of. */
	memberCount: number;
};

/** An invite, shaped for the sidebar. */
export type InviteSummary = {
	roomId: string;
	/** The name to show: the room's name, or the inviter for an unnamed room. */
	name: string;
	/** Who invited: their display name, else their user ID, else null when unknown. */
	inviterName: string | null;
	/** An unnamed two-person invite is most likely a DM. A room with its own name is a room, however few members it has. */
	isDm: boolean;
};

/** Room names longer than this are cut before they reach the sidebar. */
export const MAX_INVITE_ROOM_NAME_LENGTH = 128;
/** Inviter names longer than this are cut. */
export const MAX_INVITER_NAME_LENGTH = 64;

function cleanName(v: unknown, max: number): string {
	return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/** Shapes one invited room for display. */
export function summarizeInvite(input: InviteInput): InviteSummary {
	const inviterName = cleanName(input.inviterName, MAX_INVITER_NAME_LENGTH) || input.inviterId;
	const roomName = cleanName(input.name, MAX_INVITE_ROOM_NAME_LENGTH);
	const name = roomName || inviterName || input.roomId;
	return {
		roomId: input.roomId,
		name,
		inviterName,
		isDm: roomName === '' && input.inviterId != null && input.memberCount === 2,
	};
}
