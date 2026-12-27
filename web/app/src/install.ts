import { installGuide, shouldPromptInstall, type InstallGuide } from './rules';
import { $, esc, icon } from './ui';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const LATER_KEY = 'readwan-install-later';
const SIGNUP_KEY = 'readwan-just-signed-up';

let deferredPrompt: BeforeInstallPromptEvent | undefined;
let installed = false;
let activeDialog: HTMLDialogElement | undefined;

export function isStandalone() {
  return (
    installed ||
    matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function currentInstallGuide(): InstallGuide {
  return installGuide(navigator.userAgent || '', navigator.maxTouchPoints || 0);
}

export function canPromptInstall() {
  return currentInstallGuide() !== 'desktop' && !isStandalone();
}

function isIos(guide: InstallGuide) {
  return guide === 'ios27' || guide === 'ios26' || guide === 'safari' || guide === 'top';
}

function readDismissedAt(): number | null {
  try {
    const raw = localStorage.getItem(LATER_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function consumeJustSignedUp() {
  try {
    const flag = sessionStorage.getItem(SIGNUP_KEY) === '1';
    if (flag) sessionStorage.removeItem(SIGNUP_KEY);
    return flag;
  } catch {
    return false;
  }
}

function rememberDismissal() {
  try {
    localStorage.setItem(LATER_KEY, String(Date.now()));
  } catch {}
}

function inlineGlyph(name: string) {
  return `<span class="install-glyph" aria-hidden="true">${icon(name)}</span>`;
}

function stepsMarkup(guide: InstallGuide) {
  const share = `<strong class="install-nowrap">Share${inlineGlyph('share')}</strong>`;
  const addHome = `<strong>Add to <span class="install-nowrap">Home Screen${inlineGlyph('add')}</span></strong>`;
  const host = esc(location.host || 'Readwan');
  const firstStep =
    guide === 'ios27'
      ? `Open your Safari menu at the bottom of your screen and tap ${share}<p>Tap the <span class="install-nowrap">menu button${inlineGlyph('pageMenu')}</span> on the left of the address bar (or press and hold ${host}), then tap Share. If you see Share directly in your toolbar, tap it.</p>`
      : guide === 'ios26'
        ? `Open ${share} from your Safari bar at the bottom of your screen<p>Tap <span role="img" aria-label="More">•••</span> on the right of the address bar, then Share. If you see Share directly in your toolbar, tap it.</p>`
        : guide === 'safari'
          ? `Tap ${share} in Safari’s bottom bar`
          : guide === 'top'
            ? `Tap ${share} in your browser’s address bar<p>If you do not see it, open your browser menu.</p>`
            : guide === 'chrome'
              ? `Tap <strong class="install-nowrap">More${inlineGlyph('more')}</strong> at the top right of your browser`
              : `Open your browser menu`;

  const secondStep = isIos(guide)
    ? `Scroll down and tap ${addHome}, then tap <strong>Add</strong><p>Not there? Tap Edit Actions at the bottom of the list. Leave Open as Web App on if it appears.</p>`
    : `Tap <strong>Add to <span class="install-nowrap">Home screen${inlineGlyph('add')}</span></strong>, then <strong>Install</strong>`;

  const thirdStep = `Open <strong>Readwan</strong> from your Home Screen${isIos(guide) ? '<p>Sign in with your passkey if it asks.</p>' : ''}`;

  return `<ol class="steps install-steps"><li><div>${firstStep}</div></li><li><div>${secondStep}</div></li><li><div>${thirdStep}</div></li></ol>`;
}

function syncPromptControls(dialog: HTMLDialogElement) {
  const installBtn = dialog.querySelector<HTMLButtonElement>('.install-app');
  const steps = dialog.querySelector<HTMLElement>('.install-steps');
  if (!installBtn || !steps) return;
  installBtn.hidden = !deferredPrompt || installed;
  steps.hidden = Boolean(deferredPrompt) || installed;
}

if (typeof addEventListener === 'function') {
  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    if (activeDialog?.open) syncPromptControls(activeDialog);
  });
  addEventListener('appinstalled', () => {
    installed = true;
    deferredPrompt = undefined;
    if (!activeDialog?.open) return;
    syncPromptControls(activeDialog);
    const title = activeDialog.querySelector('#install-title');
    const why = activeDialog.querySelector('.install-why');
    const later = activeDialog.querySelector('.install-later');
    if (title) title.textContent = 'Readwan is on your Home Screen';
    if (why) why.textContent = 'Open it from there to read full screen.';
    if (later) later.textContent = 'Done';
  });
}

export function openInstallPrompt(hasAlerts = false) {
  const guide = currentInstallGuide();
  if (guide === 'desktop' || isStandalone() || activeDialog?.open) return;

  const dialog = document.createElement('dialog');
  dialog.className = 'install-gate';
  dialog.setAttribute('aria-labelledby', 'install-title');
  const whyText = hasAlerts
    ? 'Read full screen without browser bars, keep books offline, and get alerts when new books arrive.'
    : 'Read full screen without browser bars and keep saved books ready offline.';
  const laterText =
    isIos(guide) && hasAlerts ? 'Continue in browser without alerts' : 'Continue in browser';

  dialog.innerHTML = `<div class="install-body">
    <img class="install-icon" src="/assets/icon-192.png" width="72" height="72" alt="">
    <h1 id="install-title" class="display" tabindex="-1">Add Readwan to your Home Screen</h1>
    <p class="quiet install-why">${whyText}</p>
    <button type="button" class="button install-app" hidden>Install Readwan</button>
    ${stepsMarkup(guide)}
    <button type="button" class="text install-later">${laterText}</button>
  </div>`;

  const finish = () => {
    rememberDismissal();
    if (activeDialog === dialog) activeDialog = undefined;
    dialog.remove();
  };

  dialog.addEventListener('close', finish, { once: true });
  $('.install-later', dialog).onclick = () => dialog.close();
  const installBtn = $<HTMLButtonElement>('.install-app', dialog);
  installBtn.onclick = async () => {
    const promptEvent = deferredPrompt;
    if (!promptEvent) return;
    installBtn.disabled = true;
    try {
      await promptEvent.prompt();
      const { outcome } = await promptEvent.userChoice;
      if (outcome !== 'accepted' && deferredPrompt === promptEvent) {
        deferredPrompt = undefined;
        syncPromptControls(dialog);
      }
    } finally {
      installBtn.disabled = false;
    }
  };

  syncPromptControls(dialog);
  activeDialog = dialog;
  document.body.append(dialog);
  dialog.showModal();
  dialog.scrollTop = 0;
  $<HTMLElement>('#install-title', dialog).focus({ preventScroll: true });
}

export function maybePromptInstall(hasAlerts = false) {
  const guide = currentInstallGuide();
  const justSignedUp = consumeJustSignedUp();
  if (!shouldPromptInstall(guide, isStandalone(), justSignedUp, readDismissedAt(), Date.now())) return;
  openInstallPrompt(hasAlerts);
}
