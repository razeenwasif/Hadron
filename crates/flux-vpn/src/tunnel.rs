use crate::config::{decode_key_32, VpnProfile};
use crate::dns::{build_dns_query, parse_dns_response};
use boringtun::noise::{Tunn, TunnResult};
use boringtun::x25519::{PublicKey, StaticSecret};
use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{Device, DeviceCapabilities, Medium, RxToken, TxToken};
use smoltcp::socket::{tcp, udp};
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr, Ipv4Address, Ipv6Address};
use std::collections::VecDeque;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);
const DNS_TIMEOUT: Duration = Duration::from_secs(2);
const TCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_WG_PKT: usize = 2048;

#[inline]
fn apply_reserved(pkt: &mut [u8], reserved: [u8; 3]) {
    if reserved != [0, 0, 0] && pkt.len() >= 4 {
        pkt[1] = reserved[0];
        pkt[2] = reserved[1];
        pkt[3] = reserved[2];
    }
}

#[inline]
fn strip_reserved(pkt: &mut [u8], reserved: [u8; 3]) {
    if reserved != [0, 0, 0] && pkt.len() >= 4 {
        pkt[1] = 0;
        pkt[2] = 0;
        pkt[3] = 0;
    }
}

struct VirtualIpDevice {
    mtu: usize,
    rx_queue: VecDeque<Vec<u8>>,
    tx_queue: VecDeque<Vec<u8>>,
}

impl VirtualIpDevice {
    fn new(mtu: usize) -> Self {
        Self {
            mtu,
            rx_queue: VecDeque::with_capacity(64),
            tx_queue: VecDeque::with_capacity(64),
        }
    }
}

struct VirtRxToken(Vec<u8>);

impl RxToken for VirtRxToken {
    fn consume<R, F>(self, f: F) -> R
    where
        F: FnOnce(&[u8]) -> R,
    {
        f(&self.0)
    }
}

struct VirtTxToken<'a>(&'a mut VecDeque<Vec<u8>>);

impl<'a> TxToken for VirtTxToken<'a> {
    fn consume<R, F>(self, len: usize, f: F) -> R
    where
        F: FnOnce(&mut [u8]) -> R,
    {
        let mut buf = vec![0u8; len];
        let res = f(&mut buf);
        self.0.push_back(buf);
        res
    }
}

impl Device for VirtualIpDevice {
    type RxToken<'a> = VirtRxToken where Self: 'a;
    type TxToken<'a> = VirtTxToken<'a> where Self: 'a;

    fn receive(&mut self, _timestamp: SmolInstant) -> Option<(Self::RxToken<'_>, Self::TxToken<'_>)> {
        self.rx_queue
            .pop_front()
            .map(|pkt| (VirtRxToken(pkt), VirtTxToken(&mut self.tx_queue)))
    }

    fn transmit(&mut self, _timestamp: SmolInstant) -> Option<Self::TxToken<'_>> {
        Some(VirtTxToken(&mut self.tx_queue))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut caps = DeviceCapabilities::default();
        caps.max_transmission_unit = self.mtu;
        caps.medium = Medium::Ip;
        caps
    }
}

enum DriverCmd {
    TcpConnect {
        id: u64,
        remote: SocketAddr,
        rx_tx: mpsc::UnboundedSender<Vec<u8>>,
        ready_tx: oneshot::Sender<Result<(), String>>,
    },
    TcpSend {
        id: u64,
        data: Vec<u8>,
    },
    TcpClose {
        id: u64,
    },
    DnsQuery {
        dns_server: IpAddr,
        host: String,
        reply: oneshot::Sender<Result<Vec<IpAddr>, String>>,
    },
    Shutdown,
}

struct ActiveTcp {
    id: u64,
    handle: SocketHandle,
    rx_tx: mpsc::UnboundedSender<Vec<u8>>,
    ready_tx: Option<oneshot::Sender<Result<(), String>>>,
    write_buf: VecDeque<u8>,
    closing: bool,
    eof_sent: bool,
    deadline: Instant,
}

struct ActiveDns {
    handle: SocketHandle,
    txid: u16,
    deadline: Instant,
    reply: Option<oneshot::Sender<Result<Vec<IpAddr>, String>>>,
}

