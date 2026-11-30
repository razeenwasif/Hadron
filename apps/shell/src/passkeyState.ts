import { createSignal } from "solid-js";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface PasskeyMeta {
  id: string;
  credential_id: string;
  rp_id: string;
  rp_name: string;
  user_name: string;
  user_display_name: string;
  alg: number;
  sign_count: number;
  created_ms: number;
  source: string;
}

export interface PasskeyRequestEvent {
  request_id: string;
  tab: number;
  kind: "get" | "create";
  origin: string;
  rp_id: string;
  rp_name: string;
  user_name: string;
  user_display_name: string;
  locked: boolean;
  requires_master_password: boolean;
  choices: PasskeyMeta[];
}

export const [passkeyRequest, setPasskeyRequest] =
  createSignal<PasskeyRequestEvent | null>(null);

export const initPasskeyListeners = (): Promise<UnlistenFn>[] => [
  listen<PasskeyRequestEvent>("flux://passkey-request", (e) =>
    setPasskeyRequest(e.payload),
  ),
  listen<{ request_id?: string }>("flux://passkey-resolved", (e) => {
    const cur = passkeyRequest();
    if (cur && (!e.payload?.request_id || cur.request_id === e.payload.request_id)) {
      setPasskeyRequest(null);
    }
  }),
];
