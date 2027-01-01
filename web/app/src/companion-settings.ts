// Account, Asking: who answers, with which model, and who else may ask through it.
import type {
  CompanionAccountStatus,
  CompanionAudience,
  CompanionModelInfo,
  CompanionProviderKind,
  DeviceAuthPollResponse,
  DeviceAuthStartResponse,
  ThinkingDepth,
} from '../../../packages/core/companion-contract.ts';
import {
  CompanionHttpError,
  completeDeviceSignIn,
  connectCompanion,
  disconnectCompanion,
  pollDeviceSignIn,
  startDeviceSignIn,
  updateCompanionModel,
  type Connection,
} from './companion/api.ts';
import { known, learn, refreshAsking, refused, watchAsking } from './asking';
import { locked } from './network';
import {
  $,
  action,
  bind,
  button,
  chooser,
  confirmed,
  copied,
  copy,
  esc,
  icon,
  link,
  list,
  maybe,
  notice,
  row,
  unsay,
} from './ui';

type ThinkingControl = 'none' | 'boolean' | 'levels';
type SettingsStatus = CompanionAccountStatus & {
  personal: { thinkingControl?: ThinkingControl };
  ownerSharing?: { friendsThinkingControl?: ThinkingControl };
};
type Model = CompanionModelInfo & {
  thinkingControl?: ThinkingControl;
  advertisedThinkingLevels?: boolean;
};

export const SERVICES: Record<CompanionProviderKind, string> = {
  device_openai: 'ChatGPT',
  device_anthropic: 'Claude',
  device_google: 'Google',
  responses_api: 'OpenAI',
  messages_api: 'Claude',
  gemini_api: 'Gemini',
  local: 'Local model',
};
type Device = DeviceAuthStartResponse['provider'];
const ACCOUNTS: [Device, string][] = [
  ['device_openai', 'Open a page and enter a code'],
  ['device_anthropic', 'Open a page and paste a code back here'],
  ['device_google', 'Open a page and paste a code back here'],
];
const KEYS: [string, string][] = [
  ['responses_api', 'OpenAI'],
  ['messages_api', 'Claude'],
  ['gemini_api', 'Gemini'],
  ['custom', 'Custom server'],
];
/** What the service calls it, while that is known. */
const modelName = (id: string, models?: CompanionModelInfo[]) =>
  models?.find((one) => one.id === id)?.label || id;
const levelName = (depth?: ThinkingDepth) => (depth ?? '').trim();
export function friendsModelSummary(shared: CompanionAccountStatus['ownerSharing']) {
  if (!shared?.friendsModelId) return 'Not chosen';
  const name = modelName(shared.friendsModelId, shared.friendsModels);
  const time = shared.friendsSupportsThinkingDepth ? levelName(shared.friendsThinkingDepth) : '';
  return [name, time].filter(Boolean).join(' · ');
}
const LOCAL = 'http://127.0.0.1:11434';
export const personal = (provider?: string) => !!provider?.startsWith('device_');
/** What the account screen says beside Asking. */
export function askingNow() {
  const { status } = known;
  if (status?.personal.connected) return SERVICES[status.personal.provider!] ?? 'Connected';
  return status?.source === 'shared' ? 'Included with this library' : 'Not connected';
}
/** Why a connection was not made, in words for the person making it. */
async function explained(work: Promise<unknown>) {
  unsay();
  try {
    await work;
    return true;
  } catch (e) {
    if (!(e instanceof CompanionHttpError)) throw e;
    if (e.status === 401 || e.status === 403) await refused(e);
    notice(
      e.status === 502
        ? 'The service did not answer. Check the address, key and model.'
        : 'That was not accepted. Check the details and try again.',
    );
    return false;
  }
}
const field = (name: string, words: string, attributes: string, hint = '') =>
  `<label class="field">${words}<input name="${name}" autocomplete="off" autocapitalize="off" spellcheck="false" ${attributes}>${hint && `<span class="quiet">${hint}</span>`}</label>`;
const block = (title: string, hint: string, body: string) =>
  `<section><h2 class="heading">${title}</h2>${hint && `<p class="quiet hint">${hint}</p>`}<div class="card">${body}</div></section>`;

