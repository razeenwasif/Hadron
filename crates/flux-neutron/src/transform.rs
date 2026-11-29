use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType as ResizeFilter;
use image::{DynamicImage, GenericImageView, ImageFormat};
use neutron_shell::fileops::trash;
use rayon::prelude::*;
use serde_json::{Map as JsonMap, Value as JsonValue};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::types::{
    CompressRequestDto, ConvertRequestDto, NeutronError, TransformBatchResultDto, TransformCapsDto,
    TransformItemResultDto,
};

#[derive(Clone, Debug)]
struct ToolCaps {
    sips: Option<PathBuf>,
    cwebp: Option<PathBuf>,
    avifenc: Option<PathBuf>,
    ffmpeg: Option<PathBuf>,
    afconvert: Option<PathBuf>,
    gs: Option<PathBuf>,
}

static TOOLS: OnceLock<ToolCaps> = OnceLock::new();

fn tools() -> &'static ToolCaps {
    TOOLS.get_or_init(|| ToolCaps {
        sips: find_bin("sips"),
        cwebp: find_bin("cwebp"),
        avifenc: find_bin("avifenc"),
        ffmpeg: find_bin("ffmpeg"),
        afconvert: find_bin("afconvert"),
        gs: find_bin("gs"),
    })
}

fn find_bin(name: &str) -> Option<PathBuf> {
    let candidates = [
        PathBuf::from(format!("/opt/homebrew/bin/{name}")),
        PathBuf::from(format!("/usr/local/bin/{name}")),
        PathBuf::from(format!("/usr/bin/{name}")),
    ];
    for c in &candidates {
        if c.is_file() {
            return Some(c.clone());
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join(name);
            if p.is_file() {
                return Some(p);
            }
            #[cfg(windows)]
            {
                let exe = dir.join(format!("{name}.exe"));
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MediaCategory {
    Image,
    Data,
    Video,
    Audio,
    Document,
    Archive,
    Other,
}

fn classify_ext(ext: &str) -> MediaCategory {
    match ext {
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "ico" | "tif" | "tiff" | "heic"
        | "heif" | "avif" => MediaCategory::Image,
        "json" | "jsonl" | "ndjson" | "csv" | "tsv" | "toml" | "yaml" | "yml" | "md"
        | "markdown" | "html" | "htm" | "txt" => MediaCategory::Data,
        "mp4" | "mov" | "mkv" | "webm" | "avi" | "m4v" => MediaCategory::Video,
        "mp3" | "m4a" | "aac" | "wav" | "flac" | "ogg" | "opus" | "aiff" | "caf" => {
            MediaCategory::Audio
        }
        "pdf" => MediaCategory::Document,
        "zip" | "tar" | "gz" | "tgz" | "br" => MediaCategory::Archive,
        _ => MediaCategory::Other,
    }
}

fn lower_ext(path: &Path) -> String {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if name.ends_with(".tar.gz") {
        return "tar.gz".to_string();
    }
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn expand_local(input: &str) -> PathBuf {
    let t = input.trim();
    if t == "~" || t.starts_with("~/") {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from);
        if let Some(h) = home {
            if t == "~" {
                return h;
            }
            return h.join(t.trim_start_matches("~/"));
        }
    }
    PathBuf::from(t)
}

fn entry_size(path: &Path) -> u64 {
    let Ok(md) = fs::symlink_metadata(path) else {
        return 0;
    };
    if md.is_file() {
        return md.len();
    }
    if md.is_dir() {
        let mut total = 0u64;
        if let Ok(rd) = fs::read_dir(path) {
            for ent in rd.flatten() {
                total = total.saturating_add(entry_size(&ent.path()));
            }
        }
        return total;
    }
    0
}

fn active_accelerators() -> Vec<String> {
    let t = tools();
    let cores = rayon::current_num_threads().max(1);
    let mut out = vec![
        format!("Rayon {cores}-core"),
        "zlib-rs SIMD".to_string(),
        "Brotli".to_string(),
    ];
    if t.sips.is_some() {
        out.push("Apple ImageIO (sips)".to_string());
    }
    if t.cwebp.is_some() {
        out.push("cwebp -mt".to_string());
    }
    if t.avifenc.is_some() {
        out.push("avifenc".to_string());
    }
    if t.ffmpeg.is_some() {
        #[cfg(target_os = "macos")]
        out.push("FFmpeg VideoToolbox".to_string());
        #[cfg(not(target_os = "macos"))]
        out.push("FFmpeg".to_string());
    }
    if t.afconvert.is_some() {
        out.push("afconvert AAC".to_string());
    }
    if t.gs.is_some() {
        out.push("Ghostscript PDF".to_string());
    }
    out
}

pub fn inspect_caps(paths: &[String]) -> Result<TransformCapsDto, NeutronError> {
    if paths.is_empty() {
        return Err(NeutronError::Invalid("select at least one local file or folder".into()));
    }
    let resolved: Vec<PathBuf> = paths.iter().map(|s| expand_local(s)).collect();
    let mut cats = BTreeSet::new();
    let mut total_bytes = 0u64;
    let t = tools();

    for p in &resolved {
        total_bytes = total_bytes.saturating_add(entry_size(p));
        if p.is_dir() {
            cats.insert("folder");
        } else {
            let ext = lower_ext(p);
            cats.insert(match classify_ext(&ext) {
                MediaCategory::Image => "image",
                MediaCategory::Data => "data",
                MediaCategory::Video => "video",
                MediaCategory::Audio => "audio",
                MediaCategory::Document => "document",
                MediaCategory::Archive => "archive",
                MediaCategory::Other => "other",
            });
        }
    }

    let category = if cats.len() == 1 {
        (*cats.iter().next().unwrap_or(&"mixed")).to_string()
    } else {
        "mixed".to_string()
    };

    let mut convert_targets: Vec<String> = match category.as_str() {
        "image" => {
            let mut v = vec![
                "webp".into(),
                "jpg".into(),
                "png".into(),
                "bmp".into(),
                "gif".into(),
                "tiff".into(),
                "ico".into(),
            ];
            if t.avifenc.is_some() || t.ffmpeg.is_some() {
                v.push("avif".into());
            }
            if t.sips.is_some() {
                v.push("heic".into());
                v.push("pdf".into());
            }
            v
        }
        "data" => vec![
            "json".into(),
            "csv".into(),
            "tsv".into(),
            "toml".into(),
            "yaml".into(),
            "jsonl".into(),
            "md".into(),
            "html".into(),
            "txt".into(),
        ],
        "video" => {
            if t.ffmpeg.is_some() {
                vec![
                    "mp4".into(),
                    "mov".into(),
                    "mkv".into(),
                    "webm".into(),
                    "gif".into(),
                    "mp3".into(),
                    "m4a".into(),
                    "wav".into(),
                ]
            } else {
                vec![]
            }
        }
        "audio" => {
            let mut v = Vec::new();
            if t.afconvert.is_some() || t.ffmpeg.is_some() {
                v.push("m4a".into());
            }
            if t.ffmpeg.is_some() {
                v.extend(
                    ["mp3", "wav", "flac", "ogg", "opus"]
                        .into_iter()
                        .map(String::from),
                );
            }
            v
        }
        "archive" => vec!["zip".into(), "tar.gz".into(), "gz".into(), "br".into()],
        "mixed" if !cats.contains("folder") && cats.len() == 1 => vec![],
        _ => vec![],
    };

    if resolved.len() == 1 && resolved[0].is_file() && category != "folder" {
        if !convert_targets.iter().any(|x| x == "gz") {
            convert_targets.push("gz".into());
        }
        if !convert_targets.iter().any(|x| x == "br") {
            convert_targets.push("br".into());
        }
    }

    let mut archive_formats = vec!["zip".to_string(), "tar.gz".to_string()];
    if resolved.len() == 1 && resolved[0].is_file() {
        archive_formats.push("br".to_string());
        archive_formats.push("gz".to_string());
    }

    let supports_smart_shrink = resolved.iter().any(|p| p.is_file());

    Ok(TransformCapsDto {
        category,
        convert_targets,
        archive_formats,
        supports_smart_shrink,
        total_bytes,
        item_count: resolved.len(),
        accelerators: active_accelerators(),
    })
}

fn unique_dest_with_suffix(parent: &Path, stem: &str, ext: &str, force_suffix: Option<&str>) -> PathBuf {
    let clean_ext = ext.trim_start_matches('.');
    let make = |idx: usize| -> PathBuf {
        let name = match (force_suffix, idx, clean_ext.is_empty()) {
            (Some(suf), 0, true) => format!("{stem}.{suf}"),
            (Some(suf), 0, false) => format!("{stem}.{suf}.{clean_ext}"),
            (Some(suf), k, true) => format!("{stem}.{suf} {k}"),
            (Some(suf), k, false) => format!("{stem}.{suf} {k}.{clean_ext}"),
            (None, 0, true) => stem.to_string(),
            (None, 0, false) => format!("{stem}.{clean_ext}"),
            (None, k, true) => format!("{stem} ({k})"),
            (None, k, false) => format!("{stem} ({k}).{clean_ext}"),
        };
        parent.join(name)
    };
    for idx in 0usize..10_000 {
        let p = make(idx);
        if !p.exists() {
            return p;
        }
    }
    make(9999)
}

fn source_stem(src: &Path) -> String {
    let name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    if name.ends_with(".tar.gz") {
        return name.trim_end_matches(".tar.gz").to_string();
    }
    src.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or(name)
}

fn pct_saved(orig: u64, out: u64) -> (i64, f64) {
    let saved = orig as i64 - out as i64;
    let pct = if orig > 0 {
        ((saved as f64) / (orig as f64)) * 100.0
    } else {
        0.0
    };
    (saved, (pct * 10.0).round() / 10.0)
}

fn summarize_batch(items: Vec<TransformItemResultDto>, started: Instant) -> TransformBatchResultDto {
    let elapsed_ms = started.elapsed().as_millis().max(1) as u64;
    let mut succeeded = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut total_orig = 0u64;
    let mut total_out = 0u64;

    for it in &items {
        total_orig = total_orig.saturating_add(it.original_bytes);
        if it.error.is_some() {
            failed += 1;
            total_out = total_out.saturating_add(it.original_bytes);
        } else if it.skipped {
            skipped += 1;
            total_out = total_out.saturating_add(it.original_bytes);
        } else {
            succeeded += 1;
            total_out = total_out.saturating_add(it.output_bytes);
        }
    }

    let (total_saved_bytes, saved_pct) = pct_saved(total_orig, total_out);
    let secs = (elapsed_ms as f64) / 1000.0;
    let throughput_mb_s = if secs > 0.0 {
        ((total_orig as f64) / (1024.0 * 1024.0) / secs * 10.0).round() / 10.0
    } else {
        0.0
    };

    TransformBatchResultDto {
        items,
        succeeded,
        skipped,
        failed,
        total_original_bytes: total_orig,
        total_output_bytes: total_out,
        total_saved_bytes,
        saved_pct,
        elapsed_ms,
        throughput_mb_s,
    }
}

fn temp_sibling(dest: &Path, tag: &str) -> PathBuf {
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let name = dest
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "tmp".to_string());
    parent.join(format!(".neutron-{tag}-{}.{name}", std::process::id()))
}

fn atomic_write_bytes(dest: &Path, bytes: &[u8]) -> Result<(), NeutronError> {
    let tmp = temp_sibling(dest, "write");
    fs::write(&tmp, bytes)?;
    if let Err(e) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(NeutronError::Io(e));
    }
    Ok(())
}

// ─── Image Engine ────────────────────────────────────────────────────────────

fn decode_image_fast(src: &Path) -> Result<(DynamicImage, String), NeutronError> {
    let ext = lower_ext(src);
    if matches!(ext.as_str(), "heic" | "heif") {
        if let Some(sips) = &tools().sips {
            let tmp_png = temp_sibling(src, "sips-dec").with_extension("png");
            let status = Command::new(sips)
                .args(["-s", "format", "png"])
                .arg(src)
                .arg("--out")
                .arg(&tmp_png)
                .output();
            let res = match status {
                Ok(out) if out.status.success() => image::open(&tmp_png)
                    .map(|img| (img, "Apple ImageIO + Rust image".to_string()))
                    .map_err(|e| NeutronError::Invalid(format!("HEIC decode failed: {e}"))),
                Ok(out) => Err(NeutronError::Invalid(
                    String::from_utf8_lossy(&out.stderr).trim().to_string(),
                )),
                Err(e) => Err(NeutronError::Io(e)),
            };
            let _ = fs::remove_file(&tmp_png);
            return res;
        }
        return Err(NeutronError::Invalid("HEIC decoding requires macOS sips".into()));
    }
    let img = image::open(src)
        .map_err(|e| NeutronError::Invalid(format!("image decode error: {e}")))?;
    Ok((img, "Rust image SIMD".to_string()))
}

fn maybe_resize(img: DynamicImage, max_dim: Option<u32>) -> DynamicImage {
    let Some(limit) = max_dim.filter(|&d| d >= 16) else {
        return img;
    };
    let (w, h) = img.dimensions();
    if w <= limit && h <= limit {
        return img;
    }
    img.resize(limit, limit, ResizeFilter::Triangle)
}

fn encode_image_to_path(
    src: &Path,
    dest: &Path,
    target_ext: &str,
    quality: u8,
    max_dim: Option<u32>,
    png_preset: &str,
) -> Result<String, NeutronError> {
    let ext = target_ext.trim_start_matches('.').to_ascii_lowercase();
    let src_ext = lower_ext(src);

    // Hardware fast paths for WebP / HEIC / PDF when available
    if ext == "webp" {
        if let Some(cwebp) = &tools().cwebp {
            let need_intermediate = max_dim.is_some()
                || !matches!(src_ext.as_str(), "png" | "jpg" | "jpeg" | "tif" | "tiff" | "webp");
            let input_for_cwebp: PathBuf;
            let mut cleanup_tmp: Option<PathBuf> = None;
            if need_intermediate {
                let (img, _) = decode_image_fast(src)?;
                let img = maybe_resize(img, max_dim);
                let tmp = temp_sibling(dest, "cwebp-in").with_extension("png");
                img.save_with_format(&tmp, ImageFormat::Png)
                    .map_err(|e| NeutronError::Invalid(e.to_string()))?;
                input_for_cwebp = tmp.clone();
                cleanup_tmp = Some(tmp);
            } else {
                input_for_cwebp = src.to_path_buf();
            }
            let q = quality.clamp(1, 100).to_string();
            let method = match png_preset {
                "fast" => "2",
                "max" => "6",
                _ => "4",
            };
            let out = Command::new(cwebp)
                .args(["-quiet", "-mt", "-m", method, "-q", &q])
                .arg(&input_for_cwebp)
                .arg("-o")
                .arg(dest)
                .output();
            if let Some(tmp) = cleanup_tmp {
                let _ = fs::remove_file(tmp);
            }
            if let Ok(o) = out {
                if o.status.success() && dest.is_file() {
                    return Ok("cwebp -mt".to_string());
                }
            }
        }
    }

    if matches!(ext.as_str(), "heic" | "pdf") {
        if let Some(sips) = &tools().sips {
            let mut cmd = Command::new(sips);
            cmd.args(["-s", "format", &ext]);
            if ext == "heic" {
                cmd.args(["-s", "formatOptions", &quality.clamp(1, 100).to_string()]);
            }
            if let Some(limit) = max_dim.filter(|&d| d >= 16) {
                cmd.args(["-Z", &limit.to_string()]);
            }
            let out = cmd.arg(src).arg("--out").arg(dest).output();
            if let Ok(o) = out {
                if o.status.success() && dest.is_file() {
                    return Ok("Apple ImageIO (sips)".to_string());
                }
            }
        }
    }

    if ext == "avif" {
        if let Some(avifenc) = &tools().avifenc {
            let (img, _) = decode_image_fast(src)?;
            let img = maybe_resize(img, max_dim);
            let tmp = temp_sibling(dest, "avif-in").with_extension("png");
            img.save_with_format(&tmp, ImageFormat::Png)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            let q = ((100u16.saturating_sub(quality as u16)) * 63 / 100).min(63);
            let speed = if png_preset == "fast" { "8" } else { "6" };
            let out = Command::new(avifenc)
                .args(["-j", "all", "-s", speed, "-q", &quality.to_string(), "--min", &q.to_string(), "--max", &q.to_string()])
                .arg(&tmp)
                .arg(dest)
                .output();
            let _ = fs::remove_file(&tmp);
            if let Ok(o) = out {
                if o.status.success() && dest.is_file() {
                    return Ok("avifenc multithreaded".to_string());
                }
            }
        }
        if let Some(ffmpeg) = &tools().ffmpeg {
            let crf = ((100u16.saturating_sub(quality as u16)) * 45 / 100 + 12).to_string();
            let mut cmd = Command::new(ffmpeg);
            cmd.args(["-y", "-loglevel", "error", "-i"]).arg(src);
            if let Some(limit) = max_dim.filter(|&d| d >= 16) {
                cmd.args(["-vf", &format!("scale='min({limit},iw)':'min({limit},ih)':force_original_aspect_ratio=decrease")]);
            }
            let out = cmd
                .args(["-c:v", "libaom-av1", "-crf", &crf, "-still-picture", "1"])
                .arg(dest)
                .output();
            if let Ok(o) = out {
                if o.status.success() && dest.is_file() {
                    return Ok("FFmpeg AVIF".to_string());
                }
            }
        }
        return Err(NeutronError::Invalid("AVIF encoding requires `avifenc` or `ffmpeg`".into()));
    }

    let (decoded, dec_engine) = decode_image_fast(src)?;
    let resized = maybe_resize(decoded, max_dim);
    let mut buf = Vec::with_capacity(64 * 1024);

    let enc_engine = match ext.as_str() {
        "jpg" | "jpeg" => {
            let rgb = resized.to_rgb8();
            let enc = JpegEncoder::new_with_quality(&mut buf, quality.clamp(1, 100));
            rgb.write_with_encoder(enc)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → JPEG q{quality}")
        }
        "png" => {
            let (comp, flt) = match png_preset {
                "fast" => (CompressionType::Fast, PngFilterType::NoFilter),
                "max" => (CompressionType::Best, PngFilterType::Adaptive),
                _ => (CompressionType::Default, PngFilterType::Adaptive),
            };
            let rgba = resized.to_rgba8();
            let enc = PngEncoder::new_with_quality(&mut buf, comp, flt);
            rgba.write_with_encoder(enc)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → PNG ({png_preset})")
        }
        "webp" => {
            resized
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::WebP)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → Rust WebP lossless")
        }
        "gif" => {
            resized
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Gif)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → GIF")
        }
        "bmp" => {
            resized
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Bmp)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → BMP")
        }
        "tif" | "tiff" => {
            resized
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Tiff)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → TIFF")
        }
        "ico" => {
            let (w, h) = resized.dimensions();
            let ico_img = if w > 256 || h > 256 {
                resized.resize(256, 256, ResizeFilter::Triangle)
            } else {
                resized
            };
            ico_img
                .write_to(&mut Cursor::new(&mut buf), ImageFormat::Ico)
                .map_err(|e| NeutronError::Invalid(e.to_string()))?;
            format!("{dec_engine} → ICO")
        }
        other => {
            return Err(NeutronError::Invalid(format!(
                "unsupported target image format `{other}`"
            )));
        }
    };

    atomic_write_bytes(dest, &buf)?;
    Ok(enc_engine)
}

