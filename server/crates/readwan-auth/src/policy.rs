//! Who may do what. Pure rules: same inputs, same answer, no storage.

use crate::types::{Protocol, Role, Scope};

pub(crate) const MAX_LIMITED_DEVICES: i64 = 5;

/// Who is asking.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Authority<'a> {
    /// Someone with a shell on the server, through the command line. Never reachable over HTTP.
    Host,
    Person {
        id: &'a str,
        role: Role,
    },
}

/// The account being acted on.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Target<'a> {
    pub role: Role,
    pub invited_by: Option<&'a str>,
    pub device_limit: Option<i64>,
}

/// `None` is Unlimited.
pub(crate) fn valid_limit(limit: Option<i64>) -> bool {
    limit.is_none_or(|limit| (1..=MAX_LIMITED_DEVICES).contains(&limit))
}

pub(crate) fn may_manage_anyone(authority: Authority<'_>) -> bool {
    match authority {
        Authority::Host => true,
        Authority::Person { role, .. } => role != Role::Friend,
    }
}

/// Only the host creates owners. Owners invite friends and admins on any limit. Admins invite
/// friends on a 1 to 5 device limit.
pub(crate) fn may_invite(authority: Authority<'_>, role: Role, limit: Option<i64>) -> bool {
    match authority {
        Authority::Host => true,
        Authority::Person {
            role: Role::Owner, ..
        } => role != Role::Owner,
        Authority::Person {
            role: Role::Admin, ..
        } => role == Role::Friend && limit.is_some(),
        Authority::Person {
            role: Role::Friend, ..
        } => false,
    }
}

/// Owners manage everyone except owners. Admins manage only the plain friends they invited.
pub(crate) fn may_manage(authority: Authority<'_>, target: Target<'_>) -> bool {
    match authority {
        Authority::Host => true,
        Authority::Person {
            role: Role::Owner, ..
        } => target.role != Role::Owner,
        Authority::Person {
            role: Role::Admin,
            id,
        } => target.role == Role::Friend && target.invited_by == Some(id),
        Authority::Person {
            role: Role::Friend, ..
        } => false,
    }
}

/// Admins can neither grant Unlimited nor take it away from someone an owner gave it to.
pub(crate) fn may_set_limit(
    authority: Authority<'_>,
    target: Target<'_>,
    limit: Option<i64>,
) -> bool {
    let delegated = matches!(
        authority,
        Authority::Person {
            role: Role::Admin,
            ..
        }
    );
    may_manage(authority, target)
        && !(delegated && (limit.is_none() || target.device_limit.is_none()))
}

/// Promotion and demotion between friend and admin. Nobody becomes or stops being an owner here.
pub(crate) fn may_set_role(authority: Authority<'_>, target: Target<'_>, role: Role) -> bool {
    owner_level(authority) && target.role != Role::Owner && role != Role::Owner
}

/// A recovery link opens the whole account, so admins never get one.
pub(crate) fn may_recover(authority: Authority<'_>, target: Target<'_>) -> bool {
    owner_level(authority) && may_manage(authority, target)
}

fn owner_level(authority: Authority<'_>) -> bool {
    matches!(
        authority,
        Authority::Host
            | Authority::Person {
                role: Role::Owner,
                ..
            }
    )
}

