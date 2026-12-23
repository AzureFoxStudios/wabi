<script lang="ts">
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import { personalWorkspace } from '$lib/business/personalWorkspace';
	import { projects } from '$lib/business/store';
	import { pipableChannels } from '$lib/business/plannerScopes';
	import type { Project, ItemSignature } from '$lib/business/types';
	import SignatureRow from './SignatureRow.svelte';

	export let editingProject: Project | null = null;
	export let projectName = '';
	export let projectDescription = '';
	export let projectColor = '#5865f2';
	export let projectStartDate = '';
	export let projectTargetDate = '';
	export let projectParentId = '';
	/** Optional channel link — "pipe" this plan to a channel. */
	export let projectChannelId = '';
	/** Draft sign-offs (two-way bound with the host form). */
	export let projectDraftSignatures: ItemSignature[] = [];
	/** Legacy read-only signer shown when the project predates multi-sign. */
	export let projectLegacySignedBy: string | undefined = undefined;
	export let colorOptions: string[] = [];
	export let onClose: () => void = () => {};
	export let onSubmit: () => void = () => {};
</script>

<BaseModal isOpen onClose={onClose} size="md" closeLabel={$_('common.close')} title={editingProject ? $_('project_modal.edit_project') : $_('project_modal.new_project')}>
	<!-- The frame is the app's own, over the phone's bar; `.planner` brings the words and fields their looks. -->
	<div class="planner-dialog planner"><div class="modal modal--framed">
		<form on:submit|preventDefault={onSubmit}>
			<div class="form-group">
				<label for="projectName">{$_('messages.viewer.details_name')} *</label>
				<input id="projectName" type="text" bind:value={projectName} required />
			</div>

			<div class="form-group">
				<label for="projectDesc">{$_('project_modal.description')}</label>
				<textarea id="projectDesc" bind:value={projectDescription} rows="2"></textarea>
			</div>

			<div class="form-group">
				<label for="projectParent">{$_('project_modal.parent')}</label>
				<select id="projectParent" bind:value={projectParentId}>
					<option value="">{$_('project_modal.no_parent')}</option>
					{#each $projects.filter(p => p.id !== editingProject?.id) as project}
						<option value={project.id}>{project.name}</option>
					{/each}
				</select>
			</div>

			{#if !$personalWorkspace}
			<div class="form-group">
				<label for="projectChannel">{$_('project_modal.channel_ref')}</label>
				<select id="projectChannel" bind:value={projectChannelId}>
					<option value="">{$_('project_modal.no_channel_ref')}</option>
					{#each $pipableChannels as channel (channel.id)}
						<option value={channel.id}>#{channel.name}</option>
					{/each}
				</select>
				<small>{$_('project_modal.channel_help')}</small>
			</div>
			{/if}

			<div class="form-group">
				<span class="form-group-label">{$_('project_modal.color')}</span>
				<div class="color-picker">
					{#each colorOptions as color}
						<button
							type="button"
							class="color-option"
							class:selected={projectColor === color}
							style="background-color: {color}"
							aria-label={$_('project_modal.select_color', { values: { color } })}
							on:click={() => projectColor = color}
						></button>
					{/each}
				</div>
			</div>

			<div class="form-row">
				<div class="form-group">
					<label for="startDate">{$_('project_modal.start_date')}</label>
					<input id="startDate" type="date" bind:value={projectStartDate} />
				</div>
				<div class="form-group">
					<label for="targetDate">{$_('project_modal.target_end')}</label>
					<input id="targetDate" type="date" bind:value={projectTargetDate} />
				</div>
			</div>

			<div class="form-group">
				<SignatureRow bind:draftSignatures={projectDraftSignatures} legacySignedBy={projectLegacySignedBy} label={$_('project_modal.names_attached')} />
			</div>

			<div class="form-actions">
				<button type="button" class="cancel-btn" on:click={onClose}>{$_('common.cancel')}</button>
				<button type="submit" class="submit-btn">
					{editingProject ? $_('project_modal.save_changes') : $_('project_modal.create_project')}
				</button>
			</div>
		</form>
	</div></div>
</BaseModal>
