export type MemberRole = 'owner' | 'delegated-admin' | 'member';

export type AdminAction =
  | 'create-invite'
  | 'revoke-member'
  | 'update-device-limit'
  | 'promote-delegated-admin'
  | 'demote-delegated-admin'
  | 'edit-server-settings'
  | 'manage-own-devices';

export type ProtocolScope = 'opds' | 'kobo' | 'koreader';

export interface LocalSessionSnapshot {
  userId: string;
  role: MemberRole;
  authEpoch: number;
  deviceId: string;
}

export interface SessionEpochCheckInput {
  session: LocalSessionSnapshot;
  serverStatus: number;
  serverAuthEpoch?: number;
}

export type SessionEpochDecision =
  | { action: 'keep' }
  | {
      action: 'purge-and-lock';
      clearOpfs: true;
      clearIndexedDb: true;
      clearServiceWorkerCaches: true;
      reason: 'unauthorized' | 'stealth-revoked' | 'epoch-advanced';
    };

export interface InviteRecord {
  expiresAtMs: number;
  claimedAtMs: number | null;
  revokedAtMs: number | null;
  maxDevices: number;
  activeDevices: number;
}

export type InviteEvaluation =
  | 'valid'
  | 'revoked'
  | 'already-claimed'
  | 'expired'
  | 'device-limit-reached';

export interface DevicePairingWindow {
  issuedAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
  activeDevices: number;
  maxDevices: number;
}

export type DevicePairingEvaluation =
  | 'ready'
  | 'already-used'
  | 'expired'
  | 'window-exceeds-policy'
  | 'device-limit-reached';

export interface ProtocolGrantRecord {
  scope: ProtocolScope;
  issuedAtEpoch: number;
  revokedAtMs: number | null;
  expiresAtMs: number | null;
}

export const MAX_DEVICE_PAIRING_WINDOW_MS = 10 * 60 * 1000;

export function evaluateSessionEpoch(input: SessionEpochCheckInput): SessionEpochDecision {
  if (input.serverStatus === 401 || input.serverStatus === 403) {
    return {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'unauthorized',
    };
  }
  // Stealth mode returns 404 on authenticated endpoints when a friend or token is revoked.
  if (input.serverStatus === 404) {
    return {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'stealth-revoked',
    };
  }
  const serverEpoch = input.serverAuthEpoch ?? input.session.authEpoch;
  if (serverEpoch > input.session.authEpoch) {
    return {
      action: 'purge-and-lock',
      clearOpfs: true,
      clearIndexedDb: true,
      clearServiceWorkerCaches: true,
      reason: 'epoch-advanced',
    };
  }
  return { action: 'keep' };
}

export function evaluateInviteState(invite: InviteRecord, nowMs: number): InviteEvaluation {
  if (invite.revokedAtMs !== null) {
    return 'revoked';
  }
  if (invite.claimedAtMs !== null) {
    return 'already-claimed';
  }
  if (nowMs >= invite.expiresAtMs) {
    return 'expired';
  }
  if (invite.activeDevices >= invite.maxDevices) {
    return 'device-limit-reached';
  }
  return 'valid';
}

export function evaluateDevicePairingState(
  pairing: DevicePairingWindow,
  nowMs: number,
): DevicePairingEvaluation {
  if (pairing.consumedAtMs !== null) {
    return 'already-used';
  }
  if (pairing.expiresAtMs - pairing.issuedAtMs > MAX_DEVICE_PAIRING_WINDOW_MS) {
    return 'window-exceeds-policy';
  }
  if (nowMs >= pairing.expiresAtMs) {
    return 'expired';
  }
  if (pairing.activeDevices >= pairing.maxDevices) {
    return 'device-limit-reached';
  }
  return 'ready';
}

export function canPerformAdminAction(
  actorRole: MemberRole,
  action: AdminAction,
  targetRole?: MemberRole,
): boolean {
  if (action === 'manage-own-devices') {
    return true;
  }
  if (actorRole === 'member') {
    return false;
  }
  if (actorRole === 'owner') {
    if (action === 'revoke-member' && targetRole === 'owner') {
      return false;
    }
    return true;
  }
  // Delegated admins can invite friends and manage regular members,
  // never touch the owner, other delegated admins, admin roles, or server settings.
  switch (action) {
    case 'create-invite':
      return true;
    case 'revoke-member':
    case 'update-device-limit':
      return targetRole === 'member';
    case 'promote-delegated-admin':
    case 'demote-delegated-admin':
    case 'edit-server-settings':
      return false;
  }
}

export function isProtocolGrantActive(
  grant: ProtocolGrantRecord,
  requiredScope: ProtocolScope,
  currentUserAuthEpoch: number,
  nowMs: number,
): boolean {
  if (grant.scope !== requiredScope) {
    return false;
  }
  if (grant.revokedAtMs !== null) {
    return false;
  }
  if (grant.issuedAtEpoch !== currentUserAuthEpoch) {
    return false;
  }
  if (grant.expiresAtMs !== null && nowMs >= grant.expiresAtMs) {
    return false;
  }
  return true;
}
