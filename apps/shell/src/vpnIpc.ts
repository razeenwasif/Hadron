import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { VpnStatus } from "./bindings.gen";

export type { VpnProfileSummary, VpnStatus } from "./bindings.gen";

export function vpnStatus(): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_status");
}

export function vpnConnect(profileId?: string): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_connect", { profileId: profileId ?? null });
}

export function vpnDisconnect(): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_disconnect");
}

export function vpnImportConf(name: string, confText: string): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_import_conf", { name, confText });
}

export function vpnDeleteProfile(profileId: string): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_delete_profile", { profileId });
}

export function vpnRotateWarp(): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_rotate_warp");
}

export function vpnSetOptions(patch: {
  killSwitch?: boolean;
  blockWebrtc?: boolean;
  routingMode?: "all" | "containers";
  routedContainers?: number[];
  routeEphemeral?: boolean;
}): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_set_options", patch);
}

export function vpnCheckIp(): Promise<VpnStatus> {
  return invoke<VpnStatus>("vpn_check_ip");
}

export function onVpnStatus(cb: (s: VpnStatus) => void): Promise<UnlistenFn> {
  return listen<VpnStatus>("flux://vpn-status", (e) => cb(e.payload));
}
