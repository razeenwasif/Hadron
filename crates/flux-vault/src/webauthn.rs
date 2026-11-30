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