// ─── Structured Data & Text Engine ───────────────────────────────────────────

fn parse_delimited(text: &str, delimiter: u8) -> Result<JsonValue, NeutronError> {
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delimiter)
        .from_reader(text.as_bytes());
    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| NeutronError::Invalid(format!("CSV header error: {e}")))?
        .iter()
        .map(str::to_string)
        .collect();
    let mut rows = Vec::new();
    for rec in rdr.records() {
        let rec = rec.map_err(|e| NeutronError::Invalid(format!("CSV row error: {e}")))?;
        let mut obj = JsonMap::new();
        for (i, field) in rec.iter().enumerate() {
            let key = headers
                .get(i)
                .cloned()
                .unwrap_or_else(|| format!("col_{i}"));
            obj.insert(key, infer_scalar(field));
        }
        rows.push(JsonValue::Object(obj));
    }
    Ok(JsonValue::Array(rows))
}

fn infer_scalar(raw: &str) -> JsonValue {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return JsonValue::String(String::new());
    }
    if trimmed == "true" {
        return JsonValue::Bool(true);
    }
    if trimmed == "false" {
        return JsonValue::Bool(false);
    }
    if trimmed == "null" {
        return JsonValue::Null;
    }
    if let Ok(i) = trimmed.parse::<i64>() {
        return JsonValue::Number(i.into());
    }
    if let Ok(f) = trimmed.parse::<f64>() {
        if let Some(num) = serde_json::Number::from_f64(f) {
            return JsonValue::Number(num);
        }
    }
    JsonValue::String(raw.to_string())
}