/// The most an app password for each protocol can ever be given.
pub(crate) fn protocol_allows(protocol: Protocol, scope: Scope) -> bool {
    match protocol {
        Protocol::Opds => scope != Scope::Progress,
        Protocol::Koreader => scope == Scope::Progress,
        Protocol::Kobo | Protocol::Api => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: Authority = Authority::Person {
        id: "owner",
        role: Role::Owner,
    };
    const ADMIN: Authority = Authority::Person {
        id: "admin",
        role: Role::Admin,
    };
    const FRIEND: Authority = Authority::Person {
        id: "friend",
        role: Role::Friend,
    };
    const HOST: Authority = Authority::Host;

    fn target(role: Role, invited_by: Option<&str>) -> Target<'_> {
        Target {
            role,
            invited_by,
            device_limit: Some(5),
        }
    }

    #[test]
    fn limits_are_one_to_five_or_unlimited() {
        for limit in [None, Some(1), Some(5)] {
            assert!(valid_limit(limit), "{limit:?}");
        }
        for limit in [Some(0), Some(6), Some(-1)] {
            assert!(!valid_limit(limit), "{limit:?}");
        }
    }

    #[test]
    fn only_friends_are_shut_out_of_management() {
        assert!(may_manage_anyone(HOST) && may_manage_anyone(OWNER) && may_manage_anyone(ADMIN));
        assert!(!may_manage_anyone(FRIEND));
    }

    #[test]
    fn invites_never_exceed_the_issuer() {
        // (authority, invited role, limit, allowed)
        let cases = [
            (HOST, Role::Owner, None, true),
            (HOST, Role::Friend, Some(5), true),
            (OWNER, Role::Owner, None, false),
            (OWNER, Role::Admin, None, true),
            (OWNER, Role::Friend, None, true),
            (ADMIN, Role::Friend, Some(5), true),
            (ADMIN, Role::Friend, None, false),
            (ADMIN, Role::Admin, Some(5), false),
            (ADMIN, Role::Owner, Some(5), false),
            (FRIEND, Role::Friend, Some(1), false),
        ];
        for (authority, role, limit, allowed) in cases {
            assert_eq!(
                may_invite(authority, role, limit),
                allowed,
                "{authority:?} {role:?} {limit:?}"
            );
        }
    }

    #[test]
    fn admins_manage_only_plain_friends_they_invited() {
        // (authority, target role, invited by, allowed)
        let cases = [
            (HOST, Role::Owner, None, true),
            (OWNER, Role::Owner, None, false),
            (OWNER, Role::Admin, None, true),
            (OWNER, Role::Friend, Some("admin"), true),
            (ADMIN, Role::Friend, Some("admin"), true),
            (ADMIN, Role::Friend, Some("other"), false),
            (ADMIN, Role::Friend, None, false),
            (ADMIN, Role::Admin, Some("admin"), false),
            (ADMIN, Role::Owner, Some("admin"), false),
            (FRIEND, Role::Friend, Some("friend"), false),
        ];
        for (authority, role, invited_by, allowed) in cases {
            assert_eq!(
                may_manage(authority, target(role, invited_by)),
                allowed,
                "{authority:?} {role:?} {invited_by:?}"
            );
        }
    }

    #[test]
    fn unlimited_belongs_to_owners() {
        let mine = target(Role::Friend, Some("admin"));
        let unlimited = Target {
            device_limit: None,
            ..mine
        };
        assert!(may_set_limit(ADMIN, mine, Some(3)));
        assert!(!may_set_limit(ADMIN, mine, None));
        assert!(!may_set_limit(ADMIN, unlimited, Some(3)));
        assert!(!may_set_limit(ADMIN, target(Role::Friend, None), Some(3)));
        assert!(may_set_limit(OWNER, mine, None));
        assert!(may_set_limit(OWNER, unlimited, Some(1)));
        assert!(may_set_limit(HOST, unlimited, None));
    }

    #[test]
    fn roles_and_recovery_are_owner_only() {
        let mine = target(Role::Friend, Some("admin"));
        let admin = target(Role::Admin, None);
        let owner = target(Role::Owner, None);
        assert!(may_set_role(OWNER, mine, Role::Admin));
        assert!(may_set_role(OWNER, admin, Role::Friend));
        assert!(may_set_role(HOST, admin, Role::Friend));
        assert!(!may_set_role(OWNER, mine, Role::Owner));
        assert!(!may_set_role(OWNER, owner, Role::Friend));
        assert!(!may_set_role(ADMIN, mine, Role::Admin));
        assert!(!may_set_role(FRIEND, mine, Role::Admin));

        assert!(may_recover(OWNER, mine));
        assert!(may_recover(HOST, owner));
        assert!(!may_recover(OWNER, owner));
        assert!(!may_recover(ADMIN, mine));
        assert!(!may_recover(FRIEND, mine));
    }

    #[test]
    fn app_passwords_stay_within_their_protocol() {
        use Scope::*;
        let allowed = |protocol| [Browse, Download, Progress].map(|s| protocol_allows(protocol, s));
        assert_eq!(allowed(Protocol::Opds), [true, true, false]);
        assert_eq!(allowed(Protocol::Koreader), [false, false, true]);
        assert_eq!(allowed(Protocol::Kobo), [true, true, true]);
        assert_eq!(allowed(Protocol::Api), [true, true, true]);
    }
}
