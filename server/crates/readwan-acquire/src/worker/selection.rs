use sha2::{Digest, Sha256};
use std::collections::HashSet;

/// Only an opaque reference goes in the job history. URLs and tokens can
/// expire, so a source should supply stable release IDs.
pub(super) fn key(id: &str) -> String {
    hex::encode(Sha256::digest(id.as_bytes()))
}

pub(super) fn next<'a, T>(
    ranked: &'a [(String, T)],
    rejected: &HashSet<String>,
) -> Option<&'a (String, T)> {
    ranked.iter().find(|(id, _)| !rejected.contains(id))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skip_rejected_ids_even_when_the_order_changes() {
        let ranked = ["a", "a", "b", "c"].map(|id| (key(id), id));
        let mut rejected = HashSet::new();
        for id in ["a", "b", "c"] {
            assert_eq!(next(&ranked, &rejected).unwrap().1, id);
            assert!(rejected.insert(key(id)));
        }
        assert_eq!(next(&ranked, &rejected), None);
        assert_ne!(key("abc"), "abc");
    }
}