fn json_to_toml(val: &JsonValue) -> Result<toml::Value, NeutronError> {
    Ok(match val {
        JsonValue::Null => toml::Value::String("null".into()),
        JsonValue::Bool(b) => toml::Value::Boolean(*b),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                toml::Value::Integer(i)
            } else if let Some(f) = n.as_f64() {
                toml::Value::Float(f)
            } else {
                toml::Value::String(n.to_string())
            }
        }
        JsonValue::String(s) => toml::Value::String(s.clone()),
        JsonValue::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                out.push(json_to_toml(item)?);
            }
            toml::Value::Array(out)
        }
        JsonValue::Object(map) => {
            let mut tbl = toml::map::Map::new();
            for (k, v) in map {
                tbl.insert(k.clone(), json_to_toml(v)?);
            }
            toml::Value::Table(tbl)
        }
    })
}

fn toml_to_json(val: &toml::Value) -> JsonValue {
    match val {
        toml::Value::String(s) => JsonValue::String(s.clone()),
        toml::Value::Integer(i) => JsonValue::Number((*i).into()),
        toml::Value::Float(f) => serde_json::Number::from_f64(*f)
            .map(JsonValue::Number)
            .unwrap_or_else(|| JsonValue::String(f.to_string())),
        toml::Value::Boolean(b) => JsonValue::Bool(*b),
        toml::Value::Datetime(d) => JsonValue::String(d.to_string()),
        toml::Value::Array(arr) => JsonValue::Array(arr.iter().map(toml_to_json).collect()),
        toml::Value::Table(tbl) => {
            let mut m = JsonMap::new();
            for (k, v) in tbl {
                m.insert(k.clone(), toml_to_json(v));
            }
            JsonValue::Object(m)
        }
    }
}

fn yaml_escape(s: &str) -> String {
    if !s.is_empty()
        && !s.contains([':', '#', '\n', '\r', '"', '\'', '{', '}', '[', ']'])
        && !s.starts_with(['-', ' ', '&', '*', '!', '?', '|', '>'])
        && !matches!(s, "true" | "false" | "null" | "~")
        && s.parse::<f64>().is_err()
    {
        s.to_string()
    } else {
        serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
    }
}

fn write_yaml(val: &JsonValue, indent: usize, out: &mut String) {
    let pad = " ".repeat(indent);
    match val {
        JsonValue::Null => out.push_str("null\n"),
        JsonValue::Bool(b) => {
            out.push_str(if *b { "true\n" } else { "false\n" });
        }
        JsonValue::Number(n) => {
            out.push_str(&n.to_string());
            out.push('\n');
        }
        JsonValue::String(s) => {
            out.push_str(&yaml_escape(s));
            out.push('\n');
        }
        JsonValue::Array(arr) => {
            if arr.is_empty() {
                out.push_str("[]\n");
                return;
            }
            for item in arr {
                out.push_str(&pad);
                out.push_str("- ");
                match item {
                    JsonValue::Object(_) | JsonValue::Array(_) => {
                        out.push('\n');
                        write_yaml_nested(item, indent + 2, out);
                    }
                    _ => write_yaml(item, 0, out),
                }
            }
        }
        JsonValue::Object(map) => {
            if map.is_empty() {
                out.push_str("{}\n");
                return;
            }
            for (k, v) in map {
                out.push_str(&pad);
                out.push_str(&yaml_escape(k));
                out.push(':');
                match v {
                    JsonValue::Object(m) if !m.is_empty() => {
                        out.push('\n');
                        write_yaml(v, indent + 2, out);
                    }
                    JsonValue::Array(a) if !a.is_empty() => {
                        out.push('\n');
                        write_yaml(v, indent + 2, out);
                    }
                    _ => {
                        out.push(' ');
                        write_yaml(v, 0, out);
                    }
                }
            }
        }
    }
}

fn write_yaml_nested(val: &JsonValue, indent: usize, out: &mut String) {
    match val {
        JsonValue::Object(map) => write_yaml(&JsonValue::Object(map.clone()), indent, out),
        JsonValue::Array(arr) => write_yaml(&JsonValue::Array(arr.clone()), indent, out),
        _ => {
            out.push_str(&" ".repeat(indent));
            write_yaml(val, indent, out);
        }
    }
}

fn unquote_yaml(s: &str) -> String {
    let t = s.trim();
    if t.starts_with('"') && t.ends_with('"') && t.len() >= 2 {
        serde_json::from_str::<String>(t).unwrap_or_else(|_| t[1..t.len() - 1].to_string())
    } else if t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2 {
        t[1..t.len() - 1].replace("''", "'")
    } else {
        t.to_string()
    }
}

