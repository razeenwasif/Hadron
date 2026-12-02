use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::{SystemTime, UNIX_EPOCH};

pub const WARP_FREE_ID: &str = "warp-free";

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum VpnProfileKind {
    Warp,
    WireGuard,
}

/// Full local WireGuard/WARP profile persisted on disk (mode 0600 on Unix).
/// Never serialized across IPC to the webview renderer.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VpnProfile {
    pub id: String,
    pub name: String,
    pub kind: VpnProfileKind,
    pub private_key: String,
    pub peer_public_key: String,
    pub preshared_key: Option<String>,
    pub endpoint: String,
    pub address_v4: String,
    pub address_v6: Option<String>,
    pub dns: Vec<String>,
    pub mtu: u16,
    #[serde(default)]
    pub reserved: [u8; 3],
    pub persistent_keepalive: Option<u16>,
    pub created_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VpnProfileSummary {
    pub id: String,
    pub name: String,
    pub kind: VpnProfileKind,
    pub endpoint: String,
    pub address_v4: String,
    pub mtu: u16,
    pub created_ms: u64,
}

impl From<&VpnProfile> for VpnProfileSummary {
    fn from(p: &VpnProfile) -> Self {
        Self {
            id: p.id.clone(),
            name: p.name.clone(),
            kind: p.kind,
            endpoint: p.endpoint.clone(),
            address_v4: p.address_v4.clone(),
            mtu: p.mtu,
            created_ms: p.created_ms,
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn decode_key_32(b64: &str) -> Result<[u8; 32], String> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("invalid base64 key: {e}"))?;
    if raw.len() != 32 {
        return Err(format!("expected 32-byte key, got {} bytes", raw.len()));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw);
    Ok(out)
}

fn parse_reserved(val: &str) -> Result<[u8; 3], String> {
    let t = val.trim();
    if t.is_empty() {
        return Ok([0, 0, 0]);
    }
    if t.contains(',') {
        let parts: Vec<&str> = t.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
        if parts.len() != 3 {
            return Err("Reserved must have 3 comma-separated bytes".into());
        }
        let mut out = [0u8; 3];
        for (i, part) in parts.iter().enumerate() {
            out[i] = part
                .parse::<u8>()
                .map_err(|_| format!("invalid Reserved byte: {part}"))?;
        }
        return Ok(out);
    }
    let raw = base64::engine::general_purpose::STANDARD
        .decode(t)
        .map_err(|e| format!("invalid Reserved base64: {e}"))?;
    if raw.len() < 3 {
        return Err("Reserved base64 must decode to at least 3 bytes".into());
    }
    Ok([raw[0], raw[1], raw[2]])
}

pub fn normalize_endpoint(raw: &str, default_port: u16) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("missing peer Endpoint".into());
    }
    if let Some(rest) = s.strip_prefix('[') {
        let (host, after) = rest
            .split_once(']')
            .ok_or_else(|| "invalid bracketed IPv6 endpoint".to_string())?;
        if host.parse::<Ipv6Addr>().is_err() {
            return Err(format!("invalid IPv6 address in endpoint: {host}"));
        }
        let port = match after.strip_prefix(':') {
            Some(p_str) => {
                let p: u16 = p_str.parse().map_err(|_| format!("invalid endpoint port: {p_str}"))?;
                if p == 0 { default_port } else { p }
            }
            None if after.is_empty() => default_port,
            None => return Err(format!("invalid endpoint suffix: {after}")),
        };
        return Ok(format!("[{host}]:{port}"));
    }

    if let Some((host, port_str)) = s.rsplit_once(':') {
        if !host.contains(':') {
            if host.trim().is_empty() {
                return Err("endpoint host cannot be empty".into());
            }
            let p: u16 = port_str
                .trim()
                .parse()
                .map_err(|_| format!("invalid endpoint port: {port_str}"))?;
            let port = if p == 0 { default_port } else { p };
            return Ok(format!("{}:{port}", host.trim()));
        }
    }

    if s.parse::<Ipv6Addr>().is_ok() {
        return Ok(format!("[{s}]:{default_port}"));
    }

    Ok(format!("{s}:{default_port}"))
}

fn strip_inline_comment(line: &str) -> &str {
    let mut end = line.len();
    for (idx, ch) in line.char_indices() {
        if ch == '#' || ch == ';' {
            end = idx;
            break;
        }
    }
    line[..end].trim()
}

