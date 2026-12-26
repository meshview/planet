// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Óscar García Amor <ogarcia@connectical.com>

//! Answers kept ready, serialised and compressed.
//!
//! What the web shows only changes when the collector, a submission or the
//! cleanup writes, which is a few times an hour at most, while the map's
//! answer is megabytes of JSON. So each answer is built once per change of
//! the database's [fingerprint](crate::db::fingerprint), kept gzipped, and
//! served from memory until the next change; the few clients that do not take
//! gzip get it unpacked. Its ETag is the fingerprint, so a browser that already
//! has it gets a 304 and nothing else.

use super::error::ApiError;
use crate::db;
use axum::http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, ETAG, IF_NONE_MATCH, VARY,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use sqlx::SqlitePool;
use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

/// How long an answer is served after the data changed before it is built
/// again. A collection round writes once per instance, so the data changes
/// dozens of times in a minute; rebuilding the map's answer on each would be
/// work thrown away. A few seconds behind is nothing for data collected hours
/// apart.
pub const MIN_AGE: Duration = Duration::from_secs(10);

/// How much all the answers kept may take, compressed: past it, those not
/// asked for the longest are dropped. The pages ask for a handful, and a
/// client asking for endless variations, each of megabytes, must not grow the
/// memory with them.
const MAX_BYTES: usize = 32 * 1024 * 1024;

/// What an answer counts besides its body: its key, its tag and the map's own
/// room, so that small ones are not without end either.
const ENTRY_OVERHEAD: usize = 1024;

/// How many answers are built at once: the others wait, so that many asked
/// for together do not take many times the memory one does.
const BUILDING: usize = 2;

/// An answer, ready to send.
#[derive(Debug)]
pub struct Entry {
    built_at: Instant,
    etag: HeaderValue,
    gzip: Bytes,
}

impl Entry {
    /// Serialises and compresses a body, tagged with `tag`.
    pub fn new(json: Vec<u8>, tag: &str) -> Self {
        let mut encoder = GzEncoder::new(Vec::with_capacity(json.len() / 6), Compression::new(6));
        encoder.write_all(&json).expect("writing to memory");
        let gzip = encoder.finish().expect("writing to memory");
        Self {
            built_at: Instant::now(),
            etag: HeaderValue::from_str(&format!("\"{tag}\"")).expect("a hex tag"),
            gzip: Bytes::from(gzip),
        }
    }

    /// The answer for a request with these headers: a 304 if it already has
    /// this, else the body, gzipped if it takes gzip.
    pub fn respond(&self, request: &HeaderMap) -> Response {
        let mut headers = HeaderMap::new();
        headers.insert(ETAG, self.etag.clone());
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        headers.insert(VARY, HeaderValue::from_static("Accept-Encoding"));

        let matches = request
            .get(IF_NONE_MATCH)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| {
                value
                    .split(',')
                    .any(|tag| tag.trim().trim_start_matches("W/") == self.etag)
            });
        if matches {
            return (StatusCode::NOT_MODIFIED, headers).into_response();
        }

        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if accepts_gzip(request) {
            headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
            (headers, self.gzip.clone()).into_response()
        } else {
            let mut json = Vec::new();
            GzDecoder::new(&self.gzip[..])
                .read_to_end(&mut json)
                .expect("what was compressed here");
            (headers, json).into_response()
        }
    }

    fn size(&self) -> usize {
        self.gzip.len() + ENTRY_OVERHEAD
    }
}

fn accepts_gzip(request: &HeaderMap) -> bool {
    request
        .get_all(ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|coding| {
            let mut parts = coding.split(';');
            let name = parts.next().unwrap_or_default().trim();
            let refused = parts.any(|param| {
                let param = param.trim().replace(' ', "");
                param == "q=0" || param == "q=0.0" || param == "q=0.00" || param == "q=0.000"
            });
            (name.eq_ignore_ascii_case("gzip") || name == "*") && !refused
        })
}

/// An answer kept: the fingerprint it was built for, and when it was last
/// asked for.
#[derive(Debug)]
struct Kept {
    built_for: String,
    used_at: Instant,
    entry: Arc<Entry>,
}

/// The answers, by what was asked.
#[derive(Debug)]
pub struct ResponseCache {
    min_age: Duration,
    entries: Mutex<HashMap<String, Kept>>,
    building: Semaphore,
}

/// Drops the answers not asked for the longest until the rest, with one of
/// `room` more, fit in `max` bytes.
fn make_room(entries: &mut HashMap<String, Kept>, room: usize, max: usize) {
    let mut total: usize = entries
        .iter()
        .map(|(key, kept)| key.len() + kept.entry.size())
        .sum();
    while total + room > max {
        let Some(oldest) = entries
            .iter()
            .min_by_key(|(_, kept)| kept.used_at)
            .map(|(key, _)| key.clone())
        else {
            return;
        };
        if let Some(kept) = entries.remove(&oldest) {
            total -= oldest.len() + kept.entry.size();
        }
    }
}

impl Default for ResponseCache {
    fn default() -> Self {
        Self::with_min_age(MIN_AGE)
    }
}

impl ResponseCache {
    /// A cache that serves an answer for at least `min_age` after it is built,
    /// even if the data changed: see [`MIN_AGE`].
    pub fn with_min_age(min_age: Duration) -> Self {
        Self {
            min_age,
            entries: Mutex::new(HashMap::new()),
            building: Semaphore::new(BUILDING),
        }
    }

    /// Forgets every answer, for when this process itself changed the data
    /// and whoever changed it expects to see it at once.
    pub fn clear(&self) {
        self.entries.lock().expect("not poisoned").clear();
    }