type Screen = (title: string, body: string, from: string, back: () => unknown) => void;
export async function askingScreens(
  root: HTMLElement,
  open: Screen,
  home: () => unknown,
  owner: boolean,
  friends?: () => unknown,
) {
  const status = (): SettingsStatus => known.status!;
  await refreshAsking().catch((e) => {
    if (!known.status) throw e;
  });
  if (locked || !root.isConnected) return;
  const page = (title: string, body: string, from: string, back: () => unknown) =>
    open(title, `<div class="asking">${body}</div>`, from, back);

  function first() {
    const { source, personal: mine } = status();
    if (mine.connected) connected();
    else if (source === 'shared') covered();
    else setup('Account', home);
  }

  /* ---------- connected, or covered by the owner ---------- */

  const sharedCount = (count: number) => `Shared with ${count === 1 ? '1 friend' : count + ' friends'}`;
  const sharing = () => {
    const shared = status().ownerSharing;
    if (!owner || !shared) return '';
    return block(
      'Friends',
      personal(status().personal.provider) ? OWN_ONLY : '',
      list(
        link('friends-model', 'ask', 'Model for friends', esc(friendsModelSummary(shared))) +
          (friends
            ? link('friends', 'friends', 'Friends & invites', sharedCount(shared.sharedFriendCount))
            : ''),
      ),
    );
  };
  function bindSharing() {
    bind(root, 'friends-model', () => model('friends', 'Asking', first));
    if (friends) bind(root, 'friends', friends);
  }
  function myModel() {
    const { modelId, thinkingDepth, supportsThinkingDepth } = status().personal;
    const time = supportsThinkingDepth ? levelName(thinkingDepth) : '';
    return [modelName(modelId ?? '', status().models), time].filter(Boolean).join(' · ');
  }
  function searchHint(available?: boolean) {
    return available == null ? '' : available ? 'Ask can search the web.' : 'Web search is unavailable for this connection.';
  }
  function webSearch() {
    const hint = searchHint(status().webSearchAvailable);
    return `<p class="quiet hint" data-web-search ${hint ? '' : 'hidden'}>${hint}</p>`;
  }
  function connected() {
    const { provider, hasKey, supportsVision } = status().personal;
    const shared = status().ownerSharing;
    const way = personal(provider)
      ? 'Signed in'
      : provider === 'local'
        ? 'On this computer'
        : hasKey
          ? 'With a secret key'
          : 'Connected on this server';
    page(
      'Asking',
      `<section><div class="card">${list(
        row(
          personal(provider) ? 'account' : hasKey ? 'key' : 'computer',
          SERVICES[provider!] ?? 'Connected',
          way,
          button('disconnect', 'Disconnect'),
        ) + link('model', 'ask', 'Your model', esc(myModel())),
      )}</div>${webSearch()}${status().catalogUnavailable ? '<p class="quiet">The model list is unavailable. Your saved model is still selected.</p>' : ''}<p class="quiet hint" data-words-only ${supportsVision ? 'hidden' : ''}>${WORDS_ONLY}</p></section>${sharing()}<div class="cluster">${button('change', 'Use something else', 'button line')}</div>`,
      'Account',
      home,
    );
    const summary = $('.asking', root);
    watchAsking(root, summary, () => {
      if (!summary.isConnected || !known.status) return;
      const { personal: mine, ownerSharing: current } = known.status;
      // Rebuild only when the connection or the available controls have changed.
      if (!mine.connected || mine.provider !== provider || mine.hasKey !== hasKey || !!current !== !!shared)
        return first();
      $('[data-key=model] small', summary).textContent = myModel();
      $('[data-words-only]', summary).hidden = !!mine.supportsVision;
      const search = $('[data-web-search]', summary);
      search.textContent = searchHint(known.status.webSearchAvailable);
      search.hidden = !search.textContent;
      if (owner && current) {
        $('[data-key=friends-model] small', summary).textContent = friendsModelSummary(current);
        if (friends)
          $('[data-key=friends] small', summary).textContent = sharedCount(current.sharedFriendCount);
      }
    });
    bind(root, 'model', () => model('personal', 'Asking', first));
    bind(root, 'change', () => setup('Asking', first));
    bindSharing();
    bind(root, 'disconnect', async () => {
      const sure = await confirmed(
        `Disconnect ${SERVICES[provider!] ?? ''}?`,
        'Your saved notes and answers stay on your account.',
        'Disconnect',
      );
      if (!sure) return;
      await learn({ status: await disconnectCompanion().catch(refused) });
    });
  }
  function covered() {
    const { retainsHistoryNote } = status().sharedByOwner;
    page(
      'Asking',
      `<p class="lead">Included with this library.</p>${webSearch()}<div class="card"><ul class="rows notes"><li>When you ask, Readwan sends your question, what you chose, and the book up to your place. If you allow spoilers, it sends the whole book.</li><li>Your questions stay private to you. The owner sees how many you ask, not what they say.</li>${retainsHistoryNote ? `<li>${esc(retainsHistoryNote)}</li>` : ''}</ul></div><div class="cluster">${button('own', 'Use your own account or key', 'button line')}</div>`,
      'Account',
      home,
    );
    const summary = $('.asking', root);
    watchAsking(root, summary, () => {
      if (!summary.isConnected || !known.status) return;
      const { personal: mine, source, sharedByOwner } = known.status;
      if (mine.connected || source !== 'shared' || sharedByOwner.retainsHistoryNote !== retainsHistoryNote)
        first();
    });
    bind(root, 'own', () => setup('Asking', first));
  }

  /* ---------- three ways to connect ---------- */

  function setup(from: string, back: () => unknown) {
    page(
      from === 'Account' ? 'Asking' : 'Your own connection',
      block(
        'Sign in with an account',
        'Uses a subscription you already have.',
        list(ACCOUNTS.map(([key, how]) => link(key, 'account', SERVICES[key], how)).join('')),
      ) +
        block(
          'Use a secret key',
          'Paid by the question.',
          `<form id="with-key"><div class="fields"><label class="field">Service${chooser(KEYS, 'responses_api', 'Service', 'service')}</label><div id="address" hidden>${field('baseUrl', 'Server address', 'type="url" inputmode="url" placeholder="https://"', 'A server that answers like OpenAI’s.')}</div>${field('key', 'Secret key', 'type="password" required', 'Stays on your Readwan server. It is never shown again.')}<button class="button">Connect</button></div></form>`,
        ) +
        block(
          'On this computer',
          'Nothing leaves the computer that runs Readwan.',
          `<form id="nearby"><div class="fields">${field('baseUrl', 'Server address', `type="url" inputmode="url" required value="${LOCAL}"`, 'For Ollama. LM Studio uses http://127.0.0.1:1234/v1.')}<button class="button">Connect</button></div></form>`,
        ) +
        (status().personal.connected ? '' : sharing()),
      from,
      back,
    );
    const again = () => setup(from, back);
    for (const [key] of ACCOUNTS) bind(root, key, () => signIn(key, again));
    bindSharing();
    const service = $<HTMLSelectElement>('#service', root),
      address = $('#address', root);
    service.onchange = () => {
      address.hidden = service.value !== 'custom';
      $('input', address).toggleAttribute('required', !address.hidden);
    };
    const connecting = (form: HTMLFormElement, read: (data: FormData) => Connection) =>
      (form.onsubmit = action(async () => {
        const press = $<HTMLButtonElement>('button.button', form);
        const text = press.textContent;
        press.textContent = 'Connecting';
        press.disabled = true;
        try {
          const work = connectCompanion(read(new FormData(form)));
          if (!(await explained(work))) return;
          await learn({ status: await work });
          if (form.isConnected) await model('personal', 'Asking', first);
        } finally {
          press.textContent = text;
          press.disabled = false;
        }
      }));
    const text = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
    connecting($<HTMLFormElement>('#with-key', root), (data) => {
      const custom = service.value === 'custom';
      return {
        provider: custom ? 'responses_api' : (service.value as Connection['provider']),
        key: text(data, 'key'),
        ...(custom ? { baseUrl: text(data, 'baseUrl') } : {}),
      };
    });
    connecting($<HTMLFormElement>('#nearby', root), (data) => ({
      provider: 'local',
      baseUrl: text(data, 'baseUrl'),
    }));
  }

  async function signIn(provider: Device, back: () => unknown) {
    let session!: DeviceAuthStartResponse;
    const started = startDeviceSignIn(provider).then((value) => (session = value));
    if (!(await explained(started))) return;
    const { sessionId, verificationUrl, userCode, prerequisiteNote } = session;
    const code = provider === 'device_openai';
    const url = new URL(verificationUrl);
    if (!['https:', 'http:'].includes(url.protocol)) throw Error();
    const minutes = Math.max(1, Math.round(session.expiresInSeconds / 60));
    const risky = provider === 'device_google';
    page(
      SERVICES[provider],
      `<div class="card">${risky ? `<p class="warning">${esc(prerequisiteNote)}</p>` : ''}<ol class="steps">${risky ? '' : `<li><div>${esc(prerequisiteNote)}</div></li>`}<li><div>${code ? 'Open this page, here or on any other device.' : 'Open this page and allow access.'}<div id="address"></div><a class="button small" href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">Open page</a></div></li>${
        code
          ? `<li><div>Enter this code.<p class="code">${esc(userCode)}</p>${button('copy', 'Copy<span class="sr"> code</span>', 'button line small')}</div></li><li><div>Come back here when it is done.<p class="quiet" role="status">Waiting. The code works for ${minutes} minutes.</p></div></li>`
          : `<li><div><form id="finish">${field('code', 'Paste the code it gives you', 'required', 'Copy all of it.')}<button class="button small">Complete sign-in</button></form><p class="quiet" role="status"></p></div></li>`
      }</ol></div>`,
      'Asking',
      back,
    );
    copy($('#address', root), 'Page', url.href);
    const say = $('[role=status]', root);
    const here = () => say.isConnected && !locked;
    async function settle({ status: result, message }: DeviceAuthPollResponse) {
      if (result === 'pending') return false;
      if (result === 'approved') {
        await refreshAsking();
        if (here()) await model('personal', 'Asking', first);
        return true;
      }
      say.textContent =
        result === 'expired'
          ? 'This code has run out.'
          : result === 'denied'
            ? 'Access was not allowed.'
            : (message ?? 'Sign-in failed. Try again.');
      if (!maybe('[data-key=fresh]')) {
        say.insertAdjacentHTML('afterend', button('fresh', 'Start again', 'button line small'));
        bind(root, 'fresh', () => signIn(provider, back));
      }
      return true;
    }
    if (!code) {
      const form = $<HTMLFormElement>('#finish', root);
      form.onsubmit = action(async () => {
        say.textContent = 'Signing in';
        const value = String(new FormData(form).get('code')).trim();
        const reply = await completeDeviceSignIn(sessionId, value).catch(refused);
        if (here() && !(await settle(reply)))
          say.textContent = 'Not finished yet. Check the code and try again.';
      });
      return;
    }
    const press = $('[data-key=copy]', root);
    press.onclick = action(() => copied(press, userCode));
    // Asks for as long as this screen is open, and never holds the button that led here.
    void (async () => {
      const until = Date.now() + session.expiresInSeconds * 1000;
      while (here()) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(1, session.intervalSeconds) * 1000));
        if (!here()) return;
        const reply = await pollDeviceSignIn(sessionId).catch(async (e): Promise<DeviceAuthPollResponse> => {
          if (e instanceof CompanionHttpError && e.status === 401) await refused(e);
          // A moment without a connection is not an answer.
          return { status: Date.now() < until ? 'pending' : 'expired' };
        });
        if (!here() || (await settle(reply))) return;
      }
    })().catch(() => {});
  }

  /* ---------- models ---------- */

  async function model(audience: CompanionAudience, from: string, back: () => unknown) {
    const { personal: mine, ownerSharing: shared } = status();
    const theirs = audience === 'friends';
    const now = theirs ? (shared?.friendsModelId ?? '') : (mine.modelId ?? '');
    const savedLevel = theirs ? shared?.friendsThinkingDepth : mine.thinkingDepth;
    const savedControl = theirs ? shared?.friendsThinkingControl : mine.thinkingControl;
    const models: Model[] = (theirs ? shared?.friendsModels : status().models) ?? [];
    const levelsOf = (info: Model): string[] => {
      if (info.thinkingControl === 'boolean') return ['off', 'on'];
      if (info.thinkingControl === 'none' || info.advertisedThinkingLevels === false) return [];
      return info.thinkingLevels ?? [];
    };
    // A typed string can also be spelled "off" or "on".
    const listed = models.find((one) => one.id === now);
    const customLevelSaved =
      listed && savedLevel && (!levelsOf(listed).includes(savedLevel) ||
        (savedControl === 'levels' && listed.thinkingControl === 'boolean'));
    const typed = !models.length || (!!now && (!listed || !!customLevelSaved));
    const choice = (id: string, name: string, words: string, on: boolean) =>
      `<label class="choice"><input type="radio" name="model" value="${esc(id)}" ${on ? 'checked' : ''} required><span><b>${esc(name)}</b>${words && `<span class="quiet">${esc(words)}</span>`}</span></label>`;
    const managed = theirs ? shared?.managed : mine.managed;
    const note = managed
      ? '<p class="quiet">Managed by this server.</p>'
      : '';
    page(
      theirs ? 'Model for friends' : 'Your model',
      `${theirs && personal(mine.provider) ? `<p class="quiet">${OWN_ONLY}</p>` : ''}<form class="card" id="choose"><fieldset><legend class="sr">Model</legend>${models
        .map((one) =>
          choice(
            one.id,
            one.label || one.id,
            [one.tierNote, one.supportsVision ? 'Words and pictures.' : WORDS_ONLY].filter(Boolean).join(' '),
            !typed && one.id === now,
          ),
        )
        .join(
          '',
        )}${choice('', 'Another model', '', typed)}</fieldset><div class="fields" id="extra"><div id="named" ${typed ? '' : 'hidden'}>${field('name', 'Name', 'id="custom-model"')}</div><fieldset id="time"><legend></legend><div class="seg" id="levels"></div><div id="custom-level" hidden>${field('level', 'Level (optional)', '')}</div></fieldset>${note}<button class="button">Save</button></div></form>`,
      from,
      back,
    );
    const form = $<HTMLFormElement>('#choose', root),
      named = $('#named', form),
      customModel = $<HTMLInputElement>('#custom-model', named),
      time = $('#time', form),
      levelsBox = $('#levels', form),
      customLevel = $('#custom-level', form),
      customLevelInput = $<HTMLInputElement>('input', customLevel);
    if (typed && now) {
      customModel.value = now;
      customLevelInput.value = savedLevel ?? '';
    }
    const chosen = () => String(new FormData(form).get('model') ?? '');
    const drawLevels = (levels: string[], info: CompanionModelInfo) => {
      const saved = !typed && info.id === now ? savedLevel : undefined;
      const current = saved ?? info.defaultThinkingLevel ?? levels[0];
      levelsBox.innerHTML = levels
        .map(
          (lvl) =>
            `<button type="button" value="${esc(lvl)}" aria-pressed="${lvl === current}">${esc(lvl)}</button>`,
        )
        .join('');
      levelsBox.querySelectorAll<HTMLButtonElement>('button').forEach((el) => {
        el.onclick = () => {
          const select = el.ariaPressed !== 'true';
          levelsBox
            .querySelectorAll('button')
            .forEach((one) => (one.ariaPressed = String(select && one === el)));
        };
      });
    };
    const look = () => {
      const other = !!form.querySelector('[name=model][value=""]:checked');
      const info = models.find((one) => one.id === chosen());
      $('legend', time).textContent = info?.thinkingControl === 'boolean' ? 'Thinking' : 'Thinking level';
      named.hidden = !other;
      customModel.required = other;
      if (other) {
        time.hidden = false;
        levelsBox.hidden = true;
        customLevel.hidden = false;
        return;
      }
      customLevel.hidden = true;
      const levels = info ? levelsOf(info) : [];
      time.hidden = !levels.length;
      levelsBox.hidden = !levels.length;
      if (info && levels.length) drawLevels(levels, info);
    };
    look();
    form.querySelectorAll<HTMLInputElement>('[name=model]').forEach((radio) => {
      radio.onchange = look;
    });
    form.onsubmit = action(async () => {
      const other = !!form.querySelector('[name=model][value=""]:checked');
      const level = other
        ? customLevelInput.value.trim()
        : levelsBox.hidden
          ? ''
          : (levelsBox.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.value ?? '');
      const modelId = chosen() || customModel.value.trim();
      const control = models.find((one) => one.id === modelId)?.thinkingControl;
      // Tag typed strings even if discovery only finds the model during this save.
      const kind = other && (control || savedControl) ? 'levels' : control;
      const work = updateCompanionModel({
        audience,
        modelId,
        ...(kind && level ? { thinkingControl: kind } : {}),
        thinkingDepth: level,
      });
      if (!(await explained(work))) return;
      await learn({ status: await work });
      await back();
    });
  }
  return { first, model };
}
const WORDS_ONLY = 'Words only. Panels keep notes, not answers.';
export const OWN_ONLY =
  'Your own sign-in is never shared. Friends can ask when this library is connected with a key or a server that can be shared.';
