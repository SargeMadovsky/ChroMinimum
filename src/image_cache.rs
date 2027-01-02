//! Small per-thread caches for generated UI graphics, most recent entry last.
pub(crate) struct ImageCache<K, V, const N: usize>(Vec<(K, V)>);

impl<K: PartialEq, V: Clone, const N: usize> ImageCache<K, V, N> {
    pub const fn new() -> Self {
        assert!(N > 0);
        Self(Vec::new())
    }

    pub fn get(&mut self, key: &K) -> Option<V> {
        let index = self.0.iter().rposition(|(k, _)| k == key)?;
        self.0[index..].rotate_left(1);
        self.0.last().map(|(_, value)| value.clone())
    }

    pub fn insert(&mut self, key: K, value: V) {
        if let Some(index) = self.0.iter().position(|(k, _)| *k == key) {
            self.0.remove(index);
        } else if self.0.len() == N {
            self.0.remove(0);
        }
        self.0.push((key, value));
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overflow_only_evicts_the_least_recently_used_entry() {
        let mut cache = ImageCache::<_, _, 3>::new();
        for i in 1..=3 {
            cache.insert(i, i);
        }
        assert_eq!(cache.get(&1), Some(1));
        cache.insert(4, 4);
        assert_eq!(cache.get(&2), None);
        assert_eq!(cache.get(&3), Some(3));
        cache.insert(1, 10);
        assert_eq!(cache.get(&1), Some(10));
        assert_eq!(cache.get(&4), Some(4));
        cache.clear();
        assert!(cache.get(&1).is_none());
    }
}

#[cfg(test)]
#[test]
fn hot_images_survive_a_stream_of_one_off_variants() {
    fn compare<const N: usize>() {
        let mut old = Vec::new();
        let mut new = ImageCache::<_, _, N>::new();
        let (mut old_misses, mut new_misses) = (0, 0);
        for variant in N..N + 512 {
            for key in (0..8).chain(std::iter::once(variant)) {
                if !old.contains(&key) {
                    old_misses += 1;
                    if old.len() == N {
                        old.clear();
                    }
                    old.push(key);
                }
                if new.get(&key).is_none() {
                    new_misses += 1;
                    new.insert(key, key);
                }
            }
        }
        println!("capacity={N} old={old_misses} new={new_misses}");
        assert_eq!(new_misses, 520);
        assert!(new_misses < old_misses);
    }
    compare::<16>();
    compare::<64>();
    compare::<160>();
}
