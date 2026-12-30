use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::io::{read_cstr, Reader};
use crate::vromfs::VromfsArchive;

pub const CLASS_GEOM_NODE_TREE: u32 = 0x56f8_1b6d;
pub const CLASS_DYN_MODEL: u32 = 0xb4b7_d9c4;
pub const CLASS_COLLISION: u32 = 0xace5_0000;
const GRP_HEADER_READ_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone)]
pub struct GrpResEntry {
    pub class_id: u32,
    pub offset: usize,
    pub res_id: u16,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct GrpHeaderIndex {
    pub entries: Vec<GrpResEntry>,
}

impl GrpHeaderIndex {
    /// Parse a `GRP2` or `GRP3` header (works both on full `.grp` files and `.grpcache.bin` slices).
    pub fn parse(data: &[u8]) -> Result<Self, String> {
        if data.len() < 64 {
            return Err("GRP2 header too short".into());
        }
        let magic = &data[0..4];
        if magic != b"GRP2" && magic != b"GRP3" {
            return Err(format!("Unsupported GRP magic: {:?}", magic));
        }
        let mut r = Reader::at(data, 16);
        let name_map_ptr = r.u32()? as usize;
        let name_count = r.u32()? as usize;
        r.skip(8)?; // pad / 64-bit high
        let res_table_ptr = r.u32()? as usize;
        let res_count = r.u32()? as usize;

        let mut names = Vec::with_capacity(name_count);
        for i in 0..name_count {
            let p = name_map_ptr + i * 4;
            if p + 4 > data.len() {
                names.push(String::new());
                continue;
            }
            let nofs = i32::from_le_bytes(data[p..p + 4].try_into().unwrap());
            if nofs >= 0 && (nofs as usize) < data.len() {
                names.push(read_cstr(data, nofs as usize));
            } else {
                names.push(String::new());
            }
        }

        let mut entries = Vec::with_capacity(res_count);
        for i in 0..res_count {
            let p = res_table_ptr + i * 12;
            if p + 12 > data.len() {
                break;
            }
            let class_id = u32::from_le_bytes(data[p..p + 4].try_into().unwrap());
            let offset = u32::from_le_bytes(data[p + 4..p + 8].try_into().unwrap()) as usize;
            let res_id = u16::from_le_bytes(data[p + 8..p + 10].try_into().unwrap());
            let name = names.get(res_id as usize).cloned().unwrap_or_default();
            entries.push(GrpResEntry {
                class_id,
                offset,
                res_id,
                name,
            });
        }
        Ok(Self { entries })
    }
}

/// Fast index mapping lowercase resource name (e.g. `t_72b_collision`, `t_72b`) -> `.grp` file path on disk.
pub struct GameResIndex {
    pub res_to_grp: HashMap<String, PathBuf>,
    pub grp_count: usize,
}

impl GameResIndex {
    pub fn build(game_dir: &Path) -> Result<Self, String> {
        let mut res_to_grp = HashMap::new();
        let mut grp_count = 0usize;

        // Stock packages carry a grp_hdr.vromfs.bin index. Launcher-mounted addon packages
        // (content/pkg_user/<mod>/res) instead contain raw .grp files, so index both layouts.
        for res_dir in collect_package_res_dirs(game_dir) {
            let hdr_path = res_dir.join("grp_hdr.vromfs.bin");
            if !hdr_path.is_file() {
                index_raw_grp_dir(&res_dir, &mut res_to_grp, &mut grp_count);
                continue;
            }
            let bytes = match fs::read(&hdr_path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let archive = match VromfsArchive::parse(&bytes) {
                Ok(a) => a,
                Err(_) => continue,
            };
            for (cache_name, cache_bytes) in &archive.files {
                if !cache_name.ends_with(".grpcache.bin") {
                    continue;
                }
                let rel_grp = cache_name.trim_end_matches("cache.bin");
                let grp_path = res_dir.join(rel_grp);
                if let Ok(idx) = GrpHeaderIndex::parse(cache_bytes) {
                    add_grp_entries(&grp_path, idx, &mut res_to_grp, &mut grp_count);
                }
            }
        }

        Ok(Self { res_to_grp, grp_count })
    }

    pub fn find_grp_for_res(&self, res_name_lower: &str) -> Option<&PathBuf> {
        self.res_to_grp.get(res_name_lower)
    }

    pub fn find_grp_for_model(&self, model: &str) -> Option<PathBuf> {
        let low = model.trim().to_lowercase();
        if let Some(p) = self.res_to_grp.get(&format!("{low}_collision")) {
            return Some(p.clone());
        }
        if let Some(p) = self.res_to_grp.get(&low) {
            return Some(p.clone());
        }
        None
    }
}

/// Package directories the game can mount resources from.
///
/// Stock packages live at `content/<pack>/res` and `content.hq/<pack>/res`.
/// Enable-mod mounting exposes each addon at `content/pkg_user/<mod>/res` (through a junction on
/// Windows), which is exactly one level below the stock layout.
fn collect_package_res_dirs(game_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    for root_name in ["content", "content.hq"] {
        let root = game_dir.join(root_name);
        let Ok(rd) = fs::read_dir(&root) else {
            continue;
        };
        for ent in rd.flatten() {
            let pkg_dir = ent.path();
            let direct_res = pkg_dir.join("res");
            if direct_res.is_dir() {
                dirs.push(direct_res);
            }
            let Ok(inner) = fs::read_dir(&pkg_dir) else {
                continue;
            };
            for sub in inner.flatten() {
                let sub_res = sub.path().join("res");
                if sub_res.is_dir() {
                    dirs.push(sub_res);
                }
            }
        }
    }
    dirs.sort();
    dirs.dedup();
    dirs
}

fn add_grp_entries(
    grp_path: &Path,
    idx: GrpHeaderIndex,
    res_to_grp: &mut HashMap<String, PathBuf>,
    grp_count: &mut usize,
) {
    *grp_count += 1;
    for e in idx.entries {
        if matches!(e.class_id, CLASS_COLLISION | CLASS_DYN_MODEL | CLASS_GEOM_NODE_TREE) && !e.name.is_empty() {
            res_to_grp.entry(e.name.to_lowercase()).or_insert_with(|| grp_path.to_path_buf());
        }
    }
}

fn index_raw_grp_dir(
    res_dir: &Path,
    res_to_grp: &mut HashMap<String, PathBuf>,
    grp_count: &mut usize,
) {
    let mut paths = Vec::new();
    let mut stack = vec![res_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let Ok(file_type) = ent.file_type() else {
                continue;
            };
            let path = ent.path();
            if file_type.is_dir() {
                stack.push(path);
            } else if file_type.is_file()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("grp"))
                    .unwrap_or(false)
            {
                paths.push(path);
            }
        }
    }
    paths.sort();
    for path in paths {
        let Ok(bytes) = read_grp_header(&path) else {
            continue;
        };
        if let Ok(idx) = GrpHeaderIndex::parse(&bytes) {
            add_grp_entries(&path, idx, res_to_grp, grp_count);
        }
    }
}

