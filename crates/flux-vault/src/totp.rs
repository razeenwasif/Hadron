//! RFC 6238 TOTP 2FA code generation for Hadron's built-in vault.
//!
//! Accepts both `otpauth://totp/...?...` URIs (parsing `secret`, `digits`,
//! `period`, and `algorithm`: `SHA1` | `SHA256` | `SHA512`) and raw Base32
//! secrets (case-insensitive, ignoring spaces, hyphens, and `=` padding).

use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Sha256, Sha512};

use crate::VaultError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TotpCode {
    pub code: String,
    pub period: u32,
    pub remaining: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Alg {
    Sha1,
    Sha256,
    Sha512,
}

pub fn generate_now(spec: &str) -> Result<TotpCode, VaultError> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    generate_at(spec, now)
}

pub fn generate_at(spec: &str, unix_secs: u64) -> Result<TotpCode, VaultError> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(VaultError::Import("empty TOTP secret".into()));
    }

    let (secret_str, digits, period, alg) = if trimmed.to_ascii_lowercase().starts_with("otpauth://") {
        parse_otpauth_uri(trimmed)?
    } else {
        (trimmed.to_string(), 6u32, 30u32, Alg::Sha1)
    };

    let key = decode_base32(&secret_str)?;
    if key.is_empty() {
        return Err(VaultError::Import("empty TOTP secret".into()));
    }

    let period_u64 = u64::from(period);
    let counter = unix_secs / period_u64;
    let remaining = (period_u64 - (unix_secs % period_u64)) as u32;
    let msg = counter.to_be_bytes();

    let digest: Vec<u8> = match alg {
        Alg::Sha1 => {
            let mut mac = <Hmac<Sha1> as Mac>::new_from_slice(&key)
                .map_err(|_| VaultError::Import("invalid HMAC key".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        Alg::Sha256 => {
            let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&key)
                .map_err(|_| VaultError::Import("invalid HMAC key".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
        Alg::Sha512 => {
            let mut mac = <Hmac<Sha512> as Mac>::new_from_slice(&key)
                .map_err(|_| VaultError::Import("invalid HMAC key".into()))?;
            mac.update(&msg);
            mac.finalize().into_bytes().to_vec()
        }
    };

    let last = *digest
        .last()
        .ok_or_else(|| VaultError::Import("empty HMAC digest".into()))?;
    let offset = (last & 0x0f) as usize;
    let slice = digest
        .get(offset..offset + 4)
        .ok_or_else(|| VaultError::Import("truncated HMAC digest".into()))?;
    let binary = u32::from_be_bytes([slice[0] & 0x7f, slice[1], slice[2], slice[3]]);
    let modulo = 10u32.pow(digits);
    let code = format!("{:0width$}", binary % modulo, width = digits as usize);

    Ok(TotpCode {
        code,
        period,
        remaining,
    })
}

fn parse_otpauth_uri(uri: &str) -> Result<(String, u32, u32, Alg), VaultError> {
    let lower = uri.to_ascii_lowercase();
    if let Some(after_scheme) = lower.strip_prefix("otpauth://") {
        let kind = after_scheme.split('/').next().unwrap_or("");
        if kind != "totp" {
            return Err(VaultError::Import(format!("unsupported otpauth type: {kind}")));
        }
    }
    let query = uri
        .split_once('?')
        .map(|(_, q)| q)
        .unwrap_or("");

    let mut secret = String::new();
    let mut digits = 6u32;
    let mut period = 30u32;
    let mut alg = Alg::Sha1;

    for pair in query.split('&') {
        let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
        let key = k_raw.trim().to_ascii_lowercase();
        let val = percent_decode(v_raw.trim());
        match key.as_str() {
            "secret" => secret = val,
            "digits" => {
                if let Ok(d) = val.parse::<u32>() {
                    if (6..=8).contains(&d) {
                        digits = d;
                    }
                }
            }
            "period" => {
                if let Ok(p) = val.parse::<u32>() {
                    if (1..=300).contains(&p) {
                        period = p;
                    }
                }
            }
            "algorithm" => {
                alg = match val.to_ascii_uppercase().as_str() {
                    "SHA256" => Alg::Sha256,
                    "SHA512" => Alg::Sha512,
                    _ => Alg::Sha1,
                };
            }
            _ => {}
        }
    }

    if secret.trim().is_empty() {
        return Err(VaultError::Import("otpauth URI missing secret parameter".into()));
    }
    Ok((secret, digits, period, alg))
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_base32(input: &str) -> Result<Vec<u8>, VaultError> {
    let mut buffer: u32 = 0;
    let mut bits: u8 = 0;
    let mut out = Vec::with_capacity(input.len() * 5 / 8);

    for ch in input.bytes() {
        if ch.is_ascii_whitespace() || ch == b'-' || ch == b'=' {
            continue;
        }
        let val = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a',
            b'2'..=b'7' => ch - b'2' + 26,
            _ => {
                return Err(VaultError::Import(
                    "invalid Base32 character in TOTP secret".into(),
                ));
            }
        };
        buffer = (buffer << 5) | u32::from(val);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push(((buffer >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6238_test_vectors_sha1_sha256_sha512() {
        // RFC 6238 Appendix B test keys encoded as Base32:
        // 20-byte ASCII "12345678901234567890"
        let b32_sha1 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        // 32-byte ASCII "12345678901234567890123456789012"
        let b32_sha256 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";
        // 64-byte ASCII "1234567890123456789012345678901234567890123456789012345678901234"
        let b32_sha512 =
            "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA";

        assert_eq!(
            generate_at(
                &format!("otpauth://totp/RFC?secret={b32_sha1}&digits=8&period=30&algorithm=SHA1"),
                59
            )
            .unwrap()
            .code,
            "94287082"
        );
        assert_eq!(
            generate_at(
                &format!("otpauth://totp/RFC?secret={b32_sha256}&digits=8&period=30&algorithm=SHA256"),
                59
            )
            .unwrap()
            .code,
            "46119246"
        );
        assert_eq!(
            generate_at(
                &format!("otpauth://totp/RFC?secret={b32_sha512}&digits=8&period=30&algorithm=SHA512"),
                59
            )
            .unwrap()
            .code,
            "90693936"
        );
        // Second RFC timestamp: 1111111109
        assert_eq!(
            generate_at(
                &format!("otpauth://totp/RFC?secret={b32_sha1}&digits=8&period=30"),
                1111111109
            )
            .unwrap()
            .code,
            "07081804"
        );
    }

    #[test]
    fn accepts_raw_base32_and_otpauth_uris() {
        let raw = generate_at("jbsw y3dp ehp k3pxp", 65).unwrap();
        let uri = generate_at("otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub", 65).unwrap();
        assert_eq!(raw.code, uri.code);
        assert_eq!(raw.code.len(), 6);
        assert_eq!(raw.period, 30);
        assert_eq!(raw.remaining, 25);
    }
}
