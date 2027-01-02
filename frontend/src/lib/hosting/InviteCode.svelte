<!--
	A link twice: a picture for a phone's camera, and the text to send. `first`: passing it on is what the screen is for.
	`message`: what somebody in another house gets, whole. It stands first, because it works everywhere. Without
	a `link` the Wi-Fi is shut, and the message is all there is.
-->
<script lang="ts">
	import QRCode from 'qrcode';
	import { _ } from '$lib/i18n';

	let { link, message = '', first = false, alt }: { link: string; message?: string; first?: boolean; alt?: string } = $props();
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
		try { await navigator.clipboard.writeText(which === 'message' ? message : link); copied = which; }
		catch { (which === 'message' ? letter : field)?.select(); byHand = which; }
	}
</script>

{#snippet selected(which: 'message' | 'link')}{#if byHand === which}<p class="w-field-foot" role="status"><span class="w-field-hint">{$_('ast.invite_link_copy_failed')}</span></p>{/if}{/snippet}

<div class="invite-code">
	{#if message}
		<label class="w-label" for="invite-message">{$_('host_page.send_message')}</label>
		<textarea class="w-field invite-code__message" id="invite-message" readonly rows="11" spellcheck="false" value={message} bind:this={letter} onfocus={(event) => event.currentTarget.select()}></textarea>
		<button type="button" class="w-btn w-btn--primary w-btn--lg" id="copy-message" onclick={() => copy('message')}>{copied === 'message' ? $_('host_page.copied') : $_('host_page.copy_message')}</button>
		{@render selected('message')}
		<h2>{$_('host_page.with_you')}</h2>
	{/if}
	{#if link}
		{#if !noPicture}
			<p>{$_('host_page.code_scan')}</p>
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
