//! Headless Neutron file engine, fuzzy finder, archives, and remote SFTP/FTP bridge.

pub mod engine;
pub mod transform;
pub mod types;

pub use engine::{neutron_data_dir, NeutronEngine};
pub use types::*;

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("flux-neutron-test-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn lists_and_sorts_entries_preserving_dirs_first() {
        let root = temp_dir("list");
        fs::create_dir(root.join("alpha_dir")).unwrap();
        fs::write(root.join("b_big.txt"), b"hello world!").unwrap();
        fs::write(root.join("a_small.txt"), b"hi").unwrap();
        fs::write(root.join(".hidden"), b"secret").unwrap();

        let eng = NeutronEngine::new();
        let listing = eng
            .list_dir(
                root.to_str().unwrap(),
                ListOptions {
                    sort_by: SortBy::Size,
                    sort_dir: SortDir::Asc,
                    dirs_first: true,
                    show_hidden: false,
                    filter: String::new(),
                },
            )
            .unwrap();

        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["alpha_dir", "a_small.txt", "b_big.txt"]);
        assert_eq!(listing.hidden_count, 1);

        let all = eng
            .list_dir(
                root.to_str().unwrap(),
                ListOptions {
                    show_hidden: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(all.entries.iter().any(|e| e.name == ".hidden"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fuzzy_search_finds_nested_files_with_positions() {
        let root = temp_dir("fuzzy");
        fs::create_dir_all(root.join("src/ui")).unwrap();
        fs::write(root.join("src/ui/SidebarView.tsx"), b"export {}").unwrap();
        fs::write(root.join("README.md"), b"readme").unwrap();

        let eng = NeutronEngine::new();
        let hits = eng.fuzzy_search(root.to_str().unwrap(), "sbv", 10).unwrap();
        assert!(!hits.is_empty());
        assert_eq!(hits[0].name, "SidebarView.tsx");
        assert!(!hits[0].positions.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preview_mkdir_rename_undo_and_archive_roundtrip() {
        let root = temp_dir("ops");
        let eng = NeutronEngine::new();

        let folder = eng.mkdir(root.to_str().unwrap(), "docs").unwrap();
        let file = eng.create_file(&folder, "note.txt").unwrap();
        fs::write(&file, b"flux + neutron").unwrap();

        let prev = eng.preview(&file).unwrap();
        assert_eq!(prev.kind, "text");
        assert_eq!(prev.text.as_deref(), Some("flux + neutron"));

        let renamed = eng.rename(&file, "notes.txt").unwrap();
        assert!(std::path::Path::new(&renamed).exists());
        let _ = eng.undo().unwrap();
        assert!(std::path::Path::new(&file).exists());

        let zip_res = eng
            .archive_create(
                std::slice::from_ref(&folder),
                Some(root.join("bundle.zip").to_str().unwrap()),
            )
            .unwrap();
        assert_eq!(zip_res.files, 1);

        let arch_list = eng
            .list_dir(
                &format!("archive://{}!docs", zip_res.destination),
                ListOptions::default(),
            )
            .unwrap();
        assert_eq!(arch_list.scheme, "archive");
        assert_eq!(arch_list.entries[0].name, "note.txt");

        let extract_dir = root.join("unpacked");
        let ex_res = eng
            .archive_extract(&zip_res.destination, Some(extract_dir.to_str().unwrap()))
            .unwrap();
        assert_eq!(ex_res.files, 1);
        assert_eq!(
            fs::read_to_string(extract_dir.join("docs/note.txt")).unwrap(),
            "flux + neutron"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_git_porcelain_v2_and_subdir_status() {
        let sample = "# branch.oid ff2d4340dec718e0\n# branch.head master\n# branch.upstream origin/master\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 aaa bbb crates/flux-neutron/src/engine.rs\n? assets/new.png\nu UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt\n";
        let root = engine::parse_git_porcelain_v2(sample, "");
        assert_eq!(root.branch.as_deref(), Some("master"));
        assert_eq!(root.ahead, 2);
        assert_eq!(root.behind, 1);
        assert_eq!(root.dirty_count, 3);
        assert_eq!(root.entries.get("crates").map(String::as_str), Some("M"));
        assert_eq!(root.entries.get("assets").map(String::as_str), Some("?"));
        assert_eq!(root.entries.get("conflict.txt").map(String::as_str), Some("U"));

        let sub = engine::parse_git_porcelain_v2(sample, "crates/flux-neutron/src/");
        assert_eq!(sub.entries.get("engine.rs").map(String::as_str), Some("M"));
        assert!(!sub.entries.contains_key("conflict.txt"));
    }

    #[test]
    fn storage_lens_flags_heavy_caches_and_sorts_largest_first() {
        let root = temp_dir("lens");
        let nm = root.join("node_modules");
        fs::create_dir_all(&nm).unwrap();
        fs::write(nm.join("pkg.bin"), vec![0u8; 4096]).unwrap();
        fs::write(root.join("notes.md"), b"hello").unwrap();

        let eng = NeutronEngine::new();
        let scan = eng.storage_lens(root.to_str().unwrap()).unwrap();
        assert!(scan.error.is_none());
        assert_eq!(scan.total_bytes, 4096 + 5);
        assert_eq!(scan.entries.len(), 2);
        assert_eq!(scan.entries[0].name, "node_modules");
        assert_eq!(scan.entries[0].size, 4096);
        assert!(scan.entries[0].is_heavy_cache);
        assert_eq!(scan.entries[1].name, "notes.md");
        assert!(!scan.entries[1].is_heavy_cache);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preview_detects_markdown_code_and_zero_copy_tensors() {
        let root = temp_dir("formats");
        let eng = NeutronEngine::new();

        let md_path = root.join("README.md");
        fs::write(&md_path, b"# Title\n\nBody").unwrap();
        let md_prev = eng.preview(md_path.to_str().unwrap()).unwrap();
        assert_eq!(md_prev.format.as_deref(), Some("markdown"));
        assert_eq!(md_prev.language.as_deref(), Some("Markdown"));

        let rs_path = root.join("main.rs");
        fs::write(&rs_path, b"fn main() {}").unwrap();
        let rs_prev = eng.preview(rs_path.to_str().unwrap()).unwrap();
        assert_eq!(rs_prev.format.as_deref(), Some("code"));
        assert_eq!(rs_prev.language.as_deref(), Some("Rust"));

        let st_path = root.join("weights.safetensors");
        let hdr = br#"{"__metadata__":{"format":"pt"},"w1":{"dtype":"BF16","shape":[2,4],"data_offsets":[0,16]}}"#;
        let mut st_bytes = (hdr.len() as u64).to_le_bytes().to_vec();
        st_bytes.extend_from_slice(hdr);
        st_bytes.extend_from_slice(&[0u8; 16]);
        fs::write(&st_path, st_bytes).unwrap();
        let st_prev = eng.preview(st_path.to_str().unwrap()).unwrap();
        assert_eq!(st_prev.format.as_deref(), Some("safetensors"));
        let st_text = st_prev.text.unwrap();
        assert!(st_text.contains("Safetensors"));
        assert!(st_text.contains("BF16"));
        assert!(st_text.contains("w1"));

        let gguf_path = root.join("mini.gguf");
        let mut gguf = Vec::new();
        gguf.extend_from_slice(b"GGUF");
        gguf.extend_from_slice(&3u32.to_le_bytes());
        gguf.extend_from_slice(&0u64.to_le_bytes());
        gguf.extend_from_slice(&0u64.to_le_bytes());
        fs::write(&gguf_path, gguf).unwrap();
        let gguf_prev = eng.preview(gguf_path.to_str().unwrap()).unwrap();
        assert_eq!(gguf_prev.format.as_deref(), Some("gguf"));
        assert!(gguf_prev.text.unwrap().contains("GGUF v3"));

        let _ = fs::remove_dir_all(&root);
    }
}