/// Parse a standard WireGuard `.conf` (`[Interface]` and `[Peer]`).
pub fn parse_wg_conf(name_hint: &str, text: &str) -> Result<VpnProfile, String> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Section {
        None,
        Interface,
        Peer,
    }

    let mut sec = Section::None;
    let mut private_key: Option<String> = None;
    let mut address_v4: Option<String> = None;
    let mut address_v6: Option<String> = None;
    let mut dns: Vec<String> = Vec::new();
    let mut mtu: u16 = 1280;

    let mut peer_public_key: Option<String> = None;
    let mut preshared_key: Option<String> = None;
    let mut endpoint: Option<String> = None;
    let mut persistent_keepalive: Option<u16> = Some(25);
    let mut reserved = [0u8; 3];
    let mut parsed_first_peer = false;

    for raw_line in text.lines() {
        let line = strip_inline_comment(raw_line);
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let hdr = line[1..line.len() - 1].trim().to_ascii_lowercase();
            sec = match hdr.as_str() {
                "interface" => Section::Interface,
                "peer" => {
                    if parsed_first_peer {
                        // Only configure the primary peer; stop reading additional peers.
                        break;
                    }
                    parsed_first_peer = true;
                    Section::Peer
                }
                _ => Section::None,
            };
            continue;
        }

        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match sec {
            Section::Interface => match key.as_str() {
                "privatekey" => {
                    decode_key_32(val)?;
                    private_key = Some(val.to_string());
                }
                "address" => {
                    for part in val.split(',') {
                        let ip_only = part.trim().split('/').next().unwrap_or("").trim();
                        if ip_only.parse::<Ipv4Addr>().is_ok() && address_v4.is_none() {
                            address_v4 = Some(ip_only.to_string());
                        } else if ip_only.parse::<Ipv6Addr>().is_ok() && address_v6.is_none() {
                            address_v6 = Some(ip_only.to_string());
                        }
                    }
                }
                "dns" => {
                    for part in val.split(',') {
                        let d = part.trim();
                        if !d.is_empty() {
                            dns.push(d.to_string());
                        }
                    }
                }
                "mtu" => {
                    if let Ok(parsed) = val.parse::<u16>() {
                        mtu = parsed.clamp(576, 1500);
                    }
                }
                "reserved" => {
                    reserved = parse_reserved(val)?;
                }
                _ => {}
            },
            Section::Peer => match key.as_str() {
                "publickey" => {
                    decode_key_32(val)?;
                    peer_public_key = Some(val.to_string());
                }
                "presharedkey" => {
                    decode_key_32(val)?;
                    preshared_key = Some(val.to_string());
                }
                "endpoint" => {
                    endpoint = Some(normalize_endpoint(val, 51820)?);
                }
                "persistentkeepalive" => {
                    if let Ok(k) = val.parse::<u16>() {
                        persistent_keepalive = if k == 0 { None } else { Some(k) };
                    }
                }
                "reserved" => {
                    reserved = parse_reserved(val)?;
                }
                _ => {}
            },
            Section::None => {}
        }
    }

    let private_key = private_key.ok_or_else(|| "missing PrivateKey in [Interface]".to_string())?;
    let peer_public_key =
        peer_public_key.ok_or_else(|| "missing PublicKey in [Peer]".to_string())?;
    let endpoint = endpoint.ok_or_else(|| "missing Endpoint in [Peer]".to_string())?;
    let address_v4 =
        address_v4.ok_or_else(|| "missing IPv4 Address in [Interface]".to_string())?;

    if dns.is_empty() {
        dns.push("1.1.1.1".to_string());
    }

    let cleaned_name = name_hint
        .trim()
        .trim_end_matches(".conf")
        .trim_end_matches(".txt")
        .trim();
    let name = if cleaned_name.is_empty() {
        endpoint
            .split(':')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("WireGuard Profile")
            .to_string()
    } else {
        cleaned_name.to_string()
    };

    let created = now_ms();
    let rand_tag: u32 = rand::random();
    let id = format!("wg-{created}-{rand_tag:08x}");

    Ok(VpnProfile {
        id,
        name,
        kind: VpnProfileKind::WireGuard,
        private_key,
        peer_public_key,
        preshared_key,
        endpoint,
        address_v4,
        address_v6,
        dns,
        mtu,
        reserved,
        persistent_keepalive,
        created_ms: created,
    })
}
