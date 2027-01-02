<!--
	A link twice: a picture for a phone's camera, and the text to send. `first`: passing it on is what the screen is for.
	`message`: what somebody in another house gets, whole. It stands first, because it works everywhere. Without
	a `link` the Wi-Fi is shut, and the message is all there is. `scan`: what stands above the picture.
	`ongiven`: it was copied, so somebody may have it from now on.
-->
<script lang="ts">
	import QRCode from 'qrcode';
	import { copyToClipboard } from '$lib/clipboard';
	import { _ } from '$lib/i18n';

	let { link, message = '', first = false, alt, scan, ongiven }: { link: string; message?: string; first?: boolean; alt?: string; scan?: string; ongiven?: () => void } = $props();
	let picture = $state('');
	let noPicture = $state(false);
	/** Which of the two was copied last, and which one only got selected. */
	let copied = $state<'message' | 'link' | ''>('');
	let byHand = $state<'message' | 'link' | ''>('');
	let field = $state<HTMLInputElement>();
	let letter = $state<HTMLTextAreaElement>();

	$effect(() => {
		const shown = link;
		picture = '';
		copied = byHand = '';
		noPicture = false;
		if (!shown) return;
		// Without a picture there is still the link.
		QRCode.toDataURL(shown, { width: 480, margin: 3, errorCorrectionLevel: 'M' }).then((made) => { if (shown === link) picture = made; }, () => { if (shown === link) noPicture = true; });
	});
	async function copy(which: 'message' | 'link') {
		copied = byHand = '';
		try { await copyToClipboard(which === 'message' ? message : link); copied = which; ongiven?.(); }
		catch { (which === 'message' ? letter : field)?.select(); byHand = which; }
	}
</script>

{#snippet selected(which: 'message' | 'link')}{#if byHand === which}<p class="w-field-foot" role="status"><span class="w-field-hint">{$_('ast.invite_link_copy_failed')}</span></p>{/if}{/snippet}

<div class="invite-code" oncopy={() => ongiven?.()}>
	{#if message}
		<label class="w-label" for="invite-message">{$_('host_page.send_message')}</label>
		<textarea class="w-field invite-code__message" id="invite-message" readonly rows="11" spellcheck="false" value={message} bind:this={letter} onfocus={(event) => event.currentTarget.select()}></textarea>
		<button type="button" class="w-btn w-btn--primary w-btn--lg" id="copy-message" onclick={() => copy('message')}>{copied === 'message' ? $_('host_page.copied') : $_('host_page.copy_message')}</button>
		{@render selected('message')}
		<h2>{$_('host_page.with_you')}</h2>
	{/if}
	{#if link}
		{#if !noPicture}
			<p>{scan ?? $_('host_page.code_scan')}</p>
			<div class="invitation-qr">{#if picture}<img src={picture} alt={alt ?? $_('host_page.qr_alt')} width="240" height="240" />{/if}</div>
		{/if}
		<label class="w-label" for="invite-result">{$_('host_page.code_send')}</label>
		<div class="invite-code__link">
			<input class="w-field" id="invite-result" readonly value={link} bind:this={field} onfocus={(event) => event.currentTarget.select()} />
			<button type="button" class="w-btn" class:w-btn--primary={first} id="copy-invitation" onclick={() => copy('link')}>{copied === 'link' ? $_('host_page.copied') : $_('ast.invite_link_copy')}</button>
		</div>
		{@render selected('link')}
	{/if}
</div>

<style>
	.invite-code > p {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-chat);
	}
	/* Its place is kept while the picture is drawn. Black on white in every theme: a camera has to read it. */
	.invitation-qr {
		width: 240px;
		height: 240px;
		margin-block: 16px;
		overflow: hidden;
		border-radius: var(--radius-md);
	}
	.invitation-qr > img {
		display: block;
		width: 100%;
		height: 100%;
	}
	/* The whole message is there to be read before it is sent. */
	textarea.invite-code__message {
		resize: none;
		font: var(--w-t-ui);
		overflow-wrap: anywhere;
	}
	#copy-message {
		width: 100%;
		margin-top: 12px;
	}
	.invite-code > h2 {
		margin: 32px 0 4px;
	}
	.invite-code__link {
		display: flex;
		gap: 8px;
	}
	.invite-code__link > input {
		flex: 1;
		min-width: 0;
		font: var(--w-t-mono);
	}
	.invite-code__link > .w-btn {
		flex: none;
		height: 38px;
	}
</style>
