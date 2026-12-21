<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<!--
	DM の通話の着信 (Elythia-Network/elythia#4492)。Matrix の画面の上に出す。応答すると
	通話に入って通話の画面を開き、拒否すると相手に拒否を送る。鳴っている間は着信音も
	鳴らす (#4507)。
-->
<template>
<div>
<span hidden data-testid="matrix-ringtone" :data-status="ringtoneStatus"></span>
<div v-if="ring != null" :class="$style.root" data-testid="matrix-incoming-call" :data-room-id="ring.roomId" :data-sender="ring.sender" :data-event-id="ring.eventId">
	<span :class="$style.text"><i class="ti ti-phone-incoming"></i> {{ ring.senderName }}から着信</span>
	<span v-if="callState.call != null" :class="$style.muted">応答すると、今の通話から退出します</span>
	<MkButton small primary :disabled="busy" data-testid="matrix-incoming-answer" @click="answer">応答する</MkButton>
	<MkButton small danger :disabled="busy" data-testid="matrix-incoming-decline" @click="decline">拒否する</MkButton>
	<span v-if="ringtoneStatus === 'blocked'" :class="$style.muted" data-testid="matrix-ringtone-blocked">ブラウザが音を止めているため、着信音を鳴らせません。画面を操作すると鳴ります</span>
	<span v-if="error !== ''" :class="$style.error">{{ error }}</span>
</div>
</div>
</template>

<script lang="ts" setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkButton } from '@/plugin-api.js';
import { callState, leaveCall, startCall } from './callState.js';
import { markRingHandled, ringState } from './incoming.js';
import { openCallScreen } from './navigation.js';
import { findCallTransport } from './rtc.js';
import { ringtone } from './ringtone.js';
import type { RingtoneStatus } from './ringtone.js';

const props = defineProps<{
	client: MatrixClient;
}>();

const busy = ref(false);
const error = ref('');
const ring = computed(() => ringState.incoming);

// 着信音は、呼び出しが出ていて、この端末で鳴らす設定で、この画面が見えている間だけ鳴らす。
// 本体はページを KeepAlive で取っておくので、離れたら止める (戻れば鳴らし直す)。
// 鳴っている途中でスピーカーを選び直したら、そのスピーカーで鳴らし直す
const shown = ref(true);
const ringtoneStatus = ref<RingtoneStatus>(ringtone.status);
const offStatus = ringtone.onStatus(s => { ringtoneStatus.value = s; });
watch(() => [ring.value != null && callState.ringtone && shown.value, callState.speakerDevice] as const, ([ringing, speaker]) => {
	if (ringing) void ringtone.start(speaker);
	else ringtone.stop();
}, { immediate: true });
onActivated(() => { shown.value = true; });
onDeactivated(() => { shown.value = false; });
onBeforeUnmount(() => {
	offStatus();
	ringtone.stop();
});

async function answer(): Promise<void> {
	const r = ring.value;
	if (r == null || busy.value) return;
	busy.value = true;
	error.value = '';
	try {
		const room = props.client.getRoom(r.roomId);
		if (room == null) throw new Error('ルームが見つかりません');
		const transport = await findCallTransport(props.client);
		if (transport == null) throw new Error('このhomeserverは通話に対応していません');
		// 待っている間に呼び出しが終わった (相手が切った、期限が過ぎた)。入ると、ひとりで
		// 通話を始めて相手を呼び返してしまう
		if (ringState.incoming?.eventId !== r.eventId) return;
		// 1つのタブで入れる通話は1つだけ
		if (callState.call != null) await leaveCall();
		await startCall(props.client, room, transport, { noRing: true });
		// 入れなかったら鳴らしたままにして、やり直すか拒否できるようにする
		if (callState.call == null || callState.roomId !== r.roomId) throw new Error(callState.error !== '' ? callState.error : '通話に参加できませんでした');
		markRingHandled(r.eventId);
		openCallScreen();
	} catch (err) {
		error.value = `応答できませんでした: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		busy.value = false;
	}
}

async function decline(): Promise<void> {
	const r = ring.value;
	if (r == null || busy.value) return;
	busy.value = true;
	error.value = '';
	// 送れなくても、この端末では鳴らすのをやめる (相手には期限まで呼び出し中に見える)
	markRingHandled(r.eventId);
	try {
		await props.client.sendRtcDecline(r.roomId, r.eventId);
	} catch (err) {
		console.warn('[matrix] could not send the decline', err);
	} finally {
		busy.value = false;
	}
}
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	padding: 10px 12px;
	margin-bottom: 12px;
	border-radius: 8px;
	background: var(--MI_THEME-accentedBg);
}

.text {
	font-weight: bold;
}

.muted {
	opacity: 0.8;
	font-size: 0.9em;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
