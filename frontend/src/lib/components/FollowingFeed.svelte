<!--
	Following (design contract §8.11, §7.16): the channels you follow, kept on this device.
	A page header (kicker, serif title, one truthful line, mono counts), then the followed channels
	on this server as 56px rows (glyph stamp, name, kind, unread count, alert level, Unfollow), then
	the latest previews from every saved server as quiet rows. Everything is on --w-* roles.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import { openHere, roomLink } from '$lib/context-menu/thingLinks';
	import { canOpenDetachedPanel, openChannelWindow } from '$lib/detachedPanels';
	import { createEventDispatcher } from 'svelte';
	import { channels, channelMessages, channelUnreadCounts, currentChannel, type Channel } from '$lib/socket';
	import { openChannel as openChannelOnStage } from '$lib/channelNavigation';
	import {
		FOLLOW_ALERT_LEVEL_KEYS,
		allServerFollowedChannels,
		currentServerFollowedChannels,
		cycleChannelFollowAlertLevel,
		getChannelFollowPreference,
		setChannelFollowAlertLevel,
		getCurrentFollowServerUrl,
		unfollowChannel
	} from '$lib/following';
	import { followedChannelSnapshots } from '$lib/followingSnapshots';
	import { inFewWords } from '$lib/inFewWords';
	import { currentSavedServer, switchToSavedServerChannel } from '$lib/savedServers';
	import { resolveServerUrl } from '$lib/serverUrl';
	import { getChannelTypeLabelKey } from '$lib/channelTypes';
	import Icon from '$lib/components/ui/Icon.svelte';

	const MAX_FEED_ITEMS = 64;
	const dispatch = createEventDispatcher<{
		openChannel: { channelId: string };
	}>();

	$: followedChannels = $currentServerFollowedChannels
		.map((preference) => {
			const channel = $channels.find((candidate) => candidate.id === preference.channelId);
			if (!channel) return null;
			return {
				channel,
				preference,
				unreadCount: $channelUnreadCounts[channel.id] || 0,
				previewCount: ($channelMessages[channel.id] || []).length
			};
		})
		.filter(Boolean) as Array<{
			channel: Channel;
			preference: (typeof $currentServerFollowedChannels)[number];
			unreadCount: number;
			previewCount: number;
		}>;

	$: snapshotFeedItems = $followedChannelSnapshots.slice(0, MAX_FEED_ITEMS);
	$: currentServerUrl = getCurrentFollowServerUrl();
	$: currentServerName = $currentSavedServer?.effectiveName || resolveServerUrl().url;
	$: followedUnreadCount = followedChannels.reduce((sum, entry) => sum + entry.unreadCount, 0);
	$: totalFollowCount = $allServerFollowedChannels.length;

	function openChannel(channelId: string): void {
		openChannelOnStage(channelId);
		dispatch('openChannel', { channelId });
	}

	function openSnapshot(serverUrl: string, channelId: string): void {
		if (serverUrl === currentServerUrl) {
			openChannel(channelId);
			return;
		}
		switchToSavedServerChannel(serverUrl, channelId);
	}

	function cycleAlert(channelId: string): void {
		cycleChannelFollowAlertLevel(channelId);
	}

	/** A followed room, here or on another saved server. */
	const roomThing = (name: string, channelId: string, serverUrl: string, open: () => void): Thing => ({
		kind: 'room',
		title: name,
		actions: () => {
			const here = serverUrl === currentServerUrl ? $channels.find((channel) => channel.id === channelId) : undefined;
			const level = getChannelFollowPreference(channelId, serverUrl)?.alertLevel;
			return {
				open,
				href: roomLink(channelId, serverUrl),
				window: here && canOpenDetachedPanel() ? () => openChannelWindow(here) : undefined,
				choices: level ? [{
					id: 'alerts',
					label: $_('thing_menu.alerts'),
					options: (Object.keys(FOLLOW_ALERT_LEVEL_KEYS) as (keyof typeof FOLLOW_ALERT_LEVEL_KEYS)[]).map((key) => ({
						id: key, label: $_(FOLLOW_ALERT_LEVEL_KEYS[key]), checked: key === level, run: () => setChannelFollowAlertLevel(channelId, key, serverUrl)
					}))
				}] : [],
				own: level ? [{ id: 'unfollow', label: $_('following.unfollow'), icon: 'feed', onSelect: () => unfollowChannel(channelId, serverUrl) }] : []
			};
		}
	});

	/** Today: the time; another day: the date (mono in the row). */
	function formatTimestamp(timestamp: number): string {
		try {
			const date = new Date(timestamp);
			const today = date.toDateString() === new Date().toDateString();
			return new Intl.DateTimeFormat(undefined, today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' }).format(date);
		} catch {
			return '';
		}
	}

	function summarizeChannel(channel: Channel): string {
		return $_(getChannelTypeLabelKey(channel.type));
	}

	function summarizeSnapshotChannel(channelType: Channel['type'] | undefined): string {
		return $_(getChannelTypeLabelKey(channelType));
	}
</script>

<section class="following" aria-labelledby="following-title">
	<header class="following__head">
		<p class="w-kicker">{$_('chan_sidebar.following')}</p>
		<h1 class="following__title" id="following-title">{$_('notif.followed')}</h1>
		<p class="following__truth">{$_('following.truth')}</p>
		<p class="following__counts"><span>{$_('following.followed_count', { values: { count: totalFollowCount } })}</span><span aria-hidden="true">·</span><span>{$_('following.unread_here', { values: { count: followedUnreadCount } })}</span></p>
	</header>

	{#if totalFollowCount === 0}
		<div class="following__empty">
			<Icon name="feed" size={28} class="following__empty-glyph" />
			<h2 class="following__empty-title">{$_('following.empty_title')}</h2>
			<p class="following__empty-text">{$_('following.empty_text')}</p>
		</div>
	{:else}
		<section class="following__section" aria-labelledby="following-here">
			<h2 class="w-kicker following__kicker" id="following-here">{$_('following.on_server', { values: { name: currentServerName } })}</h2>
			{#if followedChannels.length === 0}
				<p class="following__note">{$_('following.none_here')}</p>
			{:else}
				<ul class="following__list">
					{#each followedChannels as entry (entry.channel.id)}
						<li class="follow-row" class:follow-row--current={$currentChannel === entry.channel.id} class:follow-row--unread={entry.unreadCount > 0} use:thing={roomThing(entry.channel.name, entry.channel.id, currentServerUrl, () => openChannel(entry.channel.id))}>
							<span class="follow-row__stamp" aria-hidden="true"><Icon name="hash" size={14} /></span>
							<span class="follow-row__text">
								<span class="follow-row__name">{entry.channel.name}</span>
								<span class="follow-row__meta">{[summarizeChannel(entry.channel), entry.previewCount && $_('following.recent_count', { values: { count: entry.previewCount } })].filter(Boolean).join(' · ')}</span>
							</span>
							{#if entry.unreadCount > 0}<span class="w-badge w-badge--sm follow-row__count" aria-label={$_('following.unread_count', { values: { count: entry.unreadCount } })}>{entry.unreadCount}</span>{/if}
							<span class="follow-row__actions">
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label={$_('following.alert_level_for', { values: { name: entry.channel.name, level: $_(FOLLOW_ALERT_LEVEL_KEYS[entry.preference.alertLevel]) } })} title={$_('following.change_alert')} on:click={() => cycleAlert(entry.channel.id)}><Icon name="bell" size={14} />{$_(FOLLOW_ALERT_LEVEL_KEYS[entry.preference.alertLevel])}</button>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-label={$_('following.unfollow_named', { values: { name: entry.channel.name } })} on:click={() => unfollowChannel(entry.channel.id)}>{$_('following.unfollow')}</button>
							</span>
							<a class="follow-row__hit" href={roomLink(entry.channel.id, currentServerUrl)} data-thing-link aria-label={$_('following.open_named', { values: { name: entry.channel.name } })} on:click={(event) => openHere(event, () => openChannel(entry.channel.id))}></a>
						</li>
					{/each}
				</ul>
			{/if}
		</section>

		<section class="following__section" aria-labelledby="following-recent">
			<h2 class="w-kicker following__kicker" id="following-recent">{$_('following.recent_title')}</h2>
			<p class="following__note">{$_('following.recent_desc')}</p>
			{#if snapshotFeedItems.length === 0}
				<p class="following__note following__note--empty">{$_('following.no_recent')}</p>
			{:else}
				<ul class="following__list">
					{#each snapshotFeedItems as item (`${item.serverUrl}:${item.channelId}:${item.previewMessages[0]?.id || item.updatedAt}`)}
						{@const last = item.previewMessages[item.previewMessages.length - 1]}
						<li class="follow-row follow-row--post" class:follow-row--unread={item.unreadCount > 0} use:thing={roomThing(item.channelName, item.channelId, item.serverUrl, () => openSnapshot(item.serverUrl, item.channelId))}>
							<span class="follow-row__stamp" aria-hidden="true"><Icon name="hash" size={14} /></span>
							<span class="follow-row__text">
								<span class="follow-row__name">{item.channelName}<span class="follow-row__server"> · {item.serverName || item.serverUrl}</span></span>
								<span class="follow-row__body">{#if last}<strong>{last.user}</strong> {$inFewWords(last, item.serverUrl === currentServerUrl ? item.channelId : '').words}{:else}{$_('following.no_preview')} · {summarizeSnapshotChannel(item.channelType)}{/if}</span>
							</span>
							{#if item.unreadCount > 0}<span class="w-badge w-badge--sm follow-row__count" aria-label={$_('following.unread_count', { values: { count: item.unreadCount } })}>{item.unreadCount}</span>{/if}
							<time class="follow-row__time" datetime={new Date(item.lastActivityAt).toISOString()}>{formatTimestamp(item.lastActivityAt)}</time>
							<a class="follow-row__hit" href={roomLink(item.channelId, item.serverUrl)} data-thing-link aria-label={$_('following.open_on', { values: { name: item.channelName, server: item.serverName || item.serverUrl } })} on:click={(event) => openHere(event, () => openSnapshot(item.serverUrl, item.channelId))}></a>
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	{/if}
</section>

<style>
	.following { flex: 1; min-height: 0; box-sizing: border-box; overflow-y: auto; padding: 40px var(--w-gutter, 32px) 56px; background: var(--w-bg); color: var(--w-text); }
	.following > * { width: min(760px, 100%); margin-inline: auto; }
	.following__head { margin-bottom: 28px; }
	.following__title { margin: 6px 0 6px; font: var(--w-t-display); color: var(--w-text); text-wrap: balance; }
	.following__truth { margin: 0; max-width: 64ch; font: var(--w-t-ui); color: var(--w-mute); }
	.following__counts { display: flex; gap: 8px; margin: 10px 0 0; font: var(--w-t-mono); font-variant-numeric: tabular-nums; color: var(--w-faint); }
	.following__section + .following__section { margin-top: 32px; }
	.following__kicker { margin: 0 0 6px; }
	.following__note { margin: 0 0 8px; font: var(--w-t-small); color: var(--w-mute); }
	.following__note--empty { color: var(--w-faint); }
	.following__list { margin: 0; padding: 0; list-style: none; border-top: var(--w-bw) solid var(--w-line); }

	.follow-row { position: relative; display: grid; grid-template-columns: 28px minmax(0, 1fr) auto auto; align-items: center; column-gap: 14px; min-height: 56px; padding: 8px 10px; border-bottom: var(--w-bw) solid var(--w-line); }
	.follow-row--post { grid-template-columns: 28px minmax(0, 1fr) auto auto; }
	.follow-row:hover { background: color-mix(in srgb, var(--w-raise) 60%, transparent); }
	.follow-row--current .follow-row__name { color: var(--w-accent); }
	.follow-row__hit { position: absolute; inset: 0; z-index: 0; min-height: 0; margin: 0; padding: 0; border: 0; background: transparent; cursor: pointer; }
	.follow-row__hit:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.follow-row__actions { position: relative; z-index: 1; display: inline-flex; gap: 2px; }
	.follow-row__stamp { display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--radius-inner); background: var(--w-raise); color: var(--w-mute); }
	.follow-row__text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
	.follow-row__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: var(--w-t-label); color: var(--w-text); }
	.follow-row--unread .follow-row__name { font-weight: 700; }
	.follow-row__server { font-weight: 400; color: var(--w-faint); }
	.follow-row__meta { font: var(--w-t-small); color: var(--w-faint); }
	.follow-row__body { overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; font: var(--w-t-small); color: var(--w-mute); }
	.follow-row__body strong { font-weight: 500; color: var(--w-text); }
	.follow-row__count { position: relative; z-index: 1; }
	.follow-row__time { font: var(--w-t-mono); font-variant-numeric: tabular-nums; color: var(--w-faint); white-space: nowrap; }

	.following__empty { max-width: 460px; padding-top: 12px; }
	.following__empty :global(.following__empty-glyph) { color: var(--w-faint); }
	.following__empty-title { margin: 12px 0 6px; font: 600 calc(20px * var(--w-fs)) / calc(26px * var(--w-fs)) var(--w-serif); color: var(--w-text); }
	.following__empty-text { margin: 0; font: var(--w-t-ui); color: var(--w-mute); }

	:global(:root[data-char='contrast']) .follow-row:hover { background: transparent; box-shadow: inset 0 0 0 var(--w-bw) var(--w-text); }

	@media (max-width: 768px) {
		.following { padding: 20px 16px 40px; }
		.follow-row { grid-template-columns: 28px minmax(0, 1fr) auto; row-gap: 4px; padding: 10px 4px; }
		.follow-row__actions { grid-column: 2 / -1; grid-row: 2; }
	}
</style>
