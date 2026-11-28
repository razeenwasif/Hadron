import { generateEd25519KeypairHex } from "./entitlement";

const kp = generateEd25519KeypairHex();
console.log("Generated Hadron+ Ed25519 Signing Keypair:");
console.log("");
console.log("  HADRON_ED25519_PRIVATE_KEY (keep secret — store in Firebase Secret Manager):");
console.log(`  ${kp.privateSeedHex}`);
console.log("");
console.log("  HADRON_PLUS_PUBKEY_HEX (safe to embed in Hadron Rust releases / CI):");
console.log(`  ${kp.publicKeyHex}`);
console.log("");
console.log("Set the secret with:");
console.log("  firebase functions:secrets:set HADRON_ED25519_PRIVATE_KEY --project hadron-browser");