fn parse_simple_yaml(raw: &str) -> Result<JsonValue, NeutronError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(JsonValue::Object(JsonMap::new()));
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(v) = serde_json::from_str::<JsonValue>(trimmed) {
            return Ok(v);
        }
    }
    let lines: Vec<(usize, &str)> = raw
        .lines()
        .filter_map(|l| {
            let no_comment = l.split(" #").next().unwrap_or(l);
            let t = no_comment.trim();
            if t.is_empty() || t.starts_with('#') || t == "---" || t == "..." {
                return None;
            }
            let indent = l.chars().take_while(|c| *c == ' ').count();
            Some((indent, t))
        })
        .collect();
    if lines.is_empty() {
        return Ok(JsonValue::Object(JsonMap::new()));
    }
    let (val, _) = parse_yaml_block(&lines, 0, lines[0].0);
    Ok(val)
}

fn parse_yaml_block(lines: &[(usize, &str)], mut idx: usize, base_indent: usize) -> (JsonValue, usize) {
    if idx >= lines.len() {
        return (JsonValue::Null, idx);
    }
    if lines[idx].1.starts_with("- ") || lines[idx].1 == "-" {
        let mut arr = Vec::new();
        while idx < lines.len() && lines[idx].0 >= base_indent {
            if lines[idx].0 != base_indent || !(lines[idx].1.starts_with("- ") || lines[idx].1 == "-") {
                break;
            }
            let rest = lines[idx].1.strip_prefix('-').unwrap_or("").trim();
            idx += 1;
            if rest.is_empty() {
                if idx < lines.len() && lines[idx].0 > base_indent {
                    let (child, next_idx) = parse_yaml_block(lines, idx, lines[idx].0);
                    arr.push(child);
                    idx = next_idx;
                } else {
                    arr.push(JsonValue::Null);
                }
            } else if let Some((k, v)) = rest.split_once(':') {
                let key = unquote_yaml(k);
                let mut obj = JsonMap::new();
                let vtrim = v.trim();
                if vtrim.is_empty() && idx < lines.len() && lines[idx].0 > base_indent {
                    let (child, next_idx) = parse_yaml_block(lines, idx, lines[idx].0);
                    obj.insert(key, child);
                    idx = next_idx;
                } else {
                    obj.insert(key, infer_scalar(&unquote_yaml(vtrim)));
                }
                while idx < lines.len() && lines[idx].0 > base_indent {
                    if let Some((sk, sv)) = lines[idx].1.split_once(':') {
                        let skey = unquote_yaml(sk);
                        let svtrim = sv.trim();
                        idx += 1;
                        if svtrim.is_empty() && idx < lines.len() && lines[idx].0 > base_indent + 2 {
                            let (child, next_idx) = parse_yaml_block(lines, idx, lines[idx].0);
                            obj.insert(skey, child);
                            idx = next_idx;
                        } else {
                            obj.insert(skey, infer_scalar(&unquote_yaml(svtrim)));
                        }
                    } else {
                        break;
                    }
                }
                arr.push(JsonValue::Object(obj));
            } else {
                arr.push(infer_scalar(&unquote_yaml(rest)));
            }
        }
        (JsonValue::Array(arr), idx)
    } else {
        let mut obj = JsonMap::new();
        while idx < lines.len() && lines[idx].0 >= base_indent {
            if lines[idx].0 != base_indent || lines[idx].1.starts_with("- ") {
                break;
            }
            if let Some((k, v)) = lines[idx].1.split_once(':') {
                let key = unquote_yaml(k);
                let vtrim = v.trim();
                idx += 1;
                if vtrim.is_empty() {
                    if idx < lines.len() && lines[idx].0 > base_indent {
                        let (child, next_idx) = parse_yaml_block(lines, idx, lines[idx].0);
                        obj.insert(key, child);
                        idx = next_idx;
                    } else {
                        obj.insert(key, JsonValue::Null);
                    }
                } else {
                    obj.insert(key, infer_scalar(&unquote_yaml(vtrim)));
                }
            } else {
                idx += 1;
            }
        }
        (JsonValue::Object(obj), idx)
    }
}