/// Async TCP stream backed by a WireGuard-encapsulated `smoltcp` TCP socket.
pub struct VpnTcpStream {
    id: u64,
    cmd_tx: mpsc::UnboundedSender<DriverCmd>,
    rx: mpsc::UnboundedReceiver<Vec<u8>>,
    pending: Vec<u8>,
    pending_off: usize,
    eof: bool,
}

impl Drop for VpnTcpStream {
    fn drop(&mut self) {
        let _ = self.cmd_tx.send(DriverCmd::TcpClose { id: self.id });
    }
}

impl AsyncRead for VpnTcpStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.pending_off < self.pending.len() {
            let n = (self.pending.len() - self.pending_off).min(buf.remaining());
            buf.put_slice(&self.pending[self.pending_off..self.pending_off + n]);
            self.pending_off += n;
            if self.pending_off >= self.pending.len() {
                self.pending.clear();
                self.pending_off = 0;
            }
            return Poll::Ready(Ok(()));
        }
        if self.eof {
            return Poll::Ready(Ok(()));
        }

        match self.rx.poll_recv(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(None) => {
                self.eof = true;
                Poll::Ready(Ok(()))
            }
            Poll::Ready(Some(chunk)) => {
                if chunk.is_empty() {
                    self.eof = true;
                    return Poll::Ready(Ok(()));
                }
                let n = chunk.len().min(buf.remaining());
                buf.put_slice(&chunk[..n]);
                if n < chunk.len() {
                    self.pending = chunk;
                    self.pending_off = n;
                }
                Poll::Ready(Ok(()))
            }
        }
    }
}

impl AsyncWrite for VpnTcpStream {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        self.cmd_tx
            .send(DriverCmd::TcpSend {
                id: self.id,
                data: buf.to_vec(),
            })
            .map(|()| Poll::Ready(Ok(buf.len())))
            .unwrap_or_else(|_| Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "VPN closed"))))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let _ = self.cmd_tx.send(DriverCmd::TcpClose { id: self.id });
        Poll::Ready(Ok(()))
    }
}

/// Active userspace WireGuard tunnel driving `boringtun` + `smoltcp`.
pub struct WgTunnel {
    cmd_tx: mpsc::UnboundedSender<DriverCmd>,
    dns_servers: Vec<IpAddr>,
    has_v6: bool,
    healthy: Arc<AtomicBool>,
    rx_bytes: Arc<AtomicU64>,
    tx_bytes: Arc<AtomicU64>,
    next_id: AtomicU64,
}

impl Drop for WgTunnel {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl WgTunnel {
    /// Establish a userspace WireGuard tunnel and wait for the initial Noise handshake.
    pub async fn connect(profile: &VpnProfile) -> Result<Arc<Self>, String> {
        let priv_bytes = decode_key_32(&profile.private_key)?;
        let pub_bytes = decode_key_32(&profile.peer_public_key)?;
        let psk_bytes = match &profile.preshared_key {
            Some(psk) if !psk.trim().is_empty() => Some(decode_key_32(psk)?),
            _ => None,
        };

        let endpoint_str = profile.endpoint.clone();
        let peer_addrs: Vec<SocketAddr> = tokio::task::spawn_blocking(move || {
            endpoint_str
                .to_socket_addrs()
                .map(|it| it.collect::<Vec<_>>())
                .map_err(|e| format!("failed to resolve VPN endpoint {endpoint_str}: {e}"))
        })
        .await
        .map_err(|e| format!("endpoint lookup failed: {e}"))??;

        let peer_addr = peer_addrs
            .iter()
            .find(|a| a.is_ipv4())
            .or_else(|| peer_addrs.first())
            .copied()
            .ok_or_else(|| format!("no addresses resolved for endpoint {}", profile.endpoint))?;

        let bind_addr: SocketAddr = if peer_addr.is_ipv6() {
            "[::]:0".parse().unwrap()
        } else {
            "0.0.0.0:0".parse().unwrap()
        };
        let udp = UdpSocket::bind(bind_addr)
            .await
            .map_err(|e| format!("failed to bind WireGuard UDP socket: {e}"))?;
        udp.connect(peer_addr)
            .await
            .map_err(|e| format!("failed to connect WireGuard UDP socket: {e}"))?;

        let local_v4: Ipv4Addr = profile
            .address_v4
            .parse()
            .map_err(|_| format!("invalid WireGuard IPv4 address: {}", profile.address_v4))?;
        let local_v6: Option<Ipv6Addr> = profile
            .address_v6
            .as_deref()
            .and_then(|s| s.parse::<Ipv6Addr>().ok());

        let dns_servers: Vec<IpAddr> = profile
            .dns
            .iter()
            .filter_map(|s| s.trim().parse::<IpAddr>().ok())
            .collect();
        let dns_servers = if dns_servers.is_empty() {
            vec![IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))]
        } else {
            dns_servers
        };

