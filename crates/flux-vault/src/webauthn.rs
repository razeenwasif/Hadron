//! Pure-Rust W3C WebAuthn Level 2/3 key generation, attestation, and assertion
//! signing for passkeys stored in [`crate::Vault`].
//!
//! Supports ES256 (`alg: -7`, NIST P-256) and EdDSA (`alg: -8`, Ed25519), matching
//! passkeys imported from Proton Pass, Apple Passwords (FIDO CXF), Bitwarden,
//! or created natively by Hadron.

use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64U};
use base64::Engine as _;
use p256::ecdsa::signature::Signer as _;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::pkcs8::{DecodePrivateKey as _, EncodePrivateKey as _, EncodePublicKey as _, LineEnding};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Passkey, VaultError};

/// Deterministic Hadron WebAuthn authenticator AAGUID (16 bytes).
pub const HADRON_AAGUID: [u8; 16] = *b"HadronPasskey001";

pub const ALG_ES256: i32 = -7;
pub const ALG_EDDSA: i32 = -8;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CreatedCredential {
    pub credential_id: String,
    pub raw_id: String,
    pub attestation_object: String,
    pub client_data_json: String,
    pub authenticator_data: String,
    pub public_key_spki: String,
    pub alg: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SignedAssertion {
    pub id: String,
    pub raw_id: String,
    pub authenticator_data: String,
    pub client_data_json: String,
    pub signature: String,
    pub user_handle: String,
}

/// Validates that a WebAuthn `rpId` is syntactically valid and controlled by
/// `page_host` (exact match or registrable parent domain — never cross-domain).
pub fn is_valid_rp_id(page_host: &str, rp_id: &str) -> bool {
    let host = page_host.trim().trim_end_matches('.').to_ascii_lowercase();
    let rp = rp_id.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || rp.is_empty() {
        return false;
    }
    if host == rp {
        return true;
    }
    // Single-label non-localhost RP IDs (e.g. "com", "org") are forbidden.
    if !rp.contains('.') {
        return rp == "localhost" && host == "localhost";
    }
    host.ends_with(&format!(".{rp}"))
}

/// Decodes a passkey credential / user handle encoded as standard base64,
/// base64url (padded or unpadded), or hex, returning unpadded base64url.
pub fn normalize_b64url(raw: &str) -> Vec<u8> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(b) = B64U.decode(trimmed.trim_end_matches('=')) {
        return b;
    }
    if let Ok(b) = B64.decode(trimmed) {
        return b;
    }
    // Fallback: hex string
    if trimmed.len() % 2 == 0 && trimmed.bytes().all(|c| c.is_ascii_hexdigit()) {
        if let Ok(b) = (0..trimmed.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&trimmed[i..i + 2], 16))
            .collect::<Result<Vec<u8>, _>>()
        {
            return b;
        }
    }
    trimmed.as_bytes().to_vec()
}

pub fn encode_b64url(bytes: &[u8]) -> String {
    B64U.encode(bytes)
}

/// Decodes a PKCS#8 private key from DER base64/base64url or PEM and detects
/// its COSE algorithm (`ALG_ES256` = -7 or `ALG_EDDSA` = -8). Returns `(alg, normalized_der_b64)`.
pub fn detect_and_normalize_pkcs8(raw_key: &str) -> Result<(i32, String), VaultError> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return Err(VaultError::Import("empty passkey private key".into()));
    }
    let der = if trimmed.starts_with("-----BEGIN") {
        let b64_lines: String = trimmed
            .lines()
            .filter(|l| !l.starts_with("-----"))
            .map(str::trim)
            .collect();
        B64.decode(b64_lines)
            .map_err(|_| VaultError::Import("invalid PEM passkey key".into()))?
    } else if let Ok(b) = B64.decode(trimmed) {
        b
    } else if let Ok(b) = B64U.decode(trimmed.trim_end_matches('=')) {
        b
    } else {
        return Err(VaultError::Import("invalid base64 passkey key".into()));
    };

    if p256::SecretKey::from_pkcs8_der(&der).is_ok() {
        return Ok((ALG_ES256, B64.encode(&der)));
    }
    if ed25519_dalek::SigningKey::from_pkcs8_der(&der).is_ok() {
        return Ok((ALG_EDDSA, B64.encode(&der)));
    }
    Err(VaultError::Import(
        "unsupported passkey key algorithm (expected P-256 ES256 or Ed25519 EdDSA PKCS#8)"
            .into(),
    ))
}

