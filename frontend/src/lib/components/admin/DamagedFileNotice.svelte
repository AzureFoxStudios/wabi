<script lang="ts">
	/**
	 * Admin › Rules overview: one settings file the server cannot read, and what to do. For some
	 * the owner has a button here: a copy of the file is kept and a new one begins, or the
	 * server goes on without a file that is gone. It asks for the
	 * password, and the server decides (`/api/admin/server-rules/start-again`).
	 */
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { startFileAgain } from '$lib/api/damagedFiles';
	import { requestStepupToken } from '$lib/api/stepup';
	import { getApiBaseFor } from '$lib/api/utils';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import { promptPassword } from '$lib/confirm';
	import { passwordWaitOf } from '$lib/passwordWait';
	import Notice from '../ui/Notice.svelte';

	let { file, advice: usual, server, isGone, mayStartAgain, onDone }: {
		file: string;
		advice: string;
		server: string;
		/** The server waits for the owner's word about it. */
		isGone: boolean;
		mayStartAgain: boolean;
		onDone: () => void;
	} = $props();

	/** Words for the three things the button can mean. */
	const words = $derived(file === 'blacklist.txt' ? 'nobody_banned' : file === 'admin_policies.json' ? 'start_again' : 'go_on_without');
	/** The files of the private chats hold something else than the settings of rooms. */
	const PRIVATE: Record<string, string> = { 'e2ee_state.json': '_encryption', 'conversation_hidden.json': '_deleted_chats' };
	const about = $derived(words === 'go_on_without' ? (PRIVATE[file] ?? '') : '');
	const advice = $derived(words === 'go_on_without' && isGone ? $_(about ? 'rules_overview.file_gone_private' : 'rules_overview.file_gone') : usual);
	let busy = $state(false);
	let problem = $state('');

	/** The password is spent at once and never kept. */
	async function startAgain(): Promise<void> {
		if (busy) return;
		busy = true;
		problem = '';
		const generation = authSessionGeneration(server);
		try {
			const password = await promptPassword({
				title: $_(`rules_overview.${words}_title`),
				body: $_(`rules_overview.${words}_body${about}`),
				confirm: $_(`rules_overview.${words}`),
				cancel: $_('common.cancel'),
				label: $_('rules_overview.start_again_password'),
				danger: true
			});
			if (!password || authSessionGeneration(server) !== generation) return;
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			await startFileAgain(server, token, await requestStepupToken(getApiBaseFor(server), token, password), file);
			onDone();
		} catch (error) {
			console.warn('[Admin] start again failed:', error);
			const e = error as { status?: unknown; stage?: unknown } | null;
			problem = passwordWaitOf(error) || $_(e?.stage === 'stepup' && e?.status === 401 ? 'rnp.peer_wrong_password' : 'rules_overview.start_again_failed');
		} finally {
			busy = false;
		}
	}
</script>

<Notice
	title={$_('rules_overview.file_unreadable', { values: { file } })}
	text={problem ? `${advice} ${problem}` : advice}
	retryLabel={$_(`rules_overview.${words}`)}
	onretry={mayStartAgain ? () => void startAgain() : undefined}
/>