fn scalar_string(v: &JsonValue) -> String {
    match v {
        JsonValue::Null => String::new(),
        JsonValue::Bool(b) => b.to_string(),
        JsonValue::Number(n) => n.to_string(),
        JsonValue::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn extract_table(val: &JsonValue) -> (Vec<String>, Vec<Vec<String>>) {
    let rows: Vec<&JsonValue> = match val {
        JsonValue::Array(a) => a.iter().collect(),
        JsonValue::Object(_) => vec![val],
        _ => return (vec!["value".into()], vec![vec![scalar_string(val)]]),
    };
    let mut cols_set = BTreeSet::new();
    let mut any_obj = false;
    for r in &rows {
        if let Some(m) = r.as_object() {
            any_obj = true;
            for k in m.keys() {
                cols_set.insert(k.clone());
            }
        }
    }
    if !any_obj {
        let data = rows.into_iter().map(|r| vec![scalar_string(r)]).collect();
        return (vec!["value".into()], data);
    }
    let cols: Vec<String> = cols_set.into_iter().collect();
    let data = rows
        .into_iter()
        .map(|r| {
            let map = r.as_object();
            cols.iter()
                .map(|c| map.and_then(|m| m.get(c)).map(scalar_string).unwrap_or_default())
                .collect()
        })
        .collect();
    (cols, data)
}

fn format_delimited(val: &JsonValue, delimiter: u8) -> Result<String, NeutronError> {
    let (cols, rows) = extract_table(val);
    let mut wtr = csv::WriterBuilder::new()
        .delimiter(delimiter)
        .from_writer(Vec::new());
    wtr.write_record(&cols)
        .map_err(|e| NeutronError::Invalid(e.to_string()))?;
    for row in &rows {
        wtr.write_record(row)
            .map_err(|e| NeutronError::Invalid(e.to_string()))?;
    }
    let bytes = wtr
        .into_inner()
        .map_err(|e| NeutronError::Invalid(e.to_string()))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn format_markdown_table(val: &JsonValue) -> String {
    let (cols, rows) = extract_table(val);
    let mut out = String::new();
    out.push('|');
    for c in &cols {
        out.push(' ');
        out.push_str(&c.replace('|', "\\|"));
        out.push_str(" |");
    }
    out.push('\n');
    out.push('|');
    for _ in &cols {
        out.push_str(" --- |");
    }
    out.push('\n');
    for r in rows {
        out.push('|');
        for cell in r {
            out.push(' ');
            out.push_str(&cell.replace('\n', " ").replace('|', "\\|"));
            out.push_str(" |");
        }
        out.push('\n');
    }
    out
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn markdown_to_html(md: &str, title: &str) -> String {
    let mut body = String::new();
    let mut in_code = false;
    for line in md.lines() {
        let t = line.trim_end();
        if t.starts_with("```") {
            if in_code {
                body.push_str("</code></pre>\n");
            } else {
                body.push_str("<pre><code>");
            }
            in_code = !in_code;
            continue;
        }
        if in_code {
            body.push_str(&html_escape(line));
            body.push('\n');
            continue;
        }
        if let Some(h) = t.strip_prefix("### ") {
            body.push_str(&format!("<h3>{}</h3>\n", html_escape(h)));
        } else if let Some(h) = t.strip_prefix("## ") {
            body.push_str(&format!("<h2>{}</h2>\n", html_escape(h)));
        } else if let Some(h) = t.strip_prefix("# ") {
            body.push_str(&format!("<h1>{}</h1>\n", html_escape(h)));
        } else if let Some(li) = t.strip_prefix("- ").or_else(|| t.strip_prefix("* ")) {
            body.push_str(&format!("<li>{}</li>\n", html_escape(li)));
        } else if t.is_empty() {
            body.push('\n');
        } else {
            body.push_str(&format!("<p>{}</p>\n", html_escape(t)));
        }
    }
    if in_code {
        body.push_str("</code></pre>\n");
    }
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head><meta charset=\"utf-8\"><title>{}</title>\n<style>body{{font-family:system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;line-height:1.6}}pre{{background:#111;color:#eee;padding:12px;border-radius:8px;overflow:auto}}</style>\n</head>\n<body>\n{}</body>\n</html>\n",
        html_escape(title),
        body
    )
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn convert_data_file(src: &Path, dest: &Path, src_ext: &str, target_ext: &str) -> Result<String, NeutronError> {
    let raw = fs::read_to_string(src)?;
    let title = source_stem(src);

    if matches!(src_ext, "md" | "markdown") && target_ext == "html" {
        let html = markdown_to_html(&raw, &title);
        atomic_write_bytes(dest, html.as_bytes())?;
        return Ok("Rust Markdown → HTML".into());
    }
    if matches!(src_ext, "html" | "htm") && target_ext == "txt" {
        let plain = strip_html_tags(&raw);
        atomic_write_bytes(dest, plain.as_bytes())?;
        return Ok("Rust HTML → Text".into());
    }
    if matches!(src_ext, "md" | "markdown" | "txt") && matches!(target_ext, "txt" | "md") {
        atomic_write_bytes(dest, raw.as_bytes())?;
        return Ok("Rust UTF-8 copy".into());
    }

    let structured: JsonValue = match src_ext {
        "json" => serde_json::from_str(&raw)
            .map_err(|e| NeutronError::Invalid(format!("invalid JSON: {e}")))?,
        "jsonl" | "ndjson" => {
            let mut rows = Vec::new();
            for line in raw.lines().filter(|l| !l.trim().is_empty()) {
                let v: JsonValue = serde_json::from_str(line)
                    .map_err(|e| NeutronError::Invalid(format!("invalid JSONL row: {e}")))?;
                rows.push(v);
            }
            JsonValue::Array(rows)
        }
        "csv" => parse_delimited(&raw, b',')?,
        "tsv" => parse_delimited(&raw, b'\t')?,
        "toml" => {
            let tv: toml::Value =
                toml::from_str(&raw).map_err(|e| NeutronError::Invalid(format!("invalid TOML: {e}")))?;
            toml_to_json(&tv)
        }
        "yaml" | "yml" => parse_simple_yaml(&raw)?,
        _ => JsonValue::String(raw),
    };

    let output = match target_ext {
        "json" => serde_json::to_string_pretty(&structured)
            .map_err(|e| NeutronError::Invalid(e.to_string()))?,
        "jsonl" | "ndjson" => match &structured {
            JsonValue::Array(arr) => arr
                .iter()
                .map(|r| serde_json::to_string(r).unwrap_or_default())
                .collect::<Vec<_>>()
                .join("\n"),
            other => serde_json::to_string(other).unwrap_or_default(),
        },
        "csv" => format_delimited(&structured, b',')?,
        "tsv" => format_delimited(&structured, b'\t')?,
        "toml" => {
            let root = match &structured {
                JsonValue::Object(_) => structured.clone(),
                other => {
                    let mut m = JsonMap::new();
                    m.insert("items".into(), other.clone());
                    JsonValue::Object(m)
                }
            };
            let tv = json_to_toml(&root)?;
            toml::to_string_pretty(&tv).map_err(|e| NeutronError::Invalid(e.to_string()))?
        }
        "yaml" | "yml" => {
            let mut y = String::new();
            write_yaml(&structured, 0, &mut y);
            y
        }
        "md" => format_markdown_table(&structured),
        "html" => {
            let (cols, rows) = extract_table(&structured);
            let mut h = format!(
                "<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\"><title>{}</title><style>body{{font-family:system-ui,sans-serif;padding:24px}}table{{border-collapse:collapse;width:100%}}th,td{{border:1px solid #ddd;padding:8px;text-align:left}}th{{background:#f5f5f5}}</style></head><body><table><thead><tr>",
                html_escape(&title)
            );
            for c in &cols {
                h.push_str(&format!("<th>{}</th>", html_escape(c)));
            }
            h.push_str("</tr></thead><tbody>");
            for r in rows {
                h.push_str("<tr>");
                for cell in r {
                    h.push_str(&format!("<td>{}</td>", html_escape(&cell)));
                }
                h.push_str("</tr>");
            }
            h.push_str("</tbody></table></body></html>\n");
            h
        }
        "txt" => serde_json::to_string_pretty(&structured).unwrap_or_default(),
        other => {
            return Err(NeutronError::Invalid(format!(
                "unsupported structured target `{other}`"
            )));
        }
    };

    atomic_write_bytes(dest, output.as_bytes())?;
    Ok(format!(
        "Rust zero-copy {} → {}",
        src_ext.to_ascii_uppercase(),
        target_ext.to_ascii_uppercase()
    ))
}

// ─── Audio & Video Engine ────────────────────────────────────────────────────

fn convert_av_file(
    src: &Path,
    dest: &Path,
    src_ext: &str,
    target_ext: &str,
    quality: u8,
    preset: &str,
) -> Result<String, NeutronError> {
    let t = tools();

    // Native macOS CoreAudio fast path for PCM -> M4A AAC
    if target_ext == "m4a" && matches!(src_ext, "wav" | "aiff" | "caf") {
        if let Some(afconvert) = &t.afconvert {
            let bitrate = match preset {
                "fast" => "192000",
                "max" => "96000",
                _ => "128000",
            };
            let out = Command::new(afconvert)
                .args(["-f", "m4af", "-d", "aac", "-b", bitrate])
                .arg(src)
                .arg(dest)
                .output();
            if let Ok(o) = out {
                if o.status.success() && dest.is_file() {
                    return Ok("Apple afconvert AAC".into());
                }
            }
        }
    }

    let Some(ffmpeg) = &t.ffmpeg else {
        return Err(NeutronError::Invalid(
            "media transcoding requires `ffmpeg` installed on PATH".into(),
        ));
    };

    let tmp_out = temp_sibling(dest, "ff").with_extension(target_ext);
    let mut args: Vec<String> = vec!["-y".into(), "-loglevel".into(), "error".into(), "-i".into()];
    args.push(src.to_string_lossy().into_owned());

    match target_ext {
        "mp4" | "mov" | "m4v" => {
            #[cfg(target_os = "macos")]
            let (vcodec, q_args) = {
                let vt_q = quality.clamp(30, 90).to_string();
                ("h264_videotoolbox", vec!["-q:v".into(), vt_q])
            };
            #[cfg(not(target_os = "macos"))]
            let (vcodec, q_args) = {
                let crf = match preset {
                    "fast" => "22",
                    "max" => "28",
                    _ => "24",
                };
                (
                    "libx264",
                    vec!["-preset".into(), "veryfast".into(), "-crf".into(), crf.into()],
                )
            };
            args.extend(["-c:v".into(), vcodec.into()]);
            args.extend(q_args);
            args.extend([
                "-c:a".into(),
                "aac".into(),
                "-b:a".into(),
                "128k".into(),
                "-movflags".into(),
                "+faststart".into(),
            ]);
        }
        "mkv" => {
            let crf = match preset {
                "fast" => "22",
                "max" => "28",
                _ => "24",
            };
            args.extend([
                "-c:v".into(),
                "libx264".into(),
                "-preset".into(),
                "veryfast".into(),
                "-crf".into(),
                crf.into(),
                "-c:a".into(),
                "aac".into(),
            ]);
        }
        "webm" => {
            let crf = match preset {
                "fast" => "34",
                "max" => "38",
                _ => "32",
            };
            args.extend([
                "-c:v".into(),
                "libvpx-vp9".into(),
                "-crf".into(),
                crf.into(),
                "-b:v".into(),
                "0".into(),
                "-deadline".into(),
                "realtime".into(),
                "-cpu-used".into(),
                "6".into(),
                "-c:a".into(),
                "libopus".into(),
            ]);
        }
        "gif" => {
            args.extend([
                "-vf".into(),
                "fps=15,scale=640:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse".into(),
            ]);
        }
        "mp3" => {
            let abr = match preset {
                "fast" => "192k",
                "max" => "128k",
                _ => "160k",
            };
            args.extend(["-vn".into(), "-c:a".into(), "libmp3lame".into(), "-b:a".into(), abr.into()]);
        }
        "m4a" | "aac" => {
            let abr = match preset {
                "fast" => "192k",
                "max" => "96k",
                _ => "128k",
            };
            args.extend(["-vn".into(), "-c:a".into(), "aac".into(), "-b:a".into(), abr.into()]);
        }
        "wav" => {
            args.extend(["-vn".into(), "-c:a".into(), "pcm_s16le".into()]);
        }
        "flac" => {
            args.extend(["-vn".into(), "-c:a".into(), "flac".into()]);
        }
        "ogg" => {
            args.extend(["-vn".into(), "-c:a".into(), "libvorbis".into()]);
        }
        "opus" => {
            args.extend(["-vn".into(), "-c:a".into(), "libopus".into(), "-b:a".into(), "96k".into()]);
        }
        other => {
            return Err(NeutronError::Invalid(format!(
                "unsupported media target `{other}`"
            )));
        }
    }
    args.push(tmp_out.to_string_lossy().into_owned());

    let out = Command::new(ffmpeg).args(&args).output()?;
    if !out.status.success() || !tmp_out.is_file() {
        let _ = fs::remove_file(&tmp_out);
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(NeutronError::Invalid(if msg.is_empty() {
            "ffmpeg transcode failed".into()
        } else {
            msg
        }));
    }
    fs::rename(&tmp_out, dest)?;
    #[cfg(target_os = "macos")]
    let engine_name = if matches!(target_ext, "mp4" | "mov" | "m4v") {
        "FFmpeg VideoToolbox"
    } else {
        "FFmpeg"
    };
    #[cfg(not(target_os = "macos"))]
    let engine_name = "FFmpeg";
    Ok(engine_name.to_string())
}

// ─── Compression & Archive Engine ────────────────────────────────────────────

fn compression_levels(preset: &str) -> (i64, u32, i32) {
    // Returns: (zip_deflate_level, gzip_level, brotli_quality)
    match preset {
        "fast" => (3, 3, 4),
        "max" => (9, 9, 9),
        _ => (6, 6, 6),
    }
}

fn pack_zip(sources: &[PathBuf], dest: &Path, level: i64) -> Result<String, NeutronError> {
    let tmp = temp_sibling(dest, "zip");
    let file = File::create(&tmp)?;
    let mut zip = ZipWriter::new(BufWriter::new(file));
    let opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(level));

    for src in sources {
        let root_name = src
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "item".to_string());
        append_zip_entry(&mut zip, src, &root_name, opts)?;
    }
    zip.finish()
        .map_err(|e| NeutronError::Invalid(e.to_string()))?;
    fs::rename(&tmp, dest)?;
    Ok(format!("zip + zlib-rs SIMD (L{level})"))
}

fn append_zip_entry<W: Write + std::io::Seek>(
    zip: &mut ZipWriter<W>,
    src: &Path,
    rel: &str,
    opts: SimpleFileOptions,
) -> Result<(), NeutronError> {
    if src.is_dir() {
        let dir_rel = if rel.ends_with('/') {
            rel.to_string()
        } else {
            format!("{rel}/")
        };
        zip.add_directory(&dir_rel, opts)
            .map_err(|e| NeutronError::Invalid(e.to_string()))?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let child = entry.path();
            let child_rel = format!("{rel}/{}", entry.file_name().to_string_lossy());
            append_zip_entry(zip, &child, &child_rel, opts)?;
        }
    } else if src.is_file() {
        zip.start_file(rel, opts)
            .map_err(|e| NeutronError::Invalid(e.to_string()))?;
        let mut f = BufReader::new(File::open(src)?);
        std::io::copy(&mut f, zip)?;
    }
    Ok(())
}

fn pack_tar_gz(sources: &[PathBuf], dest: &Path, level: u32) -> Result<String, NeutronError> {
    let tmp = temp_sibling(dest, "tgz");
    let file = File::create(&tmp)?;
    let enc = GzEncoder::new(BufWriter::new(file), Compression::new(level));
    let mut ar = tar::Builder::new(enc);
    for src in sources {
        let name = src
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "item".to_string());
        if src.is_dir() {
            ar.append_dir_all(&name, src)?;
        } else if src.is_file() {
            ar.append_path_with_name(src, &name)?;
        }
    }
    let enc = ar.into_inner()?;
    enc.finish()?;
    fs::rename(&tmp, dest)?;
    Ok(format!("tar + zlib-rs SIMD (L{level})"))
}