/// Generates a new Hadron-backed passkey for `(rp_id, user_id, user_name)` and
/// returns the stored [`Passkey`] plus the WebAuthn attestation response payload.
pub fn create_passkey(
    rp_id: &str,
    rp_name: &str,
    user_id_b64u: &str,
    user_name: &str,
    user_display_name: &str,
    preferred_alg: i32,
    client_data_json: &[u8],
    created_ms: u64,
) -> Result<(Passkey, CreatedCredential), VaultError> {
    let mut cred_id_bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut cred_id_bytes);
    let credential_id = B64U.encode(cred_id_bytes);

    let (alg, pkcs8_der, cose_key, spki_der) = if preferred_alg == ALG_EDDSA {
        let mut sk_bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut sk_bytes);
        let sk = ed25519_dalek::SigningKey::from_bytes(&sk_bytes);
        let pkcs8 = sk
            .to_pkcs8_der()
            .map_err(|e| VaultError::Import(format!("ed25519 pkcs8 encode: {e}")))?;
        let vk = sk.verifying_key();
        let spki = vk
            .to_public_key_der()
            .map_err(|e| VaultError::Import(format!("ed25519 spki encode: {e}")))?;
        let cose = cbor_cose_okp_ed25519(vk.as_bytes());
        (
            ALG_EDDSA,
            pkcs8.as_bytes().to_vec(),
            cose,
            spki.as_bytes().to_vec(),
        )
    } else {
        let secret = loop {
            let mut raw = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut raw);
            if let Ok(s) = p256::SecretKey::from_slice(&raw) {
                break s;
            }
        };
        let pkcs8 = secret
            .to_pkcs8_der()
            .map_err(|e| VaultError::Import(format!("p256 pkcs8 encode: {e}")))?;
        let pub_key = secret.public_key();
        let point = pub_key.to_encoded_point(false);
        let x = point
            .x()
            .ok_or_else(|| VaultError::Import("missing P-256 x".into()))?;
        let y = point
            .y()
            .ok_or_else(|| VaultError::Import("missing P-256 y".into()))?;
        let cose = cbor_cose_ec2_p256(x.as_slice(), y.as_slice());
        let spki = pub_key
            .to_public_key_der()
            .map_err(|e| VaultError::Import(format!("p256 spki encode: {e}")))?;
        (
            ALG_ES256,
            pkcs8.as_bytes().to_vec(),
            cose,
            spki.as_bytes().to_vec(),
        )
    };

    let rp_clean = rp_id.trim().to_ascii_lowercase();
    let rp_hash = Sha256::digest(rp_clean.as_bytes());

    // Flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) | AT (0x40) = 0x5d
    let flags: u8 = 0x5d;
    let mut auth_data = Vec::with_capacity(55 + cred_id_bytes.len() + cose_key.len());
    auth_data.extend_from_slice(&rp_hash);
    auth_data.push(flags);
    auth_data.extend_from_slice(&1u32.to_be_bytes());
    auth_data.extend_from_slice(&HADRON_AAGUID);
    auth_data.extend_from_slice(&(cred_id_bytes.len() as u16).to_be_bytes());
    auth_data.extend_from_slice(&cred_id_bytes);
    auth_data.extend_from_slice(&cose_key);

    let att_obj = cbor_attestation_none(&auth_data);

    let passkey = Passkey {
        id: Passkey::stable_id(&rp_clean, &credential_id),
        credential_id: credential_id.clone(),
        rp_id: rp_clean,
        rp_name: if rp_name.trim().is_empty() {
            rp_id.to_string()
        } else {
            rp_name.to_string()
        },
        user_id: user_id_b64u.to_string(),
        user_name: user_name.to_string(),
        user_display_name: if user_display_name.trim().is_empty() {
            user_name.to_string()
        } else {
            user_display_name.to_string()
        },
        private_key_pkcs8: B64.encode(&pkcs8_der),
        alg,
        sign_count: 1,
        created_ms,
        source: "hadron".into(),
    };

    let cred = CreatedCredential {
        credential_id: credential_id.clone(),
        raw_id: credential_id,
        attestation_object: B64U.encode(&att_obj),
        client_data_json: B64U.encode(client_data_json),
        authenticator_data: B64U.encode(&auth_data),
        public_key_spki: B64U.encode(&spki_der),
        alg,
    };
    Ok((passkey, cred))
}

