<script lang="ts">
    import { onDestroy } from 'svelte';
    import { get } from 'svelte/store';
    import { channels } from '$lib/channelStore';
    import { currentUser } from '$lib/presenceIdentity';
    import { mobileTabQueue } from '$lib/mobileTabQueue';
    import { stageComposerHandoff } from '$lib/composerHandoff';
    import { workspaceLink } from './bridge';
    import { linkAnchor } from './anchors';
    import type { ArtifactSession } from './session';
    import { Said } from './said';
    import { spoken } from './serverWords';
    import { _ } from '$lib/i18n';
    import { toast } from '$lib/toast';
    import BaseModal from '$lib/components/BaseModal.svelte';
    import Icon from '$lib/components/ui/Icon.svelte';

    let { session, anchor = null }: { session: ArtifactSession; anchor?: string | null } = $props();
    let dialogOpen = $state(false), channelId = $state('');
    let reference = $state(''), busy = $state(false), error = $state('');
    /** Passing results are toasts; failures outside the dialog are error toasts (never a band). */
    function say(message: string, withPlanner = false) {
        toast(message, { tone: 'info', timeout: 8000, ...(withPlanner && savedTask ? { action: $_('office.task.open'), onAction: () => { if (savedTask?.isCurrent() && session.scope.isCurrent()) mobileTabQueue.openAddonTab('planner'); } } : {}) });
    }
    const words = (e: unknown) => { if (!(e instanceof Said)) console.error('[office] handoff', e); return spoken(e, $_, $_(`office.trouble.${session.record.kind}`), ''); };
    function fail(e: unknown) { toast(words(e), { tone: 'error', timeout: 9000 }); }
    let savedTask = $state<{ id: string; persisted: boolean; flush: () => Promise<boolean>; isCurrent: () => boolean } | null>(null);
    let alive = true;
    const check = () => { if (!alive || !session.scope.isCurrent()) throw new Said($_('office.discuss.other_account')); };
    onDestroy(() => { alive = false; });

    function referenceText(): string {
        check();
        if (!session.record.meta) throw new Said($_('office.discuss.share_first'));
        return $_('office.discuss.message', { values: { what: $_(`office.discuss.what_${session.record.kind}`), link: workspaceLink(session.scope.server, session.id, session.record.kind, linkAnchor(anchor)) } });
    }
    /** Opens the "Discuss in chat" dialog (called from the editor's ⋯ menu). */
    export function showDiscussion() {
        error = '';
        try { reference = referenceText(); channelId = ''; dialogOpen = true; }
        catch (e) { fail(e); }
    }
    async function discuss() {
        if (busy) return;
        busy = true; error = '';
        try {
            check();
            const target = get(channels).find(channel => channel.id === channelId && channel.type === 'text');
            if (!target) throw new Said($_('office.discuss.no_channel'));
            const { captureGroupAccess } = await import('$lib/groupAccess');
            const { openChannel } = await import('$lib/channelNavigation');
            check();
            const allowed = captureGroupAccess(target.id), scope = session.scope;
            await session.flush(); check();
            if (!allowed()) throw new Said($_('office.discuss.channel_changed'));
            stageComposerHandoff(target.id, reference, () => scope.isCurrent() && allowed());
            dialogOpen = false; openChannel(target.id); mobileTabQueue.setActiveChannel(target.id);
            say($_('office.discuss.done'));
        } catch (e) { if (alive) error = words(e); }
        finally { if (alive) busy = false; }
    }
    async function readyPlanner(storage: typeof import('$lib/business/deviceStorage')): Promise<void> {
        storage.reloadFromStorage();
        await new Promise<void>((resolve, reject) => {
            let done = false, unsubscribe = () => {};
            const finish = (problem?: Error) => {
                if (done) return; done = true;
                queueMicrotask(() => { clearTimeout(timeout); unsubscribe(); problem ? reject(problem) : resolve(); });
            };
            const timeout = setTimeout(() => finish(new Said($_('office.task.slow'))), 10000);
            unsubscribe = storage.plannerStorage.subscribe(status => {
                try { check(); } catch (e) { finish(e instanceof Error ? e : new Error(String(e))); return; }
                if (status.loaded) finish();
                else if (status.error) { console.error('[office] planner', status.error); finish(new Said($_('office.task.slow'))); }
            });
        });
    }
    /** Saves a private Planner task holding only the reference (called from the ⋯ menu). */
    export async function createTask() {
        if (busy) return;
        busy = true; error = '';
        try {
            check();
            // A failed write retries the captured original task. A later explicit
            // click after success creates a new task for the current selection.
            if (savedTask && !savedTask.persisted) {
                if (!savedTask.isCurrent()) throw new Said($_('office.task.other_account'));
                if (!(await savedTask.flush())) throw new Said($_('office.task.not_saved'));
                check(); savedTask.persisted = true;
                say($_('office.task.done_before'), true);
                return;
            }
            const text = referenceText();
            await session.flush(); check();
            const store = await import('$lib/business/store');
            const storage = await import('$lib/business/deviceStorage');
            await readyPlanner(storage); check();
            const captured = storage.capturePlannerSession();
            if (!captured.isCurrent()) throw new Said($_('office.discuss.other_account'));
            const user = get(currentUser);
            const todo = store.addTodo({ title: $_('office.task.title'), description: text, status: 'todo', priority: 'medium', createdBy: String(user?.dbUserId || user?.id || 'local'), visibility: 'private' });
            savedTask = { id: todo.id, persisted: false, flush: () => captured.session.flush(), isCurrent: captured.isCurrent };
            if (!(await savedTask.flush())) throw new Said($_('office.task.not_saved'));
            check(); savedTask.persisted = true;
            say($_('office.task.done'), true);
        } catch (e) { if (alive) fail(e); }
        finally { if (alive) busy = false; }
    }
</script>
<BaseModal isOpen={dialogOpen} onClose={() => { if (!busy) dialogOpen = false; }} size="md" padded title={$_('office.discuss.title')} note={$_('office.discuss.note')} ariaLabel={$_('office.discuss.title')}>
    <div class="workspace-handoff">
        <p class="workspace-handoff__text">{$_('office.discuss.text')}</p>
        <pre class="workspace-handoff__reference">{reference}</pre>
        <label class="w-label" for="handoff-channel">{$_('office.discuss.channel')}</label>
        <label class="w-field"><select id="handoff-channel" aria-label={$_('office.discuss.channel_field')} bind:value={channelId} disabled={busy}><option value="" disabled>{$_('office.discuss.choose')}</option>{#each $channels.filter(channel => channel.type === 'text') as channel (channel.id)}<option value={channel.id}>{channel.name}</option>{/each}</select><Icon name="chevDown" /></label>
        {#if error}<p class="workspace-share__error" role="alert"><Icon name="alert" size={16} />{error}</p>{/if}
    </div>
    <div slot="footer" class="w-dialog__foot">
        <button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={() => (dialogOpen = false)}>{$_('common.cancel')}</button>
        <button type="button" class="w-btn w-btn--primary" disabled={busy || !channelId} onclick={() => void discuss()}>{$_('office.discuss.go')}</button>
    </div>
</BaseModal>
