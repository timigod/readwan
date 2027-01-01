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
  test(`${audience} keeps cleared levels across saves, model switches and catalog refreshes`, async (t) => {
    const { window } = new JSDOM('<main></main>');
    t.after(() => window.close());
    Object.assign(globalThis, {
      document: window.document,
      FormData: window.FormData,
    });
    const root = window.document.querySelector('main')!;
    const listed = {
      id: 'listed',
      label: 'Listed',
      thinkingLevels: ['low', 'high'],
      defaultThinkingLevel: 'low',
    };
    const models = [listed, { ...listed, id: 'second', defaultThinkingLevel: 'high' }];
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
    const pressed = () => input('#levels [aria-pressed=true]')?.value;
    const save = async (modelId: string, thinkingDepth: string) => {
      root.querySelector<HTMLFormElement>('#choose')!.requestSubmit();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(calls.pop(), { audience, modelId, thinkingDepth });
    };
    await open();
    assert.equal(pressed(), 'high');
    await save('listed', 'high');
    await open();
    input('[name=model][value=""]').click();
    input('#custom-model').value = 'listed';
    assert.equal(input('#custom-level input').value, '');
    await save('listed', '');
    await open();
    assert.ok(input('[name=model][value=listed]').checked);
    assert.equal(pressed(), undefined);
    await save('listed', '');

    await open();
    input('#levels [value=low]').click();
    assert.equal(pressed(), 'low');
    input('[name=model][value=second]').click();
    assert.equal(pressed(), 'high');
    input('#levels [value=high]').click();
    assert.equal(pressed(), undefined);
    await save('second', '');

    known.status = status('new', '');
    await open();
    assert.ok(input('[name=model][value=""]').checked);
    assert.equal(input('#custom-model').value, 'new');
    assert.equal(input('#custom-level input').value, '');
    await save('new', '');
    known.status = status('new', '');
    models.push({ ...listed, id: 'new' });
    await open();
    assert.ok(input('[name=model][value=new]').checked);
    assert.equal(pressed(), undefined);
    await save('new', '');
  });
}

for (const audience of ['personal', 'friends'] as const) {
  test(`${audience} distinguishes switches, advertised strings and unadvertised models`, async (t) => {
    const { window } = new JSDOM('<main></main>');
    t.after(() => window.close());
    Object.assign(globalThis, { document: window.document, FormData: window.FormData });
    const root = window.document.querySelector('main')!;
    const models = [
      { id: 'qwen3:8b', thinkingControl: 'boolean', advertisedThinkingLevels: false },
      { id: 'literal', thinkingControl: 'levels', thinkingLevels: ['off', 'on'] },
      { id: 'reader-pro', thinkingControl: 'levels', thinkingLevels: ['plan', 'ponder'] },
      { id: 'reader-basic', thinkingControl: 'none' },
      { id: 'legacy', supportsThinkingDepth: true },
      { id: 'old-cache', advertisedThinkingLevels: false, thinkingLevels: ['low', 'high'] },
    ];
    type Choice = { modelId: string; thinkingDepth: string; thinkingControl?: string };
    const status = ({ modelId, thinkingDepth, thinkingControl }: Choice) => ({
      models,
      personal: audience === 'personal' ? { modelId, thinkingDepth, thinkingControl } : {},
      ownerSharing: audience === 'friends' ? {
        friendsModels: models, friendsModelId: modelId, friendsThinkingDepth: thinkingDepth,
        friendsThinkingControl: thinkingControl,
      } : undefined,
    });
    known.status = status({ modelId: 'qwen3:8b', thinkingDepth: 'off', thinkingControl: 'boolean' });
    const calls: Choice[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, '/api/account/companion/model');
      assert.equal(init.method, 'PUT');
      const choice = JSON.parse(String(init.body));
      calls.push(choice);
      return Response.json(status(choice));
    });
    const screens = await askingScreens(root, (_, html) => (root.innerHTML = html), () => {}, true);
    assert.ok(screens);
    const open = () => screens.model(audience, 'Account', () => {});
    const input = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
    const choose = (id: string) => input(`[name=model][value="${id}"]`).click();
    const save = async (choice: Choice) => {
      root.querySelector<HTMLFormElement>('#choose')!.requestSubmit();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(calls.pop(), { audience, ...choice });
      await open();
    };
    await open();
    for (const [modelId, thinkingControl, options] of [
      ['qwen3:8b', 'boolean', ['on', 'off']],
      ['literal', 'levels', ['on', 'off']],
      ['reader-pro', 'levels', ['ponder', 'plan']],
    ] as const) {
      choose(modelId);
      assert.equal(input('#time legend').textContent, thinkingControl === 'boolean' ? 'Thinking' : 'Thinking level');
      assert.deepEqual(Array.from(root.querySelectorAll('#levels button'), b => b.textContent), [...options].reverse());
      for (const thinkingDepth of options) {
        input(`#levels [value="${thinkingDepth}"]`).click();
        await save({ modelId, thinkingDepth, thinkingControl });
        assert.equal(input('#levels [aria-pressed=true]').value, thinkingDepth);
      }
    }
    for (const id of ['legacy', 'old-cache', 'reader-basic']) {
      choose(id);
      assert.ok(input('#time').hidden);
      await save({ modelId: id, thinkingDepth: '' });
      assert.ok(input('#time').hidden);
    }
    for (const [modelId, thinkingDepth] of [['reader-basic', 'Native.v2'], ['unlisted', 'on'], ['qwen3:8b', 'off']]) {
      choose('');
      input('#custom-model').value = modelId;
      input('#custom-level input').value = thinkingDepth;
      await save({ modelId, thinkingDepth, thinkingControl: 'levels' });
      assert.equal(input('#custom-model').value, modelId);
      assert.equal(input('#custom-level input').value, thinkingDepth);
      assert.ok(input('[name=model][value=""]').checked);
    }
  });
}
