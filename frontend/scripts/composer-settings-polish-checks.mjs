import assert from 'node:assert/strict';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

export async function runComposerSettingsChecks(page) {
  const choose = name => openWorkspace(page, WORKSPACES[name]);
  await choose('chat');
  const composer = page.locator('.chat-container .composer__input');
  await composer.fill('Unsent draft survives workspace navigation');
  await page.locator('.chat-container .composer input[type="file"]:not([data-media-input])').setInputFiles({ name: 'draft-fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Local disposable draft') });
  await page.locator('.staged-file__name').filter({ hasText: 'draft-fixture.txt' }).waitFor();
  for (const label of ['planner', 'notes', 'files', 'project', 'whiteboard', 'calls']) {
    await choose(label); await choose('chat');
    assert.equal(await composer.inputValue(), 'Unsent draft survives workspace navigation', `${label}: draft preserved`);
    assert.equal(await page.locator('.staged-file__name').textContent(), 'draft-fixture.txt', `${label}: selected File preserved`);
  }
  await page.locator('.staged-file__remove').click();
  await composer.fill('');
  // Real upload module, controlled delayed HTTP response: retire the editor
  // before init completes and prove no chunk/complete can follow it.
  const uploadFence = await page.evaluate(async () => {
    const { uploadFileResumable } = await import('/src/lib/components/chat/uploadResumable.ts');
    const fetchOriginal = window.fetch;
    let release, current = true;
    const requests = [];
    window.fetch = async (url, init) => {
      if (!String(url).includes('/api/upload/resumable/')) return fetchOriginal(url, init);
      requests.push(String(url));
      return new Promise(resolve => { release = resolve; });
    };
    try {
      const operation = uploadFileResumable(new File(['fixture'], 'fenced-upload.txt'), 'general', () => {}, false, undefined, () => current);
      // The file is looked at first (privacy/photoPlace.ts), so the request comes a moment later.
      for (let tries = 0; !release && tries < 400; tries += 1) await new Promise(resolve => setTimeout(resolve, 10));
      current = false;
      release(new Response(JSON.stringify({ uploadId: 'fixture', uploadToken: 'fixture', uploadedBytes: 0 }), { status: 200 }));
      try { await operation; return { rejected: false, requests: requests.length }; }
      catch { return { rejected: true, requests: requests.length }; }
    } finally { window.fetch = fetchOriginal; }
  });
  assert.deepEqual(uploadFence, { rejected: true, requests: 1 }, 'retired upload cannot send a chunk or publish completion');
  const settingsOpener = page.getByRole('button', { name: 'Settings', exact: true });
  await settingsOpener.click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.waitFor();
  assert.ok(await settings.evaluate(node => node.contains(document.activeElement)), 'Settings takes initial focus');
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  assert.ok(await settingsOpener.evaluate(node => node === document.activeElement), 'Settings restores opener focus');
  await settingsOpener.click();
  await page.keyboard.press('Shift+Tab');
  assert.ok(await settings.evaluate(node => node.contains(document.activeElement)), 'Settings traps reverse Tab');
  await page.keyboard.press('Tab');
  assert.ok(await settings.evaluate(node => node.contains(document.activeElement)), 'Settings traps forward Tab');
  const nav = settings.locator('.settings-nav__list');
  for (const tab of await nav.getByRole('tab').all()) {
    await tab.click();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    assert.ok(await settings.locator('.settings-content').isVisible(), 'settings tab reachable');
    // The long pages come in parts: each opens, alone.
    for (const part of await settings.locator('.settings-parts').getByRole('tab').all()) {
      await part.click();
      assert.equal(await part.getAttribute('aria-selected'), 'true');
      await settings.locator(`[id="${await part.getAttribute('aria-controls')}"]`).waitFor();
      assert.equal(await settings.locator('.settings-part:not([hidden])').count(), 1, 'one part shows at a time');
    }
    const unnamed = await settings.locator('.settings-content [role="switch"], .settings-content button').evaluateAll(nodes => nodes.filter(node => {
      const labelled = (node.getAttribute('aria-labelledby') ?? '').split(' ').some(id => id && document.getElementById(id)?.textContent.trim());
      return !labelled && !node.textContent.trim() && !node.getAttribute('aria-label') && !node.labels?.length && !node.getAttribute('title');
    }).map(node => node.outerHTML.slice(0, 160)));
    assert.deepEqual(unnamed, [], `${await tab.textContent()}: no unnamed switches or buttons`);
  }
  await nav.getByRole('tab', { name: 'Audio & video', exact: true }).click();
  const disclosure = settings.locator('.w-disclosure').first();
  await disclosure.focus();
  await page.keyboard.press('Enter');
  const body = settings.locator(`[id="${await disclosure.getAttribute('aria-controls')}"]`);
  await body.waitFor();
  await page.keyboard.press('Tab');
  assert.ok(await body.evaluate(node => node.contains(document.activeElement)), 'Tab proceeds into the opened section instead of restarting modal focus');
  await nav.getByRole('tab', { name: 'Admin', exact: true }).click();
  await settings.locator('.admin-destination').first().click();
  await page.locator('.admin-center-stage').waitFor();
  await page.locator('.admin-back-btn').click();
  await page.locator('.admin-center-stage').waitFor({ state: 'hidden' });
  assert.equal(await settings.count(), 0, 'Dashboard Back returns to app, not hidden Settings');
  assert.ok(await page.locator('.stage-bar .w-folio [role="tab"][data-view="messages"]').evaluate(node => node === document.activeElement), 'Back returns the keyboard to the workspace bar');
  console.log('PASS: workspace text/file drafts, Settings focus/escape/tab containment, all Settings entries, Admin Back');
}
