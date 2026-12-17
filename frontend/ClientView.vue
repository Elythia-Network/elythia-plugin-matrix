<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<div :class="[$style.side, { [$style.hiddenOnNarrow]: selected != null }]">
		<div :class="$style.me">
			<span :class="$style.meId">{{ client.getUserId() }}</span>
			<MkButton small @click="emit('logout')">ログアウト</MkButton>
		</div>
		<MkLoading v-if="!prepared"/>
		<div v-else-if="rooms.length === 0" :class="$style.empty">参加しているルームはありません。</div>
		<button
			v-for="room in rooms"
			:key="room.roomId"
			class="_button"
			:class="[$style.roomItem, { [$style.active]: room.roomId === selectedId }]"
			@click="selectedId = room.roomId"
		>
			<span :class="$style.roomName">{{ room.name }}</span>
			<i v-if="room.hasEncryptionStateEvent()" class="ti ti-lock" :class="$style.lock"></i>
			<span v-if="unread(room) > 0" :class="$style.badge">{{ unread(room) }}</span>
		</button>
	</div>

	<div v-if="selected != null" :class="$style.main">
		<div :class="$style.roomHeader">
			<button class="_button" :class="$style.back" @click="selectedId = null"><i class="ti ti-arrow-left"></i></button>
			<span :class="$style.roomName">{{ selected.name }}</span>
		</div>
		<div v-if="selected.hasEncryptionStateEvent()" :class="$style.encrypted">
			このルームは暗号化されています。暗号化したルームの読み書きは、次の段階で対応します。
		</div>
		<template v-else>
			<div ref="scroller" :class="$style.timeline">
				<div class="_buttons" :class="$style.more">
					<MkButton small :disabled="loadingMore || !canLoadMore" @click="loadMore">前を読む</MkButton>
				</div>
				<div v-for="ev in messages" :key="ev.getId() ?? ev.getTxnId()" :class="$style.message">
					<div :class="$style.sender">
						<span>{{ ev.sender?.name ?? ev.getSender() }}</span>
						<span :class="$style.time">{{ formatTime(ev.getTs()) }}</span>
					</div>
					<div v-if="ev.isRedacted()" :class="$style.redacted">(削除されたメッセージ)</div>
					<MxcImage
						v-else-if="ev.getContent().msgtype === 'm.image' && typeof ev.getContent().url === 'string'"
						:client="client"
						:mxc="ev.getContent().url"
						:alt="ev.getContent().body"
						:width="720"
						:height="720"
					/>
					<div v-else :class="$style.body">{{ bodyOf(ev) }}</div>
				</div>
			</div>
			<form :class="$style.composer" @submit.prevent="send">
				<textarea v-model="draft" :class="$style.input" rows="2" placeholder="メッセージ" @keydown="onKeydown"></textarea>
				<MkButton primary type="submit" :disabled="sending || draft.trim() === ''">送信</MkButton>
			</form>
			<div v-if="sendError !== ''" :class="$style.error">{{ sendError }}</div>
		</template>
	</div>
	<div v-else :class="[$style.main, $style.placeholder, $style.hiddenOnNarrow]">ルームを選んでください</div>
</div>
</template>

<script lang="ts" setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { ClientEvent, EventTimeline, NotificationCountType, RoomEvent, SyncState } from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { MkButton, MkLoading } from '@/plugin-api.js';
import MxcImage from './MxcImage.vue';

const props = defineProps<{
	client: MatrixClient;
}>();

const emit = defineEmits<{
	(ev: 'logout'): void;
}>();

// SDK のオブジェクトは Vue の reactive にしない (巨大で、内部で書き換わる)。
// 変わったことだけを tick で知らせ、表示はその都度 SDK から読み直す。
const tick = ref(0);
const prepared = ref(props.client.isInitialSyncComplete());
const rooms = shallowRef<Room[]>([]);
const selectedId = ref<string | null>(null);
const draft = ref('');
const sending = ref(false);
const sendError = ref('');
const loadingMore = ref(false);
const scroller = ref<HTMLElement | null>(null);

function refreshRooms(): void {
	rooms.value = props.client.getVisibleRooms()
		.filter(r => r.getMyMembership() === 'join')
		.sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp());
}

const selected = computed<Room | null>(() => {
	void tick.value;
	return selectedId.value == null ? null : props.client.getRoom(selectedId.value);
});

const messages = computed<MatrixEvent[]>(() => {
	void tick.value;
	const room = selected.value;
	if (room == null) return [];
	return room.getLiveTimeline().getEvents().filter(ev => ev.getType() === 'm.room.message');
});

const canLoadMore = computed(() => {
	void tick.value;
	return selected.value?.getLiveTimeline().getPaginationToken(EventTimeline.BACKWARDS) != null;
});

function unread(room: Room): number {
	void tick.value;
	return room.getUnreadNotificationCount(NotificationCountType.Total);
}

