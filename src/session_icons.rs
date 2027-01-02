//! Optional, bounded sidecar for the last session. No source images or icon URLs.
use cef::*;
use ring::digest::{SHA256, digest};
use std::{collections::BTreeMap, io::Read, path::Path};

const FILE: &str = "last-session-icons";
const LIMIT: usize = 64;
const SIZES: [(f32, i32); 2] = [(1.0, 16), (2.0, 32)];
const RECORD: usize = 32 + (16 * 16 + 32 * 32) * 4;
type Key = [u8; 32];

pub fn key(url: &str) -> Key {
    digest(&SHA256, url.as_bytes()).as_ref().try_into().unwrap()
}

#[derive(Clone)]
pub struct Favicon {
    pub page: Key,
    pub image: Image,
}

#[derive(Default)]
pub struct Cache(BTreeMap<Key, Image>);

impl Cache {
    pub fn get(&self, url: &str) -> Option<Favicon> {
        if self.0.is_empty() {
            return None;
        }
        let page = key(url);
        self.0
            .get(&page)
            .cloned()
            .map(|image| Favicon { page, image })
    }

    pub fn remember(&mut self, icon: &Favicon, active: bool) {
        if active && self.0.len() == LIMIT && !self.0.contains_key(&icon.page) {
            self.0.pop_last();
        }
        if self.0.len() < LIMIT {
            self.0
                .entry(icon.page)
                .or_insert_with(|| icon.image.clone());
        }
    }

    pub fn load() -> Self {
        let Some(dir) = crate::startup::data_dir() else {
            return Self::default();
        };
        let Some(bytes) = read(dir) else {
            return Self::default();
        };
        let mut result = Self::default();
        for record in bytes.as_chunks::<RECORD>().0 {
            if let Some(image) = decode(&record[32..]) {
                result.0.insert(record[..32].try_into().unwrap(), image);
            }
        }
        result
    }

    pub fn save(&self, dir: &Path) {
        let mut bytes = Vec::with_capacity(self.0.len() * RECORD);
        for (page, image) in &self.0 {
            let pos = bytes.len();
            bytes.extend_from_slice(page);
            for (scale, size) in SIZES {
                let (mut w, mut h) = (0, 0);
                let Some(bitmap) = image.as_bitmap(
                    scale,
                    ColorType::RGBA_8888,
                    AlphaType::POSTMULTIPLIED,
                    Some(&mut w),
                    Some(&mut h),
                ) else {
                    break;
                };
                let len = (size * size * 4) as usize;
                if (w, h) != (size, size) || bitmap.size() != len {
                    break;
                }
                let mut buf = vec![0; len];
                if bitmap.data(Some(&mut buf), 0) != len {
                    break;
                }
                bytes.extend_from_slice(&buf);
            }
            if bytes.len() != pos + RECORD {
                bytes.truncate(pos);
            }
        }
        if bytes.is_empty() || !crate::startup::write_bytes(&dir.join(FILE), &bytes) {
            clear(dir);
        }
    }
}

fn read(dir: &Path) -> Option<Vec<u8>> {
    let file = std::fs::File::open(dir.join(FILE)).ok()?;
    let len = file.metadata().ok()?.len();
    if len == 0 || len > (LIMIT * RECORD) as u64 || !len.is_multiple_of(RECORD as u64) {
        return None;
    }
    let mut bytes = vec![0; len as usize];
    file.take(len).read_exact(&mut bytes).ok()?;
    Some(bytes)
}

fn decode(mut pixels: &[u8]) -> Option<Image> {
    let image = image_create()?;
    for (scale, size) in SIZES {
        let (bitmap, rest) = pixels.split_at((size * size * 4) as usize);
        if image.add_bitmap(
            scale,
            size,
            size,
            ColorType::RGBA_8888,
            AlphaType::POSTMULTIPLIED,
            Some(bitmap),
        ) == 0
        {
            return None;
        }
        pixels = rest;
    }
    Some(image)
}

pub fn clear(dir: &Path) -> bool {
    crate::startup::clear_file(&dir.join(FILE))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_icons_reject_partial_and_oversized_files() {
        let dir = std::env::temp_dir().join(format!("cm-icon-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        for len in [
            0,
            1,
            RECORD - 1,
            RECORD,
            RECORD * LIMIT,
            RECORD * (LIMIT + 1),
        ] {
            std::fs::write(dir.join(FILE), vec![0; len]).unwrap();
            assert_eq!(read(&dir).is_some(), len == RECORD || len == RECORD * LIMIT);
        }
        assert!(clear(&dir));
        std::fs::remove_dir(dir).unwrap();
    }
}