fn pack_gzip_file(src: &Path, dest: &Path, level: u32) -> Result<String, NeutronError> {
    let tmp = temp_sibling(dest, "gz");
    let mut input = BufReader::new(File::open(src)?);
    let out_file = BufWriter::new(File::create(&tmp)?);
    let mut enc = GzEncoder::new(out_file, Compression::new(level));
    std::io::copy(&mut input, &mut enc)?;
    enc.finish()?;
    fs::rename(&tmp, dest)?;
    Ok(format!("zlib-rs SIMD gzip (L{level})"))
}

fn pack_brotli_file(src: &Path, dest: &Path, quality: i32) -> Result<String, NeutronError> {
    let tmp = temp_sibling(dest, "br");
    let mut input = BufReader::new(File::open(src)?);
    let mut out_file = BufWriter::new(File::create(&tmp)?);
    let mut params = brotli::enc::BrotliEncoderParams::default();
    params.quality = quality;
    brotli::BrotliCompress(&mut input, &mut out_file, &params)?;
    out_file.flush()?;
    fs::rename(&tmp, dest)?;
    Ok(format!("Brotli (Q{quality})"))
}

fn unpack_stream_to_bytes(src: &Path) -> Result<Vec<u8>, NeutronError> {
    let ext = lower_ext(src);
    let raw = fs::read(src)?;
    match ext.as_str() {
        "gz" => {
            let mut dec = GzDecoder::new(Cursor::new(&raw));
            let mut out = Vec::new();
            dec.read_to_end(&mut out)?;
            Ok(out)
        }
        "br" => {
            let mut out = Vec::new();
            brotli::BrotliDecompress(&mut Cursor::new(&raw), &mut out)?;
            Ok(out)
        }
        _ => Ok(raw),
    }
}

