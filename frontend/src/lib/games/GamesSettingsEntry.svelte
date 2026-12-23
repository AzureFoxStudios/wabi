<!-- Settings › Games: doors to the game board, which holds the choices themselves. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { openGames } from './navigation';
</script>

<section class="settings-block" aria-labelledby="games-settings-title">
	<h3 class="settings-block__title" id="games-settings-title">{$_('games_ws.title_own')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label">{$_('gse.board')}</p>
				<p class="w-srow__hint">{$_('gse.board_hint')}</p>
			</div>
			<div class="w-srow__control"><button type="button" class="w-btn w-btn--sm" onclick={() => openGames()}>{$_('gse.open_board')}</button></div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label">{$_('games_ws.tab_steam')}</p>
				<p class="w-srow__hint">{$_('gse.steam_hint')}</p>
			</div>
			<div class="w-srow__control"><button type="button" class="w-btn w-btn--sm" onclick={() => openGames({ tab: 'steam' })}>{$_('gse.open_steam')}</button></div>
		</div>
	</div>
</section>
