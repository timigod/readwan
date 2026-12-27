//! The timestamp is decimal Unix seconds. Sign the exact bytes sent on the wire.
//! Receivers should also enforce a freshness window against their own clock.
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

fn mac(key: &[u8], timestamp: i64, body: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(timestamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    mac
}

pub fn sign(key: &[u8], timestamp: i64, body: &[u8]) -> String {
    format!(
        "sha256={}",
        hex::encode(mac(key, timestamp, body).finalize().into_bytes())
    )
}

pub fn verify(key: &[u8], timestamp: i64, body: &[u8], signature: &str) -> bool {
    let Some(hex) = signature.strip_prefix("sha256=") else {
        return false;
    };
    let mut tag = [0; 32];
    hex::decode_to_slice(hex, &mut tag).is_ok()
        && mac(key, timestamp, body).verify_slice(&tag).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_wire_vector_and_tampering() {
        let expected = "sha256=91dff526ea91625b2c0961f314dff62fe9b019efa5f0994fae77116a93f588b3";
        assert_eq!(sign(b"test", 1700000000, b"{}"), expected);
        assert!(verify(b"test", 1700000000, b"{}", expected));
        assert!(!verify(b"test", 1700000001, b"{}", expected));
        assert!(!verify(b"test", 1700000000, b"{ }", expected));
        assert!(!verify(b"other", 1700000000, b"{}", expected));
        for bad in ["", "sha256=00", "sha256=zz", &expected[7..]] {
            assert!(!verify(b"test", 1700000000, b"{}", bad));
        }
    }
}
