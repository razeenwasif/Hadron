/**
 * Metadata and chunked base64 encoder for password manager exports imported into
 * Hadron's Vault & Axion companion. Imported only from lazy-loaded screens
 * (Welcome.tsx, VaultPage.tsx) so it adds zero bytes to startup preloads.
 */

export interface PasswordManagerOption {
  id: string;
  name: string;
  tip: string;
}

export const PASSWORD_MANAGERS: PasswordManagerOption[] = [
  { id: "bitwarden", name: "Bitwarden", tip: "Bitwarden → Settings → Export Vault (unencrypted .json or .csv)." },
  { id: "proton", name: "Proton Pass", tip: "Proton Pass → Settings → Export (.zip, .pgp, .json, or .csv)." },
  { id: "1password", name: "1Password", tip: "1Password → File → Export → All Items (.csv)." },
  { id: "apple", name: "Apple Passwords", tip: "macOS Passwords / Safari → File → Export All Passwords (.csv)." },
  { id: "lastpass", name: "LastPass", tip: "LastPass → Advanced Options → Export (.csv)." },
  { id: "dashlane", name: "Dashlane", tip: "Dashlane → My Account → Export Data (.csv)." },
  { id: "keepassxc", name: "KeePassXC", tip: "KeePassXC → Database → Export → CSV File (.csv)." },
  { id: "browser", name: "Browser CSV", tip: "Chrome / Edge / Brave / Firefox Password Manager → Export (.csv)." },
];

export function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}
