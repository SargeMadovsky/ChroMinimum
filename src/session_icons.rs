//! Optional sidecar for the last session. No source images or icon URLs.
use cef::*;
use ring::digest::{SHA256, digest};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    path::Path,
};

const FILE: &str = "last-session-icons";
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

    pub fn remember(&mut self, icon: &Favicon) {
        self.0.insert(icon.page, icon.image.clone());
    }

    pub fn load<'a>(urls: impl Iterator<Item = &'a str>) -> Self {
        let Some(dir) = crate::startup::data_dir() else {
            return Self::default();
        };
        if !dir.join(FILE).is_file() {
            return Self::default();
        }
        let mut wanted: std::collections::BTreeSet<_> = urls.map(key).collect();
        let mut result = Self::default();
        let ok = read(dir, |record| {
            let page: Key = record[..32].try_into().unwrap();
            if wanted.remove(&page)
                && let Some(image) = decode(&record[32..])
            {
                result.0.insert(page, image);
            }
            !wanted.is_empty()
        });
        if ok.is_err() {
            return Self::default();
        }
        result
    }

    pub fn save(&self, dir: &Path) {
        if self.0.is_empty() {
            clear(dir);
            return;
        }
        crate::startup::write_stream(&dir.join(FILE), |file| {
            let mut bytes = Vec::with_capacity(RECORD);
            for (page, image) in &self.0 {
                bytes.clear();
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
                if bytes.len() == RECORD {
                    file.write_all(&bytes)?;
                }
            }
            Ok(())
        });
    }
}

fn read(dir: &Path, mut visit: impl FnMut(&[u8; RECORD]) -> bool) -> std::io::Result<()> {
    let mut file = std::fs::File::open(dir.join(FILE))?;
    let len = file.metadata()?.len();
    if len == 0 || !len.is_multiple_of(RECORD as u64) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut record = [0; RECORD];
    for _ in 0..len / RECORD as u64 {
        file.read_exact(&mut record)?;
        if !visit(&record) {
            break;
        }
    }
    Ok(())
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
    fn session_icons_stream_all_complete_records() {
        let dir = std::env::temp_dir().join(format!("cm-icon-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        for len in [0, 1, RECORD - 1, RECORD, RECORD * 64, RECORD * 129] {
            std::fs::write(dir.join(FILE), vec![0; len]).unwrap();
            let mut count = 0;
            let result = read(&dir, |_| {
                count += 1;
                true
            });
            assert_eq!(result.is_ok(), len >= RECORD);
            assert_eq!(count, len / RECORD);
        }
        assert!(clear(&dir));
        std::fs::remove_dir(dir).unwrap();
    }
}