function bodyOf(ev: MatrixEvent): string {
	const c = ev.getContent();
	const body = typeof c.body === 'string' ? c.body : '';
	if (c.msgtype === 'm.emote') return `* ${ev.sender?.name ?? ev.getSender()} ${body}`;
	if (c.msgtype === 'm.file' || c.msgtype === 'm.video' || c.msgtype === 'm.audio') return `[ファイル] ${body}`;
	return body;
}

function formatTime(ts: number): string {
	return new Date(ts).toLocaleString();
}

function scrollToBottom(): void {
	void nextTick(() => {
		const el = scroller.value;
		if (el != null) el.scrollTop = el.scrollHeight;
	});
}

function onSync(state: SyncState): void {
	if (state === SyncState.Prepared || state === SyncState.Syncing) {
		prepared.value = true;
		refreshRooms();
		tick.value++;
	}
}

function onTimeline(_ev: MatrixEvent, room: Room | undefined, toStartOfTimeline: boolean | undefined): void {
	refreshRooms();
	tick.value++;
	if (room?.roomId === selectedId.value && toStartOfTimeline !== true) scrollToBottom();
}

function onRoomChange(): void {
	refreshRooms();
	tick.value++;
}

async function loadMore(): Promise<void> {
	const room = selected.value;
	if (room == null) return;
	loadingMore.value = true;
	try {
		await props.client.scrollback(room, 30);
	} finally {
		loadingMore.value = false;
		tick.value++;
	}
}

async function send(): Promise<void> {
	const room = selected.value;
	const body = draft.value.trim();
	if (room == null || body === '') return;
	sending.value = true;
	sendError.value = '';
	try {
		await props.client.sendTextMessage(room.roomId, body);
		draft.value = '';
	} catch (err) {
		sendError.value = `送れませんでした: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		sending.value = false;
	}
}

function onKeydown(ev: KeyboardEvent): void {
	if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
		ev.preventDefault();
		void send();
	}
}

watch(selectedId, () => {
	sendError.value = '';
	scrollToBottom();
});

onMounted(() => {
	props.client.on(ClientEvent.Sync, onSync);
	props.client.on(RoomEvent.Timeline, onTimeline);
	props.client.on(RoomEvent.Name, onRoomChange);
	props.client.on(RoomEvent.MyMembership, onRoomChange);
	if (prepared.value) refreshRooms();
});

onBeforeUnmount(() => {
	props.client.off(ClientEvent.Sync, onSync);
	props.client.off(RoomEvent.Timeline, onTimeline);
	props.client.off(RoomEvent.Name, onRoomChange);
	props.client.off(RoomEvent.MyMembership, onRoomChange);
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	gap: 16px;
	min-height: 60vh;
}

.side {
	width: 280px;
	flex-shrink: 0;
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.main {
	flex: 1;
	min-width: 0;
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.placeholder {
	align-items: center;
	justify-content: center;
	opacity: 0.7;
}

@container (max-width: 640px) {
	.side {
		width: 100%;
	}

	.hiddenOnNarrow {
		display: none;
	}
}

.me {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 4px 0 8px;
}

.meId {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 0.85em;
	opacity: 0.8;
}

.roomItem {
	display: flex;
	align-items: center;
	gap: 6px;
	width: 100%;
	padding: 8px 10px;
	border-radius: 6px;
	text-align: left;

	&:hover {
		background: var(--MI_THEME-buttonHoverBg);
	}
}

.active {
	background: var(--MI_THEME-accentedBg);
}

.roomName {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-weight: bold;
}

.lock {
	opacity: 0.6;
}

.badge {
	min-width: 1.5em;
	padding: 0 6px;
	border-radius: 999px;
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);
	font-size: 0.8em;
	text-align: center;
}

.empty {
	padding: 16px 0;
	opacity: 0.7;
}

.roomHeader {
	display: flex;
	align-items: center;
	gap: 8px;
}

.back {
	padding: 4px 8px;
}

.encrypted {
	padding: 24px 0;
	opacity: 0.8;
}

.timeline {
	flex: 1;
	max-height: 65vh;
	overflow-y: auto;
	display: flex;
	flex-direction: column;
	gap: 10px;
}

.more {
	justify-content: center;
}

.message {
	display: flex;
	flex-direction: column;
	gap: 2px;
}

.sender {
	display: flex;
	gap: 8px;
	font-size: 0.85em;
	font-weight: bold;
}

.time {
	font-weight: normal;
	opacity: 0.6;
}

.body {
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}

.redacted {
	opacity: 0.6;
	font-style: italic;
}

.composer {
	display: flex;
	gap: 8px;
	align-items: flex-end;
}

.input {
	flex: 1;
	resize: vertical;
	padding: 8px;
	border-radius: 6px;
	border: solid 1px var(--MI_THEME-divider);
	background: var(--MI_THEME-panel);
	color: inherit;
	font: inherit;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
