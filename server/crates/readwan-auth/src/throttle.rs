use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::Mutex,
};

use crate::{
    MINUTE,
    error::{AuthError, Result},
};

const MAX_TRACKED: usize = 10_000;

/// Attempts per address per minute, in memory. Slows guessing and stops one visitor filling the
/// ceremonies table; it is not the thing that keeps anyone out.
pub(crate) struct Throttle {
    limit: u32,
    windows: Mutex<HashMap<IpAddr, (i64, u32)>>,
}

impl Throttle {
    pub fn new(limit: u32) -> Self {
        Self {
            limit,
            windows: Mutex::default(),
        }
    }

    pub fn hit(&self, address: Option<IpAddr>, now: i64) -> Result<()> {
        let key = network(address.unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED)));
        let mut windows = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        if windows.len() >= MAX_TRACKED && !windows.contains_key(&key) {
            windows.retain(|_, (start, _)| now - *start < MINUTE);
            if windows.len() >= MAX_TRACKED {
                const BATCH: usize = 64;
                let mut oldest: Vec<_> = windows
                    .iter()
                    .map(|(&ip, &(start, _))| (start, ip))
                    .collect();
                oldest.select_nth_unstable(BATCH);
                for (_, ip) in &oldest[..BATCH] {
                    windows.remove(ip);
                }
            }
        }
        let (start, count) = windows.entry(key).or_insert((now, 0));
        if now - *start >= MINUTE {
            (*start, *count) = (now, 0);
        }
        if *count >= self.limit {
            return Err(AuthError::TooManyAttempts);
        }
        *count += 1;
        Ok(())
    }
}

/// One home or server usually owns a whole IPv6 /64, so count it as one address.
fn network(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(v6) => {
            let bits = u128::from(v6) & !u128::from(u64::MAX);
            IpAddr::V6(Ipv6Addr::from(bits))
        }
        v4 => v4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capacity_preserves_recent_windows() {
        let t = Throttle::new(1);
        let ip = |i| Some(IpAddr::V4(Ipv4Addr::from(i as u32)));
        for i in 0..MAX_TRACKED {
            t.hit(ip(i), i as i64 / 1000).unwrap();
        }
        assert!(t.hit(ip(MAX_TRACKED - 1), 10).is_err());
        t.hit(ip(MAX_TRACKED), 10).unwrap();
        assert!(t.hit(ip(MAX_TRACKED - 1), 10).is_err());
        assert_eq!(t.windows.lock().unwrap().len(), MAX_TRACKED - 63);
    }

    #[test]
    fn counts_per_address_and_resets_after_a_minute() {
        let throttle = Throttle::new(2);
        let one = Some("203.0.113.1".parse().unwrap());
        let two = Some("203.0.113.2".parse().unwrap());
        assert!(throttle.hit(one, 0).is_ok());
        assert!(throttle.hit(one, 1).is_ok());
        assert!(throttle.hit(one, 2).is_err());
        assert!(throttle.hit(two, 2).is_ok());
        assert!(throttle.hit(one, MINUTE - 1).is_err());
        assert!(throttle.hit(one, MINUTE).is_ok());
    }

    #[test]
    fn treats_one_ipv6_network_as_one_address() {
        let throttle = Throttle::new(1);
        assert!(
            throttle
                .hit(Some("2001:db8::1".parse().unwrap()), 0)
                .is_ok()
        );
        assert!(
            throttle
                .hit(Some("2001:db8::2".parse().unwrap()), 0)
                .is_err()
        );
        assert!(
            throttle
                .hit(Some("2001:db8:0:1::1".parse().unwrap()), 0)
                .is_ok()
        );
    }
}