/// Read only the GRP header prefix when possible. Header tables are tiny in normal packages;
/// the fallback keeps unusually large headers working without loading multi-GB asset data.
fn read_grp_header(path: &Path) -> Result<Vec<u8>, String> {
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    let prefix_len = usize::try_from(file_len)
        .unwrap_or(usize::MAX)
        .min(GRP_HEADER_READ_BYTES);
    let mut prefix = vec![0u8; prefix_len];
    file.read_exact(&mut prefix).map_err(|e| e.to_string())?;
    if prefix_len == usize::try_from(file_len).unwrap_or(usize::MAX) || grp_header_complete(&prefix) {
        return Ok(prefix);
    }
    fs::read(path).map_err(|e| e.to_string())
}

/// True when a prefix contains every table and NUL-terminated name the header parser can touch.
fn grp_header_complete(data: &[u8]) -> bool {
    if data.len() < 64 {
        return false;
    }
    let magic = &data[0..4];
    if magic != b"GRP2" && magic != b"GRP3" {
        return false;
    }
    let u32_at = |offset: usize| -> Option<usize> {
        let raw: [u8; 4] = data.get(offset..offset + 4)?.try_into().ok()?;
        Some(u32::from_le_bytes(raw) as usize)
    };
    let (Some(name_map_ptr), Some(name_count), Some(res_table_ptr), Some(res_count)) =
        (u32_at(16), u32_at(20), u32_at(32), u32_at(36))
    else {
        return false;
    };
    let Some(name_table_end) = name_count
        .checked_mul(4)
        .and_then(|size| name_map_ptr.checked_add(size))
    else {
        return false;
    };
    let Some(res_table_end) = res_count
        .checked_mul(12)
        .and_then(|size| res_table_ptr.checked_add(size))
    else {
        return false;
    };
    if name_table_end > data.len() || res_table_end > data.len() {
        return false;
    }
    for i in 0..name_count {
        let Some(off_bytes) = data.get(name_map_ptr + i * 4..name_map_ptr + i * 4 + 4) else {
            return false;
        };
        let name_offset = i32::from_le_bytes(off_bytes.try_into().unwrap());
        if name_offset < 0 {
            continue;
        }
        let Some(tail) = data.get(name_offset as usize..) else {
            return false;
        };
        if !tail.contains(&0) {
            return false;
        }
    }
    true
}
