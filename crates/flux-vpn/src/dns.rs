use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Build a standard RFC 1035 DNS query (RD=1) for `qtype` (1 = A, 28 = AAAA).
pub fn build_dns_query(txid: u16, host: &str, qtype: u16) -> Result<Vec<u8>, String> {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed.len() > 253 {
        return Err("invalid hostname for DNS query".into());
    }

    let mut out = Vec::with_capacity(trimmed.len() + 20);
    out.extend_from_slice(&txid.to_be_bytes());
    out.extend_from_slice(&0x0100u16.to_be_bytes()); // RD=1
    out.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT=1
    out.extend_from_slice(&0u16.to_be_bytes()); // ANCOUNT=0
    out.extend_from_slice(&0u16.to_be_bytes()); // NSCOUNT=0
    out.extend_from_slice(&0u16.to_be_bytes()); // ARCOUNT=0

    for label in trimmed.split('.') {
        let len = label.len();
        if len == 0 || len > 63 {
            return Err(format!("invalid DNS label in {host}"));
        }
        out.push(len as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0); // Root label
    out.extend_from_slice(&qtype.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes()); // IN class
    Ok(out)
}

fn skip_dns_name(pkt: &[u8], mut pos: usize) -> Option<usize> {
    let mut hops = 0usize;
    loop {
        if pos >= pkt.len() || hops > 64 {
            return None;
        }
        let len = pkt[pos];
        if (len & 0xc0) == 0xc0 {
            return (pos + 2 <= pkt.len()).then_some(pos + 2);
        }
        if (len & 0xc0) != 0 {
            return None;
        }
        pos += 1;
        if len == 0 {
            return Some(pos);
        }
        let label_len = len as usize;
        if pos + label_len > pkt.len() {
            return None;
        }
        pos += label_len;
        hops += 1;
    }
}

/// Extract A and AAAA answer IPs from a raw DNS response packet.
pub fn parse_dns_response(expected_txid: u16, pkt: &[u8]) -> Result<Vec<IpAddr>, String> {
    if pkt.len() < 12 {
        return Err("truncated DNS response".into());
    }
    let txid = u16::from_be_bytes([pkt[0], pkt[1]]);
    if txid != expected_txid {
        return Err("mismatched DNS transaction ID".into());
    }
    let rcode = pkt[3] & 0x0f;
    if rcode != 0 && rcode != 3 {
        return Err(format!("DNS server returned RCODE {rcode}"));
    }

    let qdcount = u16::from_be_bytes([pkt[4], pkt[5]]) as usize;
    let ancount = u16::from_be_bytes([pkt[6], pkt[7]]) as usize;

    let mut pos = 12usize;
    for _ in 0..qdcount {
        pos = skip_dns_name(pkt, pos).ok_or_else(|| "malformed DNS question name".to_string())?;
        if pos + 4 > pkt.len() {
            return Err("truncated DNS question".into());
        }
        pos += 4;
    }

    let mut ips = Vec::new();
    for _ in 0..ancount {
        pos = skip_dns_name(pkt, pos).ok_or_else(|| "malformed DNS answer name".to_string())?;
        if pos + 10 > pkt.len() {
            return Err("truncated DNS answer header".into());
        }
        let rtype = u16::from_be_bytes([pkt[pos], pkt[pos + 1]]);
        let rclass = u16::from_be_bytes([pkt[pos + 2], pkt[pos + 3]]);
        let rdlen = u16::from_be_bytes([pkt[pos + 8], pkt[pos + 9]]) as usize;
        pos += 10;
        if pos + rdlen > pkt.len() {
            return Err("truncated DNS rdata".into());
        }
        if rclass == 1 {
            if rtype == 1 && rdlen == 4 {
                let ip = Ipv4Addr::new(pkt[pos], pkt[pos + 1], pkt[pos + 2], pkt[pos + 3]);
                ips.push(IpAddr::V4(ip));
            } else if rtype == 28 && rdlen == 16 {
                let mut octs = [0u8; 16];
                octs.copy_from_slice(&pkt[pos..pos + 16]);
                ips.push(IpAddr::V6(Ipv6Addr::from(octs)));
            }
        }
        pos += rdlen;
    }

    Ok(ips)
}