/// Computes a WebAuthn assertion signature over `authData || SHA256(clientDataJSON)`.
pub fn sign_assertion(
    passkey: &Passkey,
    next_sign_count: u32,
    client_data_json: &[u8],
) -> Result<SignedAssertion, VaultError> {
    let rp_clean = passkey.rp_id.trim().to_ascii_lowercase();
    let rp_hash = Sha256::digest(rp_clean.as_bytes());
    // Flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) = 0x1d
    let flags: u8 = 0x1d;
    let mut auth_data = Vec::with_capacity(37);
    auth_data.extend_from_slice(&rp_hash);
    auth_data.push(flags);
    auth_data.extend_from_slice(&next_sign_count.to_be_bytes());

    let client_hash = Sha256::digest(client_data_json);
    let mut signed_msg = Vec::with_capacity(auth_data.len() + client_hash.len());
    signed_msg.extend_from_slice(&auth_data);
    signed_msg.extend_from_slice(&client_hash);

    let (alg, der_b64) = detect_and_normalize_pkcs8(&passkey.private_key_pkcs8)?;
    let der = B64
        .decode(der_b64)
        .map_err(|_| VaultError::Import("invalid passkey key".into()))?;

    let sig_bytes: Vec<u8> = if alg == ALG_EDDSA {
        let sk = ed25519_dalek::SigningKey::from_pkcs8_der(&der)
            .map_err(|e| VaultError::Import(format!("ed25519 key load: {e}")))?;
        let sig: ed25519_dalek::Signature = sk.sign(&signed_msg);
        sig.to_bytes().to_vec()
    } else {
        let secret = p256::SecretKey::from_pkcs8_der(&der)
            .map_err(|e| VaultError::Import(format!("p256 key load: {e}")))?;
        let signing = p256::ecdsa::SigningKey::from(secret);
        let sig: p256::ecdsa::DerSignature = signing.sign(&signed_msg);
        sig.as_bytes().to_vec()
    };

    let raw_id_bytes = normalize_b64url(&passkey.credential_id);
    let raw_id = B64U.encode(&raw_id_bytes);
    let user_handle = B64U.encode(normalize_b64url(&passkey.user_id));

    Ok(SignedAssertion {
        id: raw_id.clone(),
        raw_id,
        authenticator_data: B64U.encode(&auth_data),
        client_data_json: B64U.encode(client_data_json),
        signature: B64U.encode(&sig_bytes),
        user_handle,
    })
}

/// Optional PEM export helper for backup/debugging in tests.
pub fn secret_to_pem(der_b64: &str) -> Result<String, VaultError> {
    let der = B64
        .decode(der_b64.trim())
        .map_err(|_| VaultError::Import("invalid key".into()))?;
    if let Ok(sk) = p256::SecretKey::from_pkcs8_der(&der) {
        return sk
            .to_pkcs8_pem(LineEnding::LF)
            .map(|p| p.to_string())
            .map_err(|e| VaultError::Import(e.to_string()));
    }
    let sk = ed25519_dalek::SigningKey::from_pkcs8_der(&der)
        .map_err(|e| VaultError::Import(e.to_string()))?;
    sk.to_pkcs8_pem(LineEnding::LF)
        .map(|p| p.to_string())
        .map_err(|e| VaultError::Import(e.to_string()))
}

// ─── Proton Pass `content` MessagePack passkey decoder ──────────────────────

#[derive(Clone, Debug, PartialEq)]
pub struct DecodedProtonPasskey {
    pub alg: i32,
    pub private_key_pkcs8_b64: String,
    pub credential_id_b64u: String,
    pub rp_id: String,
    pub user_handle_b64u: String,
    pub user_name: String,
    pub user_display_name: String,
    pub sign_count: u32,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
enum MsgPackValue {
    Nil,
    Bool(bool),
    Int(i128),
    Float(f64),
    Str(String),
    Bin(Vec<u8>),
    Array(Vec<MsgPackValue>),
    Map(Vec<(MsgPackValue, MsgPackValue)>),
}

impl MsgPackValue {
    fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    fn as_i128(&self) -> Option<i128> {
        match self {
            Self::Int(n) => Some(*n),
            _ => None,
        }
    }

