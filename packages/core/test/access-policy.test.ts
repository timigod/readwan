import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canPerformAdminAction,
  evaluateDevicePairingState,
  evaluateInviteState,
  evaluateSessionEpoch,
  isProtocolGrantActive,
  MAX_DEVICE_PAIRING_WINDOW_MS,
  type LocalSessionSnapshot,
} from '../access-policy.ts';

const SESSION: LocalSessionSnapshot = {
  userId: 'usr-friend-1',
  role: 'member',
  authEpoch: 3,
  deviceId: 'dev-iphone',
};

test('evaluateSessionEpoch triggers full local cache purge on 401, 403, stealth 404, or epoch advance', () => {
  assert.deepEqual(
    evaluateSessionEpoch({ session: SESSION, serverStatus: 200, serverAuthEpoch: 3 }),
    { action: 'keep' },
  );
  assert.deepEqual(
    evaluateSessionEpoch({ session: SESSION, serverStatus: 200 }),
    { action: 'keep' },
  );
  assert.deepEqual(
    evaluateSessionEpoch({ session: SESSION, serverStatus: 401 }),
    {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'unauthorized',
    },
  );
  assert.deepEqual(
    evaluateSessionEpoch({ session: SESSION, serverStatus: 403 }),
    {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'unauthorized',
    },
  );
  assert.deepEqual(
    evaluateSessionEpoch({ session: SESSION, serverStatus: 404 }),
    {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'stealth-revoked',
    },
  );
  assert.deepEqual(
    evaluateSessionEpoch({ session: SESSION, serverStatus: 200, serverAuthEpoch: 4 }),
    {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'epoch-advanced',
    },
  );
});

test('evaluateInviteState enforces revocation, single-claim, expiry, and device limits in priority order', () => {
  const base = {
    expiresAtMs: 10_000,
    claimedAtMs: null,
    revokedAtMs: null,
    maxDevices: 3,
    activeDevices: 1,
  };
  assert.equal(evaluateInviteState(base, 9_999), 'valid');
  assert.equal(evaluateInviteState(base, 10_000), 'expired');
  assert.equal(evaluateInviteState({ ...base, activeDevices: 3 }, 5_000), 'device-limit-reached');
  assert.equal(evaluateInviteState({ ...base, claimedAtMs: 4_000 }, 5_000), 'already-claimed');
  assert.equal(
    evaluateInviteState({ ...base, revokedAtMs: 3_000, claimedAtMs: 4_000 }, 20_000),
    'revoked',
  );
});

test('evaluateDevicePairingState enforces 10-minute QR window, single-use, and device limits', () => {
  const base = {
    issuedAtMs: 1_000,
    expiresAtMs: 1_000 + MAX_DEVICE_PAIRING_WINDOW_MS,
    consumedAtMs: null,
    activeDevices: 2,
    maxDevices: 3,
  };
  assert.equal(evaluateDevicePairingState(base, 1_000 + MAX_DEVICE_PAIRING_WINDOW_MS - 1), 'ready');
  assert.equal(evaluateDevicePairingState(base, 1_000 + MAX_DEVICE_PAIRING_WINDOW_MS), 'expired');
  assert.equal(evaluateDevicePairingState({ ...base, consumedAtMs: 2_000 }, 3_000), 'already-used');
  assert.equal(
    evaluateDevicePairingState({ ...base, expiresAtMs: 1_000 + MAX_DEVICE_PAIRING_WINDOW_MS + 1 }, 2_000),
    'window-exceeds-policy',
  );
  assert.equal(
    evaluateDevicePairingState({ ...base, activeDevices: 3 }, 2_000),
    'device-limit-reached',
  );
});

test('canPerformAdminAction strictly bounds owner, delegated-admin, and member capabilities', () => {
  assert.equal(canPerformAdminAction('member', 'manage-own-devices'), true);
  assert.equal(canPerformAdminAction('member', 'create-invite'), false);
  assert.equal(canPerformAdminAction('member', 'revoke-member', 'member'), false);

  assert.equal(canPerformAdminAction('delegated-admin', 'create-invite'), true);
  assert.equal(canPerformAdminAction('delegated-admin', 'revoke-member', 'member'), true);
  assert.equal(canPerformAdminAction('delegated-admin', 'update-device-limit', 'member'), true);
  assert.equal(canPerformAdminAction('delegated-admin', 'revoke-member', 'delegated-admin'), false);
  assert.equal(canPerformAdminAction('delegated-admin', 'revoke-member', 'owner'), false);
  assert.equal(canPerformAdminAction('delegated-admin', 'update-device-limit', 'owner'), false);
  assert.equal(canPerformAdminAction('delegated-admin', 'promote-delegated-admin', 'member'), false);
  assert.equal(canPerformAdminAction('delegated-admin', 'demote-delegated-admin', 'delegated-admin'), false);
  assert.equal(canPerformAdminAction('delegated-admin', 'edit-server-settings'), false);

  assert.equal(canPerformAdminAction('owner', 'create-invite'), true);
  assert.equal(canPerformAdminAction('owner', 'revoke-member', 'member'), true);
  assert.equal(canPerformAdminAction('owner', 'revoke-member', 'delegated-admin'), true);
  assert.equal(canPerformAdminAction('owner', 'revoke-member', 'owner'), false);
  assert.equal(canPerformAdminAction('owner', 'update-device-limit', 'owner'), true);
  assert.equal(canPerformAdminAction('owner', 'promote-delegated-admin', 'member'), true);
  assert.equal(canPerformAdminAction('owner', 'demote-delegated-admin', 'delegated-admin'), true);
  assert.equal(canPerformAdminAction('owner', 'edit-server-settings'), true);
});

test('isProtocolGrantActive enforces scope, revocation, auth_epoch match, and optional expiry', () => {
  const grant = {
    scope: 'opds' as const,
    issuedAtEpoch: 5,
    revokedAtMs: null,
    expiresAtMs: 50_000,
  };
  assert.equal(isProtocolGrantActive(grant, 'opds', 5, 49_999), true);
  assert.equal(isProtocolGrantActive({ ...grant, expiresAtMs: null }, 'opds', 5, 999_999), true);
  assert.equal(isProtocolGrantActive(grant, 'kobo', 5, 10_000), false);
  assert.equal(isProtocolGrantActive(grant, 'opds', 6, 10_000), false);
  assert.equal(isProtocolGrantActive(grant, 'opds', 5, 50_000), false);
  assert.equal(isProtocolGrantActive({ ...grant, revokedAtMs: 1_000 }, 'opds', 5, 10_000), false);
});
