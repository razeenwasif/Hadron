//! Userspace WireGuard and free Cloudflare WARP engine for Hadron.
//!
//! Runs 100% in userspace (`boringtun` + `smoltcp`) inside `flux-core::netproxy`,
//! requiring zero root privileges or macOS NetworkExtension entitlements.

pub mod config;
pub mod dns;
pub mod tunnel;
pub mod warp;

pub use config::{now_ms, parse_wg_conf, VpnProfile, VpnProfileKind, VpnProfileSummary, WARP_FREE_ID};
pub use tunnel::{VpnTcpStream, WgTunnel};
pub use warp::{parse_warp_response, register_warp};

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use boringtun::noise::{Tunn, TunnResult};
    use boringtun::x25519::{PublicKey, StaticSecret};
    use smoltcp::iface::{Config, Interface, SocketSet};
    use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
    use smoltcp::socket::tcp;
    use smoltcp::time::Instant as SmolInstant;
    use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr, Ipv4Address};
    use std::collections::VecDeque;
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UdpSocket;

    fn sample_key_b64(seed: u8) -> String {
        base64::engine::general_purpose::STANDARD.encode([seed; 32])
    }

    #[test]
    fn parse_standard_proton_and_mullvad_wg_conf() {
        let priv_k = sample_key_b64(7);
        let pub_k = sample_key_b64(19);
        let psk_k = sample_key_b64(33);
        let conf = format!(
            "# Proton VPN Free US\n\
             [Interface]\n\
             PrivateKey = {priv_k}\n\
             Address = 10.2.0.2/32, fc00:bbbb:bbbb:bb01::2/128\n\
             DNS = 10.2.0.1, 1.1.1.1\n\
             MTU = 1380\n\n\
             [Peer]\n\
             PublicKey = {pub_k}\n\
             PresharedKey = {psk_k}\n\
             AllowedIPs = 0.0.0.0/0, ::/0\n\
             Endpoint = 185.159.157.2:51820\n\
             PersistentKeepalive = 25\n\
             Reserved = 12, 34, 56\n"
        );
        let prof = parse_wg_conf("NL-FREE-1.conf", &conf).expect("valid wg conf");
        assert_eq!(prof.name, "NL-FREE-1");
        assert_eq!(prof.kind, VpnProfileKind::WireGuard);
        assert_eq!(prof.address_v4, "10.2.0.2");
        assert_eq!(prof.address_v6.as_deref(), Some("fc00:bbbb:bbbb:bb01::2"));
        assert_eq!(prof.dns, vec!["10.2.0.1", "1.1.1.1"]);
        assert_eq!(prof.mtu, 1380);
        assert_eq!(prof.endpoint, "185.159.157.2:51820");
        assert_eq!(prof.preshared_key.as_deref(), Some(psk_k.as_str()));
        assert_eq!(prof.reserved, [12, 34, 56]);
    }

    #[test]
    fn parse_ipv6_endpoint_conf_and_reject_invalid() {
        let priv_k = sample_key_b64(1);
        let pub_k = sample_key_b64(2);
        let conf = format!(
            "[Interface]\nPrivateKey = {priv_k}\nAddress = 10.66.66.2/32\n\
             [Peer]\nPublicKey = {pub_k}\nEndpoint = [2001:db8::1]:51820\n"
        );
        let prof = parse_wg_conf("v6", &conf).expect("v6 conf");
        assert_eq!(prof.endpoint, "[2001:db8::1]:51820");

        let bad_key = "[Interface]\nPrivateKey = not-a-key\nAddress = 10.0.0.2/32\n";
        assert!(parse_wg_conf("bad", bad_key).is_err());

        let missing_ep = format!("[Interface]\nPrivateKey = {priv_k}\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = {pub_k}\n");
        assert!(parse_wg_conf("bad", &missing_ep).is_err());
    }

    #[test]
    fn parse_warp_api_json_extracts_reserved_and_normalizes_zero_port() {
        let priv_k = sample_key_b64(5);
        let client_id = base64::engine::general_purpose::STANDARD.encode([0x55, 0x38, 0xb7]);
        let body = serde_json::json!({
            "config": {
                "client_id": client_id,
                "peers": [{
                    "public_key": "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
                    "endpoint": { "host": "engage.cloudflareclient.com:0", "v4": "162.159.192.1:0" }
                }],
                "interface": {
                    "addresses": { "v4": "172.16.0.2/32", "v6": "2606:4700:110:80::2/128" }
                }
            }
        });
        let p = parse_warp_response(&priv_k, &body).expect("warp json");
        assert_eq!(p.id, WARP_FREE_ID);
        assert_eq!(p.kind, VpnProfileKind::Warp);
        assert_eq!(p.reserved, [0x55, 0x38, 0xb7]);
        assert_eq!(p.endpoint, "engage.cloudflareclient.com:2408");
        assert_eq!(p.address_v4, "172.16.0.2");
        assert_eq!(p.address_v6.as_deref(), Some("2606:4700:110:80::2"));
    }

    #[test]
    fn dns_query_and_compression_pointer_response() {
        let q = dns::build_dns_query(0x4219, "example.com", 1).expect("dns query");
        assert_eq!(&q[0..2], &[0x42, 0x19]);
        // Synthetic DNS response with A record 93.184.216.34 + AAAA record ::1
        let mut resp = Vec::new();
        resp.extend_from_slice(&0x4219u16.to_be_bytes());
        resp.extend_from_slice(&0x8180u16.to_be_bytes()); // standard response
        resp.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT=1
        resp.extend_from_slice(&2u16.to_be_bytes()); // ANCOUNT=2
        resp.extend_from_slice(&0u32.to_be_bytes()); // NSCOUNT + ARCOUNT
        // Question: example.com A IN
        resp.extend_from_slice(b"\x07example\x03com\x00");
        resp.extend_from_slice(&1u16.to_be_bytes());
        resp.extend_from_slice(&1u16.to_be_bytes());
        // Answer 1: compressed ptr 0xC00C, A, IN, ttl 60, len 4, 93.184.216.34
        resp.extend_from_slice(&0xc00cu16.to_be_bytes());
        resp.extend_from_slice(&1u16.to_be_bytes());
        resp.extend_from_slice(&1u16.to_be_bytes());
        resp.extend_from_slice(&60u32.to_be_bytes());
        resp.extend_from_slice(&4u16.to_be_bytes());
        resp.extend_from_slice(&[93, 184, 216, 34]);
        // Answer 2: compressed ptr 0xC00C, AAAA, IN, ttl 60, len 16, ::1
        resp.extend_from_slice(&0xc00cu16.to_be_bytes());
        resp.extend_from_slice(&28u16.to_be_bytes());
        resp.extend_from_slice(&1u16.to_be_bytes());
        resp.extend_from_slice(&60u32.to_be_bytes());
        resp.extend_from_slice(&16u16.to_be_bytes());
        resp.extend_from_slice(&std::net::Ipv6Addr::LOCALHOST.octets());

        let ips = dns::parse_dns_response(0x4219, &resp).expect("parsed");
        assert_eq!(
            ips,
            vec![
                std::net::IpAddr::V4(std::net::Ipv4Addr::new(93, 184, 216, 34)),
                std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
            ]
        );
    }

    struct LoopDev {
        rx: VecDeque<Vec<u8>>,
        tx: VecDeque<Vec<u8>>,
    }
    struct LRx(Vec<u8>);
    impl RxToken for LRx {
        fn consume<R, F>(self, f: F) -> R
        where
            F: FnOnce(&[u8]) -> R,
        {
            f(&self.0)
        }
    }
    struct LTx<'a>(&'a mut VecDeque<Vec<u8>>);
    impl<'a> TxToken for LTx<'a> {
        fn consume<R, F>(self, len: usize, f: F) -> R
        where
            F: FnOnce(&mut [u8]) -> R,
        {
            let mut b = vec![0u8; len];
            let r = f(&mut b);
            self.0.push_back(b);
            r
        }
    }
    impl Device for LoopDev {
        type RxToken<'a> = LRx where Self: 'a;
        type TxToken<'a> = LTx<'a> where Self: 'a;
        fn receive(&mut self, _: SmolInstant) -> Option<(Self::RxToken<'_>, Self::TxToken<'_>)> {
            self.rx.pop_front().map(|p| (LRx(p), LTx(&mut self.tx)))
        }
        fn transmit(&mut self, _: SmolInstant) -> Option<Self::TxToken<'_>> {
            Some(LTx(&mut self.tx))
        }
        fn capabilities(&self) -> DeviceCapabilities {
            let mut c = DeviceCapabilities::default();
            c.max_transmission_unit = 1280;
            c.medium = Medium::Ip;
            c
        }
    }

    #[tokio::test]
    async fn loopback_wireguard_tunnel_handshake_with_reserved_and_http_roundtrip() {
        let client_sec = StaticSecret::from([11u8; 32]);
        let client_pub = PublicKey::from(&client_sec);
        let server_sec = StaticSecret::from([22u8; 32]);
        let server_pub = PublicKey::from(&server_sec);
        let reserved = [0x12u8, 0x34, 0x56];

        let server_udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let server_addr = server_udp.local_addr().unwrap();

        let (done_tx, mut done_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut server_tun = Tunn::new(server_sec, client_pub, None, None, 100, None);
            let mut dev = LoopDev { rx: VecDeque::new(), tx: VecDeque::new() };
            let mut cfg = Config::new(HardwareAddress::Ip);
            cfg.random_seed = 77;
            let start = Instant::now();
            let smol_now = || SmolInstant::from_millis(start.elapsed().as_millis() as i64);
            let mut iface = Interface::new(cfg, &mut dev, smol_now());
            iface.update_ip_addrs(|a| {
                let _ = a.push(IpCidr::new(IpAddress::Ipv4(Ipv4Address::new(172, 16, 0, 1)), 24));
            });
            let _ = iface.routes_mut().add_default_ipv4_route(Ipv4Address::new(172, 16, 0, 2));

            let mut sockets = SocketSet::new(vec![]);
            let tcp_rx = tcp::SocketBuffer::new(vec![0u8; 8192]);
            let tcp_tx = tcp::SocketBuffer::new(vec![0u8; 8192]);
            let mut sock = tcp::Socket::new(tcp_rx, tcp_tx);
            sock.listen(80).unwrap();
            let h = sockets.add(sock);

            let mut peer = None;
            let mut buf = [0u8; 2048];
            let mut dst = [0u8; 2048];
            let mut replied = false;
            loop {
                iface.poll(smol_now(), &mut dev, &mut sockets);
                let s = sockets.get_mut::<tcp::Socket>(h);
                if s.can_recv() && !replied {
                    let mut req = [0u8; 256];
                    let _ = s.recv_slice(&mut req);
                    let _ = s.send_slice(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
                    replied = true;
                    s.close();
                }
                iface.poll(smol_now(), &mut dev, &mut sockets);
                while let Some(pkt) = dev.tx.pop_front() {
                    if let TunnResult::WriteToNetwork(wg) = server_tun.encapsulate(&pkt, &mut dst) {
                        if let Some(p) = peer {
                            let _ = server_udp.send_to(wg, p).await;
                        }
                    }
                }
                tokio::select! {
                    _ = &mut done_rx => break,
                    _ = tokio::time::sleep(Duration::from_millis(5)) => {}
                    r = server_udp.recv_from(&mut buf) => {
                        if let Ok((n, from)) = r {
                            peer = Some(from);
                            if n >= 4 {
                                assert_eq!(&buf[1..4], &reserved);
                                buf[1] = 0; buf[2] = 0; buf[3] = 0;
                            }
                            let mut r2 = server_tun.decapsulate(None, &buf[..n], &mut dst);
                            loop {
                                match r2 {
                                    TunnResult::WriteToNetwork(wg) => {
                                        let _ = server_udp.send_to(wg, from).await;
                                        r2 = server_tun.decapsulate(None, &[], &mut dst);
                                    }
                                    TunnResult::WriteToTunnelV4(ip, _) => {
                                        dev.rx.push_back(ip.to_vec());
                                        r2 = server_tun.decapsulate(None, &[], &mut dst);
                                    }
                                    _ => break,
                                }
                            }
                        }
                    }
                }
            }
        });

        let profile = VpnProfile {
            id: "test".into(),
            name: "Loopback WG".into(),
            kind: VpnProfileKind::WireGuard,
            private_key: base64::engine::general_purpose::STANDARD.encode([11u8; 32]),
            peer_public_key: base64::engine::general_purpose::STANDARD.encode(server_pub.as_bytes()),
            preshared_key: None,
            endpoint: server_addr.to_string(),
            address_v4: "172.16.0.2".into(),
            address_v6: None,
            dns: vec!["172.16.0.1".into()],
            mtu: 1280,
            reserved,
            persistent_keepalive: None,
            created_ms: 0,
        };

        let tun = WgTunnel::connect(&profile).await.expect("connect");
        assert!(tun.is_healthy());
        let mut s = tun.connect_tcp("172.16.0.1:80".parse().unwrap()).await.expect("tcp connect");
        s.write_all(b"GET / HTTP/1.1\r\nHost: test\r\n\r\n").await.unwrap();
        let mut resp = [0u8; 128];
        let mut total = 0;
        while total < 40 {
            let n = s.read(&mut resp[total..]).await.unwrap();
            if n == 0 { break; }
            total += n;
        }
        let text = String::from_utf8_lossy(&resp[..total]);
        assert!(text.contains("HTTP/1.1 200 OK") && text.ends_with("ok"), "got: {text}");
        assert!(tun.tx_bytes() > 0 && tun.rx_bytes() > 0);
        tun.shutdown();
        let _ = done_tx.send(());
    }
}