    fn as_array(&self) -> Option<&[MsgPackValue]> {
        match self {
            Self::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    fn as_bytes(&self) -> Option<Vec<u8>> {
        match self {
            Self::Bin(b) => Some(b.clone()),
            Self::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let n = item.as_i128()?;
                    if !(0..=255).contains(&n) {
                        return None;
                    }
                    out.push(n as u8);
                }
                Some(out)
            }
            _ => None,
        }
    }

    fn map_get(&self, key: &str) -> Option<&MsgPackValue> {
        match self {
            Self::Map(pairs) => pairs
                .iter()
                .find(|(k, _)| k.as_str() == Some(key))
                .map(|(_, v)| v),
            _ => None,
        }
    }
}

struct MsgPackReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> MsgPackReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], VaultError> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| VaultError::Import("msgpack overflow".into()))?;
        let slice = self
            .data
            .get(self.pos..end)
            .ok_or_else(|| VaultError::Import("truncated msgpack passkey".into()))?;
        self.pos = end;
        Ok(slice)
    }

    fn read_u8(&mut self) -> Result<u8, VaultError> {
        self.take(1)?
            .first()
            .copied()
            .ok_or_else(|| VaultError::Import("truncated msgpack".into()))
    }

    fn read_u16(&mut self) -> Result<u16, VaultError> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn read_u32(&mut self) -> Result<u32, VaultError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_u64(&mut self) -> Result<u64, VaultError> {
        let b = self.take(8)?;
        Ok(u64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_value(&mut self, depth: usize) -> Result<MsgPackValue, VaultError> {
        if depth > 32 {
            return Err(VaultError::Import("msgpack nesting limit exceeded".into()));
        }
        let marker = self.read_u8()?;
        match marker {
            0x00..=0x7f => Ok(MsgPackValue::Int(marker as i128)),
            0xe0..=0xff => Ok(MsgPackValue::Int((marker as i8) as i128)),
            0x80..=0x8f => self.read_map((marker & 0x0f) as usize, depth),
            0x90..=0x9f => self.read_array((marker & 0x0f) as usize, depth),
            0xa0..=0xbf => self.read_str((marker & 0x1f) as usize),
            0xc0 => Ok(MsgPackValue::Nil),
            0xc2 => Ok(MsgPackValue::Bool(false)),
            0xc3 => Ok(MsgPackValue::Bool(true)),
            0xc4 => {
                let len = self.read_u8()? as usize;
                Ok(MsgPackValue::Bin(self.take(len)?.to_vec()))
            }
            0xc5 => {
                let len = self.read_u16()? as usize;
                Ok(MsgPackValue::Bin(self.take(len)?.to_vec()))
            }
            0xc6 => {
                let len = self.read_u32()? as usize;
                if len > 1024 * 1024 {
                    return Err(VaultError::Import("oversized msgpack binary".into()));
                }
                Ok(MsgPackValue::Bin(self.take(len)?.to_vec()))
            }
            0xca => {
                let b = self.take(4)?;
                Ok(MsgPackValue::Float(
                    f32::from_be_bytes([b[0], b[1], b[2], b[3]]) as f64,
                ))
            }
            0xcb => {
                let b = self.take(8)?;
                Ok(MsgPackValue::Float(f64::from_be_bytes([
                    b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                ])))
            }
            0xcc => Ok(MsgPackValue::Int(self.read_u8()? as i128)),
            0xcd => Ok(MsgPackValue::Int(self.read_u16()? as i128)),
            0xce => Ok(MsgPackValue::Int(self.read_u32()? as i128)),
            0xcf => Ok(MsgPackValue::Int(self.read_u64()? as i128)),
            0xd0 => Ok(MsgPackValue::Int((self.read_u8()? as i8) as i128)),
            0xd1 => {
                let b = self.take(2)?;
                Ok(MsgPackValue::Int(i16::from_be_bytes([b[0], b[1]]) as i128))
            }
            0xd2 => {
                let b = self.take(4)?;
                Ok(MsgPackValue::Int(
                    i32::from_be_bytes([b[0], b[1], b[2], b[3]]) as i128,
                ))
            }
            0xd3 => {
                let b = self.take(8)?;
                Ok(MsgPackValue::Int(i64::from_be_bytes([
                    b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                ]) as i128))
            }
            // fixext / ext: skip payload cleanly if encountered
            0xd4 => {
                let _ = self.take(2)?;
                Ok(MsgPackValue::Nil)
            }
            0xd5 => {
                let _ = self.take(3)?;
                Ok(MsgPackValue::Nil)
            }
            0xd6 => {
                let _ = self.take(5)?;
                Ok(MsgPackValue::Nil)
            }
            0xd7 => {
                let _ = self.take(9)?;
                Ok(MsgPackValue::Nil)
            }
            0xd8 => {
                let _ = self.take(17)?;
                Ok(MsgPackValue::Nil)
            }
            0xc7 => {
                let len = self.read_u8()? as usize;
                let _ = self.read_u8()?;
                let _ = self.take(len)?;
                Ok(MsgPackValue::Nil)
            }
            0xc8 => {
                let len = self.read_u16()? as usize;
                let _ = self.read_u8()?;
                let _ = self.take(len)?;
                Ok(MsgPackValue::Nil)
            }
            0xc9 => {
                let len = self.read_u32()? as usize;
                let _ = self.read_u8()?;
                if len > 1024 * 1024 {
                    return Err(VaultError::Import("oversized msgpack ext".into()));
                }
                let _ = self.take(len)?;
                Ok(MsgPackValue::Nil)
            }
            0xd9 => {
                let len = self.read_u8()? as usize;
                self.read_str(len)
            }
            0xda => {
                let len = self.read_u16()? as usize;
                self.read_str(len)
            }
            0xdb => {
                let len = self.read_u32()? as usize;
                self.read_str(len)
            }
            0xdc => {
                let len = self.read_u16()? as usize;
                self.read_array(len, depth)
            }
            0xdd => {
                let len = self.read_u32()? as usize;
                self.read_array(len, depth)
            }
            0xde => {
                let len = self.read_u16()? as usize;
                self.read_map(len, depth)
            }
            0xdf => {
                let len = self.read_u32()? as usize;
                self.read_map(len, depth)
            }
            other => Err(VaultError::Import(format!(
                "unsupported msgpack marker 0x{other:02x}"
            ))),
        }
    }

    fn read_str(&mut self, len: usize) -> Result<MsgPackValue, VaultError> {
        if len > 1024 * 1024 {
            return Err(VaultError::Import("oversized msgpack string".into()));
        }
        let b = self.take(len)?;
        let s = String::from_utf8(b.to_vec())
            .map_err(|_| VaultError::Import("invalid utf-8 in msgpack passkey".into()))?;
        Ok(MsgPackValue::Str(s))
    }

    fn read_array(&mut self, len: usize, depth: usize) -> Result<MsgPackValue, VaultError> {
        if len > 65536 {
            return Err(VaultError::Import("oversized msgpack array".into()));
        }
        let mut out = Vec::with_capacity(len.min(256));
        for _ in 0..len {
            out.push(self.read_value(depth + 1)?);
        }
        Ok(MsgPackValue::Array(out))
    }

    fn read_map(&mut self, len: usize, depth: usize) -> Result<MsgPackValue, VaultError> {
        if len > 4096 {
            return Err(VaultError::Import("oversized msgpack map".into()));
        }
        let mut out = Vec::with_capacity(len.min(64));
        for _ in 0..len {
            let k = self.read_value(depth + 1)?;
            let v = self.read_value(depth + 1)?;
            out.push((k, v));
        }
        Ok(MsgPackValue::Map(out))
    }
}

fn decode_msgpack(bytes: &[u8]) -> Result<MsgPackValue, VaultError> {
    MsgPackReader::new(bytes).read_value(0)
}

fn proton_key_to_pkcs8(key_map: &MsgPackValue) -> Result<(i32, String), VaultError> {
    let kty_variant = key_map
        .map_get("kty")
        .and_then(|v| v.map_get("c"))
        .and_then(|v| v.as_str().map(str::to_ascii_uppercase));
    let kty_int = key_map
        .map_get("kty")
        .and_then(|v| v.map_get("c"))
        .and_then(|v| v.as_i128());

    let alg_variant = key_map
        .map_get("alg")
        .and_then(|v| v.map_get("c"))
        .and_then(|v| v.as_str().map(str::to_ascii_uppercase));

    // Locate private scalar / seed under COSE label -4 (`{"t":"int","c":-4}` -> `{"t":"bytes","c": ...}`)
    let params = key_map
        .map_get("par")
        .and_then(|v| v.as_array())
        .ok_or_else(|| VaultError::Import("proton passkey missing key params".into()))?;

    let mut priv_bytes: Option<Vec<u8>> = None;
    for entry in params {
        let Some(pair) = entry.as_array() else {
            continue;
        };
        if pair.len() != 2 {
            continue;
        }
        let label_is_priv = pair[0].as_i128() == Some(-4)
            || pair[0]
                .map_get("c")
                .and_then(|v| v.as_i128())
                .map(|n| n == -4)
                .unwrap_or(false);
        if !label_is_priv {
            continue;
        }
        priv_bytes = pair[1]
            .map_get("c")
            .and_then(|v| v.as_bytes())
            .or_else(|| pair[1].as_bytes());
        if priv_bytes.is_some() {
            break;
        }
    }

    let raw_d = priv_bytes
        .ok_or_else(|| VaultError::Import("proton passkey missing private key scalar".into()))?;

    let is_okp = matches!(kty_variant.as_deref(), Some("OKP"))
        || kty_int == Some(1)
        || matches!(alg_variant.as_deref(), Some("EDDSA" | "ED25519"));
    let is_ec2 = matches!(kty_variant.as_deref(), Some("EC2"))
        || kty_int == Some(2)
        || matches!(alg_variant.as_deref(), Some("ES256" | "ESP256"));

    if is_okp {
        if raw_d.len() != 32 {
            return Err(VaultError::Import(
                "proton OKP passkey private key must be 32 bytes".into(),
            ));
        }
        let mut seed = [0u8; 32];
        seed.copy_from_slice(&raw_d);
        let sk = ed25519_dalek::SigningKey::from_bytes(&seed);
        let der = sk
            .to_pkcs8_der()
            .map_err(|e| VaultError::Import(format!("ed25519 pkcs8 encode: {e}")))?;
        return Ok((ALG_EDDSA, B64.encode(der.as_bytes())));
    }

    if is_ec2 || raw_d.len() <= 32 {
        if raw_d.len() > 32 {
            return Err(VaultError::Import(
                "proton EC2 passkey scalar exceeds P-256 32 bytes".into(),
            ));
        }
        let mut padded = [0u8; 32];
        let offset = 32 - raw_d.len();
        padded[offset..].copy_from_slice(&raw_d);
        let sk = p256::SecretKey::from_slice(&padded)
            .map_err(|_| VaultError::Import("invalid P-256 scalar in proton passkey".into()))?;
        let der = sk
            .to_pkcs8_der()
            .map_err(|e| VaultError::Import(format!("p256 pkcs8 encode: {e}")))?;
        return Ok((ALG_ES256, B64.encode(der.as_bytes())));
    }

    Err(VaultError::Import(
        "unsupported passkey key type inside Proton Pass export".into(),
    ))
}

/// Decodes Proton Pass's `item.data.content.passkeys[].content` base64 MessagePack blob
/// (`SerializedPassKey { c, v: 1 }` wrapping `ProtonPassKey { key, cid, rid, uhd, cnt, udn, un }`).
pub fn decode_proton_passkey_content(content_b64: &str) -> Result<DecodedProtonPasskey, VaultError> {
    let raw = normalize_b64url(content_b64);
    if raw.is_empty() {
        return Err(VaultError::Import("empty proton passkey content".into()));
    }
    let outer = decode_msgpack(&raw)?;
    let inner = if let Some(inner_bytes) = outer.map_get("c").and_then(|v| v.as_bytes()) {
        if let Some(version) = outer.map_get("v").and_then(|v| v.as_i128()) {
            if version != 1 {
                return Err(VaultError::Import(format!(
                    "unsupported Proton Pass passkey format version {version}"
                )));
            }
        }
        decode_msgpack(&inner_bytes)?
    } else if outer.map_get("key").is_some() && outer.map_get("cid").is_some() {
        outer
    } else {
        return Err(VaultError::Import(
            "unrecognized Proton Pass passkey MessagePack wrapper".into(),
        ));
    };

    let key_map = inner
        .map_get("key")
        .ok_or_else(|| VaultError::Import("proton passkey missing key map".into()))?;
    let (alg, private_key_pkcs8_b64) = proton_key_to_pkcs8(key_map)?;

    let cid = inner
        .map_get("cid")
        .and_then(|v| v.as_bytes())
        .ok_or_else(|| VaultError::Import("proton passkey missing credential_id".into()))?;
    let rp_id = inner
        .map_get("rid")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let user_handle = inner
        .map_get("uhd")
        .and_then(|v| v.as_bytes())
        .unwrap_or_default();
    let sign_count = inner
        .map_get("cnt")
        .and_then(|v| v.as_i128())
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(0);
    let user_display_name = inner
        .map_get("udn")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let user_name = inner
        .map_get("un")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    Ok(DecodedProtonPasskey {
        alg,
        private_key_pkcs8_b64,
        credential_id_b64u: B64U.encode(cid),
        rp_id,
        user_handle_b64u: B64U.encode(user_handle),
        user_name,
        user_display_name,
        sign_count,
    })
}

// ─── Minimal Deterministic CBOR Encoders (CTAP2 Canonical) ──────────────────

fn cbor_uint(out: &mut Vec<u8>, major: u8, n: u64) {
    let m = major << 5;
    if n < 24 {
        out.push(m | (n as u8));
    } else if n <= u8::MAX as u64 {
        out.push(m | 24);
        out.push(n as u8);
    } else if n <= u16::MAX as u64 {
        out.push(m | 25);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else if n <= u32::MAX as u64 {
        out.push(m | 26);
        out.extend_from_slice(&(n as u32).to_be_bytes());
    } else {
        out.push(m | 27);
        out.extend_from_slice(&n.to_be_bytes());
    }
}

fn cbor_int(out: &mut Vec<u8>, v: i64) {
    if v >= 0 {
        cbor_uint(out, 0, v as u64);
    } else {
        cbor_uint(out, 1, (-1 - v) as u64);
    }
}

fn cbor_bytes(out: &mut Vec<u8>, data: &[u8]) {
    cbor_uint(out, 2, data.len() as u64);
    out.extend_from_slice(data);
}

fn cbor_text(out: &mut Vec<u8>, s: &str) {
    cbor_uint(out, 3, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

/// Encodes an EC2 P-256 COSE public key (`kty: 2, alg: -7, crv: 1, x, y`).
fn cbor_cose_ec2_p256(x: &[u8], y: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(80);
    out.push(0xa5); // map(5)
    cbor_int(&mut out, 1);
    cbor_int(&mut out, 2); // kty = EC2
    cbor_int(&mut out, 3);
    cbor_int(&mut out, -7); // alg = ES256
    cbor_int(&mut out, -1);
    cbor_int(&mut out, 1); // crv = P-256
    cbor_int(&mut out, -2);
    cbor_bytes(&mut out, x);
    cbor_int(&mut out, -3);
    cbor_bytes(&mut out, y);
    out
}

/// Encodes an OKP Ed25519 COSE public key (`kty: 1, alg: -8, crv: 6, x`).
fn cbor_cose_okp_ed25519(x: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(48);
    out.push(0xa4); // map(4)
    cbor_int(&mut out, 1);
    cbor_int(&mut out, 1); // kty = OKP
    cbor_int(&mut out, 3);
    cbor_int(&mut out, -8); // alg = EdDSA
    cbor_int(&mut out, -1);
    cbor_int(&mut out, 6); // crv = Ed25519
    cbor_int(&mut out, -2);
    cbor_bytes(&mut out, x);
    out
}

/// Encodes `{"fmt": "none", "attStmt": {}, "authData": bstr}`.
fn cbor_attestation_none(auth_data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(auth_data.len() + 40);
    out.push(0xa3); // map(3)
    cbor_text(&mut out, "fmt");
    cbor_text(&mut out, "none");
    cbor_text(&mut out, "attStmt");
    out.push(0xa0); // map(0)
    cbor_text(&mut out, "authData");
    cbor_bytes(&mut out, auth_data);
    out
}
