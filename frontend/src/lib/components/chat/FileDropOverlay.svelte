<!--
	Shown by a conversation view while files are dragged over it (see ./fileDropZone.ts). The view's
	root is the positioned box it covers; the rules live in styles/components/chat-upload.css.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';
</script>

<div class="drag-overlay overlay">
	<div class="drag-overlay-content">
		<div class="drag-icon"><Icon name="upload" size={28} /></div>
		<div class="drag-text">{$_('chat.drag.drop_to_upload')}</div>
	</div>
</div>
