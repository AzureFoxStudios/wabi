<!-- A link twice: a picture for a phone's camera, and the text to send. `first`: passing it on is what the screen is for. -->
<script lang="ts">
	import QRCode from 'qrcode';
	import { _ } from '$lib/i18n';

	let { link, first = false, alt }: { link: string; first?: boolean; alt?: string } = $props();
	let picture = $state('');
	let noPicture = $state(false);
	let copied = $state(false);
	let byHand = $state(false);
	let field = $state<HTMLInputElement>();

	$effect(() => {
		const shown = link;
		picture = '';
		copied = byHand = noPicture = false;
		// Without a picture there is still the link.
		QRCode.toDataURL(shown, { width: 480, margin: 3, errorCorrectionLevel: 'M' }).then((made) => { if (shown === link) picture = made; }, () => { if (shown === link) noPicture = true; });
	});
	async function copy() {
		try { await navigator.clipboard.writeText(link); copied = true; }
		catch { field?.select(); byHand = true; }
	}
</script>

<div class="invite-code">
	{#if !noPicture}
		<p>{$_('host_page.code_scan')}</p>
		<div class="invitation-qr">{#if picture}<img src={picture} alt={alt ?? $_('host_page.qr_alt')} width="240" height="240" />{/if}</div>
	{/if}
	<label class="w-label" for="invite-result">{$_('host_page.code_send')}</label>
	<div class="invite-code__link">
		<input class="w-field" id="invite-result" readonly value={link} bind:this={field} onfocus={(event) => event.currentTarget.select()} />
		<button type="button" class="w-btn" class:w-btn--primary={first} id="copy-invitation" onclick={copy}>{copied ? $_('host_page.copied') : $_('ast.invite_link_copy')}</button>
	</div>
	{#if byHand}<p class="w-field-foot" role="status"><span class="w-field-hint">{$_('ast.invite_link_copy_failed')}</span></p>{/if}
</div>
