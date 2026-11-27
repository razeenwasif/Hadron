//! Pure-Rust Hybrid Logical Clock (HLC) + LWW-Element-Map CRDT changeset layer
//! (BACKLOG #62 evolution).
//!
//! Operates identically across macOS, Windows, Linux, Android, and iOS with zero
//! native `.dylib` dependencies. Each device maintains a monotonic HLC keyed by a
//! unique site ID so concurrent edits, renames, and deletions merge
//! commutatively, associatively, and idempotently without silent overwrites.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use rand::RngCore;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, specta::Type)]
pub struct Hlc {
    pub ms: u64,
    pub seq: u32,
    pub site: String,
}

impl Hlc {
    /// Advance this site's HLC strictly monotonically on a local mutation.
    pub fn tick(prev: &Hlc, now_ms: u64, site: &str) -> Hlc {
        if now_ms > prev.ms {
            Hlc {
                ms: now_ms,
                seq: 0,
                site: site.to_string(),
            }
        } else {
            Hlc {
                ms: prev.ms,
                seq: prev.seq.saturating_add(1),
                site: site.to_string(),
            }
        }
    }

    /// Merge a remote HLC with local wall time and clock state.
    pub fn observe(local: &Hlc, remote: &Hlc, now_ms: u64, site: &str) -> Hlc {
        let max_ms = local.ms.max(remote.ms).max(now_ms);
        let seq = if max_ms == local.ms && max_ms == remote.ms {
            local.seq.max(remote.seq).saturating_add(1)
        } else if max_ms == local.ms {
            local.seq.saturating_add(1)
        } else if max_ms == remote.ms {
            remote.seq.saturating_add(1)
        } else {
            0
        };
        Hlc {
            ms: max_ms,
            seq,
            site: site.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CrdtRecord {
    pub table: String,
    pub key: String,
    pub hlc: Hlc,
    pub deleted: bool,
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CrdtDelta {
    pub site: String,
    pub clock: Hlc,
    pub records: Vec<CrdtRecord>,
}

#[derive(Debug, Clone, Default, Serialize, specta::Type)]
pub struct CrdtStats {
    pub site_id: String,
    pub clock_ms: u64,
    pub clock_seq: u32,
    pub total_records: usize,
    pub live_records: usize,
    pub tombstones: usize,
}

#[derive(Debug, Clone, Default)]
pub struct CrdtMergeReport {
    pub applied: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CrdtState {
    pub site_id: String,
    pub clock: Hlc,
    /// Map `(table, key) -> CrdtRecord` encoded as `"table\0key"` for clean JSON
    /// serialization across versions and platforms.
    #[serde(default)]
    pub records: BTreeMap<String, CrdtRecord>,
}

fn composite_key(table: &str, key: &str) -> String {
    format!("{table}\0{key}")
}

fn new_site_id() -> String {
    let mut raw = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut raw);
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

impl CrdtState {
    pub fn new_site(site_id: impl Into<String>) -> Self {
        let site = site_id.into();
        Self {
            clock: Hlc {
                ms: 0,
                seq: 0,
                site: site.clone(),
            },
            site_id: site,
            records: BTreeMap::new(),
        }
    }

    pub fn load(path: &Path) -> Self {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(mut parsed) = serde_json::from_str::<CrdtState>(&raw) {
                if parsed.site_id.is_empty() {
                    parsed.site_id = new_site_id();
                }
                if parsed.clock.site.is_empty() {
                    parsed.clock.site = parsed.site_id.clone();
                }
                return parsed;
            }
        }
        Self::new_site(new_site_id())
    }

    pub fn save(&self, path: &PathBuf) {
        crate::persist::save_json_pretty(path, self, crate::persist::Durability::Barrier);
    }

    fn next_clock(&mut self, now_ms: u64) -> Hlc {
        if self.site_id.is_empty() {
            self.site_id = new_site_id();
        }
        self.clock = Hlc::tick(&self.clock, now_ms, &self.site_id);
        self.clock.clone()
    }

    pub fn put(
        &mut self,
        table: &str,
        key: &str,
        value: serde_json::Value,
        now_ms: u64,
    ) -> CrdtRecord {
        let hlc = self.next_clock(now_ms);
        let rec = CrdtRecord {
            table: table.to_string(),
            key: key.to_string(),
            hlc,
            deleted: false,
            value: Some(value),
        };
        self.records.insert(composite_key(table, key), rec.clone());
        rec
    }

    pub fn delete(&mut self, table: &str, key: &str, now_ms: u64) -> CrdtRecord {
        let hlc = self.next_clock(now_ms);
        let rec = CrdtRecord {
            table: table.to_string(),
            key: key.to_string(),
            hlc,
            deleted: true,
            value: None,
        };
        self.records.insert(composite_key(table, key), rec.clone());
        rec
    }

    /// Reconcile local store snapshot for `table` against the tracked CRDT state:
    /// emits `put` for added or modified values, and `delete` tombstones for
    /// locally removed keys.
    pub fn reconcile_table(
        &mut self,
        table: &str,
        current: &[(String, serde_json::Value)],
        now_ms: u64,
    ) {
        let live_keys: std::collections::HashSet<&str> =
            current.iter().map(|(k, _)| k.as_str()).collect();
        let to_delete: Vec<String> = self
            .records
            .values()
            .filter(|r| r.table == table && !r.deleted && !live_keys.contains(r.key.as_str()))
            .map(|r| r.key.clone())
            .collect();
        for k in to_delete {
            self.delete(table, &k, now_ms);
        }
        for (k, val) in current {
            let ck = composite_key(table, k);
            let unchanged = self
                .records
                .get(&ck)
                .is_some_and(|r| !r.deleted && r.value.as_ref() == Some(val));
            if !unchanged {
                self.put(table, k, val.clone(), now_ms);
            }
        }
    }

    /// Merge remote CRDT delta commutatively/associatively/idempotently (LWW by HLC).
    pub fn merge_delta(&mut self, remote: &CrdtDelta, now_ms: u64) -> CrdtMergeReport {
        if self.site_id.is_empty() {
            self.site_id = new_site_id();
        }
        self.clock = Hlc::observe(&self.clock, &remote.clock, now_ms, &self.site_id);
        let mut report = CrdtMergeReport::default();
        for rec in &remote.records {
            let ck = composite_key(&rec.table, &rec.key);
            let wins = match self.records.get(&ck) {
                None => true,
                Some(existing) => rec.hlc > existing.hlc,
            };
            if wins {
                self.records.insert(ck, rec.clone());
                report.applied += 1;
            } else {
                report.skipped += 1;
            }
        }
        report
    }

    pub fn export_delta(&self) -> CrdtDelta {
        CrdtDelta {
            site: self.site_id.clone(),
            clock: self.clock.clone(),
            records: self.records.values().cloned().collect(),
        }
    }

    pub fn live_values(&self, table: &str) -> Vec<(String, serde_json::Value)> {
        self.records
            .values()
            .filter(|r| r.table == table && !r.deleted)
            .filter_map(|r| Some((r.key.clone(), r.value.clone()?)))
            .collect()
    }

    pub fn deleted_keys(&self, table: &str) -> Vec<String> {
        self.records
            .values()
            .filter(|r| r.table == table && r.deleted)
            .map(|r| r.key.clone())
            .collect()
    }

    pub fn stats(&self) -> CrdtStats {
        let total_records = self.records.len();
        let tombstones = self.records.values().filter(|r| r.deleted).count();
        CrdtStats {
            site_id: self.site_id.clone(),
            clock_ms: self.clock.ms,
            clock_seq: self.clock.seq,
            total_records,
            live_records: total_records.saturating_sub(tombstones),
            tombstones,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hlc_is_strictly_monotonic_under_clock_skew() {
        let mut s = CrdtState::new_site("dev-a");
        let a = s.put("workspaces", "work", json!({"color": 1}), 1_000);
        // Wall clock steps backward by 500ms: HLC must still increase monotonically.
        let b = s.put("workspaces", "work", json!({"color": 2}), 500);
        let c = s.put("workspaces", "work", json!({"color": 3}), 500);
        assert!(b.hlc > a.hlc);
        assert!(c.hlc > b.hlc);
    }

    #[test]
    fn three_device_concurrent_edits_converge_regardless_of_delivery_order() {
        let mut dev_a = CrdtState::new_site("site-a");
        let mut dev_b = CrdtState::new_site("site-b");
        let mut dev_c = CrdtState::new_site("site-c");

        dev_a.put("boosts", "arxiv::reader", json!({"css": "a"}), 1_000);
        dev_b.put("boosts", "arxiv::reader", json!({"css": "b"}), 1_005);
        dev_b.put("workspaces", "ML", json!({"color": 10}), 1_006);
        dev_c.put("workspaces", "ML", json!({"color": 20}), 1_002);
        dev_c.delete("workspaces", "Old", 1_008);

        let da = dev_a.export_delta();
        let db = dev_b.export_delta();
        let dc = dev_c.export_delta();

        // Deliver in completely different orders across the three devices.
        dev_a.merge_delta(&db, 1_020);
        dev_a.merge_delta(&dc, 1_020);

        dev_b.merge_delta(&dc, 1_020);
        dev_b.merge_delta(&da, 1_020);

        dev_c.merge_delta(&db, 1_020);
        dev_c.merge_delta(&da, 1_020);
        // Re-delivering duplicates is idempotent.
        assert_eq!(dev_c.merge_delta(&da, 1_025).applied, 0);

        assert_eq!(dev_a.records, dev_b.records);
        assert_eq!(dev_b.records, dev_c.records);
        assert_eq!(
            dev_a.live_values("boosts"),
            vec![("arxiv::reader".to_string(), json!({"css": "b"}))]
        );
    }

    #[test]
    fn tombstone_and_resurrection_ordered_by_hlc() {
        let mut a = CrdtState::new_site("a");
        let mut b = CrdtState::new_site("b");
        a.put("workspaces", "Lab", json!({"color": 1}), 100);
        b.merge_delta(&a.export_delta(), 105);

        a.delete("workspaces", "Lab", 200);
        b.merge_delta(&a.export_delta(), 205);
        assert!(b.live_values("workspaces").is_empty());
        assert_eq!(b.stats().tombstones, 1);

        // Stale write must NOT resurrect deleted entry.
        let mut stale = CrdtState::new_site("z");
        stale.put("workspaces", "Lab", json!({"color": 99}), 150);
        b.merge_delta(&stale.export_delta(), 210);
        assert!(b.live_values("workspaces").is_empty());

        // Newer write after deletion cleanly resurrects it.
        b.put("workspaces", "Lab", json!({"color": 2}), 300);
        a.merge_delta(&b.export_delta(), 310);
        assert_eq!(a.live_values("workspaces").len(), 1);
    }
}