        let secret = StaticSecret::from(priv_bytes);
        let peer_pub = PublicKey::from(pub_bytes);
        let index: u32 = rand::random();
        let tunn = Tunn::new(
            secret,
            peer_pub,
            psk_bytes,
            profile.persistent_keepalive,
            index,
            None,
        );

        let mtu = profile.mtu.clamp(576, 1500) as usize;
        let reserved = profile.reserved;

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (hs_tx, hs_rx) = oneshot::channel();
        let healthy = Arc::new(AtomicBool::new(false));
        let rx_bytes = Arc::new(AtomicU64::new(0));
        let tx_bytes = Arc::new(AtomicU64::new(0));

        tokio::spawn(run_driver(
            udp,
            tunn,
            mtu,
            reserved,
            local_v4,
            local_v6,
            cmd_rx,
            hs_tx,
            healthy.clone(),
            rx_bytes.clone(),
            tx_bytes.clone(),
        ));

        match tokio::time::timeout(HANDSHAKE_TIMEOUT, hs_rx).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(e))) => {
                let _ = cmd_tx.send(DriverCmd::Shutdown);
                return Err(e);
            }
            Ok(Err(_)) => {
                let _ = cmd_tx.send(DriverCmd::Shutdown);
                return Err("WireGuard driver exited during handshake".into());
            }
            Err(_) => {
                let _ = cmd_tx.send(DriverCmd::Shutdown);
                return Err("WireGuard handshake timed out (peer unreachable or blocked)".into());
            }
        }

        Ok(Arc::new(Self {
            cmd_tx,
            dns_servers,
            has_v6: local_v6.is_some(),
            healthy,
            rx_bytes,
            tx_bytes,
            next_id: AtomicU64::new(1),
        }))
    }

    pub fn is_healthy(&self) -> bool {
        self.healthy.load(Ordering::Relaxed)
    }

    pub fn rx_bytes(&self) -> u64 {
        self.rx_bytes.load(Ordering::Relaxed)
    }

    pub fn tx_bytes(&self) -> u64 {
        self.tx_bytes.load(Ordering::Relaxed)
    }

    pub fn shutdown(&self) {
        self.healthy.store(false, Ordering::Relaxed);
        let _ = self.cmd_tx.send(DriverCmd::Shutdown);
    }

    /// Resolve a hostname strictly over UDP DNS inside the encrypted tunnel.
    pub async fn resolve_host(&self, host: &str) -> Result<Vec<IpAddr>, String> {
        let mut servers: Vec<IpAddr> = self
            .dns_servers
            .iter()
            .copied()
            .filter(|ip| ip.is_ipv4() || self.has_v6)
            .collect();
        if servers.is_empty() {
            servers.push(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)));
        }

        let mut last_err = "DNS resolution failed inside tunnel".to_string();
        for server in servers.into_iter().take(2) {
            for _attempt in 0..2 {
                let (reply_tx, reply_rx) = oneshot::channel();
                self.cmd_tx
                    .send(DriverCmd::DnsQuery {
                        dns_server: server,
                        host: host.to_string(),
                        reply: reply_tx,
                    })
                    .map_err(|_| "VPN tunnel closed".to_string())?;
                match tokio::time::timeout(DNS_TIMEOUT + Duration::from_millis(250), reply_rx).await {
                    Ok(Ok(Ok(ips))) if !ips.is_empty() => return Ok(ips),
                    Ok(Ok(Ok(_))) => last_err = format!("no DNS records for {host}"),
                    Ok(Ok(Err(e))) => last_err = e,
                    Ok(Err(_)) => return Err("VPN tunnel closed".into()),
                    Err(_) => last_err = "in-tunnel DNS lookup timed out".into(),
                }
            }
        }
        Err(last_err)
    }

    pub async fn connect_tcp(&self, remote: SocketAddr) -> Result<VpnTcpStream, String> {
        if remote.is_ipv6() && !self.has_v6 {
            return Err("VPN profile has no IPv6 address".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (rx_tx, rx_rx) = mpsc::unbounded_channel();
        let (ready_tx, ready_rx) = oneshot::channel();
        self.cmd_tx
            .send(DriverCmd::TcpConnect {
                id,
                remote,
                rx_tx,
                ready_tx,
            })
            .map_err(|_| "VPN tunnel closed".to_string())?;

        match tokio::time::timeout(TCP_CONNECT_TIMEOUT, ready_rx).await {
            Ok(Ok(Ok(()))) => Ok(VpnTcpStream {
                id,
                cmd_tx: self.cmd_tx.clone(),
                rx: rx_rx,
                pending: Vec::new(),
                pending_off: 0,
                eof: false,
            }),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err("VPN socket closed before connect".into()),
            Err(_) => {
                let _ = self.cmd_tx.send(DriverCmd::TcpClose { id });
                Err(format!("VPN TCP connect to {remote} timed out"))
            }
        }
    }

    pub async fn connect_first(&self, ips: &[IpAddr], port: u16) -> Result<VpnTcpStream, String> {
        let mut ordered: Vec<IpAddr> = ips.iter().copied().filter(|ip| ip.is_ipv4()).collect();
        if self.has_v6 {
            ordered.extend(ips.iter().copied().filter(|ip| ip.is_ipv6()));
        }
        if ordered.is_empty() {
            return Err("no compatible IP addresses to connect via VPN".into());
        }
        let mut last_err = "no addresses succeeded".to_string();
        for ip in ordered {
            match self.connect_tcp(SocketAddr::new(ip, port)).await {
                Ok(s) => return Ok(s),
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }

    /// Query `1.1.1.1/cdn-cgi/trace` through the tunnel to confirm the live egress IP & country.
    pub async fn check_exit_ip(&self) -> Result<(String, Option<String>), String> {
        let mut stream = self.connect_tcp(SocketAddr::from(([1, 1, 1, 1], 80))).await?;
        let req = b"GET /cdn-cgi/trace HTTP/1.1\r\nHost: 1.1.1.1\r\nUser-Agent: Hadron/1.0\r\nConnection: close\r\n\r\n";
        stream.write_all(req).await.map_err(|e| e.to_string())?;

        let mut buf = Vec::with_capacity(1024);
        let mut tmp = [0u8; 512];
        let deadline = tokio::time::sleep(Duration::from_secs(5));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => break,
                r = stream.read(&mut tmp) => {
                    match r {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&tmp[..n]);
                            if buf.len() >= 4096 { break; }
                        }
                    }
                }
            }
        }
        let text = String::from_utf8_lossy(&buf);
        let mut ip = None;
        let mut loc = None;
        for line in text.lines() {
            if let Some(v) = line.strip_prefix("ip=") {
                ip = Some(v.trim().to_string());
            } else if let Some(v) = line.strip_prefix("loc=") {
                let code = v.trim();
                if !code.is_empty() {
                    loc = Some(code.to_string());
                }
            }
        }
        ip.map(|addr| (addr, loc))
            .ok_or_else(|| "trace endpoint did not report egress IP".to_string())
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_driver(
    udp: UdpSocket,
    mut tunn: Tunn,
    mtu: usize,
    reserved: [u8; 3],
    local_v4: Ipv4Addr,
    local_v6: Option<Ipv6Addr>,
    mut cmd_rx: mpsc::UnboundedReceiver<DriverCmd>,
    hs_tx: oneshot::Sender<Result<(), String>>,
    healthy: Arc<AtomicBool>,
    rx_bytes: Arc<AtomicU64>,
    tx_bytes: Arc<AtomicU64>,
) {
    let mut device = VirtualIpDevice::new(mtu);
    let mut cfg = Config::new(HardwareAddress::Ip);
    cfg.random_seed = rand::random();
    let start = Instant::now();
    let smol_now = || SmolInstant::from_millis(start.elapsed().as_millis() as i64);

    let mut iface = Interface::new(cfg, &mut device, smol_now());
    iface.update_ip_addrs(|addrs| {
        let _ = addrs.push(IpCidr::new(IpAddress::Ipv4(local_v4), 32));
        if let Some(v6) = local_v6 {
            let _ = addrs.push(IpCidr::new(IpAddress::Ipv6(v6), 128));
        }
    });
    let _ = iface.routes_mut().add_default_ipv4_route(Ipv4Address::new(0, 0, 0, 1));
    if local_v6.is_some() {
        let _ = iface.routes_mut().add_default_ipv6_route(Ipv6Address::new(0, 0, 0, 0, 0, 0, 0, 1));
    }

    let mut sockets = SocketSet::new(vec![]);
    let mut active_tcp: Vec<ActiveTcp> = Vec::new();
    let mut active_dns: Vec<ActiveDns> = Vec::new();
    let mut ephemeral_port: u16 = 49152 + (rand::random::<u16>() % 12000);
    let mut hs_sender = Some(hs_tx);

    let mut wg_dst = vec![0u8; MAX_WG_PKT];
    let mut udp_buf = vec![0u8; MAX_WG_PKT];

    // Send initial WireGuard handshake initiation packet.
    if let TunnResult::WriteToNetwork(pkt) = tunn.format_handshake_initiation(&mut wg_dst, false) {
        apply_reserved(pkt, reserved);
        let _ = udp.send(pkt).await;
    }

    let mut wg_tick = tokio::time::interval(Duration::from_millis(250));
    wg_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        // 1. Poll smoltcp sockets & transmit pending outbound IP packets into WireGuard.
        let now = smol_now();
        iface.poll(now, &mut device, &mut sockets);

        let now_inst = Instant::now();
        drive_tcp_sockets(iface.context(), &mut sockets, &mut active_tcp, now_inst);
        drive_dns_sockets(&mut sockets, &mut active_dns, now_inst);

        // Re-poll once if TCP/UDP handlers pushed outgoing segments.
        iface.poll(smol_now(), &mut device, &mut sockets);

        while let Some(ip_pkt) = device.tx_queue.pop_front() {
            match tunn.encapsulate(&ip_pkt, &mut wg_dst) {
                TunnResult::WriteToNetwork(pkt) => {
                    tx_bytes.fetch_add(ip_pkt.len() as u64, Ordering::Relaxed);
                    apply_reserved(pkt, reserved);
                    let _ = udp.send(pkt).await;
                }
                TunnResult::Err(e) => {
                    tracing::debug!(target: "flux::vpn", ?e, "WireGuard encapsulate error");
                }
                TunnResult::Done => {}
                _ => {}
            }
        }

        // Notify initial handshake completion once established.
        let is_est = tunn.time_since_last_handshake().is_some();
        healthy.store(is_est, Ordering::Relaxed);
        if is_est {
            if let Some(tx) = hs_sender.take() {
                let _ = tx.send(Ok(()));
            }
        }

        // Determine wake delay from smoltcp.
        let poll_sleep = match iface.poll_delay(smol_now(), &sockets) {
            Some(d) => {
                let std_d = Duration::from_millis(d.total_millis().max(1));
                std_d.min(Duration::from_millis(250))
            }
            None => Duration::from_millis(250),
        };
        let sleeper = tokio::time::sleep(poll_sleep);
        tokio::pin!(sleeper);

        tokio::select! {
            _ = &mut sleeper => {}
            _ = wg_tick.tick() => {
                let mut cur = tunn.update_timers(&mut wg_dst);
                while let TunnResult::WriteToNetwork(pkt) = cur {
                    apply_reserved(pkt, reserved);
                    let _ = udp.send(pkt).await;
                    cur = tunn.decapsulate(None, &[], &mut wg_dst);
                }
            }
            res = udp.recv(&mut udp_buf) => {
                match res {
                    Ok(n) if n > 0 => {
                        strip_reserved(&mut udp_buf[..n], reserved);
                        let mut result = tunn.decapsulate(None, &udp_buf[..n], &mut wg_dst);
                        loop {
                            match result {
                                TunnResult::WriteToNetwork(pkt) => {
                                    apply_reserved(pkt, reserved);
                                    let _ = udp.send(pkt).await;
                                    result = tunn.decapsulate(None, &[], &mut wg_dst);
                                }
                                TunnResult::WriteToTunnelV4(pkt, _)
                                | TunnResult::WriteToTunnelV6(pkt, _) => {
                                    rx_bytes.fetch_add(pkt.len() as u64, Ordering::Relaxed);
                                    device.rx_queue.push_back(pkt.to_vec());
                                    result = tunn.decapsulate(None, &[], &mut wg_dst);
                                }
                                TunnResult::Done => break,
                                TunnResult::Err(e) => {
                                    tracing::debug!(target: "flux::vpn", ?e, "WireGuard decapsulate error");
                                    break;
                                }
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(e) => {
                        tracing::debug!(target: "flux::vpn", %e, "WireGuard UDP recv error");
                    }
                }
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(DriverCmd::TcpConnect { id, remote, rx_tx, ready_tx }) => {
                        ephemeral_port = next_ephemeral(ephemeral_port);
                        let rx_buf = tcp::SocketBuffer::new(vec![0u8; 65_535]);
                        let tx_buf = tcp::SocketBuffer::new(vec![0u8; 65_535]);
                        let mut sock = tcp::Socket::new(rx_buf, tx_buf);
                        let remote_ep = to_smol_ip_port(remote);
                        let res = sock.connect(iface.context(), remote_ep, ephemeral_port);
                        match res {
                            Ok(()) => {
                                let handle = sockets.add(sock);
                                active_tcp.push(ActiveTcp {
                                    id,
                                    handle,
                                    rx_tx,
                                    ready_tx: Some(ready_tx),
                                    write_buf: VecDeque::new(),
                                    closing: false,
                                    eof_sent: false,
                                    deadline: Instant::now() + TCP_CONNECT_TIMEOUT,
                                });
                            }
                            Err(e) => {
                                let _ = ready_tx.send(Err(format!("smoltcp connect failed: {e:?}")));
                            }
                        }
                    }
                    Some(DriverCmd::TcpSend { id, data }) => {
                        if let Some(st) = active_tcp.iter_mut().find(|s| s.id == id) {
                            st.write_buf.extend(data);
                        }
                    }
                    Some(DriverCmd::TcpClose { id }) => {
                        if let Some(st) = active_tcp.iter_mut().find(|s| s.id == id) {
                            st.closing = true;
                        }
                    }
                    Some(DriverCmd::DnsQuery { dns_server, host, reply }) => {
                        let txid: u16 = rand::random();
                        match build_dns_query(txid, &host, 1) {
                            Ok(query) => {
                                ephemeral_port = next_ephemeral(ephemeral_port);
                                let rx_buf = udp::PacketBuffer::new(
                                    vec![udp::PacketMetadata::EMPTY; 4],
                                    vec![0u8; 2048],
                                );
                                let tx_buf = udp::PacketBuffer::new(
                                    vec![udp::PacketMetadata::EMPTY; 4],
                                    vec![0u8; 2048],
                                );
                                let mut usock = udp::Socket::new(rx_buf, tx_buf);
                                if usock.bind(ephemeral_port).is_ok() {
                                    let dst = (to_smol_addr(dns_server), 53);
                                    if usock.send_slice(&query, dst).is_ok() {
                                        let handle = sockets.add(usock);
                                        active_dns.push(ActiveDns {
                                            handle,
                                            txid,
                                            deadline: Instant::now() + DNS_TIMEOUT,
                                            reply: Some(reply),
                                        });
                                    } else {
                                        let _ = reply.send(Err("failed to enqueue in-tunnel DNS query".into()));
                                    }
                                } else {
                                    let _ = reply.send(Err("failed to bind in-tunnel DNS socket".into()));
                                }
                            }
                            Err(e) => {
                                let _ = reply.send(Err(e));
                            }
                        }
                    }
                    Some(DriverCmd::Shutdown) | None => {
                        break;
                    }
                }
            }
        }
    }

    healthy.store(false, Ordering::Relaxed);
    if let Some(tx) = hs_sender.take() {
        let _ = tx.send(Err("WireGuard tunnel shut down".into()));
    }
    for mut st in active_tcp {
        if let Some(tx) = st.ready_tx.take() {
            let _ = tx.send(Err("VPN disconnected".into()));
        }
        let _ = st.rx_tx.send(Vec::new());
    }
    for mut q in active_dns {
        if let Some(tx) = q.reply.take() {
            let _ = tx.send(Err("VPN disconnected".into()));
        }
    }
}

fn drive_tcp_sockets(
    _cx: &mut smoltcp::iface::Context,
    sockets: &mut SocketSet<'static>,
    active: &mut Vec<ActiveTcp>,
    now: Instant,
) {
    let mut tmp = [0u8; 8192];
    let mut i = 0;
    while i < active.len() {
        let st = &mut active[i];
        let sock = sockets.get_mut::<tcp::Socket>(st.handle);

        if let Some(ready_tx) = st.ready_tx.take() {
            if sock.may_send() {
                let _ = ready_tx.send(Ok(()));
            } else if sock.state() == tcp::State::Closed || now >= st.deadline {
                let _ = ready_tx.send(Err("VPN TCP connection failed or timed out".into()));
                sockets.remove(st.handle);
                active.remove(i);
                continue;
            } else {
                st.ready_tx = Some(ready_tx);
            }
        }

        // Write queued bytes into smoltcp TX buffer
        while !st.write_buf.is_empty() && sock.can_send() {
            let (front, _) = st.write_buf.as_slices();
            let take = front.len().min(sock.send_capacity() - sock.send_queue());
            if take == 0 {
                break;
            }
            if let Ok(sent) = sock.send_slice(&front[..take]) {
                st.write_buf.drain(..sent);
                if sent == 0 {
                    break;
                }
            } else {
                break;
            }
        }

        // Read available bytes from smoltcp RX buffer
        while sock.can_recv() {
            match sock.recv_slice(&mut tmp) {
                Ok(n) if n > 0 => {
                    if st.rx_tx.send(tmp[..n].to_vec()).is_err() {
                        st.closing = true;
                        break;
                    }
                }
                _ => break,
            }
        }

        if st.closing && st.write_buf.is_empty() && sock.state() != tcp::State::Closed {
            sock.close();
        }

        let peer_closed = matches!(
            sock.state(),
            tcp::State::CloseWait | tcp::State::Closed | tcp::State::Closing | tcp::State::LastAck | tcp::State::TimeWait
        ) && !sock.can_recv();
        if peer_closed && !st.eof_sent {
            let _ = st.rx_tx.send(Vec::new());
            st.eof_sent = true;
        }

        if sock.state() == tcp::State::Closed || (st.closing && st.eof_sent && !sock.is_active()) {
            let handle = st.handle;
            active.remove(i);
            sockets.remove(handle);
            continue;
        }

        i += 1;
    }
}

fn drive_dns_sockets(
    sockets: &mut SocketSet<'static>,
    active: &mut Vec<ActiveDns>,
    now: Instant,
) {
    let mut buf = [0u8; 2048];
    let mut i = 0;
    while i < active.len() {
        let q = &mut active[i];
        let sock = sockets.get_mut::<udp::Socket>(q.handle);
        let mut resolved: Option<Result<Vec<IpAddr>, String>> = None;

        if sock.can_recv() {
            if let Ok((n, _meta)) = sock.recv_slice(&mut buf) {
                resolved = Some(parse_dns_response(q.txid, &buf[..n]));
            }
        } else if now >= q.deadline {
            resolved = Some(Err("in-tunnel DNS timeout".into()));
        }

        if let Some(res) = resolved {
            if let Some(tx) = q.reply.take() {
                let _ = tx.send(res);
            }
            let handle = q.handle;
            active.remove(i);
            sockets.remove(handle);
            continue;
        }
        i += 1;
    }
}

#[inline]
fn next_ephemeral(cur: u16) -> u16 {
    if cur >= 64000 { 49152 } else { cur + 1 }
}

fn to_smol_addr(ip: IpAddr) -> IpAddress {
    match ip {
        IpAddr::V4(v4) => IpAddress::Ipv4(v4),
        IpAddr::V6(v6) => IpAddress::Ipv6(v6),
    }
}

fn to_smol_ip_port(addr: SocketAddr) -> (IpAddress, u16) {
    (to_smol_addr(addr.ip()), addr.port())
}