    /// The answer kept for `key`, if it still holds.
    fn kept(&self, key: &str, fingerprint: &str) -> Option<Arc<Entry>> {
        self.entries
            .lock()
            .expect("not poisoned")
            .get_mut(key)
            .filter(|kept| {
                kept.built_for == fingerprint || kept.entry.built_at.elapsed() < self.min_age
            })
            .map(|kept| {
                kept.used_at = Instant::now();
                kept.entry.clone()
            })
    }

    /// Answers `key` from the cache if the database has not changed since it
    /// was built, or if it was built only moments ago, and builds it with
    /// `build` otherwise. An answer served after the data changed keeps its
    /// own tag, so a client is never told it is up to date with a tag that
    /// does not match what it has.
    ///
    /// `key` has to say everything the answer depends on besides the
    /// database: the route and its parameters. The current UTC date is added
    /// here, since the history and the trends are counted in days.
    pub async fn respond<F, Fut>(
        &self,
        pool: &SqlitePool,
        key: String,
        request: &HeaderMap,
        build: F,
    ) -> Result<Response, ApiError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Vec<u8>, ApiError>>,
    {
        let fingerprint = format!(
            "{}/{}",
            db::fingerprint(pool).await?,
            db::utc_date(crate::collector::unix_now())
        );
        let tag = {
            let mut hasher = DefaultHasher::new();
            fingerprint.hash(&mut hasher);
            key.hash(&mut hasher);
            format!("{:016x}", hasher.finish())
        };

        // Asked with the tag it already has, there is nothing to build.
        let current = HeaderValue::from_str(&format!("\"{tag}\"")).expect("a hex tag");
        if request
            .get(IF_NONE_MATCH)
            .is_some_and(|value| value == current)
        {
            let mut headers = HeaderMap::new();
            headers.insert(ETAG, current);
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            headers.insert(VARY, HeaderValue::from_static("Accept-Encoding"));
            return Ok((StatusCode::NOT_MODIFIED, headers).into_response());
        }

        if let Some(entry) = self.kept(&key, &fingerprint) {
            return Ok(entry.respond(request));
        }
        let _turn = self.building.acquire().await.expect("never closed");
        // Another may have built it while this one waited its turn.
        let entry = match self.kept(&key, &fingerprint) {
            Some(entry) => entry,
            None => {
                let json = build().await?;
                let entry = Arc::new(Entry::new(json, &tag));
                let mut entries = self.entries.lock().expect("not poisoned");
                entries.remove(&key);
                make_room(&mut entries, key.len() + entry.size(), MAX_BYTES);
                entries.insert(
                    key,
                    Kept {
                        built_for: fingerprint,
                        used_at: Instant::now(),
                        entry: entry.clone(),
                    },
                );
                entry
            }
        };
        Ok(entry.respond(request))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| (name.parse().unwrap(), HeaderValue::from_static(value)))
            .collect()
    }

    #[test]
    fn gzip_is_sent_only_to_those_that_take_it() {
        assert!(accepts_gzip(&headers(&[(
            "accept-encoding",
            "gzip, deflate, br"
        )])));
        assert!(accepts_gzip(&headers(&[(
            "accept-encoding",
            "br;q=1.0, gzip;q=0.8"
        )])));
        assert!(accepts_gzip(&headers(&[("accept-encoding", "*")])));
        assert!(!accepts_gzip(&headers(&[("accept-encoding", "gzip;q=0")])));
        assert!(!accepts_gzip(&headers(&[("accept-encoding", "identity")])));
        assert!(!accepts_gzip(&HeaderMap::new()));
    }

    #[tokio::test]
    async fn an_answer_is_the_same_with_gzip_or_without() {
        let json = br#"{"nodes":[1,2,3]}"#.to_vec();
        let entry = Entry::new(json.clone(), "abc");
        let plain = entry.respond(&HeaderMap::new());
        assert!(!plain.headers().contains_key(CONTENT_ENCODING));
        let body = axum::body::to_bytes(plain.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(body, json);
        let gzipped = entry.respond(&headers(&[("accept-encoding", "gzip")]));
        assert_eq!(gzipped.headers()[CONTENT_ENCODING], "gzip");
    }

    #[test]
    fn the_answers_not_asked_for_the_longest_make_room() {
        let start = Instant::now();
        let mut entries = HashMap::new();
        for (key, asked) in [("a", 3), ("b", 1), ("c", 2)] {
            entries.insert(
                key.to_string(),
                Kept {
                    built_for: String::new(),
                    used_at: start + Duration::from_secs(asked),
                    entry: Arc::new(Entry::new(b"{}".to_vec(), key)),
                },
            );
        }
        let one = 1 + entries["a"].entry.size();
        make_room(&mut entries, one, 4 * one);
        assert_eq!(entries.len(), 3);
        make_room(&mut entries, one, 3 * one);
        assert!(!entries.contains_key("b"));
        make_room(&mut entries, one, 2 * one);
        assert_eq!(entries.keys().collect::<Vec<_>>(), ["a"]);
        // One larger than all the room is kept alone.
        make_room(&mut entries, 9 * one, 3 * one);
        assert!(entries.is_empty());
    }

    #[test]
    fn an_entry_answers_304_to_its_own_tag() {
        let entry = Entry::new(b"{\"a\":1}".to_vec(), "abc");
        let fresh = entry.respond(&HeaderMap::new());
        assert_eq!(fresh.status(), StatusCode::OK);
        assert_eq!(fresh.headers()[ETAG], "\"abc\"");
        let again = entry.respond(&headers(&[("if-none-match", "W/\"abc\"")]));
        assert_eq!(again.status(), StatusCode::NOT_MODIFIED);
        let other = entry.respond(&headers(&[("if-none-match", "\"xyz\"")]));
        assert_eq!(other.status(), StatusCode::OK);
    }
}