fn convert_archive_file(src: &Path, dest: &Path, target_ext: &str, preset: &str) -> Result<String, NeutronError> {
    let (zip_l, gz_l, br_q) = compression_levels(preset);
    let ext = lower_ext(src);

    if matches!(ext.as_str(), "gz" | "br") && matches!(target_ext, "gz" | "br") {
        let plain = unpack_stream_to_bytes(src)?;
        let tmp = temp_sibling(dest, target_ext);
        match target_ext {
            "gz" => {
                let mut enc = GzEncoder::new(BufWriter::new(File::create(&tmp)?), Compression::new(gz_l));
                enc.write_all(&plain)?;
                enc.finish()?;
            }
            _ => {
                let mut params = brotli::enc::BrotliEncoderParams::default();
                params.quality = br_q;
                let mut out_file = BufWriter::new(File::create(&tmp)?);
                brotli::BrotliCompress(&mut Cursor::new(&plain), &mut out_file, &params)?;
                out_file.flush()?;
            }
        }
        fs::rename(&tmp, dest)?;
        return Ok(format!("{} → {}", ext.to_ascii_uppercase(), target_ext.to_ascii_uppercase()));
    }

    // Repack .zip <-> .tar.gz via staging temp dir
    let stage = std::env::temp_dir().join(format!(
        "neutron-repack-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = fs::remove_dir_all(&stage);
    fs::create_dir_all(&stage)?;

    let unpack_res: Result<Vec<PathBuf>, NeutronError> = (|| {
        match ext.as_str() {
            "zip" => {
                let mut arch = ZipArchive::new(BufReader::new(File::open(src)?))
                    .map_err(|e| NeutronError::Invalid(e.to_string()))?;
                for i in 0..arch.len() {
                    let mut file = arch.by_index(i).map_err(|e| NeutronError::Invalid(e.to_string()))?;
                    let Some(enclosed) = file.enclosed_name() else { continue };
                    let outpath = stage.join(enclosed);
                    if file.is_dir() {
                        fs::create_dir_all(&outpath)?;
                    } else {
                        if let Some(p) = outpath.parent() {
                            fs::create_dir_all(p)?;
                        }
                        let mut outfile = BufWriter::new(File::create(&outpath)?);
                        std::io::copy(&mut file, &mut outfile)?;
                    }
                }
            }
            "tar.gz" | "tgz" => {
                let tar_stream = GzDecoder::new(BufReader::new(File::open(src)?));
                let mut arch = tar::Archive::new(tar_stream);
                arch.unpack(&stage)?;
            }
            "tar" => {
                let mut arch = tar::Archive::new(BufReader::new(File::open(src)?));
                arch.unpack(&stage)?;
            }
            _ => {
                fs::copy(src, stage.join(src.file_name().unwrap_or_default()))?;
            }
        }
        let mut items = Vec::new();
        for ent in fs::read_dir(&stage)? {
            items.push(ent?.path());
        }
        Ok(items)
    })();

    let res = match unpack_res {
        Ok(entries) => match target_ext {
            "zip" => pack_zip(&entries, dest, zip_l),
            "tar.gz" => pack_tar_gz(&entries, dest, gz_l),
            _ => Err(NeutronError::Invalid(format!(
                "cannot repack `{ext}` to `{target_ext}`"
            ))),
        },
        Err(e) => Err(e),
    };
    let _ = fs::remove_dir_all(&stage);
    res
}

fn shrink_single_file(
    src: &Path,
    preset: &str,
    quality_override: Option<u8>,
    max_dim: Option<u32>,
    keep_smaller_only: bool,
    replace_original: bool,
) -> TransformItemResultDto {
    let orig_bytes = entry_size(src);
    let src_s = src.to_string_lossy().to_string();
    let parent = src.parent().unwrap_or_else(|| Path::new("."));
    let ext = lower_ext(src);
    let stem = source_stem(src);
    let q = quality_override.unwrap_or(match preset {
        "fast" => 85,
        "max" => 65,
        _ => 78,
    });
    let (zip_l, gz_l, br_q) = compression_levels(preset);

    let outcome: Result<(PathBuf, String), NeutronError> = (|| {
        match classify_ext(&ext) {
            MediaCategory::Image => {
                // Keep output natively usable; convert huge lossless BMP/TIFF -> WebP/PNG or re-encode in-place format
                let out_ext = match ext.as_str() {
                    "bmp" | "tif" | "tiff" => "webp",
                    "png" => "png",
                    "webp" => "webp",
                    "gif" => "gif",
                    "heic" | "heif" => "heic",
                    _ => "jpg",
                };
                let dest = unique_dest_with_suffix(parent, &stem, out_ext, Some("min"));
                let engine = encode_image_to_path(src, &dest, out_ext, q, max_dim, preset)?;
                Ok((dest, engine))
            }
            MediaCategory::Video => {
                let dest = unique_dest_with_suffix(parent, &stem, "mp4", Some("min"));
                let engine = convert_av_file(src, &dest, &ext, "mp4", q, preset)?;
                Ok((dest, engine))
            }
            MediaCategory::Audio => {
                let dest = unique_dest_with_suffix(parent, &stem, "m4a", Some("min"));
                let engine = convert_av_file(src, &dest, &ext, "m4a", q, preset)?;
                Ok((dest, engine))
            }
            MediaCategory::Data if ext == "json" => {
                let raw = fs::read_to_string(src)?;
                let parsed: JsonValue = serde_json::from_str(&raw)
                    .map_err(|e| NeutronError::Invalid(format!("invalid JSON: {e}")))?;
                let min = serde_json::to_vec(&parsed)
                    .map_err(|e| NeutronError::Invalid(e.to_string()))?;
                let dest = unique_dest_with_suffix(parent, &stem, "json", Some("min"));
                atomic_write_bytes(&dest, &min)?;
                Ok((dest, "Rust serde_json minify".into()))
            }
            MediaCategory::Document if ext == "pdf" => {
                if let Some(gs) = &tools().gs {
                    let setting = match preset {
                        "fast" => "/printer",
                        "max" => "/screen",
                        _ => "/ebook",
                    };
                    let dest = unique_dest_with_suffix(parent, &stem, "pdf", Some("min"));
                    let out = Command::new(gs)
                        .args([
                            "-sDEVICE=pdfwrite",
                            "-dCompatibilityLevel=1.4",
                            &format!("-dPDFSETTINGS={setting}"),
                            "-dNOPAUSE",
                            "-dQUIET",
                            "-dBATCH",
                            &format!("-sOutputFile={}", dest.to_string_lossy()),
                        ])
                        .arg(src)
                        .output()?;
                    if out.status.success() && dest.is_file() {
                        return Ok((dest, format!("Ghostscript ({setting})")));
                    }
                    let _ = fs::remove_file(&dest);
                }
                let out_name = src
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "doc.pdf".to_string());
                let dest = unique_dest_with_suffix(parent, &out_name, "zip", None);
                let eng = pack_zip(&[src.to_path_buf()], &dest, zip_l)?;
                Ok((dest, eng))
            }
            MediaCategory::Data => {
                if preset == "max" {
                    let dest = unique_dest_with_suffix(
                        parent,
                        src.file_name().and_then(|n| n.to_str()).unwrap_or(&stem),
                        "br",
                        None,
                    );
                    let eng = pack_brotli_file(src, &dest, br_q)?;
                    Ok((dest, eng))
                } else {
                    let dest = unique_dest_with_suffix(parent, &stem, "zip", None);
                    let eng = pack_zip(&[src.to_path_buf()], &dest, zip_l)?;
                    Ok((dest, eng))
                }
            }
            _ => {
                let dest = if preset == "max" {
                    let full = src.file_name().and_then(|n| n.to_str()).unwrap_or(&stem);
                    unique_dest_with_suffix(parent, full, "br", None)
                } else {
                    let full = src.file_name().and_then(|n| n.to_str()).unwrap_or(&stem);
                    unique_dest_with_suffix(parent, full, "gz", None)
                };
                let eng = if preset == "max" {
                    pack_brotli_file(src, &dest, br_q)?
                } else {
                    pack_gzip_file(src, &dest, gz_l)?
                };
                Ok((dest, eng))
            }
        }
    })();

    match outcome {
        Ok((dest, engine)) => {
            let out_bytes = entry_size(&dest);
            if keep_smaller_only && out_bytes >= orig_bytes {
                let _ = fs::remove_file(&dest);
                return TransformItemResultDto {
                    source: src_s,
                    output: None,
                    original_bytes: orig_bytes,
                    output_bytes: orig_bytes,
                    saved_bytes: 0,
                    saved_pct: 0.0,
                    engine,
                    skipped: true,
                    error: None,
                };
            }
            let final_dest = if replace_original && lower_ext(&dest) == ext {
                if fs::rename(&dest, src).is_ok() {
                    src.to_path_buf()
                } else {
                    dest
                }
            } else {
                if replace_original {
                    let _ = trash(&[src.to_path_buf()]);
                }
                dest
            };
            let (saved_bytes, saved_pct) = pct_saved(orig_bytes, out_bytes);
            TransformItemResultDto {
                source: src_s,
                output: Some(final_dest.to_string_lossy().to_string()),
                original_bytes: orig_bytes,
                output_bytes: out_bytes,
                saved_bytes,
                saved_pct,
                engine,
                skipped: false,
                error: None,
            }
        }
        Err(e) => TransformItemResultDto {
            source: src_s,
            output: None,
            original_bytes: orig_bytes,
            output_bytes: orig_bytes,
            saved_bytes: 0,
            saved_pct: 0.0,
            engine: String::new(),
            skipped: false,
            error: Some(e.to_string()),
        },
    }
}

pub fn convert_files(req: &ConvertRequestDto) -> Result<TransformBatchResultDto, NeutronError> {
    if req.paths.is_empty() {
        return Err(NeutronError::Invalid("no source paths specified".into()));
    }
    let target = req.target_format.trim().trim_start_matches('.').to_ascii_lowercase();
    if target.is_empty() {
        return Err(NeutronError::Invalid("target format is required".into()));
    }
    let quality = req.quality.unwrap_or(82).clamp(1, 100);
    let started = Instant::now();
    let resolved: Vec<PathBuf> = req.paths.iter().map(|s| expand_local(s)).collect();

    let items: Vec<TransformItemResultDto> = resolved
        .par_iter()
        .map(|src| {
            let src_s = src.to_string_lossy().to_string();
            let orig_bytes = entry_size(src);
            if !src.is_file() {
                return TransformItemResultDto {
                    source: src_s,
                    output: None,
                    original_bytes: orig_bytes,
                    output_bytes: orig_bytes,
                    saved_bytes: 0,
                    saved_pct: 0.0,
                    engine: String::new(),
                    skipped: false,
                    error: Some("type conversion supports files (use Compress/Archive for folders)".into()),
                };
            }
            let src_ext = lower_ext(src);
            let parent = src.parent().unwrap_or_else(|| Path::new("."));
            let stem = source_stem(src);
            let suffix = if src_ext == target { Some("conv") } else { None };
            let dest = unique_dest_with_suffix(parent, &stem, &target, suffix);

            let res: Result<String, NeutronError> = (|| {
                if target == "gz" {
                    return pack_gzip_file(src, &dest, 6);
                }
                if target == "br" {
                    return pack_brotli_file(src, &dest, 6);
                }
                match classify_ext(&src_ext) {
                    MediaCategory::Image => {
                        encode_image_to_path(src, &dest, &target, quality, req.max_dimension, "balanced")
                    }
                    MediaCategory::Data => convert_data_file(src, &dest, &src_ext, &target),
                    MediaCategory::Video | MediaCategory::Audio => {
                        convert_av_file(src, &dest, &src_ext, &target, quality, "balanced")
                    }
                    MediaCategory::Archive => convert_archive_file(src, &dest, &target, "balanced"),
                    _ => Err(NeutronError::Invalid(format!(
                        "cannot convert `.{src_ext}` to `.{target}`"
                    ))),
                }
            })();

            match res {
                Ok(engine) => {
                    let out_bytes = entry_size(&dest);
                    if req.replace_original {
                        let _ = trash(&[src.clone()]);
                    }
                    let (saved_bytes, saved_pct) = pct_saved(orig_bytes, out_bytes);
                    TransformItemResultDto {
                        source: src_s,
                        output: Some(dest.to_string_lossy().to_string()),
                        original_bytes: orig_bytes,
                        output_bytes: out_bytes,
                        saved_bytes,
                        saved_pct,
                        engine,
                        skipped: false,
                        error: None,
                    }
                }
                Err(e) => {
                    let _ = fs::remove_file(&dest);
                    TransformItemResultDto {
                        source: src_s,
                        output: None,
                        original_bytes: orig_bytes,
                        output_bytes: orig_bytes,
                        saved_bytes: 0,
                        saved_pct: 0.0,
                        engine: String::new(),
                        skipped: false,
                        error: Some(e.to_string()),
                    }
                }
            }
        })
        .collect();

    Ok(summarize_batch(items, started))
}

pub fn compress_files(req: &CompressRequestDto) -> Result<TransformBatchResultDto, NeutronError> {
    if req.paths.is_empty() {
        return Err(NeutronError::Invalid("no source paths specified".into()));
    }
    let started = Instant::now();
    let resolved: Vec<PathBuf> = req.paths.iter().map(|s| expand_local(s)).collect();
    let mode = req.mode.trim().to_ascii_lowercase();
    let preset = req.preset.trim().to_ascii_lowercase();

    if mode == "archive" || resolved.iter().any(|p| p.is_dir()) {
        let fmt = req
            .archive_format
            .as_deref()
            .unwrap_or("zip")
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase();
        let first = &resolved[0];
        let parent = first.parent().unwrap_or_else(|| Path::new("."));
        let base_stem = if resolved.len() == 1 {
            if fmt == "br" || fmt == "gz" {
                first
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "archive".into())
            } else {
                source_stem(first)
            }
        } else {
            format!("Archive-{}", resolved.len())
        };
        let total_orig: u64 = resolved.iter().map(|p| entry_size(p)).sum();
        let (zip_l, gz_l, br_q) = compression_levels(&preset);

        let dest = unique_dest_with_suffix(parent, &base_stem, &fmt, None);
        let engine_res = match fmt.as_str() {
            "zip" => pack_zip(&resolved, &dest, zip_l),
            "tar.gz" | "tgz" => pack_tar_gz(&resolved, &dest, gz_l),
            "gz" if resolved.len() == 1 && first.is_file() => pack_gzip_file(first, &dest, gz_l),
            "br" if resolved.len() == 1 && first.is_file() => pack_brotli_file(first, &dest, br_q),
            "gz" | "br" => pack_tar_gz(&resolved, &dest, gz_l),
            other => Err(NeutronError::Invalid(format!(
                "unsupported archive format `{other}`"
            ))),
        };

        let item = match engine_res {
            Ok(engine) => {
                let out_bytes = entry_size(&dest);
                if req.keep_smaller_only && out_bytes >= total_orig {
                    let _ = fs::remove_file(&dest);
                    TransformItemResultDto {
                        source: first.to_string_lossy().to_string(),
                        output: None,
                        original_bytes: total_orig,
                        output_bytes: total_orig,
                        saved_bytes: 0,
                        saved_pct: 0.0,
                        engine,
                        skipped: true,
                        error: None,
                    }
                } else {
                    if req.replace_original {
                        let _ = trash(&resolved);
                    }
                    let (saved_bytes, saved_pct) = pct_saved(total_orig, out_bytes);
                    TransformItemResultDto {
                        source: first.to_string_lossy().to_string(),
                        output: Some(dest.to_string_lossy().to_string()),
                        original_bytes: total_orig,
                        output_bytes: out_bytes,
                        saved_bytes,
                        saved_pct,
                        engine,
                        skipped: false,
                        error: None,
                    }
                }
            }
            Err(e) => {
                let _ = fs::remove_file(&dest);
                TransformItemResultDto {
                    source: first.to_string_lossy().to_string(),
                    output: None,
                    original_bytes: total_orig,
                    output_bytes: total_orig,
                    saved_bytes: 0,
                    saved_pct: 0.0,
                    engine: String::new(),
                    skipped: false,
                    error: Some(e.to_string()),
                }
            }
        };
        return Ok(summarize_batch(vec![item], started));
    }

    let items: Vec<TransformItemResultDto> = resolved
        .par_iter()
        .map(|src| {
            shrink_single_file(
                src,
                &preset,
                req.quality,
                req.max_dimension,
                req.keep_smaller_only,
                req.replace_original,
            )
        })
        .collect();

    Ok(summarize_batch(items, started))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "neutron-transform-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_sample_png(path: &Path, w: u32, h: u32) {
        let mut buf = image::RgbImage::new(w, h);
        for (x, y, px) in buf.enumerate_pixels_mut() {
            *px = image::Rgb([
                ((x * 3 + y) % 255) as u8,
                ((x + y * 5) % 255) as u8,
                ((x ^ y) % 255) as u8,
            ]);
        }
        DynamicImage::ImageRgb8(buf)
            .save_with_format(path, ImageFormat::Png)
            .unwrap();
    }

    #[test]
    fn converts_images_in_parallel_and_resizes() {
        let dir = temp_dir("img-conv");
        let p1 = dir.join("photo1.png");
        let p2 = dir.join("photo2.png");
        make_sample_png(&p1, 200, 100);
        make_sample_png(&p2, 200, 100);

        let res = convert_files(&ConvertRequestDto {
            paths: vec![
                p1.to_string_lossy().into_owned(),
                p2.to_string_lossy().into_owned(),
            ],
            target_format: "jpg".into(),
            quality: Some(80),
            max_dimension: Some(100),
            replace_original: false,
        })
        .unwrap();

        assert_eq!(res.succeeded, 2);
        assert_eq!(res.failed, 0);
        let out1 = dir.join("photo1.jpg");
        assert!(out1.is_file());
        let dec = image::open(&out1).unwrap();
        assert_eq!(dec.dimensions(), (100, 50));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn converts_structured_data_csv_json_toml_yaml_md_html() {
        let dir = temp_dir("data-conv");
        let csv_p = dir.join("metrics.csv");
        fs::write(&csv_p, "name,score,ok\nalpha,98,true\nbeta,75,false\n").unwrap();

        for target in ["json", "toml", "yaml", "md", "html", "tsv", "jsonl"] {
            let r = convert_files(&ConvertRequestDto {
                paths: vec![csv_p.to_string_lossy().into_owned()],
                target_format: target.into(),
                quality: None,
                max_dimension: None,
                replace_original: false,
            })
            .unwrap();
            assert_eq!(r.succeeded, 1, "failed target {target}");
            assert!(Path::new(r.items[0].output.as_ref().unwrap()).is_file());
        }

        let json_p = dir.join("metrics.json");
        let back = convert_files(&ConvertRequestDto {
            paths: vec![json_p.to_string_lossy().into_owned()],
            target_format: "csv".into(),
            quality: None,
            max_dimension: None,
            replace_original: false,
        })
        .unwrap();
        assert_eq!(back.succeeded, 1);
        let csv_out = fs::read_to_string(back.items[0].output.as_ref().unwrap()).unwrap();
        assert!(csv_out.contains("alpha"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn smart_shrink_and_archive_compression_reduce_size() {
        let dir = temp_dir("compress");
        let bmp_p = dir.join("raw_frame.bmp");
        make_sample_png(&bmp_p.with_extension("png"), 180, 120);
        image::open(bmp_p.with_extension("png"))
            .unwrap()
            .save_with_format(&bmp_p, ImageFormat::Bmp)
            .unwrap();

        let json_p = dir.join("pretty.json");
        let big_json = serde_json::to_string_pretty(&serde_json::json!({
            "items": (0..80).map(|i| serde_json::json!({"id": i, "label": "hadron-item"})).collect::<Vec<_>>()
        }))
        .unwrap();
        fs::write(&json_p, &big_json).unwrap();

        let smart = compress_files(&CompressRequestDto {
            paths: vec![
                bmp_p.to_string_lossy().into_owned(),
                json_p.to_string_lossy().into_owned(),
            ],
            mode: "smart".into(),
            preset: "balanced".into(),
            archive_format: None,
            quality: Some(78),
            max_dimension: None,
            keep_smaller_only: true,
            replace_original: false,
        })
        .unwrap();

        assert_eq!(smart.succeeded, 2);
        assert!(smart.total_output_bytes < smart.total_original_bytes);
        assert!(dir.join("pretty.min.json").is_file());

        for fmt in ["zip", "tar.gz", "br", "gz"] {
            let ar = compress_files(&CompressRequestDto {
                paths: vec![json_p.to_string_lossy().into_owned()],
                mode: "archive".into(),
                preset: "max".into(),
                archive_format: Some(fmt.into()),
                quality: None,
                max_dimension: None,
                keep_smaller_only: true,
                replace_original: false,
            })
            .unwrap();
            assert_eq!(ar.succeeded, 1, "archive {fmt} failed");
            assert!(ar.total_output_bytes < ar.total_original_bytes);
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
