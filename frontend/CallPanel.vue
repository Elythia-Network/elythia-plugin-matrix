<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root" data-testid="matrix-call">
	<template v-if="active">
		<span :class="$style.state" data-testid="matrix-call-active" :data-delayed-leave="delayedLeave ?? undefined"><i class="ti ti-phone-call"></i> 通話中</span>
		<span v-if="active.encrypted" :class="$style.muted" data-testid="matrix-call-encryption" :data-key-index="ownKeyIndex"><i class="ti ti-lock"></i> 暗号化しています</span>
		<span v-else :class="$style.muted" data-testid="matrix-call-encryption"><i class="ti ti-lock-open"></i> 暗号化していません</span>
		<span :class="$style.muted" data-testid="matrix-call-remote-audio" :data-count="remoteAudio">受信している音声: {{ remoteAudio }}</span>
		<MkButton small danger :disabled="busy" @click="leave">退出する</MkButton>
		<span v-if="probablyLeft" :class="$style.error" data-testid="matrix-call-probably-left">homeserverとつながらないため、ほかの人からは退出したように見えています</span>
		<span v-if="delayedLeave === false" :class="$style.muted" data-testid="matrix-call-no-delayed-leave">このhomeserverは退出の予約に対応していません。回線が切れたりブラウザが落ちたりすると、通話中のまま残ることがあります</span>
	</template>
	<span v-else-if="transport === null" :class="$style.muted">このhomeserverは通話に対応していません</span>
	<template v-else>
		<span v-if="members.length > 0" :class="$style.state"><i class="ti ti-phone"></i> 通話に{{ members.length }}人が参加しています</span>
		<MkButton small :disabled="busy || transport === undefined" @click="join">{{ members.length > 0 ? '通話に参加する' : '通話を始める' }}</MkButton>
	</template>
	<span v-if="members.length > 0" :class="$style.members">{{ members.join(', ') }}</span>
	<span v-if="error !== ''" :class="$style.error">{{ error }}</span>
	<!-- 相手の音声の再生先。見えなくてよい -->
	<div ref="audioHost" :class="$style.audio"></div>
</div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { MkButton } from '@/plugin-api.js';
import { findCallTransport } from './rtc.js';
import type { CallTransport } from './rtc.js';
import type { ActiveCall } from './call.js';

const props = defineProps<{
	client: MatrixClient;
	room: Room;
}>();

// undefined: 確かめている途中、null: この homeserver は通話に対応していない
const transport = shallowRef<CallTransport | null | undefined>(undefined);
const tick = ref(0);
const active = shallowRef<ActiveCall | null>(null);
const busy = ref(false);
const error = ref('');
const remoteAudio = ref(0);
// LiveKit が自分の音声の暗号化に使っている鍵の番号 (参加者の出入りで進む)
const ownKeyIndex = ref<number | null>(null);
const probablyLeft = ref(false);
// 退出を予約できたか (参加を知らせるまでは null)
const delayedLeave = ref<boolean | null>(null);
const audioHost = ref<HTMLElement | null>(null);
let session: MatrixRTCSession | null = null;
let unmounted = false;

const members = computed(() => {
	void tick.value;
	// 端末ごとの印なので、同じ人の2台目は数えない
	return [...new Set((session?.memberships ?? []).map(m => m.userId))];
});

function onMemberships(): void {
	tick.value++;
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

async function join(): Promise<void> {
	const t = transport.value;
	if (t == null || audioHost.value == null) {
		error.value = 'このhomeserverは通話に対応していません';
		return;
	}
	busy.value = true;
	error.value = '';
	try {
		// livekit-client はここで初めて読み込む
		const { joinCall } = await import('./call.js');
		const call = await joinCall(props.client, props.room, t, audioHost.value, {
			onRemoteAudio: n => {
				remoteAudio.value = n;
			},
			onOwnKeyIndex: i => {
				ownKeyIndex.value = i;
			},
			onProbablyLeft: v => {
				probablyLeft.value = v;
			},
			onDelayedLeave: v => {
				delayedLeave.value = v;
			},
			onDisconnected: reason => {
				void leave();
				error.value = reason;
			},
		});
		if (unmounted) {
			void call.leave();
			return;
		}
		active.value = call;
	} catch (err) {
		error.value = `通話に参加できませんでした: ${message(err)}`;
	} finally {
		busy.value = false;
	}
}

async function leave(): Promise<void> {
	const call = active.value;
	if (call == null) return;
	active.value = null;
	remoteAudio.value = 0;
	ownKeyIndex.value = null;
	probablyLeft.value = false;
	delayedLeave.value = null;
	busy.value = true;
	try {
		await call.leave();
	} catch (err) {
		error.value = `退出できませんでした: ${message(err)}`;
	} finally {
		busy.value = false;
	}
}

onMounted(async () => {
	session = props.client.matrixRTC.getRoomSession(props.room);
	session.on(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
	tick.value++;
	const t = await findCallTransport(props.client);
	if (!unmounted) transport.value = t;
});

// ルームを離れたら、通話からも抜ける
onBeforeUnmount(() => {
	unmounted = true;
	session?.off(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
	void leave();
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	font-size: 0.9em;
}

.state {
	font-weight: bold;
}

.members {
	opacity: 0.8;
	overflow-wrap: anywhere;
}

.muted {
	opacity: 0.8;
}

.error {
	color: var(--MI_THEME-error);
}

.audio {
	display: none;
}
</style>
