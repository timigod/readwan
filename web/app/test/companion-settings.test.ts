import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';

// Keep the real form and HTTP client, without opening account storage or a network channel.
const asking =
  'data:text/javascript,export const known={},refreshAsking=()=>Promise.resolve(),learn=change=>Object.assign(known,change),refused=()=>{},watchAsking=()=>{}';
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/companion-settings.ts')) {
      if (name === './ui') return next('./ui.ts', context);
      if (name === './network')
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export const locked=false',
        };
      if (name === './asking')
        return {
          shortCircuit: true,
          url: asking,
        };
    }
    return next(name, context);
  },
});
const { askingScreens } = await import('../src/companion-settings.ts');
const { known } = await import(asking);

for (const audience of ['personal', 'friends'] as const) {
  test(`${audience} custom model can be edited and cleared across saves`, async (t) => {
    const { window } = new JSDOM('<main></main>');
    t.after(() => window.close());
    Object.assign(globalThis, {
      document: window.document,
      FormData: window.FormData,
    });
    const root = window.document.querySelector('main')!;
    const models = [{ id: 'listed', label: 'Listed', thinkingLevels: ['low', 'high'] }];
    const status = (id: string, level: string) => ({
      models,
      personal: audience === 'personal' ? { modelId: id, thinkingDepth: level } : {},
      ownerSharing:
        audience === 'friends'
          ? {
              friendsModelId: id,
              friendsThinkingDepth: level,
              friendsModels: models,
            }
          : undefined,
    });
    known.status = status('listed', 'high');
    const calls: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, '/api/account/companion/model');
      assert.equal(init.method, 'PUT');
      const choice = JSON.parse(String(init.body));
      calls.push(choice);
      return Response.json(status(choice.modelId, choice.thinkingDepth));
    });
    const screens = await askingScreens(
      root,
      (_, html) => (root.innerHTML = html),
      () => {},
      true,
    );
    assert.ok(screens);
    const open = () => screens.model(audience, 'Account', () => {});
    const input = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
    const level = () => input('#custom-level input');
    const other = () => input('[name=model][value=""]');
    const modelId = 'custom-reader';
    await open();
    other().click();
    assert.equal(level().value, '');
    input('#custom-model').value = modelId;
    for (const thinkingDepth of ['short', 'long', 'deliberate', 'none', '']) {
      level().focus();
      level().value = thinkingDepth;
      level().dispatchEvent(new window.Event('change', { bubbles: true }));
      level().blur();
      assert.equal(level().value, thinkingDepth);
      root.querySelector<HTMLFormElement>('#choose')!.requestSubmit();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(calls.pop(), { audience, modelId, thinkingDepth });
      await open();
      assert.ok(other().checked);
      assert.equal(root.querySelectorAll('[name=model]').length, 2);
      assert.equal(input('#custom-model').value, modelId);
      assert.equal(level().closest('[hidden]'), null);
      assert.equal(level().value, thinkingDepth);
    }

    known.status = status('listed', 'deliberate');
    await open();
    assert.ok(other().checked);
    assert.equal(input('#custom-model').value, 'listed');
    assert.equal(level().value, 'deliberate');
    input('[name=model][value=listed]').click();
    assert.equal(input('#levels [aria-pressed=true]').value, 'low');
  });
}
