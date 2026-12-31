<!-- "I know, get on with it", and in one small line what that does. -->
<script lang="ts">
	import { _ } from '$lib/i18n';

	let { does, doing, busy = false, disabled = false, onclick }: { does: string; doing: string; busy?: boolean; disabled?: boolean; onclick: () => void } = $props();
</script>

<div class="get-on">
	<button type="button" class="w-btn w-btn--quiet" aria-busy={busy} {disabled} {onclick}><span class="w-btn__swap"><span>{$_('common.get_on_with_it')}</span><span>{busy ? doing : ''}</span></span></button>
	<p>{does}</p>
</div>
