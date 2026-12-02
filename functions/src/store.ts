import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage, type Storage } from "firebase-admin/storage";
import { subHash } from "./entitlement";

export type BillingProvider = "stripe" | "paypal" | "launch_promo";
export type BillingInterval = "monthly" | "annual" | "launch_year";
export type SubscriptionState = "active" | "past_due" | "canceled";

export interface SubscriptionRecord {
  sub: string;
  email: string;
  provider: BillingProvider;
  interval: BillingInterval;
  status: SubscriptionState;
  providerCustomerId?: string;
  providerSubscriptionId?: string;
  currentPeriodEnd: number;
  updatedAt: number;
}

export interface CheckoutSessionRecord {
  sessionId: string;
  provider: BillingProvider;
  interval: BillingInterval;
  email: string;
  status: "pending" | "completed" | "expired" | "unconfigured";
  checkoutUrl: string;
  providerSessionId?: string;
  token?: string;
  sub?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CloudWatchDefinition {
  id: number;
  url: string;
  title: string;
  selector: string | null;
  interval_secs: number;
  notify_mode: string;
}

export interface AuditEventRecord {
  id: string;
  kind: string;
  sub?: string;
  provider: BillingProvider;
  eventType: string;
  detail: string;
  createdAt: number;
}

export interface CloudStore {
  getCheckoutSession(sessionId: string): Promise<CheckoutSessionRecord | null>;
  saveCheckoutSession(rec: CheckoutSessionRecord): Promise<void>;
  getSubscription(sub: string): Promise<SubscriptionRecord | null>;
  saveSubscription(rec: SubscriptionRecord): Promise<void>;
  readSyncBlob(sub: string): Promise<Buffer | null>;
  writeSyncBlob(sub: string, bytes: Buffer): Promise<void>;
  getWatchers(sub: string): Promise<CloudWatchDefinition[]>;
  saveWatchers(sub: string, items: CloudWatchDefinition[]): Promise<void>;
  recordAuditEvent(rec: AuditEventRecord): Promise<void>;
}

const INLINE_BLOB_LIMIT = 700 * 1024; // stay safely under Firestore's 1 MiB document cap

function ensureAdmin(): { db: Firestore; storage: Storage } {
  if (getApps().length === 0) {
    initializeApp();
  }
  return { db: getFirestore(), storage: getStorage() };
}

/** Production Firestore + Firebase Storage store backed by Firebase Admin SDK. */
export class FirestoreStore implements CloudStore {
  private readonly db: Firestore;
  private readonly storage: Storage;

  constructor() {
    const { db, storage } = ensureAdmin();
    this.db = db;
    this.storage = storage;
  }

  async getCheckoutSession(sessionId: string): Promise<CheckoutSessionRecord | null> {
    const snap = await this.db.collection("checkout_sessions").doc(sessionId).get();
    return snap.exists ? (snap.data() as CheckoutSessionRecord) : null;
  }

  async saveCheckoutSession(rec: CheckoutSessionRecord): Promise<void> {
    await this.db.collection("checkout_sessions").doc(rec.sessionId).set(rec, { merge: true });
  }

  async getSubscription(sub: string): Promise<SubscriptionRecord | null> {
    const snap = await this.db.collection("subscriptions").doc(subHash(sub)).get();
    return snap.exists ? (snap.data() as SubscriptionRecord) : null;
  }

  async saveSubscription(rec: SubscriptionRecord): Promise<void> {
    await this.db.collection("subscriptions").doc(subHash(rec.sub)).set(rec, { merge: true });
  }

  async readSyncBlob(sub: string): Promise<Buffer | null> {
    const key = subHash(sub);
    const snap = await this.db.collection("sync_blobs").doc(key).get();
    if (!snap.exists) return null;
    const data = snap.data() as {
      storageKind?: "inline" | "gcs";
      blobBase64?: string;
      gcsObject?: string;
    };
    if (data.storageKind === "gcs" && data.gcsObject) {
      const [buf] = await this.storage.bucket().file(data.gcsObject).download();
      return buf;
    }
    if (typeof data.blobBase64 === "string" && data.blobBase64.length > 0) {
      return Buffer.from(data.blobBase64, "base64");
    }
    return null;
  }

  async writeSyncBlob(sub: string, bytes: Buffer): Promise<void> {
    const key = subHash(sub);
    const now = Date.now();
    if (bytes.length <= INLINE_BLOB_LIMIT) {
      await this.db.collection("sync_blobs").doc(key).set({
        storageKind: "inline",
        blobBase64: bytes.toString("base64"),
        byteLength: bytes.length,
        updatedAt: now,
      });
      return;
    }
    const gcsObject = `sync_blobs/${key}/flux-sync.enc`;
    await this.storage.bucket().file(gcsObject).save(bytes, {
      contentType: "application/octet-stream",
      resumable: false,
    });
    await this.db.collection("sync_blobs").doc(key).set({
      storageKind: "gcs",
      gcsObject,
      blobBase64: "",
      byteLength: bytes.length,
      updatedAt: now,
    });
  }

  async getWatchers(sub: string): Promise<CloudWatchDefinition[]> {
    const snap = await this.db.collection("cloud_watchers").doc(subHash(sub)).get();
    if (!snap.exists) return [];
    const data = snap.data() as { items?: CloudWatchDefinition[] };
    return Array.isArray(data.items) ? data.items : [];
  }

  async saveWatchers(sub: string, items: CloudWatchDefinition[]): Promise<void> {
    await this.db.collection("cloud_watchers").doc(subHash(sub)).set({
      items,
      updatedAt: Date.now(),
    });
  }

  async recordAuditEvent(rec: AuditEventRecord): Promise<void> {
    await this.db.collection("audit_events").doc(rec.id).set(rec, { merge: true });
  }
}

/** Zero-dependency in-memory CloudStore for unit and integration tests. */
export class MemoryStore implements CloudStore {
  readonly checkouts = new Map<string, CheckoutSessionRecord>();
  readonly subscriptions = new Map<string, SubscriptionRecord>();
  readonly syncBlobs = new Map<string, Buffer>();
  readonly watchers = new Map<string, CloudWatchDefinition[]>();
  readonly auditEvents: AuditEventRecord[] = [];

  async getCheckoutSession(sessionId: string): Promise<CheckoutSessionRecord | null> {
    return this.checkouts.get(sessionId) ?? null;
  }

  async saveCheckoutSession(rec: CheckoutSessionRecord): Promise<void> {
    this.checkouts.set(rec.sessionId, { ...rec });
  }

  async getSubscription(sub: string): Promise<SubscriptionRecord | null> {
    return this.subscriptions.get(subHash(sub)) ?? null;
  }

  async saveSubscription(rec: SubscriptionRecord): Promise<void> {
    this.subscriptions.set(subHash(rec.sub), { ...rec });
  }

  async readSyncBlob(sub: string): Promise<Buffer | null> {
    const buf = this.syncBlobs.get(subHash(sub));
    return buf ? Buffer.from(buf) : null;
  }

  async writeSyncBlob(sub: string, bytes: Buffer): Promise<void> {
    this.syncBlobs.set(subHash(sub), Buffer.from(bytes));
  }

  async getWatchers(sub: string): Promise<CloudWatchDefinition[]> {
    return [...(this.watchers.get(subHash(sub)) ?? [])];
  }

  async saveWatchers(sub: string, items: CloudWatchDefinition[]): Promise<void> {
    this.watchers.set(subHash(sub), items.map((x) => ({ ...x })));
  }

  async recordAuditEvent(rec: AuditEventRecord): Promise<void> {
    this.auditEvents.push({ ...rec });
  }
}
