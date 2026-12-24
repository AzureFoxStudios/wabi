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
    import { toast } from '$lib/toast';
    import BaseModal from '$lib/components/BaseModal.svelte';
    import Icon from '$lib/components/ui/Icon.svelte';

    let { session, anchor = null }: { session: ArtifactSession; anchor?: string | null } = $props();
    let dialogOpen = $state(false), channelId = $state('');
    let reference = $state(''), busy = $state(false), error = $state('');
    /** Passing results are toasts; failures outside the dialog are error toasts (never a band). */
    function say(message: string, withPlanner = false) {
        toast(message, { tone: 'info', timeout: 8000, ...(withPlanner && savedTask ? { action: 'Open Planner', onAction: () => { if (savedTask?.isCurrent() && session.scope.isCurrent()) mobileTabQueue.openAddonTab('planner'); } } : {}) });
    }
    function fail(e: unknown) { toast(e instanceof Error ? e.message : String(e), { tone: 'error', timeout: 9000 }); }
    let savedTask = $state<{ id: string; persisted: boolean; flush: () => Promise<boolean>; isCurrent: () => boolean } | null>(null);
    let alive = true;
    const check = () => { if (!alive || !session.scope.isCurrent()) throw new Error('The account or server changed. No reference was sent.'); };
    onDestroy(() => { alive = false; });

    function referenceText(): string {
        check();
        const meta = session.record.meta;
        if (!meta) throw new Error('Share this artifact first. Creating a reference does not upload or grant access to a private file.');
        return `Wabi ${session.record.kind === 'document' ? 'document' : session.record.kind === 'sheets' ? 'spreadsheet' : 'presentation'} reference · observed revision ${meta.sequence}\n${workspaceLink(session.scope.server, session.id, session.record.kind, linkAnchor(anchor))}\nThis link follows the saved artifact and requires existing access.`;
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
            if (!target) throw new Error('Choose an available text channel.');
            const { captureGroupAccess } = await import('$lib/groupAccess');
            const { openChannel } = await import('$lib/channelNavigation');
            check();
            const allowed = captureGroupAccess(target.id), scope = session.scope;
            await session.flush(); check();
            if (!allowed()) throw new Error('Channel access changed.');
            stageComposerHandoff(target.id, reference, () => scope.isCurrent() && allowed());
            dialogOpen = false; openChannel(target.id); mobileTabQueue.setActiveChannel(target.id);
            say('The reference is in the chat composer, not sent. Review it before sending.');
        } catch (e) { if (alive) error = e instanceof Error ? e.message : String(e); }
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
            const timeout = setTimeout(() => finish(new Error('Planner did not finish loading. Open Planner to check its storage, then retry.')), 10000);
            unsubscribe = storage.plannerStorage.subscribe(status => {
                try { check(); } catch (e) { finish(e instanceof Error ? e : new Error(String(e))); return; }
                if (status.loaded) finish();
                else if (status.error) finish(new Error(status.error));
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
                if (!savedTask.isCurrent()) throw new Error('Planner account changed. The unfinished task remains in its original account.');
                if (!(await savedTask.flush())) throw new Error('Task storage still needs attention. Retry preserves the same task.');
                check(); savedTask.persisted = true;
                say('The previous task is now saved. Use Create private task again to create one for the current selection.', true);
                return;
            }
            const text = referenceText();
            await session.flush(); check();
            const store = await import('$lib/business/store');
            const storage = await import('$lib/business/deviceStorage');
            await readyPlanner(storage); check();
            const captured = storage.capturePlannerSession();
            if (!captured.isCurrent()) throw new Error('Planner account changed.');
            const user = get(currentUser);
            const todo = store.addTodo({ title: 'Review linked workspace selection', description: text, status: 'todo', priority: 'medium', createdBy: String(user?.dbUserId || user?.id || 'local'), visibility: 'private' });
            savedTask = { id: todo.id, persisted: false, flush: () => captured.session.flush(), isCurrent: captured.isCurrent };
            if (!(await savedTask.flush())) throw new Error('Task storage needs attention. Retry saves the same task; it does not create a duplicate.');
            check(); savedTask.persisted = true;
            say('Private task saved in Planner. Only the access-controlled reference was included.', true);
        } catch (e) { if (alive) fail(e); }
        finally { if (alive) busy = false; }
    }
</script>
<BaseModal isOpen={dialogOpen} onClose={() => { if (!busy) dialogOpen = false; }} size="md" padded title="Discuss in chat" note="An access-controlled reference" ariaLabel="Discuss an access-controlled reference">
    <div class="workspace-handoff">
        <p class="workspace-handoff__text">Only the reference below goes into your unsent chat draft. No selected text, cells, other tabs, notes, or extra permissions are included.</p>
        <pre class="workspace-handoff__reference">{reference}</pre>
        <label class="w-label" for="handoff-channel">Text channel</label>
        <label class="w-field"><select id="handoff-channel" aria-label="Reference discussion channel" bind:value={channelId} disabled={busy}><option value="" disabled>Choose a channel</option>{#each $channels.filter(channel => channel.type === 'text') as channel (channel.id)}<option value={channel.id}>{channel.name}</option>{/each}</select><Icon name="chevDown" /></label>
        {#if error}<p class="workspace-share__error" role="alert"><Icon name="alert" size={16} />{error}</p>{/if}
    </div>
    <div slot="footer" class="w-dialog__foot">
        <button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={() => (dialogOpen = false)}>Cancel</button>
        <button type="button" class="w-btn w-btn--primary" disabled={busy || !channelId} onclick={() => void discuss()}>Open unsent chat draft</button>
    </div>
</BaseModal>
