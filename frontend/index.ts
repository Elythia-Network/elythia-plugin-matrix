/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineAsyncComponent } from 'vue';
import { definePlugin } from '@/plugin-api.js';
import CallBanner from './CallBanner.vue';
import { initNavigation } from './navigation.js';
import { initServerConfig } from './serverConfig.js';

// **入口には、ページの登録とナビの項目と、通話中の帯だけを置く。** この入口は、Matrix を
// 使わない利用者も含めて全員が起動のときに読み込む。SDK と画面は、ページを開いたときに
// 初めて読み込む (Elythia-Network/elythia#4478)。帯は SDK を読まない (#4494)。
export default definePlugin({
	name: 'matrix',
	pages: [
		{
			path: '/',
			component: defineAsyncComponent(() => import('./MatrixPage.vue')),
			navTitle: 'Matrix',
			navIcon: 'ti ti-messages',
		},
		{
			// 勧める homeserver をいつでも変えられるようにする (#14)
			path: '/',
			component: defineAsyncComponent(() => import('./AdminPage.vue')),
			admin: true,
			navTitle: 'Matrix',
			navIcon: 'ti ti-messages',
		},
		{
			// 通話の画面 (Elythia-Network/elythia#4500)。通話に入ると開く。ナビには出さない
			path: '/call',
			component: defineAsyncComponent(() => import('./CallPage.vue')),
		},
		{
			// OAuth のログインから戻る先。ナビには出さない
			path: '/callback',
			component: defineAsyncComponent(() => import('./CallbackPage.vue')),
		},
	],
	// 同期は Matrix の画面を開いてから始める。起動のときは、通話中の帯を登録するだけ。
	// 帯は、通話していなければ何も描かない
	setup(host) {
		initServerConfig((endpoint, params) => host.api(endpoint, params));
		initNavigation(host);
		host.slot('app:banner', { component: CallBanner });
	},
});
