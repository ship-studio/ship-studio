//! # Live Tailwind Editor — source resolution & write-back
//!
//! The visual editor maps a clicked DOM element back to the exact `className`
//! string literal in source, then surgically rewrites that literal on commit.
//!
//! ## Why string search (not a build plugin)
//! Tailwind class strings reach the DOM verbatim in dev (no CSS-modules hashing,
//! no rewrite), so a clicked element's `class` attribute *is* the authored
//! `className`. We locate the source by searching the project for that exact
//! literal, then disambiguate repeated strings with element context (tag, text,
//! and the nearest ancestor whose class is unique-in-source). A custom Babel/SWC
//! plugin would be more precise, but Babel breaks `next/font` and an SWC plugin
//! needs WASM authoring + a Next-version floor — neither is worth it for v1.
//!
//! Only **static** string classNames are indexed; dynamic ones (`clsx(...)`,
//! props, interpolated template literals) never match a source literal and are
//! reported read-only. A class string that matches several identical source
//! literals is first narrowed by a verified React source hint when one is
//! available; otherwise it resolves to `Multi` — editable as a group (write all)
//! or one at a time — so the resolver never guesses a single wrong edit target.

use crate::commands::projects::detect_project_type;
use crate::errors::CommandError;
use crate::types::ProjectType;
use crate::utils::{classify_fs_error, validate_project_path, validate_workspace_path};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Source file extensions we index for class literals, by project shape. `.html`
/// is editable *source* only for a plain static-HTML project. In a JS-framework
/// project (Next, Astro, Svelte, …) the real source is `.tsx`/`.astro`/etc. and
/// any `.html` is an export or fixture (e.g. a Webflow export — easily megabytes
/// across many files); indexing it on every walk is pure cost and can stall the
/// resolver, so it's excluded there.
const SOURCE_EXTS_STATIC: &[&str] = &["tsx", "jsx", "astro", "liquid", "html"];
const SOURCE_EXTS_FRAMEWORK: &[&str] = &["tsx", "jsx", "astro", "liquid"];

/// The source extensions to index for `root`, including `.html` only for static
/// HTML projects. Cheap — `detect_project_type` is cached.
fn source_exts(root: &Path) -> &'static [&'static str] {
    match detect_project_type(root) {
        ProjectType::Statichtml => SOURCE_EXTS_STATIC,
        _ => SOURCE_EXTS_FRAMEWORK,
    }
}

/// Astro pages can render editable markup from imported `src/**/*.html` files
/// (`?raw` + `set:html`). Keep generated/export HTML outside `src/` excluded,
/// while making those authored fragments available to class, text, and image
/// source resolvers.
fn is_indexed_source_file(root: &Path, path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if source_exts(root).contains(&ext.as_str()) {
        return true;
    }
    if ext != "html" || detect_project_type(root) != ProjectType::Astro {
        return false;
    }
    path.strip_prefix(root)
        .ok()
        .and_then(|relative| relative.components().next())
        .is_some_and(|component| component.as_os_str() == "src")
}

/// Hash exact source bytes for the optimistic-concurrency guards shared by
/// element resolution and structural edits.
pub(crate) fn content_hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Class-bearing attribute names to scan, by file extension. React/JSX
/// (`.tsx`/`.jsx`) authors write `className`; Astro `.astro` templates use the
/// HTML `class` attribute, while React/Preact islands embedded in `.astro` still
/// use `className` — so Astro files scan for both. Shopify Liquid and plain
/// `.html` templates only ever use `class`.
fn attrs_for_ext(ext: &str) -> &'static [&'static str] {
    match ext {
        "astro" => &["className", "class"],
        "liquid" | "html" => &["class"],
        _ => &["className"],
    }
}

/// Same as [`attrs_for_ext`] but from a path/filename (uses the trailing extension).
pub(crate) fn attrs_for_path(file: &str) -> &'static [&'static str] {
    let ext = file.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    attrs_for_ext(&ext)
}

/// Signature of the clicked element, reported by the in-iframe selection script.
/// Fields are camelCase to match the script's `postMessage` payload verbatim.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementSignature {
    /// The element's exact `class` attribute (== authored className for static cases).
    pub class_name: String,
    /// Lowercased DOM tag name (e.g. "div", "section", "a").
    pub tag_name: String,
    /// Lowercased immediate DOM parent tag, used only for contextual authoring templates.
    #[serde(default)]
    pub parent_tag_name: Option<String>,
    /// Trimmed text content, if any (used to disambiguate repeated class strings).
    #[serde(default)]
    pub text: Option<String>,
    /// Ancestor class strings, nearest-first, used to anchor to a component/file.
    #[serde(default)]
    pub ancestor_classes: Vec<String>,
    /// Best-effort JSX source location reported by React's development fiber.
    /// This is a narrowing hint only: every write re-verifies the tag in source.
    #[serde(default)]
    pub source_file: Option<String>,
    #[serde(default)]
    pub source_line: Option<usize>,
    #[serde(default)]
    pub source_column: Option<usize>,
    /// Stable rendered element-index path from the preview DOM. Used as a
    /// conservative fallback for plain static HTML, where there is no React
    /// source hint to distinguish repeated class literals.
    #[serde(default)]
    pub dom_path: Option<String>,
    /// The element's raw `src` attribute (images) — the image-source resolver's
    /// search key when there's no class anchor.
    #[serde(default)]
    pub attr_src: Option<String>,
    /// Rendered image attributes used to distinguish classless source candidates
    /// when the renderer does not expose a source-map frame (for example Astro).
    #[serde(default)]
    pub attr_alt: Option<String>,
    #[serde(default)]
    pub attr_width: Option<String>,
    #[serde(default)]
    pub attr_height: Option<String>,
    #[serde(default)]
    pub attr_loading: Option<String>,
}

/// One source location of a className literal.
#[derive(Debug, Serialize, Deserialize, PartialEq, Clone)]
pub struct Location {
    /// Path relative to the project root, POSIX-style.
    pub file: String,
    /// 1-based line of the className literal's value.
    pub line: usize,
    /// 1-based column of the className literal's value.
    pub column: usize,
}

/// Result of resolving an element to a source location.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Resolution {
    /// A single confident source location was found.
    Resolved {
        /// Path relative to the project root, POSIX-style.
        file: String,
        /// 1-based line of the className literal's value.
        line: usize,
        /// 1-based column of the className literal's value.
        column: usize,
        /// The exact className string at that location (write-back's drift baseline).
        class_name: String,
        /// How the match was reached: "unique" | "tag" | "text" | "ancestor".
        confidence: String,
    },
    /// The class string matched multiple source literals we can't tell apart — all
    /// byte-identical, so it's still editable: write to all (default) or pick one.
    Multi {
        /// Every distinct source location with this class string.
        locations: Vec<Location>,
        /// The shared class string (identical at every location; the drift baseline).
        class_name: String,
    },
    /// The element has no class attribute at all — nothing to resolve or replace.
    /// Distinct from `ReadOnly` (a dynamic/computed class the editor mustn't touch):
    /// frontends offer the insert-a-class path (`insert_class_attr`) here instead
    /// of a dead end with a misleading "dynamic class" message.
    NoClass,
    /// No static source match — dynamic className, or a generated/runtime class.
    ReadOnly { reason: String },
}

/// One occurrence of a static `className="..."` literal found in source.
#[derive(Debug, Clone)]
struct Occurrence {
    class_name: String,
    /// Project-relative POSIX path.
    file: String,
    line: usize,
    column: usize,
    /// Lowercased nearest opening-tag identifier (soft signal; component tags
    /// like `Image` won't match the rendered DOM tag, so this never hard-filters).
    tag: String,
}

/// A located className literal within a single file, with byte range for surgical edits.
#[derive(Debug, Clone)]
pub(crate) struct Span {
    pub(crate) value: String,
    /// Byte offset of the first character inside the quotes.
    pub(crate) value_start: usize,
    /// Byte offset just past the last character inside the quotes.
    pub(crate) value_end: usize,
    pub(crate) line: usize,
    pub(crate) column: usize,
    pub(crate) tag: String,
}

/// Bytes that can extend an attribute/identifier name. Includes `-` so a needle
/// like `src` never matches inside `data-src=` (JSX identifiers can't contain `-`,
/// so this never rejects a real `className=`).
fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b == b'-'
}

/// React/JSX `className` only. Production callers use [`find_attr_spans`] with the
/// attribute set chosen by file extension; this thin wrapper keeps the className
/// unit tests terse.
#[cfg(test)]
fn find_classname_spans(src: &str) -> Vec<Span> {
    find_attr_spans(src, &["className"])
}

/// Find every static class string literal in a source file for the given attribute
/// names (`className` for JSX, plus `class` for Astro). Handles `attr="..."`,
/// `attr={"..."}`, single quotes, and backtick literals with no `${...}`
/// interpolation. Dynamic forms (`clsx(...)`, `class:list`, ternaries, variables)
/// are skipped — left unindexed → read-only. Hand-written rather than regex to
/// avoid catastrophic backtracking and an extra dependency.
///
/// Scanning `class` and `className` over the same source never double-counts: the
/// `=`-after-the-name check rejects the `class` prefix of a `className=` attribute
/// (the next char is `N`, not `=`), so each literal is found by exactly one needle.
pub(crate) fn find_attr_spans(src: &str, attrs: &[&str]) -> Vec<Span> {
    let bytes = src.as_bytes();
    let mut spans = Vec::new();
    let skip_ws = |mut k: usize| {
        while k < bytes.len() && (bytes[k] as char).is_whitespace() {
            k += 1;
        }
        k
    };

    for needle in attrs {
        let needle = *needle;
        let mut search_from = 0;
        while let Some(rel) = src[search_from..].find(needle) {
            let i = search_from + rel;
            search_from = i + needle.len();

            // Must be a standalone identifier (not `myClassName`, `setClassName`,
            // and for the `class` needle not `class Foo {}` / `classList`).
            if i > 0 && is_ident_byte(bytes[i - 1]) {
                continue;
            }

            let mut j = i + needle.len();
            j = skip_ws(j);
            if j >= bytes.len() || bytes[j] != b'=' {
                continue;
            }
            j = skip_ws(j + 1);
            // Optional JSXExpressionContainer wrapper: `={ "..." }`.
            if j < bytes.len() && bytes[j] == b'{' {
                j = skip_ws(j + 1);
            }
            if j >= bytes.len() {
                continue;
            }
            let quote = bytes[j];
            if quote != b'"' && quote != b'\'' && quote != b'`' {
                // Dynamic expression (clsx(...), a variable, cn(...)) — skip.
                continue;
            }
            let value_start = j + 1;
            // Find the matching closing quote. For " and ' there are effectively no
            // escaped quotes inside Tailwind class strings; for ` we also reject
            // interpolation.
            let mut k = value_start;
            let mut dynamic = false;
            while k < bytes.len() {
                let b = bytes[k];
                if quote == b'`' && b == b'$' && k + 1 < bytes.len() && bytes[k + 1] == b'{' {
                    dynamic = true;
                    break;
                }
                if b == quote {
                    break;
                }
                k += 1;
            }
            if dynamic || k >= bytes.len() || bytes[k] != quote {
                continue;
            }
            let value_end = k;
            let value = src[value_start..value_end].to_string();

            // 1-based line/column of value_start.
            let prefix = &src[..value_start];
            let line = prefix.bytes().filter(|&b| b == b'\n').count() + 1;
            let column = value_start - prefix.rfind('\n').map(|p| p + 1).unwrap_or(0) + 1;

            // Nearest opening tag before the attribute, for soft tag matching.
            let tag = nearest_tag(&src[..i]);

            spans.push(Span {
                value,
                value_start,
                value_end,
                line,
                column,
                tag,
            });
        }
    }
    // Multiple needles scan independently; keep source order for deterministic
    // resolution and write-back.
    spans.sort_by_key(|s| s.value_start);
    spans
}

/// Walk backwards to the nearest `<Identifier` and return it lowercased.
fn nearest_tag(prefix: &str) -> String {
    if let Some(lt) = prefix.rfind('<') {
        let after = &prefix[lt + 1..];
        let ident: String = after
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_')
            .collect();
        return ident.to_ascii_lowercase();
    }
    String::new()
}

/// Short-lived cache of the per-project className index, so rapid element clicks
/// don't rescan the whole project each time. A stale entry only risks a rejected
/// save (the write-back re-verifies the source literal), never a wrong edit —
/// explicit invalidation on our own edits plus a short TTL keep it fresh.
static INDEX_CACHE: std::sync::LazyLock<
    std::sync::Mutex<
        std::collections::HashMap<
            std::path::PathBuf,
            (std::time::Instant, std::sync::Arc<Vec<Occurrence>>),
        >,
    >,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
const INDEX_TTL: std::time::Duration = std::time::Duration::from_secs(10);

/// True when `token` appears as a whitespace-separated token in any indexed
/// class literal — the source half of the generated-class collision check
/// (see `edit_structure::generate_class`; stylesheets are the other half).
pub(crate) fn class_token_in_index(root: &Path, token: &str) -> bool {
    index_occurrences_cached(root)
        .iter()
        .any(|o| o.class_name.split_whitespace().any(|t| t == token))
}

/// The className index for `root`, from cache when fresh, else freshly built + stored.
fn index_occurrences_cached(root: &Path) -> std::sync::Arc<Vec<Occurrence>> {
    let key = root.to_path_buf();
    if let Ok(cache) = INDEX_CACHE.lock() {
        if let Some((at, idx)) = cache.get(&key) {
            if at.elapsed() < INDEX_TTL {
                return idx.clone();
            }
        }
    }
    let idx = std::sync::Arc::new(index_occurrences(root));
    if let Ok(mut cache) = INDEX_CACHE.lock() {
        cache.insert(key, (std::time::Instant::now(), idx.clone()));
    }
    idx
}

/// Drop the cached indexes for `root` after a write so the next resolve sees source.
pub(crate) fn invalidate_index_cache(root: &Path) {
    if let Ok(mut cache) = INDEX_CACHE.lock() {
        cache.remove(root);
    }
    if let Ok(mut cache) = TEXT_INDEX_CACHE.lock() {
        cache.remove(root);
    }
}

/// Index every static className occurrence under `root` (skips node_modules,
/// .next, .git, etc. via the `ignore` walker which also honors .gitignore).
fn index_occurrences(root: &Path) -> Vec<Occurrence> {
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(true)
        .build();
    for entry in walker.flatten() {
        let path = entry.path();
        if !is_indexed_source_file(root, path) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(path) else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        for span in find_attr_spans(&src, attrs_for_path(&rel)) {
            out.push(Occurrence {
                class_name: span.value,
                file: rel.clone(),
                line: span.line,
                column: span.column,
                tag: span.tag,
            });
        }
    }
    out
}

/// Distinct source literals, including siblings on the same line.
fn distinct_locs(cands: &[&Occurrence]) -> usize {
    let mut set = std::collections::HashSet::new();
    for c in cands {
        set.insert((c.file.as_str(), c.line, c.column));
    }
    set.len()
}

fn resolved(o: &Occurrence, confidence: &str) -> Resolution {
    Resolution::Resolved {
        file: o.file.clone(),
        line: o.line,
        column: o.column,
        class_name: o.class_name.clone(),
        confidence: confidence.to_string(),
    }
}

/// Core resolution logic, separated from the Tauri command for unit testing.
fn resolve(occurrences: &[Occurrence], sig: &ElementSignature) -> Resolution {
    // No class at all is its own state, not "dynamic": there's no literal to
    // match OR to rewrite, but a class can be *inserted* (`insert_class_attr`).
    if sig.class_name.trim().is_empty() {
        return Resolution::NoClass;
    }
    let exact: Vec<&Occurrence> = occurrences
        .iter()
        .filter(|o| o.class_name == sig.class_name)
        .collect();

    if exact.is_empty() {
        return Resolution::ReadOnly {
            reason: "These classes aren't a static string in source (dynamic or generated) — not editable in v1.".into(),
        };
    }
    if exact.len() == 1 {
        return resolved(exact[0], "unique");
    }

    // >1: narrow by tag (soft — only if it leaves candidates).
    let tag_filtered: Vec<&Occurrence> = exact
        .iter()
        .copied()
        .filter(|o| o.tag == sig.tag_name)
        .collect();
    let pool: Vec<&Occurrence> = if tag_filtered.is_empty() {
        exact.clone()
    } else {
        tag_filtered
    };
    if distinct_locs(&pool) == 1 {
        return resolved(pool[0], "tag");
    }

    // (Text-content disambiguation is a future rung — `sig.text` is captured but
    // not yet consulted; tag + ancestor anchoring already resolves ~78% on real
    // pages. See /tmp/resolver-accuracy.mjs harness.)

    // Ancestor anchor: nearest ancestor whose class is unique-in-source pins a
    // file; keep candidates in that file.
    for anc in &sig.ancestor_classes {
        let anc_occ: Vec<&Occurrence> = occurrences
            .iter()
            .filter(|o| &o.class_name == anc)
            .collect();
        if anc_occ.len() == 1 {
            let file = &anc_occ[0].file;
            let in_file: Vec<&Occurrence> =
                pool.iter().copied().filter(|o| &o.file == file).collect();
            if distinct_locs(&in_file) == 1 {
                return resolved(in_file[0], "ancestor");
            }
            // Anchored the file but still multiple lines — stop; ambiguous.
            break;
        }
    }

    // Multiple distinct source literals, all identical — editable as a group.
    let mut seen = std::collections::HashSet::new();
    let mut locations: Vec<Location> = Vec::new();
    for o in &pool {
        if seen.insert((o.file.clone(), o.line, o.column)) {
            locations.push(Location {
                file: o.file.clone(),
                line: o.line,
                column: o.column,
            });
        }
    }
    locations.sort_by(|a, b| {
        (a.file.as_str(), a.line, a.column).cmp(&(b.file.as_str(), b.line, b.column))
    });
    Resolution::Multi {
        locations,
        class_name: sig.class_name.clone(),
    }
}

/// Collapse every run of whitespace to a single space (for matching DOM text,
/// which is whitespace-collapsed, against multi-line JSX source).
fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Whether a browser source hint identifies this indexed project-relative file.
///
/// React's development stack normally reports a localhost URL (`/src/Card.tsx`),
/// while source-map entries can be project-relative, absolute paths, or `file:`
/// URLs. Only local/project-owned forms are accepted here. In particular, an
/// arbitrary remote URL that merely ends with `Card.tsx` must not be allowed to
/// pin an unrelated source file in this project.
fn source_hint_matches_file(root: &Path, hint: &str, file: &str) -> bool {
    let clean = hint.split('?').next().unwrap_or(hint);
    if let Ok(parsed) =
        url::Url::parse(clean).or_else(|_| url::Url::parse(&clean.replace(' ', "%20")))
    {
        match parsed.scheme() {
            "file" => {
                let Ok(path) = parsed.to_file_path() else {
                    return false;
                };
                let Ok(canon_root) = root.canonicalize() else {
                    return false;
                };
                let Ok(canon_file) = path.canonicalize() else {
                    return false;
                };
                let Ok(expected) = root.join(file).canonicalize() else {
                    return false;
                };
                return canon_file == expected && canon_file.starts_with(&canon_root);
            }
            "http" | "https" => {
                let Some(host) = parsed.host_str() else {
                    return false;
                };
                if !matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") {
                    return false;
                }
                let path = parsed.path().trim_start_matches('/').replace("%20", " ");
                return path == file || path.ends_with(&format!("/{file}"));
            }
            // Webpack's development stack can use this virtual scheme. It has
            // no filesystem authority, so only the exact indexed relative path
            // is accepted (never an arbitrary suffix).
            "webpack-internal" => {
                let path = parsed.path().trim_start_matches('/').replace("%20", " ");
                return path == file || path.strip_prefix("./") == Some(file);
            }
            _ => return false,
        }
    }

    let normalized = clean.replace("%20", " ").replace('\\', "/");
    if Path::new(&normalized).is_absolute() {
        let Ok(canon_root) = root.canonicalize() else {
            return false;
        };
        let Ok(canon_file) = Path::new(&normalized).canonicalize() else {
            return false;
        };
        let Ok(expected) = root.join(file).canonicalize() else {
            return false;
        };
        return canon_file.starts_with(&canon_root) && canon_file == expected;
    }
    normalized == file
}

/// Pin one of several identical class literals to the authored JSX/HTML span
/// reported by React's development source hint. The class and tag are checked
/// against the actual source span; the line is matched against the opening tag
/// first (the usual React JSX location), with the literal line as a safe
/// fallback for multiline attributes. If the frame lands inside the element's
/// markup, the unique innermost containing span is used. A source column is
/// used only to break a tie or reject a span, never to manufacture a match.
fn disambiguate_by_source_hint(
    root: &Path,
    occurrences: &[Occurrence],
    sig: &ElementSignature,
) -> Option<Resolution> {
    let (hint, source_line) = authored_source_hint(root, sig)?;
    let exact: Vec<&Occurrence> = occurrences
        .iter()
        .filter(|o| {
            o.class_name == sig.class_name
                && o.tag == sig.tag_name.to_ascii_lowercase()
                && source_hint_matches_file(root, &hint, &o.file)
        })
        .collect();
    if exact.is_empty() {
        return None;
    }

    let mut opening_line = Vec::new();
    let mut literal_line = Vec::new();
    let mut containing_span = Vec::new();
    let source_column = source_hint_column(sig);
    for occurrence in exact {
        let Ok(src) = std::fs::read_to_string(root.join(&occurrence.file)) else {
            continue;
        };
        // Re-find the exact literal so a stale index entry cannot influence the
        // source-hint decision, then derive the complete authored element span.
        let Some(span) = find_attr_spans(&src, attrs_for_path(&occurrence.file))
            .into_iter()
            .find(|s| {
                s.line == occurrence.line
                    && s.column == occurrence.column
                    && s.value == occurrence.class_name
                    && s.tag == occurrence.tag
            })
        else {
            continue;
        };
        let Some((start, end)) = element_span(&src, span.value_start) else {
            continue;
        };
        let open_line = line_col(&src, start).0;
        let open_column = line_col(&src, start).1;
        if open_line == source_line {
            opening_line.push((occurrence.file.clone(), span.line, span.column, open_column));
        }
        if occurrence.line == source_line {
            literal_line.push((occurrence.file.clone(), span.line, span.column, open_column));
        }
        // Some React/source-map frames point at an expression inside the JSX
        // element rather than at its opening tag. The class/tag/file checks
        // above already constrain the candidate; keep the additional pin only
        // when the reported source position is actually inside the candidate's
        // full markup span. If spans nest, the innermost one wins below.
        if source_position_in_span(&src, start, end, source_line, source_column) {
            containing_span.push((occurrence, start, end));
        }
    }

    // Prefer an exact source-column match at the opening tag. React columns are
    // 1-based in the selection payload and may point at the JSX callsite.
    let hinted_column = source_column;
    for candidates in [&opening_line, &literal_line] {
        if let Some(hinted_column) = hinted_column {
            let exact_column: Vec<_> = candidates
                .iter()
                .filter(|(_, _, literal_column, open_column)| {
                    *open_column == hinted_column || *literal_column == hinted_column
                })
                .collect();
            if let [(file, line, column, _)] = exact_column.as_slice() {
                return Some(Resolution::Resolved {
                    file: (*file).clone(),
                    line: *line,
                    column: *column,
                    class_name: sig.class_name.clone(),
                    confidence: "source".into(),
                });
            }
        }
        if candidates.len() == 1 {
            let (file, line, column, _) = &candidates[0];
            return Some(Resolution::Resolved {
                file: file.clone(),
                line: *line,
                column: *column,
                class_name: sig.class_name.clone(),
                confidence: "source".into(),
            });
        }
    }

    if !containing_span.is_empty() {
        let shortest = containing_span
            .iter()
            .map(|(_, start, end)| end.saturating_sub(*start))
            .min()?;
        let innermost: Vec<_> = containing_span
            .into_iter()
            .filter(|(_, start, end)| end.saturating_sub(*start) == shortest)
            .collect();
        if let [(occurrence, _, _)] = innermost.as_slice() {
            return Some(resolved(occurrence, "source"));
        }
    }
    None
}

/// Source-map frames preserve a useful authored line, but their column still
/// refers to generated output. Only trust a column when the frame itself
/// points at authored source.
fn source_hint_column(sig: &ElementSignature) -> Option<usize> {
    let source_file = sig.source_file.as_deref()?;
    let clean_source_file = source_file.split('?').next().unwrap_or(source_file);
    if clean_source_file.contains("/.next/") || clean_source_file.contains("/_next/") {
        return None;
    }
    sig.source_column
}

/// True when a source hint's line/column falls inside an element's complete
/// markup span. Columns are a narrowing signal only: if the browser omits one,
/// line containment is still useful, while a column outside the span rejects
/// the candidate rather than silently choosing a sibling on the same line.
pub(crate) fn source_position_in_span(
    src: &str,
    start: usize,
    end: usize,
    line: usize,
    column: Option<usize>,
) -> bool {
    if start >= end || line == 0 {
        return false;
    }
    let (start_line, start_column) = line_col(src, start);
    let (end_line, end_column) = line_col(src, end.saturating_sub(1));
    if line < start_line || line > end_line {
        return false;
    }
    let Some(column) = column else {
        return true;
    };
    if column == 0 {
        return false;
    }
    if line == start_line && column < start_column {
        return false;
    }
    if line == end_line && column > end_column {
        return false;
    }
    true
}

/// Pin one repeated class literal by the rendered element path reported by the
/// preview. Static HTML has no component source location, but its authored DOM
/// and rendered DOM share the same element-index path. Restrict this fallback
/// to `.html` sources: JSX/Astro templates can add or remove nodes at render
/// time, so treating their source tree as the rendered tree would be a guess.
fn disambiguate_by_dom_path(
    root: &Path,
    occurrences: &[Occurrence],
    sig: &ElementSignature,
) -> Option<Resolution> {
    let path = sig.dom_path.as_deref()?.trim();
    let mut matches = Vec::new();

    for occurrence in occurrences.iter().filter(|occurrence| {
        occurrence.file.ends_with(".html")
            && occurrence.class_name == sig.class_name
            && occurrence.tag == sig.tag_name.to_ascii_lowercase()
    }) {
        let Ok(src) = std::fs::read_to_string(root.join(&occurrence.file)) else {
            continue;
        };
        let Some(span) = find_attr_spans(&src, attrs_for_path(&occurrence.file))
            .into_iter()
            .find(|span| {
                span.line == occurrence.line
                    && span.column == occurrence.column
                    && span.value == occurrence.class_name
                    && span.tag == occurrence.tag
            })
        else {
            continue;
        };
        let Some((start, _)) = element_span(&src, span.value_start) else {
            continue;
        };
        if source_dom_path(&src, start).as_deref() == Some(path) {
            matches.push(occurrence);
        }
    }

    match matches.as_slice() {
        [only] => Some(resolved(only, "dom_path")),
        _ => None,
    }
}

/// A source element's rendered-style index path. The path deliberately mirrors
/// `ssDomPath` in `proxy/select_script.html`: each segment is the lowercased tag
/// and its zero-based index among all element siblings. The document `<html>`
/// node is omitted because the browser helper stops at `documentElement` too.
fn source_dom_path(src: &str, target_start: usize) -> Option<String> {
    #[derive(Debug)]
    struct OpenNode {
        name: String,
        path: String,
        next_child: usize,
    }

    let bytes = src.as_bytes();
    let mut nodes = Vec::new();
    let mut stack: Vec<OpenNode> = Vec::new();
    let mut root_index = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if src[i..].starts_with("<!--") {
            i = src[i..].find("-->").map(|end| i + end + 3)?;
            continue;
        }
        let Some(tag) = tag_at(src, i) else {
            i += 1;
            continue;
        };

        if tag.closing {
            if let Some(open_index) = stack.iter().rposition(|open| open.name == tag.name) {
                stack.truncate(open_index);
            }
            i = tag.end;
            continue;
        }

        let index = if let Some(parent) = stack.last_mut() {
            let index = parent.next_child;
            parent.next_child += 1;
            index
        } else {
            let index = root_index;
            root_index += 1;
            index
        };
        let path = if stack.is_empty() && tag.name == "html" {
            String::new()
        } else {
            let prefix = stack
                .last()
                .map(|open| open.path.as_str())
                .filter(|path| !path.is_empty())
                .map(|path| format!("{path}>"))
                .unwrap_or_default();
            format!("{prefix}{}:{index}", tag.name)
        };
        nodes.push((i, path.clone()));

        let raw_text = tag.name == "script" || tag.name == "style";
        if !tag.self_closing && !VOID_ELEMENTS.contains(&tag.name.as_str()) && !raw_text {
            stack.push(OpenNode {
                name: tag.name,
                path,
                next_child: 0,
            });
        } else if raw_text && !tag.self_closing {
            let close = format!("</{}", tag.name);
            let lower = src[tag.end..].to_ascii_lowercase();
            if let Some(relative) = lower.find(&close) {
                let close_start = tag.end + relative;
                i = tag_at(src, close_start)
                    .map(|closing| closing.end)
                    .unwrap_or(bytes.len());
                continue;
            }
        }
        i = tag.end;
    }

    nodes
        .into_iter()
        .find(|(start, _)| *start == target_start)
        .map(|(_, path)| path)
}

/// A unique ancestor must contain the candidate, not merely share its file.
/// This distinguishes empty containers in separate sections without assuming
/// rendered sibling order matches JSX (loops/components can change that order).
fn disambiguate_by_ancestor_span(
    root: &Path,
    occurrences: &[Occurrence],
    sig: &ElementSignature,
) -> Option<Resolution> {
    for ancestor in &sig.ancestor_classes {
        let anchors: Vec<_> = occurrences
            .iter()
            .filter(|o| &o.class_name == ancestor)
            .collect();
        let [anchor] = anchors.as_slice() else {
            continue;
        };
        let Ok(parent) = locate_instance_at(
            root,
            &anchor.file,
            anchor.line,
            ancestor,
            Some(anchor.column),
        ) else {
            continue;
        };
        let candidates: Vec<_> = occurrences
            .iter()
            .filter(|o| {
                o.file == anchor.file && o.class_name == sig.class_name && o.tag == sig.tag_name
            })
            .filter(|o| {
                locate_instance_at(root, &o.file, o.line, &o.class_name, Some(o.column))
                    .is_ok_and(|child| parent.start < child.start && child.end <= parent.end)
            })
            .collect();
        if let [only] = candidates.as_slice() {
            return Some(resolved(only, "ancestor_span"));
        }
        // A farther ancestor cannot distinguish siblings within this parent.
        if !candidates.is_empty() {
            return None;
        }
    }
    None
}

/// When several byte-identical className literals match (a shared utility string
/// on distinct elements), pin the one the user actually clicked using its text
/// content. The clicked element's text is unique to its source location even when
/// the className isn't, so reading each candidate's source and keeping the one
/// whose body contains that text resolves "edit just this element" precisely.
/// Returns a single `Resolved("text")` only on an unambiguous match — otherwise
/// `None`, leaving the `Multi` result (edit-all / pick-one) intact.
fn disambiguate_by_text(
    root: &Path,
    locations: &[Location],
    class_name: &str,
    text: &str,
) -> Option<Resolution> {
    let needle = normalize_ws(text).to_lowercase();
    // Too short to be distinctive (e.g. "More", "→") — don't risk a false pin.
    if needle.chars().count() < 8 {
        return None;
    }
    // Bound the DOM probe; normalize source markup before comparing it so
    // a container can match text spanning multiple children and CSS casing.
    let probe: String = needle.chars().take(60).collect();
    let mut matched: Vec<&Location> = Vec::new();
    for loc in locations {
        let Ok(instance) =
            locate_instance_at(root, &loc.file, loc.line, class_name, Some(loc.column))
        else {
            continue;
        };
        // Never borrow text from a following sibling or an attribute. The old
        // 30-line window made nearby elements match each other's content.
        let Some(open_end) = open_tag_end(&instance.src, instance.start + 1) else {
            continue;
        };
        if normalize_text(&instance.src[open_end + 1..instance.end]).contains(&probe) {
            matched.push(loc);
        }
    }
    match matched.as_slice() {
        [loc] => Some(Resolution::Resolved {
            file: loc.file.clone(),
            line: loc.line,
            column: loc.column,
            class_name: class_name.to_string(),
            confidence: "text".into(),
        }),
        _ => None,
    }
}

/// Resolve a clicked element to its source className location.
#[tauri::command]
#[tracing::instrument(skip(signature), fields(project = %project_path, tag = %signature.tag_name))]
pub async fn resolve_classname_source(
    project_path: String,
    signature: ElementSignature,
) -> Result<Resolution, CommandError> {
    let span = tracing::Span::current();
    tokio::task::spawn_blocking(move || {
        let _entered = span.enter();
        resolve_classname_source_blocking(project_path, signature)
    })
    .await
    .map_err(|error| CommandError::Other {
        message: format!("Editor source lookup task failed: {error}"),
    })?
}

fn resolve_classname_source_blocking(
    project_path: String,
    signature: ElementSignature,
) -> Result<Resolution, CommandError> {
    let root = validate_project_path(&project_path)?;
    let occurrences = index_occurrences_cached(&root);
    // A React development fiber gives us the authored JSX callsite for the
    // clicked runtime node. Verify that hint against the exact static class and
    // tag span before falling back to class/tag/ancestor heuristics; this is the
    // key distinction between two otherwise identical siblings.
    if let Some(pinned) = disambiguate_by_source_hint(&root, occurrences.as_slice(), &signature) {
        return Ok(pinned);
    }
    // Plain HTML has no React fiber/source-map hint. Its rendered DOM path is
    // still an exact identity when it maps to one authored source element.
    if let Some(pinned) = disambiguate_by_dom_path(&root, occurrences.as_slice(), &signature) {
        return Ok(pinned);
    }
    if let Some(pinned) = disambiguate_by_ancestor_span(&root, occurrences.as_slice(), &signature) {
        return Ok(pinned);
    }
    let resolution = resolve(occurrences.as_slice(), &signature);
    // Last rung: a shared className resolved to Multi can often still be pinned to
    // the clicked element by its (unique) text content — so "edit this element"
    // and "create a class from it" touch only that element, not its lookalikes.
    if let Resolution::Multi {
        locations,
        class_name,
    } = &resolution
    {
        if let Some(text) = signature.text.as_deref() {
            if let Some(pinned) = disambiguate_by_text(&root, locations, class_name, text) {
                return Ok(pinned);
            }
        }
    }
    Ok(resolution)
}

/// Surgically replace one className literal's value, after verifying the current
/// value still matches `old_class` (guards against the user having edited the
/// file directly since selection). Only the literal's value is touched; the rest
/// of the file — including formatting — is preserved byte-for-byte.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path, file = %file, line = line))]
pub fn apply_classname_edit(
    project_path: String,
    file: String,
    line: usize,
    old_class: String,
    new_class: String,
) -> Result<(), CommandError> {
    let root = validate_project_path(&project_path)?;
    let abs = root.join(&file);
    // Defense in depth: the edited file must stay inside the project.
    let canon_root = root.canonicalize().map_err(CommandError::from)?;
    let canon_file = abs.canonicalize().map_err(CommandError::from)?;
    if !canon_file.starts_with(&canon_root) {
        return Err(CommandError::Validation {
            field: "file".into(),
            reason: "edit target is outside the project".into(),
        });
    }

    let src = std::fs::read_to_string(&abs)
        .map_err(|e| classify_fs_error("open this file to edit it", &abs, &e))?;
    let span = find_attr_spans(&src, attrs_for_path(&file))
        .into_iter()
        .find(|s| s.line == line && s.value == old_class)
        .ok_or_else(|| CommandError::Validation {
            field: "old_class".into(),
            reason: "source no longer matches — reselect the element".into(),
        })?;

    let mut updated = String::with_capacity(src.len() + new_class.len());
    updated.push_str(&src[..span.value_start]);
    updated.push_str(&new_class);
    updated.push_str(&src[span.value_end..]);

    std::fs::write(&abs, updated)
        .map_err(|e| classify_fs_error("save your change to this file", &abs, &e))?;
    invalidate_index_cache(&root);
    Ok(())
}

/// Surgically replace one className literal at `file:line` if it still equals
/// `old_class`. Returns true if applied, false if the span no longer matches (drift)
/// or the file is missing/outside the project. Used by the multi-location write-back,
/// which skips stale spots rather than failing the whole batch.
fn try_replace_classname(
    root: &Path,
    canon_root: &Path,
    file: &str,
    line: usize,
    old_class: &str,
    new_class: &str,
) -> bool {
    let abs = root.join(file);
    let Ok(canon_file) = abs.canonicalize() else {
        return false;
    };
    if !canon_file.starts_with(canon_root) {
        return false;
    }
    let Ok(src) = std::fs::read_to_string(&abs) else {
        return false;
    };
    let Some(span) = find_attr_spans(&src, attrs_for_path(file))
        .into_iter()
        .find(|s| s.line == line && s.value == old_class)
    else {
        return false;
    };
    let mut updated = String::with_capacity(src.len() + new_class.len());
    updated.push_str(&src[..span.value_start]);
    updated.push_str(new_class);
    updated.push_str(&src[span.value_end..]);
    std::fs::write(&abs, updated).is_ok()
}

/// Apply the same className edit to several source locations at once (the "edit all
/// occurrences" path for a class string that appears in multiple places). Each spot
/// is verified against `old_class` independently; stale ones are skipped. Returns
/// how many were actually updated.
#[tauri::command]
#[tracing::instrument(skip(edits), fields(project = %project_path, count = edits.len()))]
pub fn apply_classname_edit_multi(
    project_path: String,
    edits: Vec<Location>,
    old_class: String,
    new_class: String,
) -> Result<usize, CommandError> {
    let root = validate_project_path(&project_path)?;
    let canon_root = root.canonicalize().map_err(CommandError::from)?;
    let applied = edits
        .iter()
        .filter(|e| {
            try_replace_classname(&root, &canon_root, &e.file, e.line, &old_class, &new_class)
        })
        .count();
    invalidate_index_cache(&root);
    Ok(applied)
}

// ───────────────────── Class attribute insertion ("Add class") ───────────────
//
// The resolver above anchors on an element's EXISTING static class literal, and
// the write-back can only replace a literal's bytes. An element with no class
// attribute therefore has nothing to anchor on and nothing to rewrite — which
// used to make unstyled elements structurally unstylable from the editor. This
// path locates the element's open tag by the signature's *other* signals — a
// unique-in-source ancestor class pins the file, the element's text content pins
// the tag — and INSERTS a fresh `className="…"` (JSX) / `class="…"` attribute
// right after the tag name. Zero or multiple confident candidates fail with a
// specific, actionable error; the editor never guesses an insert target.

/// A candidate open tag for class insertion: matches the clicked element's tag
/// name and is classless in the DOM (no class attribute, or a static empty one).
#[derive(Debug, Clone)]
struct InsertCandidate {
    /// Project-relative POSIX path.
    file: String,
    /// Byte offset just past the tag name — where ` class="…"` is spliced in.
    insert_at: usize,
    /// Existing empty static class literal to fill instead of inserting a
    /// duplicate attribute (`className=""` is classless in the DOM too).
    empty_value: Option<(usize, usize)>,
    /// 1-based line of the tag's `<`.
    line: usize,
}

/// Every open tag in `src` named `tag_name` (lowercased, like [`nearest_tag`])
/// that has no class handling, plus static empty class literals that can be
/// refilled. A dynamic `className={…}` is excluded: inserting a second class
/// attribute next to it would produce a duplicate-attribute bug, not a fix.
/// Comments are skipped wholesale so markup inside them can't become a target.
fn find_classless_tag_sites(
    src: &str,
    tag_name: &str,
) -> Vec<(usize, Option<(usize, usize)>, usize)> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if src[i..].starts_with("<!--") {
            match src[i..].find("-->") {
                Some(rel) => i += rel + 3,
                None => break,
            }
            continue;
        }
        let Some(t) = tag_at(src, i) else {
            i += 1;
            continue;
        };
        if t.closing || t.name != tag_name {
            i += 1;
            continue;
        }
        // The byte right after the name must end an identifier — this rejects a
        // member-expression component (`<Foo.Bar`) whose parsed name is only the
        // `foo` prefix. (`tag_at` names are ASCII, so byte length == char length.)
        let name_end = i + 1 + t.name.len();
        if !matches!(
            bytes.get(name_end),
            Some(b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'>')
        ) {
            i += 1;
            continue;
        }
        // The tag's real `>` — quote- AND `{…}`-aware, unlike `tag_at`'s, so an
        // arrow function in a handler (`onClick={() => a > b}`) can't truncate
        // the attribute scan below.
        let Some(gt) = open_tag_end(src, name_end) else {
            i += 1;
            continue;
        };
        let tag_slice = &src[i..gt + 1];
        if has_attr_name(tag_slice, "class") || has_attr_name(tag_slice, "className") {
            // Removing an element's final class leaves a static empty literal.
            // Treat it as classless and refill that value; dynamic/non-empty
            // attributes remain excluded so we never author a duplicate.
            let empty = find_attr_spans(tag_slice, &["class", "className"])
                .into_iter()
                .find(|span| span.value.trim().is_empty())
                .map(|span| (i + span.value_start, i + span.value_end));
            if let Some(value) = empty {
                out.push((name_end, Some(value), line_col(src, i).0));
            }
            i = gt + 1;
            continue;
        }
        out.push((name_end, None, line_col(src, i).0));
        i = gt + 1;
    }
    out
}

/// Every indexed source file under `root` as (project-relative POSIX path,
/// contents) — the same walk/filters the className index uses.
pub(crate) fn source_files(root: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(true)
        .build();
    for entry in walker.flatten() {
        let path = entry.path();
        if !is_indexed_source_file(root, path) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(path) else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        out.push((rel, src));
    }
    out
}

/// Decode one Base64-VLQ segment from a source-map mappings string.
fn decode_vlq(segment: &str) -> Option<Vec<i64>> {
    let digit = |b: u8| -> Option<i64> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as i64),
            b'a'..=b'z' => Some((b - b'a' + 26) as i64),
            b'0'..=b'9' => Some((b - b'0' + 52) as i64),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let bytes = segment.as_bytes();
    let mut values = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let (mut value, mut shift) = (0i64, 0u32);
        loop {
            let d = digit(*bytes.get(i)?)?;
            i += 1;
            value |= (d & 31) << shift;
            if d & 32 == 0 {
                break;
            }
            shift += 5;
            if shift > 60 {
                return None;
            }
        }
        let negative = value & 1 == 1;
        value >>= 1;
        values.push(if negative { -value } else { value });
    }
    Some(values)
}

/// Map a zero-based generated line/column through a regular or indexed v3 map.
fn source_map_position(
    map: &serde_json::Value,
    generated_line: usize,
    generated_column: usize,
) -> Option<(String, usize)> {
    if let Some(sections) = map.get("sections").and_then(|v| v.as_array()) {
        let mut chosen = None;
        for section in sections {
            let offset = section.get("offset")?;
            let line = offset.get("line")?.as_u64()? as usize;
            let column = offset.get("column")?.as_u64()? as usize;
            if (line, column) <= (generated_line, generated_column) {
                chosen = Some((section, line, column));
            } else {
                break;
            }
        }
        let (section, line, column) = chosen?;
        let relative_line = generated_line.checked_sub(line)?;
        let relative_column = if relative_line == 0 {
            generated_column.checked_sub(column)?
        } else {
            generated_column
        };
        return source_map_position(section.get("map")?, relative_line, relative_column);
    }

    let mappings = map.get("mappings")?.as_str()?;
    let sources = map.get("sources")?.as_array()?;
    let mut source_index = 0i64;
    let mut original_line = 0i64;
    let mut _original_column = 0i64;
    for (line_index, line) in mappings.split(';').enumerate() {
        let mut generated = 0i64;
        let mut best: Option<(i64, i64)> = None;
        for segment in line.split(',').filter(|s| !s.is_empty()) {
            let values = decode_vlq(segment)?;
            generated += *values.first()?;
            if values.len() >= 4 {
                source_index += values[1];
                original_line += values[2];
                _original_column += values[3];
                if line_index == generated_line && generated <= generated_column as i64 {
                    best = Some((source_index, original_line));
                }
            }
            if line_index == generated_line && generated > generated_column as i64 {
                break;
            }
        }
        if line_index == generated_line {
            let (source, line) = best?;
            let source = sources.get(usize::try_from(source).ok()?)?.as_str()?;
            return Some((source.to_string(), usize::try_from(line).ok()? + 1));
        }
    }
    None
}

fn file_url_path(value: &str) -> Option<PathBuf> {
    url::Url::parse(value).ok()?.to_file_path().ok()
}

fn next_generated_path(root: &Path, hint: &str) -> Option<PathBuf> {
    if hint.contains("/.next/") {
        return file_url_path(hint);
    }
    let parsed = url::Url::parse(hint).ok()?;
    let relative = parsed.path().strip_prefix("/_next/")?;
    // Next's public `/_next/static/...` URL maps to `.next/dev/static/...`
    // during `next dev`, but to `.next/static/...` in a production build.
    let next = root.join(".next");
    [next.join("dev").join(relative), next.join(relative)]
        .into_iter()
        .find(|path| path.is_file())
}

/// Resolve a browser source hint to a project-relative authored file and line.
/// Next/Turbopack server components expose a generated `.next` chunk; map that
/// verified project-owned file through its adjacent source map first.
fn authored_source_hint(root: &Path, sig: &ElementSignature) -> Option<(String, usize)> {
    let hint = sig.source_file.as_deref()?;
    let line = sig.source_line?;
    if hint.contains(".js") && (hint.contains("/.next/") || hint.contains("/_next/")) {
        let generated = next_generated_path(root, hint)?;
        let canonical_root = root.canonicalize().ok()?;
        let canonical_next = root.join(".next").canonicalize().ok()?;
        let canonical_generated = generated.canonicalize().ok()?;
        if !canonical_generated.starts_with(&canonical_next) {
            return None;
        }
        let mut map_name = canonical_generated.as_os_str().to_os_string();
        map_name.push(".map");
        let map_path = PathBuf::from(map_name);
        if std::fs::metadata(&map_path).ok()?.len() > 16 * 1024 * 1024 {
            return None;
        }
        let map: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(map_path).ok()?).ok()?;
        let (source, original_line) = source_map_position(
            &map,
            line.saturating_sub(1),
            sig.source_column.unwrap_or(1).saturating_sub(1),
        )?;
        let source_path = file_url_path(&source)
            .or_else(|| {
                source
                    .split_once("[project]/")
                    .map(|(_, rel)| canonical_root.join(rel))
            })
            .or_else(|| {
                Path::new(&source)
                    .is_absolute()
                    .then(|| PathBuf::from(&source))
            })?;
        let canonical_source = source_path.canonicalize().ok()?;
        let rel = canonical_source
            .strip_prefix(&canonical_root)
            .ok()?
            .to_string_lossy()
            .replace('\\', "/");
        return Some((rel, original_line));
    }

    let normalized = hint
        .split('?')
        .next()
        .unwrap_or(hint)
        .replace("%20", " ")
        .replace('\\', "/");
    Some((normalized, line))
}

/// The element's text as a bounded match probe (whitespace-normalized, first 60
/// chars), or None when it's too short to be distinctive — the same thresholds
/// [`disambiguate_by_text`] uses.
fn text_probe(text: Option<&str>) -> Option<String> {
    let needle = normalize_ws(text?);
    if needle.chars().count() < 8 {
        return None;
    }
    Some(needle.chars().take(60).collect())
}

/// True when `probe` appears in the (whitespace-normalized) window from the
/// candidate tag's line through a bounded look-ahead — i.e. the clicked element's
/// text sits in/near this tag's body.
fn probe_matches_at(src: &str, line: usize, probe: &str) -> bool {
    let lines: Vec<&str> = src.lines().collect();
    let start = line.saturating_sub(1);
    if start >= lines.len() {
        return false;
    }
    let end = (start + 30).min(lines.len());
    normalize_ws(&lines[start..end].join(" ")).contains(probe)
}

/// Locate the single open tag a class attribute should be inserted on, or fail
/// with a specific error saying exactly what was searched and why it's ambiguous.
///
/// Ladder (mirrors `resolve`'s philosophy — a unique match wins, ambiguity never
/// guesses): candidates are classless same-name tags; a unique-in-source ancestor
/// class narrows them to its file; the element's text content pins one tag.
fn locate_insert_site(
    root: &Path,
    occurrences: &[Occurrence],
    sig: &ElementSignature,
) -> Result<(InsertCandidate, String), CommandError> {
    let tag = sig.tag_name.trim().to_ascii_lowercase();
    if tag.is_empty() || !tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(CommandError::Validation {
            field: "signature".into(),
            reason: format!("`{}` isn't a valid element tag name.", sig.tag_name),
        });
    }

    let files = source_files(root);
    let mut all: Vec<InsertCandidate> = Vec::new();
    for (rel, src) in &files {
        for (insert_at, empty_value, line) in find_classless_tag_sites(src, &tag) {
            all.push(InsertCandidate {
                file: rel.clone(),
                insert_at,
                empty_value,
                line,
            });
        }
    }

    let src_of = |file: &str| -> &str {
        files
            .iter()
            .find(|(rel, _)| rel == file)
            .map(|(_, s)| s.as_str())
            .unwrap_or("")
    };
    let done = |c: &InsertCandidate| Ok((c.clone(), src_of(&c.file).to_string()));

    // Strongest hint: React's dev fiber gives us the JSX file+line for the exact
    // live node selected in the Elements tree. Match it only against indexed source
    // files and require one same-tag candidate on that exact line before trusting it.
    if let Some((normalized, line)) = authored_source_hint(root, sig) {
        let hinted: Vec<&InsertCandidate> = all
            .iter()
            .filter(|c| {
                c.line == line
                    && (normalized == c.file || normalized.ends_with(&format!("/{}", c.file)))
            })
            .collect();
        if let [only] = hinted.as_slice() {
            return done(only);
        }
    }

    // Ancestor anchor: the nearest ancestor whose class literal is unique in
    // source pins the component file the element was authored in.
    let anchor_file = sig.ancestor_classes.iter().find_map(|anc| {
        let occ: Vec<&Occurrence> = occurrences
            .iter()
            .filter(|o| &o.class_name == anc)
            .collect();
        (occ.len() == 1).then(|| occ[0].file.clone())
    });
    let anchored: Vec<&InsertCandidate> = match &anchor_file {
        Some(f) => all.iter().filter(|c| &c.file == f).collect(),
        None => Vec::new(),
    };
    let pool: Vec<&InsertCandidate> = if anchored.is_empty() {
        all.iter().collect()
    } else {
        anchored
    };

    if let [only] = pool.as_slice() {
        return done(only);
    }

    // Text anchor: the clicked element's text content near a candidate tag is the
    // strong per-element signal (same approach as `disambiguate_by_text`).
    let probe = text_probe(sig.text.as_deref());
    if let Some(probe) = &probe {
        let by_text: Vec<&InsertCandidate> = pool
            .iter()
            .copied()
            .filter(|c| probe_matches_at(src_of(&c.file), c.line, probe))
            .collect();
        if let [only] = by_text.as_slice() {
            return done(only);
        }
        // The ancestor may have pinned the wrong file (the element can live in a
        // child component) — retry the text anchor across every candidate.
        if pool.len() != all.len() {
            let by_text_all: Vec<&InsertCandidate> = all
                .iter()
                .filter(|c| probe_matches_at(src_of(&c.file), c.line, probe))
                .collect();
            if let [only] = by_text_all.as_slice() {
                return done(only);
            }
        }
    }

    // Zero or multiple confident candidates — report exactly what was searched.
    let text_note = match (&probe, &sig.text) {
        (Some(p), _) => format!(" and its text (\"{p}\") didn't pin exactly one"),
        (None, Some(t)) if !t.trim().is_empty() => {
            " and its text is too short to tell them apart".to_string()
        }
        _ => " and it has no text to tell them apart".to_string(),
    };
    if all.is_empty() {
        return Err(CommandError::Validation {
            field: "element".into(),
            reason: format!(
                "Couldn't find a <{tag}> without a class in source to add a class to — searched {} source file(s). \
                 It may be rendered by a component under a different tag name, or its markup may be generated. \
                 Add a class to it in code once, then the editor can manage it.",
                files.len()
            ),
        });
    }
    let mut seen_files: Vec<&str> = Vec::new();
    for c in &pool {
        if !seen_files.contains(&c.file.as_str()) {
            seen_files.push(&c.file);
        }
    }
    let shown = seen_files
        .iter()
        .take(4)
        .copied()
        .collect::<Vec<_>>()
        .join(", ");
    let more = seen_files.len().saturating_sub(4);
    let file_list = if more > 0 {
        format!("{shown}, +{more} more")
    } else {
        shown
    };
    Err(CommandError::Validation {
        field: "element".into(),
        reason: format!(
            "Couldn't tell which <{tag}> in source to add the class to — {} classless <{tag}> tag(s) matched in {file_list}{text_note}. \
             Add a class to it in code once, then the editor can manage it.",
            pool.len()
        ),
    })
}

/// Class values are spliced into a fresh quoted attribute, so anything that could
/// terminate the quote or read as markup/JSX is rejected outright.
fn invalid_class_value(s: &str) -> bool {
    s.trim().is_empty()
        || s.chars()
            .any(|c| matches!(c, '"' | '\'' | '`' | '<' | '>' | '{' | '}' | '\\') || c.is_control())
}

/// Splice ` className="…"`/` class="…"` into `src` at the candidate's insert
/// offset, write the file, and return the new literal's location. The attribute
/// name follows the file type (JSX authors `className`; Astro/HTML/Liquid/Vue/
/// Svelte use `class`) and the quote style follows the file's dominant one.
fn write_class_attr_insert(
    root: &Path,
    cand: &InsertCandidate,
    src: &str,
    new_class: &str,
) -> Result<Location, CommandError> {
    if let Some((start, end)) = cand.empty_value {
        let mut updated = String::with_capacity(src.len() + new_class.len());
        updated.push_str(&src[..start]);
        updated.push_str(new_class);
        updated.push_str(&src[end..]);
        std::fs::write(root.join(&cand.file), &updated).map_err(CommandError::from)?;
        invalidate_index_cache(root);
        let (line, column) = line_col(&updated, start);
        return Ok(Location {
            file: cand.file.clone(),
            line,
            column,
        });
    }
    let ext = cand
        .file
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let attr = if ext == "tsx" || ext == "jsx" {
        "className"
    } else {
        "class"
    };
    // Match the file's quoting style: single quotes only when they clearly dominate.
    let quote = if src.matches("='").count() > src.matches("=\"").count() {
        '\''
    } else {
        '"'
    };
    let inserted = format!(" {attr}={quote}{new_class}{quote}");
    let mut updated = String::with_capacity(src.len() + inserted.len());
    updated.push_str(&src[..cand.insert_at]);
    updated.push_str(&inserted);
    updated.push_str(&src[cand.insert_at..]);

    let abs = root.join(&cand.file);
    std::fs::write(&abs, &updated)
        .map_err(|e| classify_fs_error("save your change to this file", &abs, &e))?;
    invalidate_index_cache(root);

    // 1-based line/column of the inserted literal's value in the updated file.
    let value_start = cand.insert_at + 1 + attr.len() + 2; // space + attr + `="`
    let (line, column) = line_col(&updated, value_start);
    Ok(Location {
        file: cand.file.clone(),
        line,
        column,
    })
}

/// Insert a `class`/`className` attribute on an element that has NO class in
/// source — the "Add class" path for unstyled elements, which the replace-only
/// write-back can't serve. Locates the open tag via ancestor-file + text
/// anchoring and fails with a specific error rather than guess when zero or
/// multiple tags match. Returns the inserted literal's location.
#[tauri::command]
#[tracing::instrument(skip(signature), fields(project = %project_path, tag = %signature.tag_name))]
pub fn insert_class_attr(
    project_path: String,
    signature: ElementSignature,
    new_class: String,
) -> Result<Location, CommandError> {
    if invalid_class_value(&new_class) {
        return Err(CommandError::Validation {
            field: "new_class".into(),
            reason: "Class names can't be empty or contain quotes, braces, backslashes, or angle brackets.".into(),
        });
    }
    let root = validate_project_path(&project_path)?;
    let occurrences = index_occurrences_cached(&root);
    let (cand, src) = locate_insert_site(&root, occurrences.as_slice(), &signature)?;
    write_class_attr_insert(&root, &cand, &src, &new_class)
}

// ───────────────────────────── Text content ─────────────────────────────────
//
// Live text editing rides on the same select → resolve → write-back rails as class
// editing. We reuse class resolution as the *anchor*: once an element's className
// pins a single source location, the static text run inside that tag is the thing
// we edit. There's no Multi rung in v1 — repeated elements (a `.map`) usually carry
// per-instance copy, so "edit all" would clobber real text; we offer text editing
// only when the class resolves to one confident location.

/// Resolution of an element's text content to its source literal.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TextResolution {
    /// A single static text run was found and is editable.
    Resolved {
        /// Path relative to the project root, POSIX-style.
        file: String,
        /// 1-based line of the trimmed text run.
        line: usize,
        /// 1-based column of the trimmed text run.
        column: usize,
        /// Current static text (trimmed) — the write-back's drift baseline.
        text: String,
        /// How the underlying element was reached: "unique" | "tag" | "ancestor".
        confidence: String,
    },
    /// The text isn't a plain editable string (dynamic, mixed, or ambiguous element).
    ReadOnly { reason: String },
}

/// A located static text run between an opening tag's `>` and its `</`. The run may
/// contain `<br>` line breaks (kept verbatim in `value`); any other nested element
/// or a `{…}` expression disqualifies it.
#[derive(Debug, Clone)]
struct TextSpan {
    /// Trimmed text — what the user edits (may contain `<br />`).
    value: String,
    /// Byte offset of the first non-whitespace text character.
    value_start: usize,
    /// Byte offset just past the last non-whitespace text character.
    value_end: usize,
    line: usize,
    column: usize,
    /// Lowercased enclosing tag name (for content-search disambiguation).
    tag: String,
}

/// 1-based (line, column) of a byte offset in `src`.
fn line_col(src: &str, byte: usize) -> (usize, usize) {
    let prefix = &src[..byte];
    let line = prefix.bytes().filter(|&b| b == b'\n').count() + 1;
    let column = byte - prefix.rfind('\n').map(|p| p + 1).unwrap_or(0) + 1;
    (line, column)
}

/// Inline elements allowed inside editable text — `<br>` for line breaks plus the
/// formatting tags the rich-text toolbar can apply. Anything else (a `<div>`, an
/// `<img>`, a component) makes the content non-editable (mixed).
const INLINE_TAGS: &[&str] = &[
    "br", "a", "b", "i", "em", "strong", "span", "code", "sub", "sup", "mark", "small", "u",
];

/// A parsed tag starting at some `<`.
struct TagInfo {
    /// Lowercased tag name.
    name: String,
    /// Byte offset just past the tag's `>`.
    end: usize,
    /// `</name>` rather than `<name>`.
    closing: bool,
    /// `<name/>` (or void) — opens and closes in one.
    self_closing: bool,
}

/// Parse the tag beginning at byte `at` (which must be `<`). The closing `>` is
/// found quote-aware, so a `>` inside an attribute value (`<a title="a > b">`)
/// doesn't truncate the tag. None if it isn't a well-formed tag start.
fn tag_at(src: &str, at: usize) -> Option<TagInfo> {
    let bytes = src.as_bytes();
    if bytes.get(at) != Some(&b'<') {
        return None;
    }
    let mut i = at + 1;
    let closing = bytes.get(i) == Some(&b'/');
    if closing {
        i += 1;
    }
    let name_start = i;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
        i += 1;
    }
    if i == name_start {
        return None; // not a tag (e.g. `<` in text — but JSX text rarely has bare `<`)
    }
    let name = src[name_start..i].to_ascii_lowercase();
    // Find the tag's `>`, skipping any inside quoted attribute values.
    let mut k = i;
    let mut quote: u8 = 0;
    let mut gt = None;
    while k < bytes.len() {
        let b = bytes[k];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            gt = Some(k);
            break;
        }
        k += 1;
    }
    let gt = gt?;
    let self_closing = gt > 0 && bytes[gt - 1] == b'/';
    Some(TagInfo {
        name,
        end: gt + 1,
        closing,
        self_closing,
    })
}

/// Scan an element's inner content starting at `run_start` (just past the opening
/// tag's `>`). Returns the trimmed inner (text plus any allowed inline markup) and
/// its byte bounds. Tracks inline-tag nesting so a `</strong>` doesn't end the run
/// early — only a closing tag at depth 0 (the element's own) does. Returns None for
/// empty runs, dynamic text (`{…}`), or any disallowed nested element (mixed content).
/// If a JSX expression beginning at `{` (byte `at`) is a pure string literal —
/// `{" "}`, `{'text'}`, `` {`text`} `` with no `${…}` interpolation — return the byte
/// just past its `}`. These render to static text, so they don't disqualify a run.
/// None for any other expression (variable, call, interpolation).
fn string_expr_end(src: &str, at: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = at + 1;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    let q = *bytes.get(i)?;
    if q != b'"' && q != b'\'' && q != b'`' {
        return None;
    }
    i += 1;
    let mut closed = false;
    while i < bytes.len() {
        let b = bytes[i];
        if q == b'`' && b == b'$' && bytes.get(i + 1) == Some(&b'{') {
            return None; // template interpolation — dynamic
        }
        if b == b'\\' {
            i += 2;
            continue;
        }
        if b == q {
            i += 1;
            closed = true;
            break;
        }
        i += 1;
    }
    if !closed {
        return None;
    }
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    (bytes.get(i) == Some(&b'}')).then_some(i + 1)
}

fn scan_inner(src: &str, run_start: usize) -> Option<(String, usize, usize)> {
    let bytes = src.as_bytes();
    let mut j = run_start;
    let mut depth: i32 = 0;
    // Top-level (depth-0) element count and whether there's any direct text — a run
    // with several element children and no direct text is a layout container (e.g. a
    // flex row of buttons), not a text block, so it's not editable as one run.
    let mut top_elems = 0usize;
    let mut top_text = false;
    loop {
        if j >= bytes.len() {
            return None; // unterminated
        }
        match bytes[j] {
            b'{' => match string_expr_end(src, j) {
                Some(end) => j = end, // a string-literal expression like {" "} — static
                None => return None,  // a real (dynamic) expression
            },
            b'<' => {
                let t = tag_at(src, j)?; // unparseable `<` → bail (treat as non-text)
                if t.closing {
                    if depth == 0 {
                        break; // closes the element we're scanning — end of content
                    }
                    depth -= 1; // closes a nested inline tag
                } else {
                    if !INLINE_TAGS.contains(&t.name.as_str()) {
                        return None; // a block/other element → mixed content
                    }
                    if src[j..t.end].contains('{') {
                        return None; // dynamic attribute (e.g. <a href={url}>) — not static
                    }
                    if depth == 0 && t.name != "br" {
                        top_elems += 1;
                    }
                    if t.name != "br" && !t.self_closing {
                        depth += 1;
                    }
                }
                j = t.end;
            }
            b' ' | b'\t' | b'\n' | b'\r' => j += 1,
            _ => {
                if depth == 0 {
                    top_text = true;
                }
                j += 1;
            }
        }
    }
    if top_elems >= 2 && !top_text {
        return None; // layout container, not a text element
    }
    let run = &src[run_start..j];
    let trimmed = run.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lead = run.len() - run.trim_start().len();
    let value_start = run_start + lead;
    let value_end = value_start + trimmed.len();
    Some((trimmed.to_string(), value_start, value_end))
}

/// Starting just after a className value's closing quote, find the opening tag's
/// real `>` — skipping `>` inside attribute strings and `{…}` expressions (e.g.
/// `style={{}}`, `onClick={() => a > b}`) — then read the static text run after it.
/// None for self-closing tags or non-editable content (see [`scan_inner`]).
fn text_run_in_tag(src: &str, after_quote: usize) -> Option<TextSpan> {
    let bytes = src.as_bytes();
    let mut i = after_quote;
    let mut in_str: u8 = 0; // the quote char while inside an attribute string, else 0
    let mut depth: i32 = 0; // `{…}` expression depth within the opening tag
    let mut gt: Option<usize> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str != 0 {
            if b == in_str {
                in_str = 0;
            }
        } else if b == b'"' || b == b'\'' || b == b'`' {
            in_str = b;
        } else if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth = (depth - 1).max(0);
        } else if depth == 0 {
            if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                return None; // self-closing — no children
            }
            if b == b'>' {
                gt = Some(i);
                break;
            }
        }
        i += 1;
    }
    let gt = gt?;
    let (value, value_start, value_end) = scan_inner(src, gt + 1)?;
    let (line, column) = line_col(src, value_start);
    Some(TextSpan {
        value,
        value_start,
        value_end,
        line,
        column,
        tag: String::new(),
    })
}

/// Every static text run in a file (text between `>` and `</`, `<br>` allowed). Powers
/// both the content-search index and the write-back's re-locate by (line, value). A
/// stray `>` inside an expression can yield a spurious entry, but callers match on
/// exact (line, value) and re-verify, so a false span never drives a wrong edit.
fn find_text_spans(src: &str) -> Vec<TextSpan> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'>' {
            i += 1;
            continue;
        }
        if let Some((value, value_start, value_end)) = scan_inner(src, i + 1) {
            let (line, column) = line_col(src, value_start);
            let tag = nearest_tag(&src[..i]);
            out.push(TextSpan {
                value,
                value_start,
                value_end,
                line,
                column,
                tag,
            });
            i = value_end;
        } else {
            i += 1;
        }
    }
    out
}

/// One static text run found in source, with a normalized key for content matching.
#[derive(Debug, Clone)]
struct TextOccurrence {
    /// Raw source text (may contain `<br />`) — the write-back's drift baseline.
    value: String,
    /// Match key: `<br>`→space, whitespace-collapsed, lowercased. Lets a DOM element's
    /// rendered text (innerText: `<br>`→newline, CSS text-transform applied) match the
    /// source literal regardless of casing or wrapping.
    norm: String,
    /// Project-relative POSIX path.
    file: String,
    line: usize,
    column: usize,
    /// Lowercased enclosing tag name.
    tag: String,
}

/// Replace every tag in `s` (`<br>`, `<strong>`, `</a>`, …) with a single space,
/// leaving text content intact. Used to derive a plain-text match key.
fn strip_tags(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let (mut i, mut seg) = (0usize, 0usize);
    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let Some(t) = tag_at(s, i) {
                out.push_str(&s[seg..i]);
                out.push(' ');
                i = t.end;
                seg = t.end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[seg..]);
    out
}

/// Normalize text for content matching: strip tags→space, collapse all whitespace,
/// trim, lowercase. Applied to both the element's innerText and each source literal so
/// inline formatting, line breaks, and CSS text-transform don't defeat the match.
/// Replace pure string-literal JSX expressions (`{" "}`, `{'x'}`) with their inner
/// text, so source matches the rendered DOM. Other `{…}` are left as-is. Copies
/// slices (UTF-8 safe); `{` only ever appears as a standalone ASCII byte.
fn replace_string_exprs(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let (mut i, mut seg) = (0usize, 0usize);
    while i < bytes.len() {
        if bytes[i] == b'{' {
            if let Some(end) = string_expr_end(s, i) {
                out.push_str(&s[seg..i]);
                let inner = &s[i..end];
                if let (Some(a), Some(b)) =
                    (inner.find(['"', '\'', '`']), inner.rfind(['"', '\'', '`']))
                {
                    if b > a {
                        out.push_str(&inner[a + 1..b]);
                    }
                }
                i = end;
                seg = end;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&s[seg..]);
    out
}

/// Decode the handful of HTML entities common in prose so encoded source matches the
/// rendered DOM (innerText gives the real character). Covers named essentials plus
/// numeric (`&#8212;`). Copies slices (UTF-8 safe).
fn decode_entities(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let (mut i, mut seg) = (0usize, 0usize);
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi) = s[i..].find(';').map(|p| i + p) {
                if semi - i <= 10 {
                    let ch = match &s[i + 1..semi] {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" | "#39" => Some('\''),
                        "nbsp" | "#160" => Some(' '),
                        "mdash" | "#8212" => Some('—'),
                        "ndash" | "#8211" => Some('–'),
                        "hellip" | "#8230" => Some('…'),
                        "rsquo" | "#8217" => Some('’'),
                        "lsquo" | "#8216" => Some('‘'),
                        "rdquo" | "#8221" => Some('”'),
                        "ldquo" | "#8220" => Some('“'),
                        "copy" => Some('©'),
                        "reg" => Some('®'),
                        "trade" => Some('™'),
                        "deg" => Some('°'),
                        ent => ent
                            .strip_prefix('#')
                            .and_then(|n| n.parse::<u32>().ok())
                            .and_then(char::from_u32),
                    };
                    if let Some(c) = ch {
                        out.push_str(&s[seg..i]);
                        out.push(c);
                        i = semi + 1;
                        seg = i;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out.push_str(&s[seg..]);
    out
}

/// Normalize text for content matching: decode string-expressions + HTML entities,
/// strip tags→space, `<br>`→space, collapse whitespace, trim, lowercase — so an
/// element's rendered innerText matches the encoded source literal.
fn normalize_text(s: &str) -> String {
    let decoded = decode_entities(&strip_tags(&replace_string_exprs(s)));
    decoded
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Short-lived cache of the per-project text index (parallels the className index).
static TEXT_INDEX_CACHE: std::sync::LazyLock<
    std::sync::Mutex<
        std::collections::HashMap<
            std::path::PathBuf,
            (std::time::Instant, std::sync::Arc<Vec<TextOccurrence>>),
        >,
    >,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// Index every static text run under `root`, from cache when fresh.
fn index_text_cached(root: &Path) -> std::sync::Arc<Vec<TextOccurrence>> {
    let key = root.to_path_buf();
    if let Ok(cache) = TEXT_INDEX_CACHE.lock() {
        if let Some((at, idx)) = cache.get(&key) {
            if at.elapsed() < INDEX_TTL {
                return idx.clone();
            }
        }
    }
    let idx = std::sync::Arc::new(index_text_occurrences(root));
    if let Ok(mut cache) = TEXT_INDEX_CACHE.lock() {
        cache.insert(key, (std::time::Instant::now(), idx.clone()));
    }
    idx
}

/// Index every static text run under `root` (same file walk/filters as the className index).
fn index_text_occurrences(root: &Path) -> Vec<TextOccurrence> {
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(true)
        .build();
    for entry in walker.flatten() {
        let path = entry.path();
        if !is_indexed_source_file(root, path) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(path) else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        for span in find_text_spans(&src) {
            let norm = normalize_text(&span.value);
            if norm.is_empty() {
                continue;
            }
            out.push(TextOccurrence {
                value: span.value,
                norm,
                file: rel.clone(),
                line: span.line,
                column: span.column,
                tag: span.tag,
            });
        }
    }
    out
}

/// Distinct (file, line) locations among text candidates.
fn distinct_text_locs(cands: &[&TextOccurrence]) -> usize {
    let mut set = std::collections::HashSet::new();
    for c in cands {
        set.insert((c.file.as_str(), c.line, c.column));
    }
    set.len()
}

fn resolved_text(o: &TextOccurrence, confidence: &str) -> TextResolution {
    TextResolution::Resolved {
        file: o.file.clone(),
        line: o.line,
        column: o.column,
        text: o.value.clone(),
        confidence: confidence.to_string(),
    }
}

/// Resolve an element's text by searching source for its (normalized) content. Used
/// for elements without a unique class anchor — classless tags, or a repeated class
/// whose text is unique. Disambiguates repeats by tag, then a unique ancestor's file.
fn resolve_text_by_content(
    class_occ: &[Occurrence],
    text_occ: &[TextOccurrence],
    sig: &ElementSignature,
) -> TextResolution {
    let Some(want) = sig
        .text
        .as_deref()
        .map(normalize_text)
        .filter(|w| !w.is_empty())
    else {
        return TextResolution::ReadOnly {
            reason: "No text to edit.".into(),
        };
    };
    let matches: Vec<&TextOccurrence> = text_occ.iter().filter(|o| o.norm == want).collect();
    if matches.is_empty() {
        return TextResolution::ReadOnly {
            reason: "This text comes from data or code, so it can't be edited inline.".into(),
        };
    }
    if distinct_text_locs(&matches) == 1 {
        return resolved_text(matches[0], "text");
    }

    // Narrow by tag (soft — only if it leaves candidates).
    let tag_filtered: Vec<&TextOccurrence> = matches
        .iter()
        .copied()
        .filter(|o| o.tag == sig.tag_name)
        .collect();
    let pool = if tag_filtered.is_empty() {
        matches.clone()
    } else {
        tag_filtered
    };
    if distinct_text_locs(&pool) == 1 {
        return resolved_text(pool[0], "tag");
    }

    // Anchor to the file of a unique-in-source ancestor class.
    for anc in &sig.ancestor_classes {
        let anc_occ: Vec<&Occurrence> = class_occ.iter().filter(|o| &o.class_name == anc).collect();
        if anc_occ.len() == 1 {
            let file = &anc_occ[0].file;
            let in_file: Vec<&TextOccurrence> =
                pool.iter().copied().filter(|o| &o.file == file).collect();
            if distinct_text_locs(&in_file) == 1 {
                return resolved_text(in_file[0], "ancestor");
            }
            break;
        }
    }

    TextResolution::ReadOnly {
        reason: "This text appears in several places — select a more specific element.".into(),
    }
}

/// Resolve a clicked element to its editable text source. Strategy 1: anchor on a
/// unique class and read the text inside that tag (most reliable). Strategy 2: when
/// there's no unique class (classless element, repeated class, or non-literal text),
/// search source for the element's text content.
#[tauri::command]
#[tracing::instrument(skip(signature), fields(project = %project_path, tag = %signature.tag_name))]
pub async fn resolve_text_source(
    project_path: String,
    signature: ElementSignature,
) -> Result<TextResolution, CommandError> {
    let span = tracing::Span::current();
    tokio::task::spawn_blocking(move || {
        let _entered = span.enter();
        resolve_text_source_blocking(project_path, signature)
    })
    .await
    .map_err(|error| CommandError::Other {
        message: format!("Editor source lookup task failed: {error}"),
    })?
}

fn resolve_text_source_blocking(
    project_path: String,
    signature: ElementSignature,
) -> Result<TextResolution, CommandError> {
    let root = validate_project_path(&project_path)?;
    let occurrences = index_occurrences_cached(&root);

    // Strategy 1: class-anchored.
    if let Resolution::Resolved {
        file,
        line,
        class_name,
        confidence,
        ..
    } = resolve(occurrences.as_slice(), &signature)
    {
        if let Ok(src) = std::fs::read_to_string(root.join(&file)) {
            if let Some(span) = find_attr_spans(&src, attrs_for_path(&file))
                .into_iter()
                .find(|s| s.line == line && s.value == class_name)
            {
                if let Some(ts) = text_run_in_tag(&src, span.value_end + 1) {
                    return Ok(TextResolution::Resolved {
                        file,
                        line: ts.line,
                        column: ts.column,
                        text: ts.value,
                        confidence,
                    });
                }
            }
        }
    }

    // Strategy 2: content search.
    let text_idx = index_text_cached(&root);
    Ok(resolve_text_by_content(
        occurrences.as_slice(),
        text_idx.as_slice(),
        &signature,
    ))
}

/// True if `s` contains markup that would break JSX/Astro text: a `{` expression, or
/// any tag that isn't an allowed inline element (`<br>`, `<strong>`, `<a>`, …).
fn has_illegal_markup(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => return true,
            b'<' => match tag_at(s, i) {
                Some(t) if INLINE_TAGS.contains(&t.name.as_str()) => i = t.end,
                _ => return true,
            },
            _ => i += 1,
        }
    }
    false
}

/// The in-iframe serializer emits inline markup with the DOM attribute `class`, but
/// JSX/TSX source needs `className`. Convert so re-inserted inline elements (a bolded
/// span, a styled link) keep their classes. Astro templates use `class` — left as-is.
fn jsxify_class_attr(text: &str, file: &str) -> String {
    let ext = file.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if ext == "tsx" || ext == "jsx" {
        text.replace(" class=\"", " className=\"")
    } else {
        text.to_string()
    }
}

/// Surgically replace one static text run's value, after verifying the current text
/// still equals `old_text` (drift guard). The `column` pins the exact run when an
/// identical text appears more than once on the same line. Only the trimmed run is
/// touched — surrounding whitespace and the rest of the file are preserved byte-for-
/// byte. Allows plain text, `<br>` line breaks, and inline formatting; rejects other markup.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path, file = %file, line = line))]
pub fn apply_text_edit(
    project_path: String,
    file: String,
    line: usize,
    column: usize,
    old_text: String,
    new_text: String,
) -> Result<(), CommandError> {
    if has_illegal_markup(&new_text) {
        return Err(CommandError::Validation {
            field: "new_text".into(),
            reason: "Text can only contain plain text, line breaks, and basic formatting (bold, italic, links)."
                .into(),
        });
    }
    // DOM serialization uses `class`; JSX needs `className`.
    let new_text = jsxify_class_attr(&new_text, &file);
    let root = validate_project_path(&project_path)?;
    let abs = root.join(&file);
    // Defense in depth: the edited file must stay inside the project.
    let canon_root = root.canonicalize().map_err(CommandError::from)?;
    let canon_file = abs.canonicalize().map_err(CommandError::from)?;
    if !canon_file.starts_with(&canon_root) {
        return Err(CommandError::Validation {
            field: "file".into(),
            reason: "edit target is outside the project".into(),
        });
    }

    let src = std::fs::read_to_string(&abs)
        .map_err(|e| classify_fs_error("open this file to edit it", &abs, &e))?;
    let span = find_text_spans(&src)
        .into_iter()
        .find(|s| s.line == line && s.column == column && s.value == old_text)
        .ok_or_else(|| CommandError::Validation {
            field: "old_text".into(),
            reason: "source no longer matches — reselect the element".into(),
        })?;

    let mut updated = String::with_capacity(src.len() + new_text.len());
    updated.push_str(&src[..span.value_start]);
    updated.push_str(&new_text);
    updated.push_str(&src[span.value_end..]);

    std::fs::write(&abs, updated)
        .map_err(|e| classify_fs_error("save your change to this file", &abs, &e))?;
    invalidate_index_cache(&root);
    Ok(())
}

// ───────────────────────────── Image source ─────────────────────────────────
//
// "Replace image" rides the same rails as class/text editing: resolve the clicked
// <img> to the static `src="…"` literal in source, then surgically rewrite that
// literal. Strategy 1 anchors on the element's className (the same resolver style
// edits use) and reads the `src` attribute inside that opening tag — this also
// covers framework image components (`<Image className=… src="/x.png">`) whose
// rendered URL differs from the authored one. Strategy 2 — for classless images —
// searches the project for the rendered `src` attribute value. Only static string
// literals are editable; `src={…}` (imports, expressions) is read-only, mirroring
// the className rules. No Multi rung: the same image rendered from several source
// spots (nav + footer logo) can't be told apart, so we report it rather than guess.

/// Resolution of an `<img>`'s `src` attribute to its source literal.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ImageResolution {
    /// A single static `src="…"` literal was found and is editable.
    Resolved {
        /// Path relative to the project root, POSIX-style.
        file: String,
        /// 1-based line of the src literal's value.
        line: usize,
        /// 1-based column of the src literal's value.
        column: usize,
        /// Current static src value — the write-back's drift baseline.
        src: String,
        /// How the match was reached: class confidence, or "src" | "tag" | "ancestor".
        confidence: String,
    },
    /// A literal member chain in `src` points to a verified string property in an
    /// imported local JSON file. Shared or unclassified references require a
    /// separate confirmation before the writer accepts the update.
    JsonProperty {
        file: String,
        line: usize,
        column: usize,
        src: String,
        expression: String,
        property_path: Vec<String>,
        source_file: String,
        source_line: usize,
        source_column: usize,
        /// Exact UTF-8 byte range of the authored member-chain expression.
        source_expression_start: usize,
        source_expression_end: usize,
        references: Vec<String>,
        /// Source string literals equal to the current URL; these do not change with the JSON property.
        literal_references: Vec<String>,
        scope_known: bool,
    },
    /// The src isn't a static string literal (import, expression) or is ambiguous.
    ReadOnly { reason: String },
}

const DYNAMIC_IMAGE_SOURCE_REASON: &str = "This image uses a source expression that the editor cannot prove safe. Dynamic expressions, responsive srcset/picture markup, and ambiguous JSON properties need a code edit.";

/// Outcome of looking for a `src` attribute inside one opening tag.
enum SrcInTag {
    /// A static literal, with the absolute byte offset of its value.
    Static { value: String, value_start: usize },
    /// A `src={…}` expression — present but not editable.
    Dynamic,
    /// No `src` attribute on this tag at all.
    Missing,
}

/// The byte offset of the `>` ending the opening tag, scanning from `from` (a byte
/// inside the tag, e.g. just past an attribute value's closing quote). Quote- and
/// `{…}`-aware so a `>` inside an attribute string or an arrow function
/// (`onLoad={() => a > b}`) can't end the tag early. Unlike [`text_run_in_tag`]'s
/// scan, self-closing tags are fine — that's the common `<img />`.
pub(crate) fn open_tag_end(src: &str, from: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = from;
    let mut in_str: u8 = 0;
    let mut depth: i32 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str != 0 {
            if b == in_str {
                in_str = 0;
            }
        } else if b == b'"' || b == b'\'' || b == b'`' {
            in_str = b;
        } else if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth = (depth - 1).max(0);
        } else if depth == 0 && b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Whether an opening-tag slice contains a standalone `name=` attribute (any value
/// form) — used to tell a dynamic `src={…}` apart from no `src` at all.
fn has_attr_name(tag: &str, name: &str) -> bool {
    let bytes = tag.as_bytes();
    let mut from = 0;
    while let Some(rel) = tag[from..].find(name) {
        let i = from + rel;
        from = i + name.len();
        if i > 0 && is_ident_byte(bytes[i - 1]) {
            continue;
        }
        let mut j = i + name.len();
        while j < bytes.len() && (bytes[j] as char).is_whitespace() {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b'=' {
            return true;
        }
    }
    false
}

/// Look for the `src` attribute inside the opening tag that contains the className
/// literal at `class_value_start..class_value_end`. The tag is bounded by the
/// nearest `<` before the class value and the expression-aware `>` after it; a
/// mis-bound (e.g. a `<` inside an exotic arbitrary class value) at worst yields
/// `Missing` — the drift-guarded write-back means a wrong edit can never happen.
fn src_attr_in_tag(src: &str, class_value_start: usize, class_value_end: usize) -> SrcInTag {
    let Some(start) = src[..class_value_start].rfind('<') else {
        return SrcInTag::Missing;
    };
    let Some(gt) = open_tag_end(src, class_value_end + 1) else {
        return SrcInTag::Missing;
    };
    let tag = &src[start..gt];
    if let Some(span) = find_attr_spans(tag, &["src"]).into_iter().next() {
        return SrcInTag::Static {
            value: span.value,
            value_start: start + span.value_start,
        };
    }
    if has_attr_name(tag, "src") {
        SrcInTag::Dynamic
    } else {
        SrcInTag::Missing
    }
}

/// One static `src="…"` literal found in source.
#[derive(Debug, Clone)]
struct SrcOccurrence {
    value: String,
    /// Project-relative POSIX path.
    file: String,
    line: usize,
    column: usize,
    /// Lowercased nearest opening-tag identifier (soft signal, like class matching).
    tag: String,
}

/// Index every static `src="…"` literal under `root` (same walk/filters as the
/// className index). Built fresh per resolve — image selections are infrequent
/// enough that a cache isn't worth the invalidation surface.
fn index_src_occurrences(root: &Path) -> Vec<SrcOccurrence> {
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(true)
        .build();
    for entry in walker.flatten() {
        let path = entry.path();
        if !is_indexed_source_file(root, path) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(path) else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        for span in find_attr_spans(&src, &["src"]) {
            out.push(SrcOccurrence {
                value: span.value,
                file: rel.clone(),
                line: span.line,
                column: span.column,
                tag: span.tag,
            });
        }
    }
    out
}

/// Minimal percent-decoder (UTF-8, `+`→space). None on malformed escapes.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hex = s.get(i + 1..i + 3)?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// If `src` is a Next.js image-optimizer URL (`/_next/image?url=…`), recover the
/// authored source path from the `url` param so it matches the source literal.
fn next_image_url(src: &str) -> Option<String> {
    let query = src.strip_prefix("/_next/image?")?;
    for pair in query.split('&') {
        if let Some(v) = pair.strip_prefix("url=") {
            return percent_decode(v);
        }
    }
    None
}

/// Resolve an image by searching source for its rendered `src` value. Used when
/// there's no class anchor (classless `<img>`, or a repeated class). Disambiguates
/// repeats by tag, then by a unique ancestor's file — same ladder as class/text.
fn resolve_src_by_value(
    class_occ: &[Occurrence],
    src_occ: &[SrcOccurrence],
    sig: &ElementSignature,
) -> ImageResolution {
    let Some(raw) = sig.attr_src.as_deref().filter(|s| !s.trim().is_empty()) else {
        return ImageResolution::ReadOnly {
            reason: DYNAMIC_IMAGE_SOURCE_REASON.into(),
        };
    };
    let want = next_image_url(raw).unwrap_or_else(|| raw.to_string());
    let matches: Vec<&SrcOccurrence> = src_occ.iter().filter(|o| o.value == want).collect();
    if matches.is_empty() {
        return ImageResolution::ReadOnly {
            reason: DYNAMIC_IMAGE_SOURCE_REASON.into(),
        };
    }

    let distinct = |cands: &[&SrcOccurrence]| {
        let mut set = std::collections::HashSet::new();
        for c in cands {
            set.insert((c.file.as_str(), c.line, c.column));
        }
        set.len()
    };
    let resolved = |o: &SrcOccurrence, confidence: &str| ImageResolution::Resolved {
        file: o.file.clone(),
        line: o.line,
        column: o.column,
        src: o.value.clone(),
        confidence: confidence.to_string(),
    };

    if distinct(&matches) == 1 {
        return resolved(matches[0], "src");
    }

    // Narrow by tag (soft — only if it leaves candidates).
    let tag_filtered: Vec<&SrcOccurrence> = matches
        .iter()
        .copied()
        .filter(|o| o.tag == sig.tag_name)
        .collect();
    let pool = if tag_filtered.is_empty() {
        matches.clone()
    } else {
        tag_filtered
    };
    if distinct(&pool) == 1 {
        return resolved(pool[0], "tag");
    }

    // Anchor to the file of a unique-in-source ancestor class.
    for anc in &sig.ancestor_classes {
        let anc_occ: Vec<&Occurrence> = class_occ.iter().filter(|o| &o.class_name == anc).collect();
        if anc_occ.len() == 1 {
            let file = &anc_occ[0].file;
            let in_file: Vec<&SrcOccurrence> =
                pool.iter().copied().filter(|o| &o.file == file).collect();
            if distinct(&in_file) == 1 {
                return resolved(in_file[0], "ancestor");
            }
            break;
        }
    }

    ImageResolution::ReadOnly {
        reason: "This image is used in several places in your code, so the editor can't tell which one you mean — change it in the Code tab instead.".into(),
    }
}

/// Resolve a clicked image to its editable `src` source literal. Strategy 1: anchor
/// on the element's className (most reliable; also covers framework image components
/// whose rendered URL differs from the authored one). Strategy 2: search source for
/// the rendered `src` attribute value.
#[tauri::command]
#[tracing::instrument(skip(signature), fields(project = %project_path, tag = %signature.tag_name))]
pub async fn resolve_image_source(
    project_path: String,
    signature: ElementSignature,
) -> Result<ImageResolution, CommandError> {
    let span = tracing::Span::current();
    tokio::task::spawn_blocking(move || {
        let _entered = span.enter();
        resolve_image_source_blocking(project_path, signature)
    })
    .await
    .map_err(|error| CommandError::Other {
        message: format!("Editor source lookup task failed: {error}"),
    })?
}

fn resolve_image_source_blocking(
    project_path: String,
    signature: ElementSignature,
) -> Result<ImageResolution, CommandError> {
    let root = validate_project_path(&project_path)?;
    resolve_image_source_in_root(&root, signature)
}

fn resolve_image_source_in_root(
    root: &Path,
    signature: ElementSignature,
) -> Result<ImageResolution, CommandError> {
    let occurrences = index_occurrences_cached(&root);

    // Strategy 1: class-anchored.
    if !signature.class_name.trim().is_empty() {
        if let Resolution::Resolved {
            file,
            line,
            class_name,
            confidence,
            ..
        } = resolve(occurrences.as_slice(), &signature)
        {
            if let Ok(src) = std::fs::read_to_string(root.join(&file)) {
                if let Some(span) = find_attr_spans(&src, attrs_for_path(&file))
                    .into_iter()
                    .find(|s| s.line == line && s.value == class_name)
                {
                    match src_attr_in_tag(&src, span.value_start, span.value_end) {
                        SrcInTag::Static { value, value_start } => {
                            let (line, column) = line_col(&src, value_start);
                            return Ok(guard_image_srcset(
                                &root,
                                ImageResolution::Resolved {
                                    file,
                                    line,
                                    column,
                                    src: value,
                                    confidence,
                                },
                            ));
                        }
                        SrcInTag::Dynamic => {
                            if let Some(tag_start) = src[..span.value_start].rfind('<') {
                                if let Some(tag_end) =
                                    open_tag_end(&src, tag_start + 1).map(|end| end + 1)
                                {
                                    if !json_image_tag_is_safe(&src, tag_start, tag_end) {
                                        return Ok(ImageResolution::ReadOnly {
                                            reason: "This image has srcset, picture, or spread-based responsive markup that cannot be kept in sync safely.".into(),
                                        });
                                    }
                                }
                                if let Some(json) =
                                    crate::commands::edit_json_image::resolve_at_site(
                                        &root,
                                        &file,
                                        tag_start,
                                        signature
                                            .attr_src
                                            .as_deref()
                                            .and_then(next_image_url)
                                            .as_deref()
                                            .or(signature.attr_src.as_deref()),
                                    )
                                {
                                    return Ok(json_image_resolution(json));
                                }
                            }
                            return Ok(ImageResolution::ReadOnly {
                                reason: "This image's source is set in code (an import or expression), so it can't be swapped here.".into(),
                            });
                        }
                        SrcInTag::Missing => {} // fall through to the value search
                    }
                }
            }
        }
    }

    // A verified source-map frame is stronger than a value search. If it points
    // at a dynamic image expression that this resolver cannot prove, refuse the
    // edit instead of matching a different image that happens to render the same
    // URL elsewhere in the project.
    if signature.source_file.is_some() {
        let Some(raw) = signature
            .attr_src
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        else {
            return Ok(ImageResolution::ReadOnly {
                reason: "The selected image has a source location, but its rendered URL is unavailable for verification.".into(),
            });
        };
        let expected = next_image_url(raw).unwrap_or_else(|| raw.to_string());
        let Some((hint, source_line)) = authored_source_hint(&root, &signature) else {
            return Ok(ImageResolution::ReadOnly {
                reason: "The selected image's source location could not be verified safely.".into(),
            });
        };
        let candidates: Vec<(String, String)> = source_files(&root)
            .into_iter()
            .filter(|(file, _)| source_hint_matches_file(&root, &hint, file))
            .collect();
        let [(file, source)] = candidates.as_slice() else {
            return Ok(ImageResolution::ReadOnly {
                reason: "The selected image's source location is ambiguous or unavailable.".into(),
            });
        };
        match crate::commands::edit_json_image::resolve_at_hint(
            &root,
            file,
            source,
            source_line,
            source_hint_column(&signature),
            &expected,
        ) {
            Ok(Some(json)) => return Ok(json_image_resolution(json)),
            Err(()) => {
                return Ok(ImageResolution::ReadOnly {
                    reason: "The selected image uses an expression this editor cannot prove maps to one local JSON property.".into(),
                });
            }
            Ok(None) => {}
        }
    }

    // Strategy 2: value search.
    let src_occ = index_src_occurrences(&root);
    let src_resolution = resolve_src_by_value(occurrences.as_slice(), &src_occ, &signature);
    if signature.source_file.is_none() && signature.tag_name.eq_ignore_ascii_case("img") {
        if let Some(raw) = signature
            .attr_src
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            let expected = next_image_url(raw).unwrap_or_else(|| raw.to_string());
            let json_result = crate::commands::edit_json_image::resolve_by_rendered_signature(
                &root, &expected, &signature,
            );
            match &src_resolution {
                ImageResolution::Resolved { .. } => match json_result {
                    Ok(None) => return Ok(guard_image_srcset(&root, src_resolution)),
                    Ok(Some(json)) => return Ok(json_image_resolution(json)),
                    Err(()) => {
                        return Ok(ImageResolution::ReadOnly {
                            reason: "More than one authored image source could match this rendered image. Update it in code.".into(),
                        });
                    }
                },
                ImageResolution::ReadOnly { reason } if reason == DYNAMIC_IMAGE_SOURCE_REASON => {
                    match json_result {
                        // This fallback covers renderers without a creation
                        // frame and classless React images. It accepts one
                        // authored native <img> (or a proven Next.js Image)
                        // whose literal JSON member chain resolves to this URL
                        // and whose rendered attributes identify the site.
                        Ok(Some(json)) => return Ok(json_image_resolution(json)),
                        Err(()) => {
                            return Ok(ImageResolution::ReadOnly {
                                reason: "The selected image has no unique source mapping for this rendered URL, so update it in code.".into(),
                            });
                        }
                        Ok(None) => {}
                    }
                }
                ImageResolution::ReadOnly { .. } => match json_result {
                    Ok(Some(json)) => return Ok(json_image_resolution(json)),
                    Err(()) => {
                        return Ok(ImageResolution::ReadOnly {
                            reason: "The selected image has no unique source mapping for this rendered URL, so update it in code.".into(),
                        });
                    }
                    Ok(None) => {}
                },
                _ => {}
            }
        }
    }
    Ok(src_resolution)
}

fn json_image_resolution(
    json: crate::commands::edit_json_image::JsonImageResolution,
) -> ImageResolution {
    ImageResolution::JsonProperty {
        file: json.file,
        line: json.line,
        column: json.column,
        src: json.src,
        expression: json.expression,
        property_path: json.property_path,
        source_file: json.source_file,
        source_line: json.source_line,
        source_column: json.source_column,
        source_expression_start: json.source_expression_start,
        source_expression_end: json.source_expression_end,
        references: json.references,
        literal_references: json.literal_references,
        scope_known: json.scope_known,
    }
}

/// Characters that can't appear in a quoted attribute value without breaking the
/// markup: quotes/backticks would terminate the literal, `<`/`>` would inject
/// markup, `{`/`}` would read as a JSX expression. Control chars have no business
/// in a URL; spaces are fine (browsers encode them).
fn invalid_src_value(s: &str) -> bool {
    s.is_empty()
        || s.chars()
            .any(|c| matches!(c, '"' | '\'' | '`' | '<' | '>' | '{' | '}' | '\\') || c.is_control())
}

#[derive(Debug)]
struct AttributeRange {
    start: usize,
    end: usize,
    is_static: bool,
}

/// Skip a balanced JSX expression, honoring strings and comments. Returns the byte
/// just past the matching `}`; malformed expressions fail closed.
pub(crate) fn skip_braced_expression(source: &str, start: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    if bytes.get(start) != Some(&b'{') {
        return None;
    }
    let mut depth = 0usize;
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied();
        if byte == b'\'' || byte == b'"' || byte == b'`' {
            let quote = byte;
            index += 1;
            while index < bytes.len() {
                if bytes[index] == b'\\' {
                    index = (index + 2).min(bytes.len());
                } else if bytes[index] == quote {
                    index += 1;
                    break;
                } else {
                    index += 1;
                }
            }
            continue;
        }
        if byte == b'/' && next == Some(b'/') {
            index += 2;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if byte == b'/' && next == Some(b'*') {
            let close = source[index + 2..].find("*/")? + index + 4;
            index = close;
            continue;
        }
        if byte == b'{' {
            depth += 1;
        } else if byte == b'}' {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some(index + 1);
            }
        }
        index += 1;
    }
    None
}

/// Find occurrences of an attribute in one opening tag. The parser keeps the full
/// attribute range so a replaced image can remove a stale `srcset` without leaving
/// half of a JSX expression behind.
fn attribute_ranges(tag: &str, wanted: &str) -> Option<Vec<AttributeRange>> {
    let bytes = tag.as_bytes();
    let mut index = 1usize;
    while index < bytes.len() && !bytes[index].is_ascii_whitespace() && bytes[index] != b'>' {
        index += 1;
    }
    let mut ranges = Vec::new();
    while index < bytes.len() {
        while index < bytes.len() && (bytes[index] as char).is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() || bytes[index] == b'>' || bytes[index] == b'/' {
            break;
        }
        if bytes[index] == b'{' {
            let start = index;
            index = skip_braced_expression(tag, index)?;
            if tag[start + 1..index - 1].trim_start().starts_with("...") {
                // A spread can carry a dynamic `srcset` that this lightweight
                // attribute scanner cannot inspect. Fail closed on that tag.
                return None;
            }
            continue;
        }

        let start = index;
        while index < bytes.len()
            && !(bytes[index] as char).is_ascii_whitespace()
            && !matches!(bytes[index], b'=' | b'/' | b'>')
        {
            index += 1;
        }
        if index == start {
            return None;
        }
        let name = &tag[start..index];
        while index < bytes.len() && (bytes[index] as char).is_ascii_whitespace() {
            index += 1;
        }
        let mut end = index;
        let mut is_static = true;
        if index < bytes.len() && bytes[index] == b'=' {
            index += 1;
            while index < bytes.len() && (bytes[index] as char).is_ascii_whitespace() {
                index += 1;
            }
            if index >= bytes.len() {
                return None;
            }
            match bytes[index] {
                b'\'' | b'"' | b'`' => {
                    let quote = bytes[index];
                    index += 1;
                    while index < bytes.len() {
                        if bytes[index] == b'\\' {
                            index = (index + 2).min(bytes.len());
                        } else if bytes[index] == quote {
                            index += 1;
                            break;
                        } else {
                            index += 1;
                        }
                    }
                    if index > bytes.len() || bytes.get(index.saturating_sub(1)) != Some(&quote) {
                        return None;
                    }
                }
                b'{' => {
                    index = skip_braced_expression(tag, index)?;
                    // Even a quoted expression may concatenate or otherwise derive
                    // its value (`{"small" + candidates}`). Keep every JSX
                    // expression read-only unless a full expression parser can
                    // prove it is one literal.
                    is_static = false;
                }
                _ => {
                    while index < bytes.len()
                        && !(bytes[index] as char).is_ascii_whitespace()
                        && bytes[index] != b'>'
                    {
                        index += 1;
                    }
                }
            }
            end = index;
        }
        if name.eq_ignore_ascii_case(wanted) {
            ranges.push(AttributeRange {
                start,
                end,
                is_static,
            });
        }
    }
    Some(ranges)
}

/// Resolve a static `src` only when its responsive source list can stay in sync.
/// Any JSX `srcset={...}` expression remains read-only because the editor cannot
/// prove how that expression relates to a replacement asset.
fn guard_image_srcset(root: &Path, resolution: ImageResolution) -> ImageResolution {
    let ImageResolution::Resolved {
        file,
        line,
        column,
        src,
        confidence,
    } = resolution
    else {
        return resolution;
    };
    let safe = (|| {
        let source = std::fs::read_to_string(root.join(&file)).ok()?;
        let span = find_attr_spans(&source, &["src"])
            .into_iter()
            .find(|span| span.line == line && span.column == column && span.value == src)?;
        let (tag_start, tag_end) = image_tag_range(&source, span.value_start)?;
        let srcsets = attribute_ranges(&source[tag_start..tag_end], "srcset")?;
        Some(
            !srcsets.iter().any(|range| !range.is_static)
                && !image_inside_picture(&source, tag_start)?,
        )
    })();
    match safe {
        Some(true) => ImageResolution::Resolved {
            file,
            line,
            column,
            src,
            confidence,
        },
        Some(false) => ImageResolution::ReadOnly {
            reason: "This image has responsive source markup that can't be safely updated here. Update it in code so every image source stays in sync.".into(),
        },
        None => ImageResolution::ReadOnly {
            reason: "This image's responsive sources could not be checked safely. Update it in code.".into(),
        },
    }
}

/// JSON-backed writes leave the owning template expression intact. A srcset or
/// picture source could keep rendering an older asset, so those layouts remain
/// read-only for this writer.
pub(crate) fn json_image_tag_is_safe(source: &str, tag_start: usize, tag_end: usize) -> bool {
    let Some(tag) = source.get(tag_start..tag_end) else {
        return false;
    };
    let Some(srcsets) = attribute_ranges(tag, "srcset") else {
        return false;
    };
    srcsets.is_empty() && image_inside_picture(source, tag_start) == Some(false)
}

/// Exact byte range of the opening image tag or image component that owns a static source value.
/// Checking both the parsed tag name and the parsed `src` span prevents a `<` in
/// a nearby string or text node from becoming a write target.
fn image_tag_range(source: &str, value_start: usize) -> Option<(usize, usize)> {
    let tag_start = source[..value_start].rfind('<')?;
    let info = tag_at(source, tag_start)?;
    if info.closing {
        return None;
    }
    let tag_end = open_tag_end(source, value_start)? + 1;
    if value_start >= tag_end {
        return None;
    }
    let is_src_span = find_attr_spans(&source[tag_start..tag_end], &["src"])
        .iter()
        .any(|span| tag_start + span.value_start == value_start);
    is_src_span.then_some((tag_start, tag_end))
}

/// A sibling `<source srcset=…>` can override an image's own `src`. Since this
/// editor resolves one tag at a time, leave every image inside `<picture>` to
/// code rather than risk keeping an old candidate active.
fn image_inside_picture(source: &str, image_tag_start: usize) -> Option<bool> {
    if image_tag_start > source.len() || !source.is_char_boundary(image_tag_start) {
        return None;
    }
    let prefix = &source[..image_tag_start];
    let mut index = 0;
    let mut picture_depth = 0usize;
    while index < prefix.len() {
        if prefix[index..].starts_with("<!--") {
            let close = prefix[index + 4..].find("-->")? + index + 7;
            index = close;
            continue;
        }
        if prefix[index..].starts_with("/*") {
            let close = prefix[index + 2..].find("*/")? + index + 4;
            index = close;
            continue;
        }
        if prefix[index..].starts_with("//") {
            // A comment that contains tag-like text is ambiguous in a JSX file;
            // failing closed avoids mistaking a commented close for real ancestry.
            let end = prefix[index..]
                .find('\n')
                .map_or(prefix.len(), |n| index + n);
            if prefix[index..end].contains('<') || picture_depth > 0 {
                return None;
            }
            index = end;
            continue;
        }
        if prefix.as_bytes()[index] == b'{' && picture_depth > 0 {
            index = skip_braced_expression(prefix, index)?;
            continue;
        }
        if prefix.as_bytes()[index] == b'<' {
            if let Some(tag) = tag_at(prefix, index) {
                if tag.name.eq_ignore_ascii_case("picture") {
                    if tag.closing {
                        picture_depth = picture_depth.checked_sub(1)?;
                    } else if !tag.self_closing {
                        picture_depth = picture_depth.checked_add(1)?;
                    }
                }
                index = tag.end;
                continue;
            }
            if begins_picture_tag(prefix, index) {
                return None;
            }
        }
        index += prefix[index..].chars().next()?.len_utf8();
    }
    Some(picture_depth > 0)
}

/// True when `at` begins a malformed case-insensitive picture tag. Its ancestry
/// cannot be proved, so image replacement must remain read-only.
fn begins_picture_tag(source: &str, at: usize) -> bool {
    let bytes = source.as_bytes();
    if bytes.get(at) != Some(&b'<') {
        return false;
    }
    let mut start = at + 1;
    if bytes.get(start) == Some(&b'/') {
        start += 1;
    }
    bytes
        .get(start..start + 7)
        .is_some_and(|name| name.eq_ignore_ascii_case(b"picture"))
        && bytes.get(start + 7).map_or(true, |next| {
            next.is_ascii_whitespace() || matches!(next, b'/' | b'>')
        })
}

/// Refuse image markup writes that could affect several rendered source instances
/// or cannot safely inspect the opening tag's attributes.
fn image_markup_write_refusal(
    tag_name: &str,
    old_html: &str,
    instance_count: usize,
) -> Option<&'static str> {
    if !tag_name.eq_ignore_ascii_case("img") {
        return None;
    }
    if instance_count > 1 {
        return Some("This image appears in several identical source locations. Update it in code so only the intended image changes.");
    }
    let Some(end) = open_tag_end(old_html, 0) else {
        return Some("This image's attributes could not be parsed safely. Update them in code.");
    };
    let Some(opening_tag) = old_html.get(..=end) else {
        return Some("This image's attributes could not be parsed safely. Update them in code.");
    };
    if attribute_ranges(opening_tag, "srcset").is_none() {
        return Some("This image uses a spread or unsupported attribute expression. Update its attributes in code so they stay in sync.");
    }
    None
}

/// Surgically replace one static `src` literal's value, after verifying it still
/// equals `old_src` (drift guard). The `column` pins the exact attribute when
/// identical values share a line. Only the literal's value is touched — the rest of
/// the file is preserved byte-for-byte.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path, file = %file, line = line))]
pub fn apply_src_edit(
    project_path: String,
    file: String,
    line: usize,
    column: usize,
    old_src: String,
    new_src: String,
) -> Result<(), CommandError> {
    if invalid_src_value(&new_src) {
        return Err(CommandError::Validation {
            field: "new_src".into(),
            reason: "Image paths can't be empty or contain quotes, braces, or angle brackets."
                .into(),
        });
    }
    let root = validate_project_path(&project_path)?;
    let abs = root.join(&file);
    // Defense in depth: the edited file must stay inside the project.
    let canon_root = root.canonicalize().map_err(CommandError::from)?;
    let canon_file = abs.canonicalize().map_err(CommandError::from)?;
    if !canon_file.starts_with(&canon_root) {
        return Err(CommandError::Validation {
            field: "file".into(),
            reason: "edit target is outside the project".into(),
        });
    }

    let src = std::fs::read_to_string(&abs)
        .map_err(|e| classify_fs_error("open this file to edit it", &abs, &e))?;
    let span = find_attr_spans(&src, &["src"])
        .into_iter()
        .find(|s| s.line == line && s.column == column && s.value == old_src)
        .ok_or_else(|| CommandError::Validation {
            field: "old_src".into(),
            reason: "source no longer matches — reselect the image".into(),
        })?;

    let (tag_start, tag_end) =
        image_tag_range(&src, span.value_start).ok_or_else(|| CommandError::Validation {
            field: "src".into(),
            reason: "The image source tag could not be parsed safely — reselect the image.".into(),
        })?;
    let tag = &src[tag_start..tag_end];
    let srcsets = attribute_ranges(tag, "srcset").ok_or_else(|| CommandError::Validation {
        field: "srcset".into(),
        reason: "This image's source attributes could not be parsed safely — update it in code."
            .into(),
    })?;
    if srcsets.iter().any(|range| !range.is_static) {
        return Err(CommandError::Validation {
            field: "srcset".into(),
            reason: "This image uses a code-generated srcset. Update the image source in code so its responsive sources stay in sync.".into(),
        });
    }
    if image_inside_picture(&src, tag_start).unwrap_or(true) {
        return Err(CommandError::Validation {
            field: "srcset".into(),
            reason: "This image is inside a <picture> element. Update it in code so responsive sources stay in sync.".into(),
        });
    }

    // Apply source edits from right to left so every remaining byte offset stays
    // valid. Static responsive sources are removed with the `src` replacement;
    // preserving an old candidate list would keep the preview on the old image.
    let mut edits: Vec<(usize, usize, &str)> = srcsets
        .into_iter()
        .map(|range| (tag_start + range.start, tag_start + range.end, ""))
        .collect();
    edits.push((span.value_start, span.value_end, &new_src));
    edits.sort_by(|left, right| right.0.cmp(&left.0));
    let mut updated = src.clone();
    for (start, end, replacement) in edits {
        updated.replace_range(start..end, replacement);
    }

    std::fs::write(&abs, updated)
        .map_err(|e| classify_fs_error("save your change to this file", &abs, &e))?;
    invalidate_index_cache(&root);
    Ok(())
}

// ───────────────────────────── Breakpoints ──────────────────────────────────

/// A responsive breakpoint the editor can target (serialized to the frontend as
/// `{name, prefix, minPx}`). The frontend prepends the base (unprefixed) layer.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Breakpoint {
    /// Display name == the Tailwind variant key (e.g. "md", "2xl", or a custom name).
    pub name: String,
    /// Variant prefix without the colon — same as `name` for responsive breakpoints.
    pub prefix: String,
    /// Min-width the breakpoint activates at, in px.
    pub min_px: u32,
}

/// Tailwind's default breakpoints (px), the base set before project overrides.
const DEFAULT_BREAKPOINTS: &[(&str, u32)] = &[
    ("sm", 640),
    ("md", 768),
    ("lg", 1024),
    ("xl", 1280),
    ("2xl", 1536),
];

/// Parse a CSS length to px. Supports rem/em (×16), px, and unitless (treated as
/// px). Returns None for anything we can't resolve to a fixed px (var(), calc(), %).
fn parse_len_px(raw: &str) -> Option<u32> {
    let s = raw.trim();
    let (num, mult) = if let Some(n) = s.strip_suffix("rem") {
        (n, 16.0)
    } else if let Some(n) = s.strip_suffix("em") {
        (n, 16.0)
    } else if let Some(n) = s.strip_suffix("px") {
        (n, 1.0)
    } else {
        (s, 1.0)
    };
    let v: f64 = num.trim().parse().ok()?;
    if !v.is_finite() || v < 0.0 {
        return None;
    }
    Some((v * mult).round() as u32)
}

/// Apply Tailwind v4 `--breakpoint-*` declarations from `css` onto `map`. Handles
/// `--breakpoint-*: initial` (clear all defaults) and `--breakpoint-<name>: initial`
/// (remove one). Returns true if any `--breakpoint-` declaration was seen, so the
/// caller knows this is a v4 project and can skip v3 config parsing.
fn apply_css_breakpoints(css: &str, map: &mut std::collections::BTreeMap<String, u32>) -> bool {
    let mut seen = false;
    for line in css.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("--breakpoint-") else {
            continue;
        };
        let Some((name, value)) = rest.split_once(':') else {
            continue;
        };
        let name = name.trim();
        // Value is everything up to the terminating `;` or an inline `/* … */`.
        let value = value.split(';').next().unwrap_or("");
        let value = value.split("/*").next().unwrap_or("").trim();
        seen = true;
        if value == "initial" {
            if name == "*" {
                map.clear();
            } else {
                map.remove(name);
            }
            continue;
        }
        if name == "*" {
            continue; // `--breakpoint-*: <len>` isn't meaningful
        }
        if let Some(px) = parse_len_px(value) {
            map.insert(name.to_string(), px);
        }
    }
    seen
}

/// Best-effort: merge a v3 `screens: { name: 'value', … }` string-literal map from
/// a config file onto `map`. Bails on anything that isn't a simple literal block
/// (spreads, function values, `min`/`max` objects) — those keep the defaults.
fn apply_v3_screens(config: &str, map: &mut std::collections::BTreeMap<String, u32>) {
    let Some(idx) = config.find("screens") else {
        return;
    };
    let after = &config[idx + "screens".len()..];
    let Some(brace) = after.find('{') else {
        return;
    };
    // Between `screens` and `{` only ws/`:` may appear (else it's not `screens: {`).
    if after[..brace]
        .chars()
        .any(|c| !c.is_whitespace() && c != ':')
    {
        return;
    }
    let body = &after[brace + 1..];
    let Some(end) = body.find('}') else {
        return;
    };
    for part in body[..end].split(',') {
        let Some((k, v)) = part.split_once(':') else {
            continue;
        };
        let trim_q = |s: &str| {
            s.trim()
                .trim_matches(|c| c == '\'' || c == '"' || c == '`')
                .trim()
                .to_string()
        };
        let key = trim_q(k);
        let val = trim_q(v);
        if key.is_empty() {
            continue;
        }
        if let Some(px) = parse_len_px(&val) {
            map.insert(key, px);
        }
    }
}

/// Detect the project's Tailwind breakpoints. Tailwind v4 `@theme { --breakpoint-* }`
/// is the primary source (scanned from the project's CSS); v3 `theme.screens` is a
/// best-effort fallback; a missing/unparseable config yields Tailwind's defaults.
/// Returns only the real responsive breakpoints — the frontend prepends the base layer.
/// Whether Tailwind is actually wired into the project's build — so the utility
/// classes the visual editor writes will compile. A bare `@import "tailwindcss"`
/// in a CSS file does NOTHING without the Vite/PostCSS plugin (or a v3 config), so
/// we require a real integration. Used to gate the editor: no Tailwind → no editor.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn is_tailwind_active(project_path: String) -> Result<bool, CommandError> {
    // Resolve the workspace first: in a monorepo the Tailwind/PostCSS config lives
    // in the chosen app subfolder, not the repo root, so detecting against the root
    // would hide the visual editor for those projects (#83).
    let root = validate_workspace_path(&project_path)?;
    Ok(tailwind_active_at(&root))
}

/// Core of [`is_tailwind_active`], split out (no path validation) for unit testing.
fn tailwind_active_at(root: &Path) -> bool {
    // A v3-style config file present is a definitive signal.
    for name in [
        "tailwind.config.js",
        "tailwind.config.ts",
        "tailwind.config.cjs",
        "tailwind.config.mjs",
    ] {
        if root.join(name).exists() {
            return true;
        }
    }

    // Otherwise a build config must wire Tailwind in (the Vite/PostCSS plugin or the
    // Astro integration). We look for any mention of "tailwind" in the build configs.
    for name in [
        "astro.config.mjs",
        "astro.config.ts",
        "astro.config.js",
        "vite.config.ts",
        "vite.config.js",
        "vite.config.mjs",
        "next.config.js",
        "next.config.mjs",
        "next.config.ts",
        "postcss.config.js",
        "postcss.config.cjs",
        "postcss.config.mjs",
        "postcss.config.json",
        ".postcssrc.json",
        ".postcssrc.js",
        ".postcssrc",
    ] {
        if let Ok(contents) = std::fs::read_to_string(root.join(name)) {
            if contents.contains("tailwind") {
                return true;
            }
        }
    }

    false
}

/// Whether the project depends on React. The visual editor resolves a clicked
/// element back to a `className` literal in `.tsx`/`.jsx` source, so a Vite
/// project only earns the editor when it's React-flavored: Vue (`.vue`) and
/// Svelte (`.svelte`) keep their class strings in files the resolver never
/// indexes, so enabling them would surface an edit button that can't write back.
/// Meta-frameworks (Next.js) are gated by project type instead and don't need
/// this. React Native is detected before Vite, so a `ProjectType::Vite` project
/// matching here is genuinely a React web app.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn project_uses_react(project_path: String) -> Result<bool, CommandError> {
    // Read package.json from the resolved workspace, not the repo root, so a
    // monorepo's React app in a subfolder is recognized (#83).
    let root = validate_workspace_path(&project_path)?;
    Ok(project_uses_react_at(&root))
}

/// Core of [`project_uses_react`], split out (no path validation) for unit testing.
fn project_uses_react_at(root: &Path) -> bool {
    let Ok(contents) = std::fs::read_to_string(root.join("package.json")) else {
        return false;
    };
    // Match the `"react":` dependency key specifically. This excludes substrings
    // like `"react-dom":`, `"@types/react":`, and `"@vitejs/plugin-react":` (none
    // contain the exact quote-`react`-quote-colon sequence), so a Vue/Svelte Vite
    // project that merely has a react-adjacent devDep won't be mistaken for React.
    contents.contains("\"react\":")
}

#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub fn detect_breakpoints(project_path: String) -> Result<Vec<Breakpoint>, CommandError> {
    // Scan the resolved workspace's CSS/config, not the repo root, so a monorepo
    // app's custom breakpoints are picked up (#83).
    let root = validate_workspace_path(&project_path)?;
    let mut map: std::collections::BTreeMap<String, u32> = DEFAULT_BREAKPOINTS
        .iter()
        .map(|(n, px)| (n.to_string(), *px))
        .collect();

    // v4: scan project CSS (the `ignore` walker skips node_modules/.next/.git).
    let mut css_touched = false;
    for entry in ignore::WalkBuilder::new(&root)
        .standard_filters(true)
        .build()
        .flatten()
    {
        let path = entry.path();
        let is_css = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("css"))
            .unwrap_or(false);
        if !is_css {
            continue;
        }
        if let Ok(css) = std::fs::read_to_string(path) {
            css_touched |= apply_css_breakpoints(&css, &mut map);
        }
    }

    // v3: only when there's no v4 signal, best-effort parse the config's screens map.
    if !css_touched {
        for name in &[
            "tailwind.config.js",
            "tailwind.config.ts",
            "tailwind.config.cjs",
            "tailwind.config.mjs",
        ] {
            if let Ok(cfg) = std::fs::read_to_string(root.join(name)) {
                apply_v3_screens(&cfg, &mut map);
                break;
            }
        }
    }

    let mut bps: Vec<Breakpoint> = map
        .into_iter()
        .map(|(name, min_px)| Breakpoint {
            prefix: name.clone(),
            name,
            min_px,
        })
        .collect();
    bps.sort_by_key(|b| b.min_px);
    Ok(bps)
}

// ───────────────────────── Component usage ("where is this used") ────────────

/// How a source file is rendered: a route Page, a Layout (wraps many pages), or a
/// reusable Component.
#[derive(Debug, PartialEq)]
enum FileKind {
    Page,
    Layout,
    Component,
}

impl FileKind {
    fn as_str(&self) -> &'static str {
        match self {
            FileKind::Page => "page",
            FileKind::Layout => "layout",
            FileKind::Component => "component",
        }
    }
}

/// Classify a project-relative path by framework routing conventions
/// (Astro file-based routing, then Next.js App + Pages router).
fn classify_file(rel: &str) -> FileKind {
    let base = rel.rsplit('/').next().unwrap_or(rel).to_ascii_lowercase();

    // Astro: file-based routing. An `.astro` under `pages/` is a route; one under
    // `layouts/` wraps the pages that import it; everything else is a component.
    if base.ends_with(".astro") {
        let lower = rel.to_ascii_lowercase();
        if lower.contains("pages/") {
            return FileKind::Page;
        }
        if lower.contains("layouts/") {
            return FileKind::Layout;
        }
        return FileKind::Component;
    }

    // Next.js (App + Pages router).
    if base.starts_with("page.") {
        return FileKind::Page; // App Router route segment
    }
    if base.starts_with("layout.") || base.starts_with("_app.") {
        return FileKind::Layout; // wraps every page under it
    }
    if rel.starts_with("pages/") && !base.starts_with('_') {
        return FileKind::Page; // Pages Router
    }
    FileKind::Component
}

/// The name in a component-declaration line (`function Foo`, `const Foo =`,
/// `class Foo`), if its first letter is uppercase (a React component).
fn decl_name(line: &str) -> Option<String> {
    let mut s = line.trim_start();
    for kw in ["export ", "default ", "async ", "pub "] {
        if let Some(rest) = s.strip_prefix(kw) {
            s = rest.trim_start();
        }
    }
    let rest = ["function ", "const ", "let ", "var ", "class "]
        .iter()
        .find_map(|kw| s.strip_prefix(kw))?;
    let name: String = rest
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
        .collect();
    if name.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
        Some(name)
    } else {
        None
    }
}

/// An `.astro` file *is* a component — there's no `function Foo` to scan for. Its
/// name is the PascalCase basename used at import sites (`Header.astro` → `Header`),
/// so `<Header` usage scanning can find it. Returns None for `index.astro`-style
/// route files only in the sense that the name is still derived; callers gate on
/// `self_kind` (a page isn't rendered as `<Component>` anywhere).
fn astro_component_name(file: &str) -> Option<String> {
    let base = file.rsplit('/').next().unwrap_or(file);
    let stem = base.rsplit_once('.').map(|(s, _)| s).unwrap_or(base);
    (!stem.is_empty()).then(|| stem.to_string())
}

/// The component that encloses `line` (1-based): the nearest component declaration
/// scanning upward. Heuristic, but accurate for top-level components.
fn enclosing_component(src: &str, line: usize) -> Option<String> {
    let lines: Vec<&str> = src.lines().collect();
    let start = line.min(lines.len());
    (0..start).rev().find_map(|i| decl_name(lines[i]))
}

/// Every line where `<Name` is rendered as JSX in `src` (boundary-checked so
/// `<Header` doesn't match `<HeaderBar`).
fn find_jsx_usages(src: &str, name: &str) -> Vec<usize> {
    let bytes = src.as_bytes();
    let needle = format!("<{name}");
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(rel) = src[from..].find(&needle) {
        let i = from + rel;
        from = i + needle.len();
        if bytes
            .get(i + needle.len())
            .copied()
            .is_some_and(is_ident_byte)
        {
            continue; // <HeaderBar
        }
        out.push(src[..i].bytes().filter(|&b| b == b'\n').count() + 1);
    }
    out
}

/// One place a component is rendered.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSite {
    file: String,
    line: usize,
    /// "page" | "layout" | "component"
    kind: String,
}

/// Where an edited element's component is used across the project — drives the
/// "this also appears in N places" scope hint.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    /// The enclosing component name, if we could determine it.
    component: Option<String>,
    /// Kind of the edited file itself (page = only this page; layout = every page).
    self_kind: String,
    /// Every `<Component>` render site found in source.
    sites: Vec<UsageSite>,
}

/// Find where the component containing `file:line` is rendered across the project.
/// Used to warn that editing a shared component changes it everywhere it appears.
#[tauri::command]
#[tracing::instrument(fields(project = %project_path, file = %file, line = line))]
pub async fn find_component_usage(
    project_path: String,
    file: String,
    line: usize,
) -> Result<UsageReport, CommandError> {
    let span = tracing::Span::current();
    tokio::task::spawn_blocking(move || {
        let _entered = span.enter();
        find_component_usage_blocking(project_path, file, line)
    })
    .await
    .map_err(|error| CommandError::Other {
        message: format!("Editor source lookup task failed: {error}"),
    })?
}

fn find_component_usage_blocking(
    project_path: String,
    file: String,
    line: usize,
) -> Result<UsageReport, CommandError> {
    let root = validate_project_path(&project_path)?;
    let src = std::fs::read_to_string(root.join(&file)).unwrap_or_default();
    // `.astro` files have no JS component declaration to scan for — the component
    // name is the filename (used verbatim at `<Header>` import sites).
    let component = enclosing_component(&src, line).or_else(|| {
        file.to_ascii_lowercase()
            .ends_with(".astro")
            .then(|| astro_component_name(&file))
            .flatten()
    });
    let self_kind = classify_file(&file).as_str().to_string();

    let mut sites = Vec::new();
    if let Some(name) = &component {
        let exts = source_exts(&root);
        for entry in ignore::WalkBuilder::new(&root)
            .standard_filters(true)
            .build()
            .flatten()
        {
            let path = entry.path();
            let is_src = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| exts.contains(&e))
                .unwrap_or(false);
            if !is_src {
                continue;
            }
            let Ok(s) = std::fs::read_to_string(path) else {
                continue;
            };
            let rel = path
                .strip_prefix(&root)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            for ln in find_jsx_usages(&s, name) {
                let kind = classify_file(&rel).as_str().to_string();
                sites.push(UsageSite {
                    file: rel.clone(),
                    line: ln,
                    kind,
                });
            }
        }
        sites.sort_by(|a, b| {
            (a.kind.as_str(), a.file.as_str(), a.line).cmp(&(
                b.kind.as_str(),
                b.file.as_str(),
                b.line,
            ))
        });
    }

    Ok(UsageReport {
        component,
        self_kind,
        sites,
    })
}

// ───────────────────────────── Element HTML ─────────────────────────────────
//
// "Edit the HTML by hand": map a selected element to the exact span of source
// markup it came from — its opening `<tag …>` through the matching `</tag>` —
// so the user can edit that markup as text and we write it straight back.
// Anchored on the same className resolution as style/text editing (so we pick
// the right element among duplicates), then expanded to the full element span
// by a quote/comment-aware tag balancer. Reliable for the well-formed HTML the
// visual editor targets; ambiguous (`Multi`) or dynamic elements stay read-only.

/// Void HTML elements — no closing tag, so the span is just the opening tag.
const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

/// The element's source byte span `[open '<', close '>' + 1)` given a byte
/// offset known to sit inside its opening tag (e.g. the `class` attribute value).
pub(crate) fn element_span(src: &str, inside_open_tag: usize) -> Option<(usize, usize)> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    if inside_open_tag >= n {
        return None;
    }

    // 1. The '<' that opens this tag (scan back).
    let mut i = inside_open_tag;
    while i > 0 && bytes[i] != b'<' {
        i -= 1;
    }
    if bytes[i] != b'<' {
        return None;
    }
    let open_start = i;

    // Tag name.
    let name_start = open_start + 1;
    let mut j = name_start;
    while j < n && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'-') {
        j += 1;
    }
    if j == name_start {
        return None;
    }
    let tag = src[name_start..j].to_ascii_lowercase();

    // 2. End of the opening tag ('>'), honoring quoted attribute values AND
    //    `{…}` expressions: a JSX handler prop (`onClick={() => go()}`) carries a
    //    bare `>` that `scan_to_gt` would mistake for the end of the tag. That
    //    truncated the span mid-attribute, and on a self-closing component
    //    (`<Icon className="x" onClick={() => …} />`) it also hid the `/`, so the
    //    balancer then hunted a `</icon>` that never comes and returned None —
    //    surfacing as "couldn't map this element to its source markup" (#789).
    let close_open = open_tag_end(src, j)?;
    let open_end = close_open + 1;
    let self_closing = bytes[close_open.saturating_sub(1)] == b'/';
    if self_closing || VOID_ELEMENTS.contains(&tag.as_str()) {
        return Some((open_start, open_end));
    }

    // 3. Walk forward to the matching close tag, balancing same-name nesting and
    //    skipping comments.
    let mut depth = 1i32;
    let mut p = open_end;
    while p < n {
        // Byte comparison, NOT `&src[p..p+4]`: `p` advances byte-by-byte over
        // arbitrary text, so a `&str` slice here panics the moment it lands mid
        // multi-byte UTF-8 char (curly quotes, emoji, accents in element text).
        // `p` is only a char boundary once `bytes[p] == b'<'`, which the slices
        // below all sit behind — this probe runs at every position.
        if p + 4 <= n && &bytes[p..p + 4] == b"<!--" {
            p = src[p..].find("-->").map(|r| p + r + 3)?;
            continue;
        }
        if bytes[p] == b'<' {
            if p + 1 < n && bytes[p + 1] == b'/' {
                // Closing tag.
                let ns = p + 2;
                let mut ne = ns;
                while ne < n && (bytes[ne].is_ascii_alphanumeric() || bytes[ne] == b'-') {
                    ne += 1;
                }
                if src[ns..ne].to_ascii_lowercase() == tag {
                    depth -= 1;
                    if depth == 0 {
                        let gt = scan_to_gt(bytes, ne)?;
                        return Some((open_start, gt + 1));
                    }
                }
                p = ne;
                continue;
            }
            // Opening tag — bump depth only for a same-name, non-void, non-self-closing one.
            let ns = p + 1;
            let mut ne = ns;
            while ne < n && (bytes[ne].is_ascii_alphanumeric() || bytes[ne] == b'-') {
                ne += 1;
            }
            if ne > ns {
                let oname = src[ns..ne].to_ascii_lowercase();
                // Same `{…}`-awareness as the opening scan above: a nested tag's
                // handler prop must not end its tag early, or the depth count
                // (and the self-closing test) go wrong.
                let gt = open_tag_end(src, ne)?;
                let self_closing = bytes[gt.saturating_sub(1)] == b'/';
                // `<script>`/`<style>` hold raw text where `<` is not a tag (e.g.
                // `if (a < b)`); skip their whole body so it can't be misread as
                // markup or unbalance the depth count.
                if !self_closing && (oname == "script" || oname == "style") {
                    let close = format!("</{oname}");
                    if let Some(rel) = src[gt + 1..].to_ascii_lowercase().find(&close) {
                        p = scan_to_gt(bytes, gt + 1 + rel)? + 1;
                        continue;
                    }
                    return None;
                }
                if oname == tag && !self_closing && !VOID_ELEMENTS.contains(&oname.as_str()) {
                    depth += 1;
                }
                p = gt + 1;
                continue;
            }
        }
        p += 1;
    }
    None
}

/// First `>` at/after `from` that isn't inside a quoted attribute value.
pub(crate) fn scan_to_gt(bytes: &[u8], from: usize) -> Option<usize> {
    let mut k = from;
    let mut quote = 0u8;
    while k < bytes.len() {
        let c = bytes[k];
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'>' {
            return Some(k);
        }
        k += 1;
    }
    None
}

/// The element's source markup and where it lives.
#[derive(Debug, Serialize)]
pub struct ElementHtml {
    pub file: String,
    pub line: usize,
    pub html: String,
    /// Exact UTF-8 byte range and complete-file hash for the resolved instance.
    /// Structural moves use this proof to preserve the selected DOM instance
    /// when its class literal is shared by several authored elements.
    #[serde(rename = "sourceStart")]
    pub source_start: usize,
    #[serde(rename = "sourceEnd")]
    pub source_end: usize,
    #[serde(rename = "sourceHash")]
    pub source_hash: String,
    #[serde(rename = "sourceLine")]
    pub source_line: usize,
    #[serde(rename = "sourceColumn")]
    pub source_column: usize,
    /// Present when the element's class string resolves to several identical
    /// source spots whose markup is byte-identical: every candidate location.
    /// Edits write to all of them by default; a `location` argument targets one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locations: Option<Vec<Location>>,
}

/// A precise source anchor returned with element markup and carried back only
/// for the matching write. The file hash makes external changes fail closed.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementSourceAnchor {
    pub file: String,
    pub source_start: usize,
    pub source_hash: String,
}

/// Result of applying an element markup edit. A single anchored write returns
/// the refreshed hash so several consecutive settings edits remain guarded.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementHtmlApplyResult {
    pub updated: usize,
    pub source_anchor: Option<ElementSourceAnchor>,
}

/// One located instance of an element: its file, that file's source, and the
/// byte span of the element's markup (opening tag → matching close tag).
#[derive(Debug)]
pub(crate) struct LocatedInstance {
    pub(crate) file: String,
    pub(crate) abs: std::path::PathBuf,
    pub(crate) src: String,
    pub(crate) line: usize,
    pub(crate) start: usize,
    pub(crate) end: usize,
}

/// Resolve an image's complete source markup by its literal rendered `src` and
/// static class signature. This covers imported raw HTML fragments where a
/// shared class appears on many different images and there is no framework
/// source hint. The source `src` is only a locator; returned values always come
/// from the matched markup, and repeated different markup remains ambiguous.
fn locate_image_instances_by_src(
    root: &Path,
    signature: &ElementSignature,
    target: Option<&Location>,
) -> Result<Option<(Vec<LocatedInstance>, Option<Vec<Location>>)>, CommandError> {
    if !signature.tag_name.eq_ignore_ascii_case("img") {
        return Ok(None);
    }
    let Some(rendered_src) = signature.attr_src.as_deref().filter(|src| !src.is_empty()) else {
        return Ok(None);
    };

    let mut instances = Vec::new();
    let mut locations = Vec::new();
    for occurrence in index_src_occurrences(root)
        .into_iter()
        .filter(|occurrence| {
            occurrence.value == rendered_src && occurrence.tag.eq_ignore_ascii_case("img")
        })
    {
        let abs = root.join(&occurrence.file);
        let Ok(src) = std::fs::read_to_string(&abs) else {
            continue;
        };
        let Some(src_span) = find_attr_spans(&src, &["src"]).into_iter().find(|span| {
            span.line == occurrence.line
                && span.column == occurrence.column
                && span.value == rendered_src
                && span.tag.eq_ignore_ascii_case("img")
        }) else {
            continue;
        };
        let Some((tag_start, tag_end)) = image_tag_range(&src, src_span.value_start) else {
            continue;
        };
        let opening_tag = &src[tag_start..tag_end];
        let path_class_attrs = attrs_for_path(&occurrence.file);
        let source_classes = find_attr_spans(opening_tag, path_class_attrs);
        let has_class_attribute = path_class_attrs
            .iter()
            .any(|name| has_attr_name(opening_tag, name));
        let class_matches = if signature.class_name.trim().is_empty() {
            (!has_class_attribute && source_classes.is_empty())
                || (source_classes.len() == 1 && source_classes[0].value.trim().is_empty())
        } else {
            let selected_classes: std::collections::HashSet<&str> =
                signature.class_name.split_whitespace().collect();
            source_classes.len() == 1
                && !source_classes[0].value.trim().is_empty()
                && source_classes[0]
                    .value
                    .split_whitespace()
                    .all(|class| selected_classes.contains(class))
        };
        if !class_matches {
            continue;
        }
        let Some((start, end)) = element_span(&src, src_span.value_start) else {
            continue;
        };
        locations.push(Location {
            file: occurrence.file.clone(),
            line: occurrence.line,
            column: occurrence.column,
        });
        instances.push(LocatedInstance {
            file: occurrence.file,
            abs,
            src,
            line: occurrence.line,
            start,
            end,
        });
    }

    if instances.is_empty() {
        return Ok(None);
    }
    if let Some(target) = target {
        let selected = locations
            .iter()
            .position(|candidate| candidate == target)
            .ok_or_else(|| CommandError::Validation {
                field: "location".into(),
                reason: "that image source location no longer matches — reselect the image".into(),
            })?;
        return Ok(Some((vec![instances.swap_remove(selected)], None)));
    }
    let first_html = &instances[0].src[instances[0].start..instances[0].end];
    if instances
        .iter()
        .any(|instance| &instance.src[instance.start..instance.end] != first_html)
    {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "This image source matches several different source locations, so its saved attributes can't be matched safely. Update it in code instead.".into(),
        });
    }
    let locations = (instances.len() > 1).then_some(locations);
    Ok(Some((instances, locations)))
}

/// Locate the element anchored by the className literal at `file:line` and
/// derive its markup span — the shared tail of every element-markup path, so
/// single- and multi-instance callers derive spans identically.
#[cfg(test)]
fn locate_instance(
    root: &Path,
    file: &str,
    line: usize,
    class_name: &str,
) -> Result<LocatedInstance, CommandError> {
    locate_instance_at(root, file, line, class_name, None)
}

/// Locate a class literal with an optional exact source column. The column is
/// required when a source hint selected between identical same-line siblings;
/// without it, the first same-line literal would be selected again on write.
fn locate_instance_at(
    root: &Path,
    file: &str,
    line: usize,
    class_name: &str,
    column: Option<usize>,
) -> Result<LocatedInstance, CommandError> {
    let abs = root.join(file);
    let src = std::fs::read_to_string(&abs)
        .map_err(|e| classify_fs_error("open this file to edit it", &abs, &e))?;
    let span = find_attr_spans(&src, attrs_for_path(file))
        .into_iter()
        .find(|s| {
            s.line == line
                && s.value == class_name
                && column.map_or(true, |expected| s.column == expected)
        })
        .ok_or_else(|| CommandError::Validation {
            field: "element".into(),
            reason: "source no longer matches — reselect the element".into(),
        })?;
    let (start, end) =
        element_span(&src, span.value_start).ok_or_else(|| CommandError::Validation {
            field: "element".into(),
            reason: "couldn't map this element to its source markup".into(),
        })?;
    Ok(LocatedInstance {
        file: file.to_string(),
        abs,
        src,
        line,
        start,
        end,
    })
}

/// Locate the element's markup span WITHOUT a class anchor, by the same
/// ancestor-file + text ladder "Add class" uses to pick an insertion site
/// ([`locate_insert_site`]).
///
/// A class-less `<div>`/`<section>` has no literal to anchor on, which used to
/// dead-end every markup and structural edit on it (issue #318) even though the
/// editor already trusts this ladder enough to *write a class attribute* into
/// that exact tag. Ambiguity still fails closed — `locate_insert_site` names
/// what it searched and why it couldn't pin one tag. A React source hint makes
/// an empty tree-selected node exact; text and ancestor anchors continue to
/// cover non-React markup where possible.
fn locate_classless_instance(
    root: &Path,
    sig: &ElementSignature,
) -> Result<LocatedInstance, CommandError> {
    let occurrences = index_occurrences_cached(root);
    let (cand, src) = locate_insert_site(root, occurrences.as_slice(), sig)?;
    let inside_open_tag = cand
        .empty_value
        .map(|(start, _)| start)
        .unwrap_or(cand.insert_at);
    let (start, end) =
        element_span(&src, inside_open_tag).ok_or_else(|| CommandError::Validation {
            field: "element".into(),
            reason: "couldn't map this element to its source markup".into(),
        })?;
    Ok(LocatedInstance {
        abs: root.join(&cand.file),
        file: cand.file,
        src,
        line: cand.line,
        start,
        end,
    })
}

/// Locate a classless JSON-backed Astro image from the verified rendered
/// signature. The image resolver proves the literal JSON import/member chain
/// and exact static DOM attributes; this reopens that same authored site so the
/// Settings controls can safely edit its other literal attributes.
fn locate_json_image_instance(
    root: &Path,
    signature: &ElementSignature,
) -> Result<Option<LocatedInstance>, CommandError> {
    if !signature.tag_name.eq_ignore_ascii_case("img") {
        return Ok(None);
    }
    let Some(expected_src) = signature
        .attr_src
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    else {
        return Ok(None);
    };
    let resolution = match crate::commands::edit_json_image::resolve_by_rendered_signature(
        root,
        expected_src,
        signature,
    ) {
        Ok(Some(resolution)) => resolution,
        Ok(None) => return Ok(None),
        Err(()) => {
            return Err(CommandError::Validation {
                field: "image".into(),
                reason: "This image's JSON-backed source could not be matched to one unique authored image. Update it in code instead.".into(),
            });
        }
    };
    let Some((file, source, tag_start, tag_end)) =
        crate::commands::edit_json_image::locate_source_tag(
            root,
            &resolution.source_file,
            resolution.source_line,
            resolution.source_column,
            expected_src,
        )
    else {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "This image's JSON-backed source location could not be verified. Reselect the image.".into(),
        });
    };
    if !json_image_tag_is_safe(&source, tag_start, tag_end) {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "This image uses responsive source markup that cannot be kept in sync safely."
                .into(),
        });
    }
    let Some((start, end)) = element_span(&source, tag_start) else {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "This image's source markup could not be parsed safely.".into(),
        });
    };
    if start != tag_start || end != tag_end {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "This image's source markup did not match the verified opening tag.".into(),
        });
    }
    Ok(Some(LocatedInstance {
        abs: root.join(&file),
        file,
        line: line_col(&source, start).0,
        src: source,
        start,
        end,
    }))
}

/// Locate every editable instance of an element under `root`.
///
/// `Resolved` yields one instance. `Multi` (one class string at several
/// identical source spots) yields all of them when their markup is
/// byte-identical — the markup editor then offers edit-all/pick-one, exactly
/// like the class editor (issue #287) — or the picked one when `target` names
/// a location from the set. Instances whose markup has diverged can't be
/// group-edited safely and fail closed.
///
/// `sig` is the signature the resolution came from; it's what the class-less
/// fallback anchors on, so callers that have it unlock editing for elements
/// with no class attribute (issue #318).
fn locate_instances_at(
    root: &Path,
    resolution: Resolution,
    target: Option<&Location>,
    sig: Option<&ElementSignature>,
) -> Result<(Vec<LocatedInstance>, Option<Vec<Location>>), CommandError> {
    match resolution {
        Resolution::Resolved {
            file,
            line,
            column,
            class_name,
            ..
        } => {
            if let Some(t) = target {
                if t.file != file || t.line != line || t.column != column {
                    return Err(CommandError::Validation {
                        field: "location".into(),
                        reason: "that source location no longer matches — reselect the element"
                            .into(),
                    });
                }
            }
            Ok((
                vec![locate_instance_at(
                    root,
                    &file,
                    line,
                    &class_name,
                    Some(column),
                )?],
                None,
            ))
        }
        Resolution::Multi {
            locations,
            class_name,
        } => {
            if let Some(t) = target {
                if !locations
                    .iter()
                    .any(|l| l.file == t.file && l.line == t.line && l.column == t.column)
                {
                    return Err(CommandError::Validation {
                        field: "location".into(),
                        reason: "that source location no longer matches — reselect the element"
                            .into(),
                    });
                }
                let inst =
                    locate_instance_at(root, &t.file, t.line, &class_name, Some(t.column))?;
                return Ok((vec![inst], Some(locations)));
            }
            let instances = locations
                .iter()
                .map(|l| locate_instance_at(root, &l.file, l.line, &class_name, Some(l.column)))
                .collect::<Result<Vec<_>, _>>()?;
            let first_html = &instances[0].src[instances[0].start..instances[0].end];
            if instances
                .iter()
                .any(|i| &i.src[i.start..i.end] != first_html)
            {
                return Err(CommandError::Validation {
                    field: "element".into(),
                    reason: "This element appears in several places whose markup differs, so editing it here could change the wrong one. Ask your agent to edit it instead.".into(),
                });
            }
            Ok((instances, Some(locations)))
        }
        // No class literal to anchor on — fall back to the tag/ancestor/text
        // ladder rather than dead-ending (issue #318). Without a signature
        // (older call paths / tests) the original "add a class first" refusal
        // stands.
        Resolution::NoClass => match sig {
            Some(sig) => Ok((vec![locate_classless_instance(root, sig)?], None)),
            None => Err(CommandError::Validation {
                field: "element".into(),
                reason: "This element has no class in source to anchor its markup on. Add a class to it first (the Add class action), then its markup becomes editable.".into(),
            }),
        },
        // The class resolver couldn't anchor this element to source (its classes
        // are dynamic/generated). The markup editor is class-anchored, so phrase
        // it for *markup*, not the class-string reason.
        Resolution::ReadOnly { .. } => Err(CommandError::Validation {
            field: "element".into(),
            reason: "This element can't be matched to its source markup (it has no static class to anchor on). Edit it with your agent instead.".into(),
        }),
    }
}

/// Validate the project path, resolve the signature, and locate instances —
/// the command-facing wrapper around [`locate_instances_at`].
fn locate_element_instances(
    project_path: &str,
    signature: ElementSignature,
    target: Option<&Location>,
) -> Result<(Vec<LocatedInstance>, Option<Vec<Location>>), CommandError> {
    let root = validate_project_path(project_path)?;
    if signature.class_name.trim().is_empty() {
        if let Some(image) = locate_json_image_instance(&root, &signature)? {
            return Ok((vec![image], None));
        }
        return match locate_classless_instance(&root, &signature) {
            Ok(instance) => Ok((vec![instance], None)),
            Err(error) => match locate_image_instances_by_src(&root, &signature, target)? {
                Some(resolved) => Ok(resolved),
                None => Err(error),
            },
        };
    }
    let resolution =
        resolve_classname_source_blocking(project_path.to_string(), signature.clone())?;
    match locate_instances_at(&root, resolution, target, Some(&signature)) {
        Ok(resolved) => Ok(resolved),
        Err(error) => match locate_image_instances_by_src(&root, &signature, target)? {
            Some(resolved) => Ok(resolved),
            None => Err(error),
        },
    }
}

/// Resolve an element to the source markup span, file, and contents, plus the
/// byte span — used by `edit_structure`'s insert/duplicate/delete, which need
/// exactly one unambiguous instance (structural ops on one of several
/// identical elements can't default to "all").
pub(crate) fn locate_element(
    project_path: &str,
    signature: ElementSignature,
) -> Result<(String, std::path::PathBuf, String, usize, usize, usize), CommandError> {
    let root = validate_project_path(project_path)?;
    if signature.class_name.trim().is_empty() {
        let inst = locate_classless_instance(&root, &signature)?;
        return Ok((
            inst.file, inst.abs, inst.src, inst.line, inst.start, inst.end,
        ));
    }
    let resolution =
        resolve_classname_source_blocking(project_path.to_string(), signature.clone())?;
    if let Resolution::Multi { .. } = resolution {
        return Err(CommandError::Validation {
            field: "element".into(),
            reason: "This element appears in several identical places, so editing its markup here could change the wrong one. Ask your agent to edit it instead.".into(),
        });
    }
    let (instances, _) = locate_instances_at(&root, resolution, None, Some(&signature))?;
    let inst = instances.into_iter().next().expect("resolved yields one");
    Ok((
        inst.file, inst.abs, inst.src, inst.line, inst.start, inst.end,
    ))
}

/// Resolve a clicked element to its source HTML (opening tag → closing tag).
///
/// `location` (optional) targets one instance of a multi-sourced element —
/// the "just one" path; omitted, a `Multi` element resolves to its shared
/// markup with `locations` listing every spot.
#[tauri::command]
#[tracing::instrument(skip(signature), fields(project = %project_path))]
pub async fn resolve_element_html(
    project_path: String,
    signature: ElementSignature,
    location: Option<Location>,
) -> Result<ElementHtml, CommandError> {
    let span = tracing::Span::current();
    tokio::task::spawn_blocking(move || {
        let _entered = span.enter();
        resolve_element_html_blocking(project_path, signature, location)
    })
    .await
    .map_err(|error| CommandError::Other {
        message: format!("Editor source lookup task failed: {error}"),
    })?
}

fn resolve_element_html_blocking(
    project_path: String,
    signature: ElementSignature,
    location: Option<Location>,
) -> Result<ElementHtml, CommandError> {
    let (instances, locations) =
        locate_element_instances(&project_path, signature, location.as_ref())?;
    let first = &instances[0];
    Ok(ElementHtml {
        file: first.file.clone(),
        line: first.line,
        html: first.src[first.start..first.end].to_string(),
        source_start: first.start,
        source_end: first.end,
        source_hash: content_hash(first.src.as_bytes()),
        source_line: line_col(&first.src, first.start).0,
        source_column: line_col(&first.src, first.start).1,
        locations,
    })
}

/// Replace an element's source markup, after verifying it still equals
/// `old_html` (drift guard — the file may have changed since selection).
///
/// A multi-sourced element writes to every instance (or just `location`, if
/// given), skipping spots whose markup has drifted — mirroring
/// `apply_classname_edit_multi`. Image markup writes require a single instance
/// and a safely parsed opening tag. Returns how many instances were updated;
/// zero (everything drifted) is an error.
#[tauri::command]
#[tracing::instrument(skip(signature, old_html, new_html), fields(project = %project_path))]
pub fn apply_element_html(
    project_path: String,
    signature: ElementSignature,
    old_html: String,
    new_html: String,
    location: Option<Location>,
    source_anchor: Option<ElementSourceAnchor>,
) -> Result<ElementHtmlApplyResult, CommandError> {
    let root = validate_project_path(&project_path)?;
    if let Some(anchor) = source_anchor {
        let result =
            apply_element_html_at_source_anchor(&root, &signature, &anchor, &old_html, &new_html)?;
        invalidate_index_cache(&root);
        return Ok(result);
    }
    let is_image = signature.tag_name.eq_ignore_ascii_case("img");
    let (instances, _) = locate_element_instances(&project_path, signature, location.as_ref())?;
    if is_image {
        if let Some(reason) = image_markup_write_refusal("img", &old_html, instances.len()) {
            return Err(CommandError::Validation {
                field: "image".into(),
                reason: reason.into(),
            });
        }
    }
    let applied = apply_html_to_instances(&instances, &old_html, &new_html)?;
    if applied == 0 {
        return Err(CommandError::Validation {
            field: "old_html".into(),
            reason: "source no longer matches — reselect the element".into(),
        });
    }
    invalidate_index_cache(&root);
    Ok(ElementHtmlApplyResult {
        updated: applied,
        source_anchor: None,
    })
}

/// Apply one image markup change at a previously resolved byte offset. The
/// complete-file hash and exact old markup must both still match; after writing,
/// return the new hash so consecutive edits keep the same guard.
fn apply_element_html_at_source_anchor(
    root: &Path,
    signature: &ElementSignature,
    anchor: &ElementSourceAnchor,
    old_html: &str,
    new_html: &str,
) -> Result<ElementHtmlApplyResult, CommandError> {
    if !signature.tag_name.eq_ignore_ascii_case("img") {
        return Err(CommandError::Validation {
            field: "source_anchor".into(),
            reason: "A source anchor can only be used for a verified image settings edit.".into(),
        });
    }
    let relative = Path::new(&anchor.file);
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err(CommandError::Validation {
            field: "source_anchor".into(),
            reason: "image source path is invalid".into(),
        });
    }
    let canonical_root = root.canonicalize().map_err(CommandError::from)?;
    let canonical_file = root
        .join(relative)
        .canonicalize()
        .map_err(CommandError::from)?;
    if !canonical_file.starts_with(&canonical_root) {
        return Err(CommandError::Validation {
            field: "source_anchor".into(),
            reason: "image source is outside the project".into(),
        });
    }
    let source = std::fs::read_to_string(&canonical_file)
        .map_err(|error| classify_fs_error("open this file to edit it", &canonical_file, &error))?;
    if content_hash(source.as_bytes()) != anchor.source_hash {
        return Err(CommandError::Validation {
            field: "source_anchor".into(),
            reason: "image source changed — reselect the image before editing".into(),
        });
    }
    let end = anchor
        .source_start
        .checked_add(old_html.len())
        .filter(|end| *end <= source.len());
    let Some(end) = end else {
        return Err(CommandError::Validation {
            field: "old_html".into(),
            reason: "image source no longer matches — reselect the image".into(),
        });
    };
    if !source.is_char_boundary(anchor.source_start)
        || !source.is_char_boundary(end)
        || source.get(anchor.source_start..end) != Some(old_html)
    {
        return Err(CommandError::Validation {
            field: "old_html".into(),
            reason: "image source no longer matches — reselect the image".into(),
        });
    }
    if let Some(reason) = image_markup_write_refusal("img", old_html, 1) {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: reason.into(),
        });
    }
    let Some(new_tag) = tag_at(new_html, 0) else {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "This image's updated markup could not be parsed safely.".into(),
        });
    };
    if new_tag.closing || !new_tag.name.eq_ignore_ascii_case("img") {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: "Image settings can only update the selected image element.".into(),
        });
    }
    if let Some(reason) = image_markup_write_refusal("img", new_html, 1) {
        return Err(CommandError::Validation {
            field: "image".into(),
            reason: reason.into(),
        });
    }
    let src_changed = image_src_attribute_changed(old_html, new_html).ok_or_else(|| {
        CommandError::Validation {
            field: "image".into(),
            reason: "This image's source attributes could not be parsed safely.".into(),
        }
    })?;
    if src_changed {
        let new_tag_end = open_tag_end(new_html, 0).ok_or_else(|| CommandError::Validation {
            field: "image".into(),
            reason: "This image's source attributes could not be parsed safely.".into(),
        })?;
        let new_tag = new_html
            .get(..=new_tag_end)
            .ok_or_else(|| CommandError::Validation {
                field: "image".into(),
                reason: "This image's source attributes could not be parsed safely.".into(),
            })?;
        let sources = attribute_ranges(new_tag, "src").ok_or_else(|| CommandError::Validation {
            field: "image".into(),
            reason: "This image's source attributes could not be parsed safely.".into(),
        })?;
        let srcsets =
            attribute_ranges(new_tag, "srcset").ok_or_else(|| CommandError::Validation {
                field: "image".into(),
                reason: "This image's responsive source attributes could not be parsed safely."
                    .into(),
            })?;
        if sources.len() != 1
            || !sources[0].is_static
            || !srcsets.is_empty()
            || image_inside_picture(&source, anchor.source_start) != Some(false)
        {
            return Err(CommandError::Validation {
                field: "image".into(),
                reason:
                    "This image uses responsive source markup that cannot be kept in sync safely."
                        .into(),
            });
        }
    }
    let mut updated = source;
    updated.replace_range(anchor.source_start..end, new_html);
    let updated_hash = content_hash(updated.as_bytes());
    std::fs::write(&canonical_file, &updated).map_err(|error| {
        classify_fs_error("save your change to this file", &canonical_file, &error)
    })?;
    Ok(ElementHtmlApplyResult {
        updated: 1,
        source_anchor: Some(ElementSourceAnchor {
            file: anchor.file.clone(),
            source_start: anchor.source_start,
            source_hash: updated_hash,
        }),
    })
}

/// Compare exact `src` attribute slices in two image tags. Non-source edits can
/// safely preserve `<picture>` and `srcset`; source changes are checked against
/// those responsive forms separately by the anchored writer.
fn image_src_attribute_changed(old_html: &str, new_html: &str) -> Option<bool> {
    let old_end = open_tag_end(old_html, 0)?;
    let new_end = open_tag_end(new_html, 0)?;
    let old_tag = old_html.get(..=old_end)?;
    let new_tag = new_html.get(..=new_end)?;
    let old_sources = attribute_ranges(old_tag, "src")?;
    let new_sources = attribute_ranges(new_tag, "src")?;
    if old_sources.len() != new_sources.len() {
        return Some(true);
    }
    for (old, new) in old_sources.iter().zip(&new_sources) {
        if old_tag.get(old.start..old.end)? != new_tag.get(new.start..new.end)? {
            return Some(true);
        }
    }
    Some(false)
}

/// Write `new_html` over every instance whose span still equals `old_html`.
/// Instances are grouped per file and rewritten in one pass in descending
/// span order, so several spots in the same file don't invalidate each
/// other's offsets; each file is written at most once.
fn apply_html_to_instances(
    instances: &[LocatedInstance],
    old_html: &str,
    new_html: &str,
) -> Result<usize, CommandError> {
    let mut by_file: std::collections::BTreeMap<&std::path::Path, (&str, Vec<(usize, usize)>)> =
        std::collections::BTreeMap::new();
    for inst in instances {
        by_file
            .entry(inst.abs.as_path())
            .or_insert((&inst.src, Vec::new()))
            .1
            .push((inst.start, inst.end));
    }
    let mut applied = 0usize;
    for (abs, (src, mut spans)) in by_file {
        spans.sort_by(|a, b| b.0.cmp(&a.0));
        let mut updated = src.to_string();
        let mut changed = false;
        for (start, end) in spans {
            if &src[start..end] != old_html {
                continue; // drifted since selection — skip this spot
            }
            updated.replace_range(start..end, new_html);
            changed = true;
            applied += 1;
        }
        if changed {
            std::fs::write(abs, updated)
                .map_err(|e| classify_fs_error("save your change to this file", abs, &e))?;
        }
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn srcset_expression_is_not_treated_as_a_static_attribute() {
        let ranges = attribute_ranges(
            r#"<img src="hero.png" srcset={"hero.png 1x" + suffix} />"#,
            "srcset",
        )
        .expect("the JSX attributes should parse");
        assert_eq!(ranges.len(), 1);
        assert!(!ranges[0].is_static);
    }

    #[test]
    fn picture_ancestry_is_case_insensitive_and_skips_markup_comments() {
        let inside = "<!-- <picture> --><PICTURE><source /><IMG";
        assert_eq!(
            image_inside_picture(inside, inside.find("<IMG").unwrap()),
            Some(true)
        );

        let outside = "<!-- <picture> --><picture></picture><img";
        assert_eq!(
            image_inside_picture(outside, outside.find("<img").unwrap()),
            Some(false)
        );
    }

    #[test]
    fn picture_ancestry_fails_closed_when_markup_cannot_be_checked() {
        let malformed = "<PiCtUrE <img";
        assert_eq!(
            image_inside_picture(malformed, malformed.find("<img").unwrap()),
            None
        );

        let unmatched_close = "</picture><img";
        assert_eq!(
            image_inside_picture(unmatched_close, unmatched_close.find("<img").unwrap()),
            None
        );
    }

    #[test]
    fn image_markup_writes_refuse_ambiguous_instances_and_spreads() {
        assert!(image_markup_write_refusal("img", r#"<img alt="hero">"#, 2).is_some());
        assert!(image_markup_write_refusal("img", "<img {...props}>", 1).is_some());
        assert_eq!(
            image_markup_write_refusal("img", r#"<img alt="hero">"#, 1),
            None
        );
        assert_eq!(
            image_markup_write_refusal("div", "<div {...props}>", 2),
            None
        );
    }

    fn span_str(src: &str) -> String {
        let inside = src.find("cls").unwrap();
        let (s, e) = element_span(src, inside).unwrap();
        src[s..e].to_string()
    }

    #[test]
    fn element_span_simple() {
        let src = r#"<section class="cls">hi</section>"#;
        assert_eq!(span_str(src), src);
    }

    #[test]
    fn element_span_nested_same_tag() {
        let src = r#"<div class="cls"><div>inner</div>tail</div>"#;
        assert_eq!(span_str(src), src);
    }

    #[test]
    fn element_span_void_img_has_no_close() {
        let src = r#"<img class="cls" src="x.png">after"#;
        assert_eq!(span_str(src), r#"<img class="cls" src="x.png">"#);
    }

    #[test]
    fn element_span_self_closing() {
        let src = r#"<Custom class="cls" />tail"#;
        assert_eq!(span_str(src), r#"<Custom class="cls" />"#);
    }

    #[test]
    fn element_span_skips_comment_and_quoted_gt() {
        let src = r#"<div class="cls" data-x="a>b"><!-- </div> --><span>x</span></div>"#;
        assert_eq!(span_str(src), src);
    }

    #[test]
    fn element_span_handles_multibyte_utf8_text() {
        // Regression: the forward walk advances byte-by-byte, so a `&str` slice
        // in the comment probe used to panic ("byte index is not a char
        // boundary") the moment it stepped into a multi-byte char in element
        // text (curly quotes, emoji, accents). Must walk past it cleanly.
        let src = "<p class=\"cls\">“Café” — déjà vu 🚀 done</p>tail";
        assert_eq!(
            span_str(src),
            "<p class=\"cls\">“Café” — déjà vu 🚀 done</p>"
        );
    }

    #[test]
    fn element_span_jsx_arrow_handler_does_not_end_the_tag() {
        // Issue #789: the `>` in `=>` used to end the opening tag early. On a
        // self-closing component that also hid the `/`, so the balancer hunted a
        // `</icon>` that never comes and returned None ("couldn't map this
        // element to its source markup").
        let src = r#"<Icon className="cls" onClick={() => go(a > b)} />tail"#;
        assert_eq!(
            span_str(src),
            r#"<Icon className="cls" onClick={() => go(a > b)} />"#
        );
        // Same shape with children, and with a nested same-name tag whose own
        // handler must not throw the depth count off.
        let nested = r#"<div className="cls" onClick={() => a > b}><div onKeyDown={() => c > d}>x</div></div>"#;
        assert_eq!(span_str(nested), nested);
    }

    #[test]
    fn element_span_skips_script_raw_text() {
        // The `<` in `a < b` and the literal `</div>` string inside the script
        // must not be read as markup — the outer div's real close wins.
        let src = r#"<div class="cls"><script>if (a < b) { x("</div>") }</script>done</div>"#;
        assert_eq!(span_str(src), src);
    }

    // ── Multi-instance markup editing (issue #287) ───────────────────────────

    fn multi_res(root: &Path, locs: &[(&str, usize)], class: &str) -> Resolution {
        Resolution::Multi {
            locations: locs
                .iter()
                .map(|(file, line)| {
                    let src = std::fs::read_to_string(root.join(file)).unwrap();
                    let span = find_classname_spans(&src)
                        .into_iter()
                        .find(|span| span.line == *line && span.value == class)
                        .unwrap_or_else(|| panic!("missing {class:?} at {file}:{line}"));
                    Location {
                        file: file.to_string(),
                        line: *line,
                        column: span.column,
                    }
                })
                .collect(),
            class_name: class.to_string(),
        }
    }

    #[test]
    fn multi_identical_markup_resolves_and_applies_to_all() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        let card = r#"export const C = () => <div className="card">Buy now</div>;"#;
        std::fs::write(root.join("A.tsx"), card).unwrap();
        std::fs::write(root.join("B.tsx"), card).unwrap();

        let res = multi_res(root, &[("A.tsx", 1), ("B.tsx", 1)], "card");
        let (instances, locations) = locate_instances_at(root, res, None, None).unwrap();
        assert_eq!(instances.len(), 2);
        assert_eq!(locations.as_ref().map(Vec::len), Some(2));
        let html = &instances[0].src[instances[0].start..instances[0].end];
        assert_eq!(html, r#"<div className="card">Buy now</div>"#);

        let applied =
            apply_html_to_instances(&instances, html, r#"<div className="card">Buy later</div>"#)
                .unwrap();
        assert_eq!(applied, 2);
        for f in ["A.tsx", "B.tsx"] {
            assert!(std::fs::read_to_string(root.join(f))
                .unwrap()
                .contains("Buy later"));
        }
    }

    #[test]
    fn multi_differing_markup_fails_closed() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("A.tsx"),
            r#"export const A = () => <div className="card">Alpha</div>;"#,
        )
        .unwrap();
        std::fs::write(
            root.join("B.tsx"),
            r#"export const B = () => <div className="card">Beta</div>;"#,
        )
        .unwrap();

        let res = multi_res(root, &[("A.tsx", 1), ("B.tsx", 1)], "card");
        let err = locate_instances_at(root, res, None, None).unwrap_err();
        match err {
            CommandError::Validation { reason, .. } => {
                assert!(reason.contains("markup differs"), "got: {reason}")
            }
            other => panic!("expected Validation, got {other:?}"),
        }
    }

    // ── Class-less elements are locatable too (issue #318) ───────────────────

    #[test]
    fn no_class_resolves_via_the_classless_anchor_ladder() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Hero.tsx"),
            "export function Hero() {\n  return (\n    <section id=\"hero\">\n      Welcome aboard\n    </section>\n  );\n}\n",
        )
        .unwrap();

        // The only class-less <section> in source — insert/duplicate/delete used
        // to dead-end here with "add a class to it first".
        let sig = ElementSignature {
            class_name: String::new(),
            tag_name: "section".into(),
            parent_tag_name: None,
            text: Some("Welcome aboard".into()),
            ancestor_classes: vec![],
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        };
        let (instances, locations) =
            locate_instances_at(root, Resolution::NoClass, None, Some(&sig)).unwrap();
        assert!(locations.is_none());
        let inst = &instances[0];
        assert_eq!(inst.file, "Hero.tsx");
        assert_eq!(inst.line, 3);
        assert_eq!(
            &inst.src[inst.start..inst.end],
            "<section id=\"hero\">\n      Welcome aboard\n    </section>"
        );
    }

    #[test]
    fn no_class_without_a_signature_still_refuses() {
        let dir = tempfile::TempDir::new().unwrap();
        let err = locate_instances_at(dir.path(), Resolution::NoClass, None, None).unwrap_err();
        match err {
            CommandError::Validation { reason, .. } => {
                assert!(reason.contains("no class in source"), "got: {reason}")
            }
            other => panic!("expected Validation, got {other:?}"),
        }
    }

    #[test]
    fn no_class_stays_fail_closed_when_several_tags_match() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(root.join("A.tsx"), "<div id=\"a\" />\n").unwrap();
        std::fs::write(root.join("B.tsx"), "<div id=\"b\" />\n").unwrap();

        let sig = ElementSignature {
            class_name: String::new(),
            tag_name: "div".into(),
            parent_tag_name: None,
            text: None,
            ancestor_classes: vec![],
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        };
        let err = locate_instances_at(root, Resolution::NoClass, None, Some(&sig)).unwrap_err();
        match err {
            CommandError::Validation { reason, .. } => {
                // The specific "here's what I searched" wording, not a guess.
                assert!(
                    reason.contains("Couldn't tell which <div>"),
                    "got: {reason}"
                )
            }
            other => panic!("expected Validation, got {other:?}"),
        }
    }

    #[test]
    fn multi_target_location_edits_only_that_instance() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        let card = r#"export const C = () => <div className="card">Buy now</div>;"#;
        std::fs::write(root.join("A.tsx"), card).unwrap();
        std::fs::write(root.join("B.tsx"), card).unwrap();

        let res = multi_res(root, &[("A.tsx", 1), ("B.tsx", 1)], "card");
        let target = match &res {
            Resolution::Multi { locations, .. } => locations
                .iter()
                .find(|location| location.file == "B.tsx")
                .cloned()
                .unwrap(),
            _ => unreachable!("multi_res must return a multi-location resolution"),
        };
        let (instances, _) = locate_instances_at(root, res, Some(&target), None).unwrap();
        assert_eq!(instances.len(), 1);
        assert_eq!(instances[0].file, "B.tsx");

        let applied = apply_html_to_instances(
            &instances,
            r#"<div className="card">Buy now</div>"#,
            r#"<div className="card">Buy later</div>"#,
        )
        .unwrap();
        assert_eq!(applied, 1);
        assert!(std::fs::read_to_string(root.join("B.tsx"))
            .unwrap()
            .contains("Buy later"));
        assert!(std::fs::read_to_string(root.join("A.tsx"))
            .unwrap()
            .contains("Buy now"));
    }

    #[test]
    fn multi_same_file_instances_apply_without_offset_drift() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("List.tsx"),
            "export const L = () => (\n  <ul>\n    <li className=\"item\">One thing</li>\n    <li className=\"item\">One thing</li>\n  </ul>\n);\n",
        )
        .unwrap();

        let res = multi_res(root, &[("List.tsx", 3), ("List.tsx", 4)], "item");
        let (instances, _) = locate_instances_at(root, res, None, None).unwrap();
        assert_eq!(instances.len(), 2);
        let applied = apply_html_to_instances(
            &instances,
            r#"<li className="item">One thing</li>"#,
            r#"<li className="item">Another thing entirely</li>"#,
        )
        .unwrap();
        assert_eq!(applied, 2);
        let updated = std::fs::read_to_string(root.join("List.tsx")).unwrap();
        assert_eq!(updated.matches("Another thing entirely").count(), 2);
        assert!(!updated.contains("One thing"));
    }

    #[test]
    fn multi_apply_skips_drifted_spot() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        let card = r#"export const C = () => <div className="card">Buy now</div>;"#;
        std::fs::write(root.join("A.tsx"), card).unwrap();
        std::fs::write(root.join("B.tsx"), card).unwrap();

        let res = multi_res(root, &[("A.tsx", 1), ("B.tsx", 1)], "card");
        let (instances, _) = locate_instances_at(root, res, None, None).unwrap();
        // B drifts after locating (user edited the file directly).
        std::fs::write(
            root.join("B.tsx"),
            r#"export const C = () => <div className="card">Changed</div>;"#,
        )
        .unwrap();
        // Spans were captured pre-drift; only spans still matching old_html write.
        let fresh_a = locate_instance(root, "A.tsx", 1, "card").unwrap();
        let drifted_b = LocatedInstance {
            src: std::fs::read_to_string(root.join("B.tsx")).unwrap(),
            ..instances.into_iter().find(|i| i.file == "B.tsx").unwrap()
        };
        let applied = apply_html_to_instances(
            &[fresh_a, drifted_b],
            r#"<div className="card">Buy now</div>"#,
            r#"<div className="card">Buy later</div>"#,
        )
        .unwrap();
        assert_eq!(applied, 1);
        assert!(std::fs::read_to_string(root.join("A.tsx"))
            .unwrap()
            .contains("Buy later"));
        assert!(std::fs::read_to_string(root.join("B.tsx"))
            .unwrap()
            .contains("Changed"));
    }

    fn sig(class: &str, tag: &str, ancestors: &[&str]) -> ElementSignature {
        ElementSignature {
            class_name: class.into(),
            tag_name: tag.into(),
            parent_tag_name: None,
            text: None,
            ancestor_classes: ancestors.iter().map(|s| s.to_string()).collect(),
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        }
    }

    #[test]
    fn resolves_unique_classless_astro_json_image_without_a_react_source_hint() {
        let dir = tempfile::TempDir::new().unwrap();
        let canonical_root = dir.path().canonicalize().unwrap();
        let root = canonical_root.as_path();
        std::fs::create_dir_all(root.join("src/pages")).unwrap();
        std::fs::create_dir_all(root.join("src/data")).unwrap();
        std::fs::write(
            root.join("src/data/assets.json"),
            r#"{"updates":{"imgImage":"/images/members.jpg"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("src/pages/index.astro"),
            "---\nimport assets from '../data/assets.json';\n---\n<section>\n<img src={assets.updates.imgImage} alt=\"Vinyl Alliance members meeting in a conference room\" width=\"451\" height=\"451\" />\n</section>\n",
        )
        .unwrap();
        std::fs::create_dir_all(root.join("src/components")).unwrap();
        std::fs::write(
            root.join("src/components/Hero.astro"),
            "---\nimport assets from '../data/assets.json';\nconst record = { image: assets.updates.imgImage, alt: 'Vinyl Alliance members meeting in a conference room' };\n---\n<img src={record.image} alt={record.alt} width=\"954\" height=\"954\" />\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/pages/other.astro"),
            "<img src=\"/images/members.jpg\" alt=\"Members\" width=\"954\" height=\"954\" />\n",
        )
        .unwrap();
        std::fs::write(
            root.join("src/pages/another.astro"),
            "<img src=\"/images/members.jpg\" alt=\"Another image\" width=\"128\" height=\"128\" />\n",
        )
        .unwrap();

        // This mirrors the classless index.astro image used in Vinyl Alliance.
        // The Hero fallback and two literal copies share the URL but have
        // different rendered signatures, so none can become the selected
        // candidate despite the URL-only source search being ambiguous.
        let mut selected = sig("", "img", &[]);
        selected.attr_src = Some("/images/members.jpg".into());
        selected.attr_alt = Some("Vinyl Alliance members meeting in a conference room".into());
        selected.attr_width = Some("451".into());
        selected.attr_height = Some("451".into());
        assert!(selected.source_file.is_none());
        let instance = locate_json_image_instance(root, &selected)
            .unwrap()
            .expect("the unique JSON-backed image should be locatable");
        let settings_markup = ElementHtml {
            file: instance.file.clone(),
            line: instance.line,
            html: instance.src[instance.start..instance.end].to_string(),
            source_start: instance.start,
            source_end: instance.end,
            source_hash: content_hash(instance.src.as_bytes()),
            source_line: line_col(&instance.src, instance.start).0,
            source_column: line_col(&instance.src, instance.start).1,
            locations: None,
        };
        assert_eq!(settings_markup.file, "src/pages/index.astro");
        assert!(settings_markup
            .html
            .contains("src={assets.updates.imgImage}"));

        let authored_markup = std::fs::read_to_string(root.join("src/pages/index.astro")).unwrap();
        let ImageResolution::JsonProperty {
            source_expression_start,
            source_expression_end,
            expression,
            ..
        } = resolve_image_source_in_root(root, selected.clone()).unwrap()
        else {
            panic!("expected the JSON-backed source expression to resolve");
        };
        assert_eq!(
            &authored_markup[source_expression_start..source_expression_end],
            expression
        );

        let next_markup = settings_markup
            .html
            .replace(" height=\"451\"", " height=\"451\" loading=\"lazy\"");
        let write_result = apply_element_html_at_source_anchor(
            root,
            &selected,
            &ElementSourceAnchor {
                file: settings_markup.file.clone(),
                source_start: settings_markup.source_start,
                source_hash: settings_markup.source_hash.clone(),
            },
            &settings_markup.html,
            &next_markup,
        )
        .unwrap();
        assert_eq!(write_result.updated, 1);
        assert!(std::fs::read_to_string(root.join("src/pages/index.astro"))
            .unwrap()
            .contains("loading=\"lazy\""));
        selected.attr_loading = Some("lazy".into());

        let resolved = resolve_image_source_in_root(root, selected).unwrap();

        let ImageResolution::JsonProperty {
            file,
            expression,
            property_path,
            source_file,
            source_line,
            source_expression_start: _,
            source_expression_end: _,
            references,
            scope_known,
            ..
        } = resolved
        else {
            panic!("expected a verified JSON-backed image source");
        };
        assert_eq!(file, "src/data/assets.json");
        assert_eq!(expression, "assets.updates.imgImage");
        assert_eq!(property_path, ["updates", "imgImage"]);
        assert_eq!(source_file, "src/pages/index.astro");
        assert_eq!(source_line, 5);
        assert_eq!(references.len(), 2);
        assert!(scope_known);

        let mut missing_attributes = sig("", "img", &[]);
        missing_attributes.attr_src = Some("/images/members.jpg".into());
        assert!(matches!(
            resolve_image_source_in_root(root, missing_attributes).unwrap(),
            ImageResolution::ReadOnly { .. }
        ));
    }

    #[test]
    fn refuses_classless_astro_json_source_when_multiple_img_sites_match() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/pages")).unwrap();
        std::fs::create_dir_all(root.join("src/data")).unwrap();
        std::fs::write(
            root.join("src/data/assets.json"),
            r#"{"updates":{"imgImage":"/images/members.jpg"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("src/pages/index.astro"),
            "import assets from '../data/assets.json';\n<img src={assets.updates.imgImage} alt=\"Members\" width=\"451\" height=\"451\" />\n<img src={assets.updates.imgImage} alt=\"Members\" width=\"451\" height=\"451\" />\n",
        )
        .unwrap();

        let mut selected = sig("", "img", &[]);
        selected.attr_src = Some("/images/members.jpg".into());
        selected.attr_alt = Some("Members".into());
        selected.attr_width = Some("451".into());
        selected.attr_height = Some("451".into());
        assert!(matches!(
            resolve_image_source_in_root(root, selected).unwrap(),
            ImageResolution::ReadOnly { .. }
        ));
    }

    #[test]
    fn resolves_classless_next_image_json_source_from_a_proven_next_image_import() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/pages")).unwrap();
        std::fs::create_dir_all(root.join("src/data")).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"dependencies":{"next":"14.0.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("src/data/assets.json"),
            r#"{"updates":{"imgImage":"/images/members.jpg"}}"#,
        )
        .unwrap();
        std::fs::write(
            root.join("src/pages/index.tsx"),
            "import HeroImage from 'next/image';\nimport assets from '../data/assets.json';\nexport default function Page() { return <HeroImage src={assets.updates.imgImage} alt=\"Hero\" width={451} height={451} />; }\n",
        )
        .unwrap();

        let mut selected = img_sig(
            "",
            "img",
            "/_next/image?url=%2Fimages%2Fmembers.jpg&w=828&q=75",
        );
        selected.attr_alt = Some("Hero".into());
        selected.attr_width = Some("451".into());
        selected.attr_height = Some("451".into());

        let ImageResolution::JsonProperty {
            file,
            expression,
            source_file,
            ..
        } = resolve_image_source_in_root(root, selected).unwrap()
        else {
            panic!("expected the classless Next Image JSON binding to resolve");
        };
        assert_eq!(file, "src/data/assets.json");
        assert_eq!(expression, "assets.updates.imgImage");
        assert_eq!(source_file, "src/pages/index.tsx");
    }

    #[test]
    fn source_exts_includes_html_only_for_static_projects() {
        // Framework project (Next): `.html` is an export/fixture, not source.
        let next = tempfile::TempDir::new().unwrap();
        std::fs::write(
            next.path().join("package.json"),
            r#"{"dependencies":{"next":"14.0.0"}}"#,
        )
        .unwrap();
        std::fs::write(next.path().join("export.html"), "<div class=\"x\"></div>").unwrap();
        assert!(!source_exts(next.path()).contains(&"html"));

        // Plain static-HTML project: `.html` IS the source.
        let static_site = tempfile::TempDir::new().unwrap();
        std::fs::write(
            static_site.path().join("index.html"),
            "<div class=\"x\"></div>",
        )
        .unwrap();
        assert!(source_exts(static_site.path()).contains(&"html"));
    }

    #[test]
    fn astro_raw_html_image_resolves_to_authored_markup() {
        let dir = tempfile::TempDir::new().unwrap();
        let canonical_root = dir.path().canonicalize().unwrap();
        let root = canonical_root.as_path();
        std::fs::write(root.join("astro.config.mjs"), "export default {};").unwrap();
        std::fs::create_dir_all(root.join("src/content")).unwrap();
        std::fs::create_dir_all(root.join("dist")).unwrap();
        std::fs::write(
            root.join("src/content/home.html"),
            concat!(
                r#"<img class="sticker-img" src="/images/one.svg" alt="One">"#,
                "\n",
                r#"<img class="sticker-img" src="/images/two.svg" alt="Selected sticker">"#,
            ),
        )
        .unwrap();
        std::fs::write(
            root.join("dist/index.html"),
            r#"<img class="generated" src="/images/generated.png">"#,
        )
        .unwrap();

        let occurrences = index_occurrences(root);
        assert!(matches!(
            resolve(&occurrences, &sig("sticker-img", "img", &[])),
            Resolution::Multi { .. }
        ));
        let mut signature = sig("sticker-img", "img", &[]);
        signature.attr_src = Some("/images/two.svg".into());
        let src_occurrences = index_src_occurrences(root);
        let resolved = resolve_src_by_value(&occurrences, &src_occurrences, &signature);
        let ImageResolution::Resolved { file, src, .. } = resolved else {
            panic!(
                "expected the rendered image URL to resolve to authored markup, got {resolved:?}"
            );
        };
        assert_eq!(file, "src/content/home.html");
        assert_eq!(src, "/images/two.svg");
        let authored_markup = std::fs::read_to_string(root.join(&file)).unwrap();
        assert!(authored_markup
            .contains(r#"<img class="sticker-img" src="/images/two.svg" alt="Selected sticker">"#));
        assert!(index_src_occurrences(root)
            .iter()
            .any(|source| source.file == "src/content/home.html"
                && source.value == "/images/two.svg"));
        assert!(!source_files(root)
            .iter()
            .any(|(source, _)| source == "dist/index.html"));
    }

    #[test]
    fn source_hint_pins_one_of_identical_class_literals() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Cards.tsx"),
            "export const Cards = () => <>\n  <div className=\"card\">First</div>\n  <div className=\"card\">Second</div>\n</>;\n",
        )
        .unwrap();

        let occurrences = index_occurrences(root);
        let mut selected = sig("card", "div", &[]);
        selected.source_file = Some("http://localhost:5173/Cards.tsx".into());
        selected.source_line = Some(3);
        // No column is needed when the verified source line contains one
        // matching authored span; the source column is only a tie-breaker.
        let pinned = disambiguate_by_source_hint(root, &occurrences, &selected).unwrap();
        assert_eq!(
            pinned,
            Resolution::Resolved {
                file: "Cards.tsx".into(),
                line: 3,
                column: 19,
                class_name: "card".into(),
                confidence: "source".into(),
            }
        );
    }

    #[test]
    fn source_column_pins_the_second_same_line_sibling_and_locates_it_again() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        let source = "export const Cards = () => (\n  <div className=\"card\">First</div><div className=\"card\">Second</div>\n);\n";
        std::fs::write(root.join("Cards.tsx"), source).unwrap();

        let spans = find_classname_spans(source);
        assert_eq!(spans.len(), 2);
        let second_open = element_span(source, spans[1].value_start).unwrap().0;
        let second_open_column = line_col(source, second_open).1;

        let occurrences = index_occurrences(root);
        let mut selected = sig("card", "div", &[]);
        selected.source_file = Some("http://localhost:5173/Cards.tsx".into());
        selected.source_line = Some(2);
        selected.source_column = Some(second_open_column);

        let pinned = disambiguate_by_source_hint(root, &occurrences, &selected).unwrap();
        let Resolution::Resolved {
            file, line, column, ..
        } = pinned
        else {
            panic!("expected source-pinned resolution");
        };
        assert_eq!(
            (file.as_str(), line, column),
            ("Cards.tsx", 2, spans[1].column)
        );

        // The resolved literal column must survive the second lookup used by
        // structural operations; otherwise the first sibling would be edited.
        let (instances, _) = locate_instances_at(
            root,
            Resolution::Resolved {
                file,
                line,
                column,
                class_name: "card".into(),
                confidence: "source".into(),
            },
            None,
            Some(&selected),
        )
        .unwrap();
        assert_eq!(
            &instances[0].src[instances[0].start..instances[0].end],
            "<div className=\"card\">Second</div>"
        );
    }

    #[test]
    fn source_hint_pins_an_element_when_the_frame_lands_inside_its_markup() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Cards.tsx"),
            "export const Cards = () => (\n  <section className=\"shell\">\n    <div className=\"card\">\n      First\n    </div>\n    <div className=\"card\">\n      Second\n    </div>\n  </section>\n);\n",
        )
        .unwrap();

        let occurrences = index_occurrences(root);
        let mut selected = sig("card", "div", &[]);
        selected.source_file = Some("http://localhost:5173/Cards.tsx".into());
        // The frame points at the text expression inside the second <div>, not
        // at its opening tag or class literal.
        selected.source_line = Some(7);
        selected.source_column = Some(7);

        let pinned = disambiguate_by_source_hint(root, &occurrences, &selected).unwrap();
        let Resolution::Resolved {
            line, confidence, ..
        } = pinned
        else {
            panic!("expected source-pinned resolution");
        };
        assert_eq!(line, 6);
        assert_eq!(confidence, "source");
    }

    #[test]
    fn dom_path_pins_one_of_identical_static_html_elements() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("index.html"),
            "<!doctype html>\n<html>\n<head></head>\n<body><main><div class=\"card\">First</div><div class=\"card\">Second</div></main></body>\n</html>\n",
        )
        .unwrap();

        let occurrences = index_occurrences(root);
        let mut selected = sig("card", "div", &[]);
        // Mirrors ssDomPath: <html> is omitted, while <head> still counts as
        // the first element sibling before <body>.
        selected.dom_path = Some("body:1>main:0>div:1".into());

        let pinned = disambiguate_by_dom_path(root, &occurrences, &selected).unwrap();
        let Resolution::Resolved {
            file,
            line,
            class_name,
            confidence,
            ..
        } = pinned
        else {
            panic!("expected DOM-path-pinned resolution");
        };
        assert_eq!(file, "index.html");
        assert_eq!(line, 4);
        assert_eq!(class_name, "card");
        assert_eq!(confidence, "dom_path");
    }

    #[test]
    fn source_hint_rejects_non_local_remote_file_even_with_matching_suffix() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Cards.tsx"),
            "export const Cards = () => <div className=\"card\">First</div>;\n",
        )
        .unwrap();
        let occurrences = index_occurrences(root);
        let mut selected = sig("card", "div", &[]);
        selected.source_file = Some("https://example.com/Cards.tsx".into());
        selected.source_line = Some(1);

        assert!(disambiguate_by_source_hint(root, &occurrences, &selected).is_none());
    }

    #[test]
    fn hero_paste_destination_matches_nested_rendered_text() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        let home = r#"export default function Home() { return <>
<section className="hero">
  <span className="hero-eyebrow">Plain-CSS starter</span>
  <h1 className="hero-title">Build a fast site, style it by clicking.</h1>
  <div className="hero-actions"><Link href="/about">Get started</Link><a href="https://nextjs.org/docs">Read the docs</a></div>
</section></>; }"#;
        let about = r#"export default function About() { return <>
<section className="hero">
  <span className="hero-eyebrow">About</span>
  <h1 className="hero-title">A starter that stays out of your way.</h1>
  <div className="hero-actions"><Link href="/">Back home</Link></div>
</section></>; }"#;
        std::fs::write(root.join("Home.tsx"), home).unwrap();
        std::fs::write(root.join("About.tsx"), about).unwrap();
        let selected = sig("hero", "section", &[]);
        let occurrences = index_occurrences(root);
        let Resolution::Multi {
            locations,
            class_name,
        } = resolve(&occurrences, &selected)
        else {
            panic!("fixture must reproduce the shared hero class");
        };
        // innerText includes child boundaries and the CSS-uppercase eyebrow.
        let text = "PLAIN-CSS STARTER\nBuild a fast site, style it by clicking.\nGet started\nRead the docs";
        let pinned = disambiguate_by_text(root, &locations, &class_name, text).unwrap();
        let (instances, _) = locate_instances_at(root, pinned, None, Some(&selected)).unwrap();
        assert_eq!(instances.len(), 1);
        assert_eq!(instances[0].file, "Home.tsx");
        let target = &instances[0];
        assert!(target.src[target.start..target.end].starts_with("<section"));
        assert!(target.src[target.start..target.end].ends_with("</section>"));

        // Identical rendered content on two routes is still not a safe target.
        std::fs::write(root.join("About.tsx"), home).unwrap();
        let Resolution::Multi {
            locations,
            class_name,
        } = resolve(&index_occurrences(root), &selected)
        else {
            panic!("both routes still contain hero");
        };
        assert!(disambiguate_by_text(root, &locations, &class_name, text).is_none());
    }

    #[test]
    fn structural_identity_regression() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        let file = root.join("Cards.tsx");
        let src = r#"<main><section className="left"><div className="card">First card text</div></section><section className="right"><div className="card">Second card text</div></section></main>"#;
        std::fs::write(&file, src).unwrap();
        let occurrences = index_occurrences(root);
        let selected = sig("card", "div", &[]);
        let Resolution::Multi { locations, .. } = resolve(&occurrences, &selected) else {
            panic!("same-line siblings must remain distinct");
        };
        assert_eq!(locations.len(), 2);
        assert_ne!(locations[0].column, locations[1].column);
        let pinned = disambiguate_by_text(root, &locations, "card", "Second card text").unwrap();
        let (instances, _) = locate_instances_at(root, pinned, None, Some(&selected)).unwrap();
        assert_eq!(
            &instances[0].src[instances[0].start..instances[0].end],
            r#"<div className="card">Second card text</div>"#
        );

        // Identical empty targets are pinned by their actual enclosing section.
        let empty = src
            .replace("First card text", "")
            .replace("Second card text", "");
        std::fs::write(&file, &empty).unwrap();
        let occurrences = index_occurrences(root);
        let selected = sig("card", "div", &["right"]);
        let pinned = disambiguate_by_ancestor_span(root, &occurrences, &selected).unwrap();
        let (instances, _) = locate_instances_at(root, pinned, None, Some(&selected)).unwrap();
        assert_eq!(instances[0].start, empty.rfind("<div").unwrap());

        // Without ancestor evidence or distinguishing text, refuse to guess.
        let selected = sig("card", "div", &[]);
        assert!(disambiguate_by_ancestor_span(root, &occurrences, &selected).is_none());
        let Resolution::Multi { locations, .. } = resolve(&occurrences, &selected) else {
            panic!("still ambiguous")
        };
        assert!(disambiguate_by_text(root, &locations, "card", "Second card text").is_none());
    }

    #[test]
    fn disambiguate_by_text_pins_the_clicked_instance() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("components")).unwrap();
        // Two distinct paragraphs sharing one utility className but different text.
        std::fs::write(
            root.join("components/About.tsx"),
            "export function About() {\n  return (\n    <p className=\"text-muted leading-relaxed\">\n      With over 65 years of proven performance in the market.\n    </p>\n  );\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("components/Services.tsx"),
            "export function Services() {\n  return (\n    <p className=\"text-muted leading-relaxed\">\n      Custom cabinets built to last for decades.\n    </p>\n  );\n}\n",
        )
        .unwrap();
        let cls = "text-muted leading-relaxed";
        let locations: Vec<Location> = index_occurrences(root)
            .into_iter()
            .map(|o| Location {
                file: o.file,
                line: o.line,
                column: o.column,
            })
            .collect();

        // The clicked element's text pins exactly one location.
        match disambiguate_by_text(
            root,
            &locations,
            cls,
            "With over 65 years of proven performance in the market.",
        ) {
            Some(Resolution::Resolved {
                file, confidence, ..
            }) => {
                assert_eq!(file, "components/About.tsx");
                assert_eq!(confidence, "text");
            }
            other => panic!("expected Resolved(text), got {other:?}"),
        }
        // Text not present in any candidate → no pin (stays Multi).
        assert!(disambiguate_by_text(root, &locations, cls, "Totally unrelated copy.").is_none());
        // Too-short text → no pin (not distinctive enough).
        assert!(disambiguate_by_text(root, &locations, cls, "Hi").is_none());
    }

    #[test]
    fn finds_static_classnames_skips_dynamic() {
        let src = r#"
            export function C() {
              return (
                <div className="flex p-4">
                  <span className={"text-sm"}>hi</span>
                  <a className={clsx("a", b)}>x</a>
                  <p className={`pad-${n}`}>y</p>
                  <b className={`static-tpl`}>z</b>
                </div>
              );
            }
        "#;
        let spans = find_classname_spans(src);
        let values: Vec<&str> = spans.iter().map(|s| s.value.as_str()).collect();
        assert!(values.contains(&"flex p-4"));
        assert!(values.contains(&"text-sm"));
        assert!(values.contains(&"static-tpl"));
        // clsx(...) and `pad-${n}` are dynamic — not indexed.
        assert!(!values.iter().any(|v| v.contains("a") && v.len() == 1));
        assert!(!values.contains(&"pad-"));
        assert_eq!(values.len(), 3);
    }

    #[test]
    fn does_not_match_identifier_substrings() {
        let src = r#"const myClassName = "x"; setClassName("y");"#;
        assert!(find_classname_spans(src).is_empty());
    }

    #[test]
    fn span_line_and_tag_are_correct() {
        let src = "<section className=\"a b\">\n  <div className=\"c\" />\n</section>";
        let spans = find_classname_spans(src);
        assert_eq!(spans[0].value, "a b");
        assert_eq!(spans[0].line, 1);
        assert_eq!(spans[0].tag, "section");
        assert_eq!(spans[1].value, "c");
        assert_eq!(spans[1].line, 2);
        assert_eq!(spans[1].tag, "div");
    }

    #[test]
    fn astro_scans_both_class_and_classname() {
        // An .astro file: HTML `class` in the template, plus `className` on an
        // embedded React island, plus dynamic forms that must stay read-only.
        let src = r#"---
import Card from '../components/Card.astro';
const items = [];
---
<section class="flex p-4">
  <h1 class="text-2xl font-bold">Hi</h1>
  <ul class:list={["a", "b"]}>
    <li class={items.length ? "on" : "off"}>x</li>
  </ul>
  <ReactWidget className="grid gap-2" />
</section>"#;
        let spans = find_attr_spans(src, attrs_for_ext("astro"));
        let values: Vec<&str> = spans.iter().map(|s| s.value.as_str()).collect();
        assert!(values.contains(&"flex p-4"));
        assert!(values.contains(&"text-2xl font-bold"));
        assert!(values.contains(&"grid gap-2")); // island className
                                                 // class:list and the ternary class={...} are dynamic — not indexed.
        assert!(!values.contains(&"on"));
        assert!(!values.contains(&"off"));
        assert_eq!(values.len(), 3);
    }

    #[test]
    fn class_needle_does_not_double_count_classname() {
        // Scanning both names over `className="..."` must yield exactly one span:
        // the `class` prefix is rejected because the next char is `N`, not `=`.
        let src = r#"<div className="flex" />"#;
        let spans = find_attr_spans(src, attrs_for_ext("astro"));
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].value, "flex");
    }

    #[test]
    fn class_needle_ignores_js_class_declarations() {
        // Astro frontmatter is JS/TS — a `class Foo {}` must not be picked up.
        let src = "---\nclass Foo { bar = 1; }\n---\n<div class=\"p-2\" />";
        let spans = find_attr_spans(src, attrs_for_ext("astro"));
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].value, "p-2");
    }

    #[test]
    fn liquid_scans_class_and_interpolated_values_stay_unresolvable() {
        let src = r#"{% schema %}{ "name": "Hero" }{% endschema %}
<section class="hero hero--{{ section.settings.style }}">
  <h1 class="hero__heading">{{ section.settings.heading }}</h1>
  {% if section.settings.show_cta %}
    <a class="btn btn--primary" href="{{ section.settings.url }}">Go</a>
  {% endif %}
</section>"#;
        let spans = find_attr_spans(src, attrs_for_ext("liquid"));
        let values: Vec<&str> = spans.iter().map(|s| s.value.as_str()).collect();
        assert!(values.contains(&"hero__heading"));
        assert!(values.contains(&"btn btn--primary"));
        // The interpolated class IS indexed as literal source text — but it can
        // never equal a rendered DOM className, so resolution stays read-only.
        let interpolated = "hero hero--{{ section.settings.style }}";
        assert!(values.contains(&interpolated));
        let occs = vec![occ(interpolated, "sections/hero.liquid", 2, "section")];
        assert!(matches!(
            resolve(&occs, &sig("hero hero--bold", "section", &[])),
            Resolution::ReadOnly { .. }
        ));
    }

    #[test]
    fn astro_component_name_from_filename() {
        assert_eq!(
            astro_component_name("src/components/Header.astro").as_deref(),
            Some("Header")
        );
        assert_eq!(
            astro_component_name("Footer.astro").as_deref(),
            Some("Footer")
        );
    }

    fn occ(class: &str, file: &str, line: usize, tag: &str) -> Occurrence {
        Occurrence {
            class_name: class.into(),
            file: file.into(),
            line,
            column: 1,
            tag: tag.into(),
        }
    }

    #[test]
    fn resolves_unique_string() {
        let occs = vec![occ("flex p-4", "a.tsx", 3, "div")];
        match resolve(&occs, &sig("flex p-4", "div", &[])) {
            Resolution::Resolved {
                confidence, file, ..
            } => {
                assert_eq!(confidence, "unique");
                assert_eq!(file, "a.tsx");
            }
            other => panic!("expected Resolved, got {other:?}"),
        }
    }

    #[test]
    fn dynamic_or_missing_is_read_only() {
        let occs = vec![occ("flex", "a.tsx", 1, "div")];
        assert!(matches!(
            resolve(&occs, &sig("bg-red-500 dynamic", "div", &[])),
            Resolution::ReadOnly { .. }
        ));
    }

    #[test]
    fn classless_element_resolves_to_no_class_not_read_only() {
        // An element with NO class isn't "dynamic" — it's insertable. The distinct
        // status lets frontends offer "Add class" instead of a dead-end banner.
        let occs = vec![occ("flex", "a.tsx", 1, "div")];
        assert!(matches!(
            resolve(&occs, &sig("", "div", &[])),
            Resolution::NoClass
        ));
        assert!(matches!(
            resolve(&occs, &sig("   ", "p", &[])),
            Resolution::NoClass
        ));
        // Serialized shape matches the TS mirror (`{ status: 'no_class' }`).
        let json = serde_json::to_string(&Resolution::NoClass).unwrap();
        assert_eq!(json, r#"{"status":"no_class"}"#);
    }

    #[test]
    fn disambiguates_by_tag() {
        let occs = vec![
            occ("p-2", "a.tsx", 1, "div"),
            occ("p-2", "a.tsx", 2, "span"),
        ];
        match resolve(&occs, &sig("p-2", "span", &[])) {
            Resolution::Resolved {
                line, confidence, ..
            } => {
                assert_eq!(line, 2);
                assert_eq!(confidence, "tag");
            }
            other => panic!("expected Resolved, got {other:?}"),
        }
    }

    #[test]
    fn anchors_to_unique_ancestor_file() {
        // "flex" appears in two files; the unique ancestor pins the right one.
        let occs = vec![
            occ("flex", "Hero.tsx", 5, "div"),
            occ("flex", "Footer.tsx", 9, "div"),
            occ("hero-wrap unique", "Hero.tsx", 2, "section"),
        ];
        match resolve(&occs, &sig("flex", "div", &["hero-wrap unique"])) {
            Resolution::Resolved {
                file,
                line,
                confidence,
                ..
            } => {
                assert_eq!(file, "Hero.tsx");
                assert_eq!(line, 5);
                assert_eq!(confidence, "ancestor");
            }
            other => panic!("expected Resolved, got {other:?}"),
        }
    }

    #[test]
    fn unresolvable_repeats_are_multi_editable() {
        let occs = vec![
            occ("flex", "a.tsx", 1, "div"),
            occ("flex", "b.tsx", 1, "div"),
        ];
        match resolve(&occs, &sig("flex", "div", &["also-not-unique"])) {
            Resolution::Multi {
                locations,
                class_name,
            } => {
                assert_eq!(locations.len(), 2);
                assert_eq!(class_name, "flex");
                // Sorted by (file, line).
                assert_eq!(locations[0].file, "a.tsx");
                assert_eq!(locations[1].file, "b.tsx");
            }
            other => panic!("expected Multi, got {other:?}"),
        }
    }

    #[test]
    fn write_back_replaces_only_the_value() {
        let dir = std::env::temp_dir().join(format!("ss-edit-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("C.tsx");
        std::fs::write(&file, "const x=1;\n<div className=\"p-4 flex\">\n").unwrap();

        let spans = find_classname_spans(&std::fs::read_to_string(&file).unwrap());
        assert_eq!(spans[0].value, "p-4 flex");

        // Simulate the write-back's surgical replacement directly (command layer
        // adds path validation we can't exercise outside the ShipStudio root).
        let src = std::fs::read_to_string(&file).unwrap();
        let span = find_classname_spans(&src)
            .into_iter()
            .find(|s| s.line == 2 && s.value == "p-4 flex")
            .unwrap();
        let mut updated = String::new();
        updated.push_str(&src[..span.value_start]);
        updated.push_str("p-6 flex");
        updated.push_str(&src[span.value_end..]);
        std::fs::write(&file, &updated).unwrap();

        let after = std::fs::read_to_string(&file).unwrap();
        assert_eq!(after, "const x=1;\n<div className=\"p-6 flex\">\n");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn multi_write_back_updates_matches_skips_drift() {
        let dir = std::env::temp_dir().join(format!("ss-multi-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let canon_root = dir.canonicalize().unwrap();
        let a = dir.join("A.tsx");
        let b = dir.join("B.tsx");
        let c = dir.join("C.tsx");
        std::fs::write(&a, "<div className=\"flex p-4\" />\n").unwrap();
        std::fs::write(&b, "x\n<span className=\"flex p-4\" />\n").unwrap();
        std::fs::write(&c, "<div className=\"other\" />\n").unwrap(); // drift: won't match

        let replaced = |file: &str, line: usize| {
            try_replace_classname(&dir, &canon_root, file, line, "flex p-4", "flex p-8")
        };
        assert!(replaced("A.tsx", 1));
        assert!(replaced("B.tsx", 2));
        assert!(!replaced("C.tsx", 1)); // value differs → skipped
        assert!(!replaced("A.tsx", 99)); // wrong line → skipped

        assert_eq!(
            std::fs::read_to_string(&a).unwrap(),
            "<div className=\"flex p-8\" />\n"
        );
        assert_eq!(
            std::fs::read_to_string(&b).unwrap(),
            "x\n<span className=\"flex p-8\" />\n"
        );
        assert_eq!(
            std::fs::read_to_string(&c).unwrap(),
            "<div className=\"other\" />\n"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    // ── Text content ──────────────────────────────────────────────────────

    /// Locate the text after the (single) className span in `src`.
    fn text_after_class(src: &str) -> Option<TextSpan> {
        let span = find_classname_spans(src).into_iter().next()?;
        text_run_in_tag(src, span.value_end + 1)
    }

    #[test]
    fn text_run_reads_plain_leaf_text() {
        let src = "<h1 className=\"hero\">Welcome to Trase</h1>";
        let ts = text_after_class(src).unwrap();
        assert_eq!(ts.value, "Welcome to Trase");
        assert_eq!(ts.line, 1);
        // Edits the trimmed run only.
        assert_eq!(&src[ts.value_start..ts.value_end], "Welcome to Trase");
    }

    #[test]
    fn text_run_trims_surrounding_whitespace() {
        let src = "<h1 className=\"hero\">\n  Welcome\n</h1>";
        let ts = text_after_class(src).unwrap();
        assert_eq!(ts.value, "Welcome");
        assert_eq!(ts.line, 2);
        assert_eq!(&src[ts.value_start..ts.value_end], "Welcome");
    }

    #[test]
    fn text_run_rejects_dynamic_mixed_and_selfclosing() {
        // Dynamic expression child.
        assert!(text_after_class("<h1 className=\"a\">{title}</h1>").is_none());
        // Partially dynamic.
        assert!(text_after_class("<h1 className=\"a\">Total: {n}</h1>").is_none());
        // A non-inline (block) child element → mixed content.
        assert!(text_after_class("<p className=\"a\"><div>x</div> y</p>").is_none());
        // Self-closing.
        assert!(text_after_class("<img className=\"a\" />").is_none());
        // Empty.
        assert!(text_after_class("<div className=\"a\"></div>").is_none());
    }

    #[test]
    fn text_run_keeps_inline_formatting() {
        // Inline formatting tags are part of editable text and kept verbatim.
        let ts = text_after_class("<p className=\"a\">Hi <em>there</em> friend</p>").unwrap();
        assert_eq!(ts.value, "Hi <em>there</em> friend");
        let link = text_after_class("<p className=\"a\">See <a href=\"/x\">docs</a></p>").unwrap();
        assert_eq!(link.value, "See <a href=\"/x\">docs</a>");
        // Nested inline tags: the inner </strong> doesn't end the run early.
        let nested =
            text_after_class("<p className=\"a\"><strong>Bold <em>both</em></strong></p>").unwrap();
        assert_eq!(nested.value, "<strong>Bold <em>both</em></strong>");
    }

    #[test]
    fn text_run_rejects_inline_tag_with_dynamic_attr() {
        // A dynamic href inside an inline tag would be clobbered on save — refuse it.
        assert!(text_after_class("<p className=\"a\">See <a href={url}>docs</a></p>").is_none());
    }

    #[test]
    fn tag_parsing_is_quote_aware() {
        // A `>` inside an attribute value must not truncate the tag.
        let ts = text_after_class("<p className=\"a\"><a title=\"a > b\">x</a></p>").unwrap();
        assert_eq!(ts.value, "<a title=\"a > b\">x</a>");
    }

    #[test]
    fn text_run_ignores_gt_inside_attrs_and_expressions() {
        // `>` inside an attribute string and inside a `{…}` expression must not be
        // mistaken for the tag close.
        let src = "<button className=\"b\" title=\"a > b\" onClick={() => go(1>0)}>Click</button>";
        let ts = text_after_class(src).unwrap();
        assert_eq!(ts.value, "Click");
    }

    #[test]
    fn text_run_handles_astro_class_attr() {
        let src = "<h1 class=\"title\">Hello Astro</h1>";
        let span = find_attr_spans(src, attrs_for_ext("astro"))
            .into_iter()
            .next()
            .unwrap();
        let ts = text_run_in_tag(src, span.value_end + 1).unwrap();
        assert_eq!(ts.value, "Hello Astro");
    }

    #[test]
    fn text_write_back_replaces_only_trimmed_run() {
        let src = "<h1 className=\"hero\">\n  Old Title\n</h1>\n";
        let span = find_text_spans(src)
            .into_iter()
            .find(|s| s.value == "Old Title")
            .unwrap();
        let mut updated = String::new();
        updated.push_str(&src[..span.value_start]);
        updated.push_str("New Title");
        updated.push_str(&src[span.value_end..]);
        // Surrounding whitespace/newlines preserved.
        assert_eq!(updated, "<h1 className=\"hero\">\n  New Title\n</h1>\n");
    }

    #[test]
    fn find_text_spans_locates_by_line_and_value() {
        let src = "<a className=\"x\">Home</a>\n<a className=\"y\">About</a>\n";
        let spans = find_text_spans(src);
        let home = spans.iter().find(|s| s.value == "Home").unwrap();
        let about = spans.iter().find(|s| s.value == "About").unwrap();
        assert_eq!(home.line, 1);
        assert_eq!(about.line, 2);
    }

    #[test]
    fn text_run_keeps_br_line_breaks() {
        // A multi-line heading with <br /> is editable; the br is part of the value.
        let src = "<h1 className=\"hero\">Elite AI Performance.<br />Powered By Trase.</h1>";
        let ts = text_after_class(src).unwrap();
        assert_eq!(ts.value, "Elite AI Performance.<br />Powered By Trase.");
        // A non-inline element is still mixed content.
        assert!(text_after_class("<h1 className=\"a\">Hi <div>there</div></h1>").is_none());
        // <break> must not be mistaken for <br>.
        assert!(text_after_class("<h1 className=\"a\">x<break>y</h1>").is_none());
    }

    #[test]
    fn normalize_text_collapses_br_case_and_whitespace() {
        // innerText (rendered, uppercased, br→newline) normalizes to match the source.
        assert_eq!(
            normalize_text("Trusted Where Failure Is\nNot An Option."),
            normalize_text("Trusted Where Failure Is<br />Not An Option.")
        );
        assert_eq!(
            normalize_text("KEY INDUSTRIES"),
            normalize_text("Key Industries")
        );
        assert_eq!(normalize_text("  a   b "), "a b");
    }

    fn toc(value: &str, file: &str, line: usize, tag: &str) -> TextOccurrence {
        TextOccurrence {
            value: value.into(),
            norm: normalize_text(value),
            file: file.into(),
            line,
            column: 1,
            tag: tag.into(),
        }
    }

    #[test]
    fn content_search_resolves_unique_classless_text() {
        let texts = vec![toc("Health systems.", "index.astro", 5, "p")];
        let sig = ElementSignature {
            class_name: String::new(),
            tag_name: "p".into(),
            parent_tag_name: None,
            text: Some("Health systems.".into()),
            ancestor_classes: vec![],
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        };
        match resolve_text_by_content(&[], &texts, &sig) {
            TextResolution::Resolved { line, text, .. } => {
                assert_eq!(line, 5);
                assert_eq!(text, "Health systems.");
            }
            other => panic!("expected Resolved, got {other:?}"),
        }
    }

    #[test]
    fn content_search_disambiguates_repeated_class_by_text() {
        // Two <span class="tag"> with different copy — resolved by unique text.
        let texts = vec![
            toc("Key Industries", "index.astro", 10, "span"),
            toc("Our Platform", "index.astro", 20, "span"),
        ];
        let sig = ElementSignature {
            class_name: "tag".into(),
            tag_name: "span".into(),
            parent_tag_name: None,
            text: Some("KEY INDUSTRIES".into()), // CSS-uppercased innerText
            ancestor_classes: vec![],
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        };
        match resolve_text_by_content(&[], &texts, &sig) {
            TextResolution::Resolved { line, text, .. } => {
                assert_eq!(line, 10);
                assert_eq!(text, "Key Industries");
            }
            other => panic!("expected Resolved, got {other:?}"),
        }
    }

    #[test]
    fn content_search_ambiguous_is_read_only() {
        let texts = vec![
            toc("Read more", "a.tsx", 1, "a"),
            toc("Read more", "b.tsx", 1, "a"),
        ];
        let sig = ElementSignature {
            class_name: String::new(),
            tag_name: "a".into(),
            parent_tag_name: None,
            text: Some("Read more".into()),
            ancestor_classes: vec![],
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        };
        assert!(matches!(
            resolve_text_by_content(&[], &texts, &sig),
            TextResolution::ReadOnly { .. }
        ));
    }

    #[test]
    fn text_run_rejects_multi_element_container() {
        // A flex row of two buttons (two element children, no direct text) is a layout
        // container, not an editable text block.
        assert!(text_after_class(
            "<div className=\"flex\"><a href=\"/a\">One</a><a href=\"/b\">Two</a></div>"
        )
        .is_none());
        // But prose with multiple inline links (has direct text) stays editable.
        assert!(text_after_class(
            "<p className=\"x\">See <a href=\"/a\">one</a> or <a href=\"/b\">two</a></p>"
        )
        .is_some());
    }

    #[test]
    fn text_run_allows_string_literal_expression() {
        // {" "} is static text, not a dynamic expression — the run stays editable.
        let ts = text_after_class("<p className=\"x\">Hello{\" \"}world</p>").unwrap();
        assert_eq!(ts.value, "Hello{\" \"}world");
        // A real expression still disqualifies it.
        assert!(text_after_class("<p className=\"x\">Hello {name}</p>").is_none());
    }

    #[test]
    fn normalize_matches_entities_and_string_exprs() {
        // Rendered innerText (decoded, real spaces) matches encoded source.
        assert_eq!(
            normalize_text("right rep &mdash; based{\" \"}on intent"),
            normalize_text("right rep — based on intent")
        );
        assert_eq!(normalize_text("Tom &amp; Jerry"), "tom & jerry");
        assert_eq!(normalize_text("a &#8212; b"), "a — b");
    }

    #[test]
    fn jsxify_class_attr_maps_class_for_jsx_only() {
        // JSX/TSX: class -> className so re-inserted inline elements keep their styling.
        assert_eq!(
            jsxify_class_attr("a <span class=\"x y\">b</span>", "page.tsx"),
            "a <span className=\"x y\">b</span>"
        );
        assert_eq!(
            jsxify_class_attr("<a href=\"/x\" class=\"btn\">go</a>", "Hero.jsx"),
            "<a href=\"/x\" className=\"btn\">go</a>"
        );
        // Astro keeps `class`; plain text is untouched.
        assert_eq!(
            jsxify_class_attr("<span class=\"x\">b</span>", "index.astro"),
            "<span class=\"x\">b</span>"
        );
        assert_eq!(jsxify_class_attr("just text", "page.tsx"), "just text");
    }

    #[test]
    fn illegal_markup_allows_inline_only() {
        assert!(!has_illegal_markup("Plain text"));
        assert!(!has_illegal_markup("Line one<br />Line two"));
        assert!(!has_illegal_markup(
            "Make it <strong>bold</strong> and <em>italic</em>"
        ));
        assert!(!has_illegal_markup("A <a href=\"/x\">link</a>"));
        // Block/other elements and expressions are rejected.
        assert!(has_illegal_markup("Has <div>block</div>"));
        assert!(has_illegal_markup("Has <img src=\"x\">"));
        assert!(has_illegal_markup("Has {expr}"));
    }

    use std::collections::BTreeMap;
    fn default_map() -> BTreeMap<String, u32> {
        DEFAULT_BREAKPOINTS
            .iter()
            .map(|(n, p)| (n.to_string(), *p))
            .collect()
    }

    #[test]
    fn classify_file_by_next_conventions() {
        assert_eq!(classify_file("app/about/page.tsx"), FileKind::Page);
        assert_eq!(classify_file("app/layout.tsx"), FileKind::Layout);
        assert_eq!(classify_file("app/blog/layout.jsx"), FileKind::Layout);
        assert_eq!(classify_file("components/Header.tsx"), FileKind::Component);
        assert_eq!(classify_file("pages/about.tsx"), FileKind::Page);
        assert_eq!(classify_file("pages/_app.tsx"), FileKind::Layout);
    }

    #[test]
    fn classify_file_by_astro_conventions() {
        assert_eq!(classify_file("src/pages/index.astro"), FileKind::Page);
        assert_eq!(classify_file("src/pages/blog/[slug].astro"), FileKind::Page);
        assert_eq!(classify_file("src/layouts/Base.astro"), FileKind::Layout);
        assert_eq!(
            classify_file("src/components/Header.astro"),
            FileKind::Component
        );
    }

    #[test]
    fn enclosing_component_finds_the_wrapping_component() {
        let src =
            "import x;\nexport default function Hero() {\n  return <h1 className=\"a\" />;\n}\n";
        assert_eq!(enclosing_component(src, 3).as_deref(), Some("Hero"));
        let src2 = "const Card = () => {\n  return <div className=\"c\" />;\n};\n";
        assert_eq!(enclosing_component(src2, 2).as_deref(), Some("Card"));
        // A lowercase helper isn't a component.
        let src3 = "function helper() {\n  return null;\n}\n";
        assert_eq!(enclosing_component(src3, 2), None);
    }

    #[test]
    fn find_jsx_usages_is_boundary_checked() {
        let src = "<Hero />\n<HeroBar/>\n<div><Hero></Hero></div>\n";
        assert_eq!(find_jsx_usages(src, "Hero"), vec![1, 3]); // not <HeroBar
        assert_eq!(find_jsx_usages(src, "HeroBar"), vec![2]);
    }

    #[test]
    fn parse_len_px_units() {
        assert_eq!(parse_len_px("48rem"), Some(768)); // rem → ×16
        assert_eq!(parse_len_px("40rem"), Some(640));
        assert_eq!(parse_len_px("768px"), Some(768));
        assert_eq!(parse_len_px("768"), Some(768)); // unitless → px
        assert_eq!(parse_len_px("var(--x)"), None);
        assert_eq!(parse_len_px("calc(100% - 1px)"), None);
    }

    #[test]
    fn css_breakpoints_override_remove_and_custom() {
        let mut map = default_map();
        let css = r#"
            @theme {
              --breakpoint-md: 50rem;     /* override */
              --breakpoint-lg: initial;   /* remove */
              --breakpoint-tablet: 900px; /* custom */
            }
        "#;
        assert!(apply_css_breakpoints(css, &mut map));
        assert_eq!(map.get("md"), Some(&800)); // 50rem
        assert_eq!(map.get("lg"), None); // removed
        assert_eq!(map.get("tablet"), Some(&900)); // custom name
        assert_eq!(map.get("sm"), Some(&640)); // untouched default kept
    }

    #[test]
    fn css_wildcard_initial_clears_defaults() {
        let mut map = default_map();
        let css = "--breakpoint-*: initial;\n--breakpoint-md: 768px;";
        assert!(apply_css_breakpoints(css, &mut map));
        assert_eq!(map.len(), 1);
        assert_eq!(map.get("md"), Some(&768));
    }

    #[test]
    fn no_css_breakpoints_is_not_touched() {
        let mut map = default_map();
        // A var() usage that merely mentions --breakpoint must not count as a decl.
        assert!(!apply_css_breakpoints(
            "width: var(--breakpoint-md);",
            &mut map
        ));
        assert_eq!(map.len(), DEFAULT_BREAKPOINTS.len());
    }

    #[test]
    fn v3_screens_literal_merges() {
        let mut map = default_map();
        let cfg = r#"module.exports = { theme: { screens: { sm: '480px', md: "800px" } } };"#;
        apply_v3_screens(cfg, &mut map);
        assert_eq!(map.get("sm"), Some(&480));
        assert_eq!(map.get("md"), Some(&800));
        assert_eq!(map.get("lg"), Some(&1024)); // default kept
    }

    #[test]
    fn v3_screens_non_literal_is_ignored() {
        let mut map = default_map();
        // function/spread screens → keep defaults, don't crash.
        let cfg = r#"export default { theme: { screens: require('./bp') } }"#;
        apply_v3_screens(cfg, &mut map);
        assert_eq!(map, default_map());
    }

    #[test]
    fn tailwind_active_requires_a_real_integration() {
        let dir = std::env::temp_dir().join(format!("ss-tw-{}", std::process::id()));
        let chk = tailwind_active_at;

        // Astro WITHOUT the Vite plugin — a bare `@import "tailwindcss"` doesn't compile.
        let a = dir.join("no-tw");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(a.join("astro.config.mjs"), "export default {{ }}").unwrap();
        std::fs::write(a.join("global.css"), "@import \"tailwindcss\";").unwrap();
        assert!(!chk(&a), "import alone, no plugin → not active");

        // Astro WITH the Vite plugin wired in → active.
        let b = dir.join("astro-tw");
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(
            b.join("astro.config.mjs"),
            "import tailwindcss from '@tailwindcss/vite';\nexport default {{ vite: {{ plugins: [tailwindcss()] }} }}",
        )
        .unwrap();
        assert!(chk(&b), "astro.config wires tailwind → active");

        // A v3-style config file present → active.
        let c = dir.join("v3");
        std::fs::create_dir_all(&c).unwrap();
        std::fs::write(c.join("tailwind.config.js"), "module.exports = {{}}").unwrap();
        assert!(chk(&c), "tailwind.config.js present → active");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tailwind_detection_resolves_monorepo_workspace_subpath() {
        // Regression for #83: a monorepo whose web app (with Tailwind wired in)
        // lives in a subfolder must still light up the visual editor. Detection
        // against the repo root sees no config; it must run against the resolved
        // `workspace_subpath`, the way the command now does via validate_workspace_path.
        use crate::types::ProjectMetadata;
        use crate::utils::resolve_workspace_path;

        let dir = std::env::temp_dir().join(format!("ss-tw-mono-{}", std::process::id()));
        let app = dir.join("website");
        std::fs::create_dir_all(&app).unwrap();

        // Tailwind v4 wired only inside the subfolder (PostCSS plugin, no root config).
        std::fs::write(
            app.join("postcss.config.mjs"),
            "export default { plugins: { '@tailwindcss/postcss': {} } };",
        )
        .unwrap();

        // .shipstudio/project.json points the workspace at the subfolder.
        let ss = dir.join(".shipstudio");
        std::fs::create_dir_all(&ss).unwrap();
        let meta = ProjectMetadata {
            workspace_subpath: Some("website".to_string()),
            ..ProjectMetadata::default()
        };
        std::fs::write(
            ss.join("project.json"),
            serde_json::to_string(&meta).unwrap(),
        )
        .unwrap();

        // The bug: detection against the repo root is blind to the subfolder config.
        assert!(
            !tailwind_active_at(&dir),
            "repo root carries no Tailwind config"
        );
        // The fix: resolving the workspace first finds it.
        assert!(
            tailwind_active_at(&resolve_workspace_path(&dir)),
            "resolved workspace subfolder has Tailwind wired in"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn project_uses_react_matches_only_the_react_dependency() {
        let dir = std::env::temp_dir().join(format!("ss-react-{}", std::process::id()));
        let chk = project_uses_react_at;

        // No package.json at all → not React.
        let none = dir.join("none");
        std::fs::create_dir_all(&none).unwrap();
        assert!(!chk(&none), "no package.json → not react");

        // A React Vite app declares the `react` dependency.
        let react = dir.join("react");
        std::fs::create_dir_all(&react).unwrap();
        std::fs::write(
            react.join("package.json"),
            r#"{ "dependencies": { "react": "^18.2.0", "react-dom": "^18.2.0" } }"#,
        )
        .unwrap();
        assert!(chk(&react), "react dependency present → react");

        // A Vue Vite app has react-adjacent devDeps but no `react` dependency.
        let vue = dir.join("vue");
        std::fs::create_dir_all(&vue).unwrap();
        std::fs::write(
            vue.join("package.json"),
            r#"{ "dependencies": { "vue": "^3.4.0" }, "devDependencies": { "@types/react": "^18.0.0" } }"#,
        )
        .unwrap();
        assert!(!chk(&vue), "vue app with @types/react devDep → not react");

        std::fs::remove_dir_all(&dir).ok();
    }

    // ───────────────────────── Image source ─────────────────────────

    fn img_sig(class: &str, tag: &str, src: &str) -> ElementSignature {
        ElementSignature {
            class_name: class.into(),
            tag_name: tag.into(),
            parent_tag_name: None,
            text: None,
            ancestor_classes: vec![],
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: Some(src.into()),
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        }
    }

    fn soc(value: &str, file: &str, line: usize, tag: &str) -> SrcOccurrence {
        SrcOccurrence {
            value: value.into(),
            file: file.into(),
            line,
            column: 1,
            tag: tag.into(),
        }
    }

    #[test]
    fn finds_static_src_skips_dynamic_and_lookalikes() {
        let src = r#"
            <img src="/hero.png" alt="hero" />
            <img src={heroImg} alt="dynamic" />
            <div data-src="/not-an-img.png" srcset="/a.png 1x" />
            <Image src={"/quoted.png"} />
        "#;
        let spans = find_attr_spans(src, &["src"]);
        let values: Vec<&str> = spans.iter().map(|s| s.value.as_str()).collect();
        assert_eq!(values, vec!["/hero.png", "/quoted.png"]);
    }

    #[test]
    fn src_in_tag_static_before_and_after_class() {
        for src in [
            r#"<img className="logo" src="/logo.png" />"#,
            r#"<img src="/logo.png" className="logo" />"#,
            "<img\n  src=\"/logo.png\"\n  className=\"logo\"\n  onLoad={() => a > b}\n/>",
        ] {
            let class_span = find_attr_spans(src, &["className"])
                .into_iter()
                .find(|s| s.value == "logo")
                .unwrap();
            match src_attr_in_tag(src, class_span.value_start, class_span.value_end) {
                SrcInTag::Static { value, .. } => assert_eq!(value, "/logo.png"),
                _ => panic!("expected Static in {src}"),
            }
        }
    }

    #[test]
    fn src_in_tag_dynamic_and_missing() {
        let dynamic = r#"<img className="logo" src={logo} />"#;
        let span = find_attr_spans(dynamic, &["className"])[0].clone();
        assert!(matches!(
            src_attr_in_tag(dynamic, span.value_start, span.value_end),
            SrcInTag::Dynamic
        ));

        let missing = r#"<div className="logo">x</div>"#;
        let span = find_attr_spans(missing, &["className"])[0].clone();
        assert!(matches!(
            src_attr_in_tag(missing, span.value_start, span.value_end),
            SrcInTag::Missing
        ));
    }

    #[test]
    fn src_in_tag_ignores_sibling_tags() {
        // A src on a CHILD tag must not be picked up for a tag without one.
        let src = r#"<div className="wrap"><img src="/a.png" /></div>"#;
        let span = find_attr_spans(src, &["className"])[0].clone();
        assert!(matches!(
            src_attr_in_tag(src, span.value_start, span.value_end),
            SrcInTag::Missing
        ));
    }

    #[test]
    fn next_image_url_decodes_the_authored_path() {
        assert_eq!(
            next_image_url("/_next/image?url=%2Fhero%20shot.png&w=640&q=75"),
            Some("/hero shot.png".into())
        );
        assert_eq!(next_image_url("/hero.png"), None);
    }

    #[test]
    fn src_value_search_resolves_unique_and_reports_ambiguous() {
        let occ = vec![
            soc("/logo.png", "Nav.tsx", 4, "img"),
            soc("/hero.png", "Hero.tsx", 9, "img"),
        ];
        match resolve_src_by_value(&[], &occ, &img_sig("", "img", "/hero.png")) {
            ImageResolution::Resolved {
                file, line, src, ..
            } => {
                assert_eq!(file, "Hero.tsx");
                assert_eq!(line, 9);
                assert_eq!(src, "/hero.png");
            }
            other => panic!("expected Resolved, got {other:?}"),
        }

        let dup = vec![
            soc("/logo.png", "Nav.tsx", 4, "img"),
            soc("/logo.png", "Footer.tsx", 12, "img"),
        ];
        assert!(matches!(
            resolve_src_by_value(&[], &dup, &img_sig("", "img", "/logo.png")),
            ImageResolution::ReadOnly { .. }
        ));
    }

    #[test]
    fn src_value_search_unwraps_next_image_optimizer_urls() {
        let occ = vec![soc("/hero.png", "Hero.tsx", 9, "image")];
        let sig = img_sig("", "img", "/_next/image?url=%2Fhero.png&w=828&q=75");
        assert!(matches!(
            resolve_src_by_value(&[], &occ, &sig),
            ImageResolution::Resolved { .. }
        ));
    }

    #[test]
    fn src_value_rejects_markup_breaking_paths() {
        assert!(invalid_src_value(""));
        assert!(invalid_src_value(r#"/a".png"#));
        assert!(invalid_src_value("/a{b}.png"));
        assert!(invalid_src_value("/a<b>.png"));
        assert!(!invalid_src_value("/images/My Logo (1).png"));
        assert!(!invalid_src_value("/hero.png?v=2"));
    }

    // ───────────── insert_class_attr (add class on a classless element) ─────────

    fn classless_sig(tag: &str, text: Option<&str>, ancestors: &[&str]) -> ElementSignature {
        ElementSignature {
            class_name: String::new(),
            tag_name: tag.into(),
            parent_tag_name: None,
            text: text.map(str::to_string),
            ancestor_classes: ancestors.iter().map(|s| s.to_string()).collect(),
            source_file: None,
            source_line: None,
            source_column: None,
            dom_path: None,
            attr_src: None,
            attr_alt: None,
            attr_width: None,
            attr_height: None,
            attr_loading: None,
        }
    }

    /// Locate + write, like the command does, but on a plain temp dir (bypassing
    /// `validate_project_path`, which only admits ~/ShipStudio paths).
    fn insert_class(
        root: &Path,
        sig: &ElementSignature,
        class: &str,
    ) -> Result<Location, CommandError> {
        let occ = index_occurrences(root);
        let (cand, src) = locate_insert_site(root, &occ, sig)?;
        write_class_attr_insert(root, &cand, &src, class)
    }

    #[test]
    fn insert_unique_classless_tag_jsx_with_other_attributes() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Hero.tsx"),
            "export function Hero() {\n  return (\n    <div id=\"hero\" data-x onClick={() => a > b}>\n      Hello\n    </div>\n  );\n}\n",
        )
        .unwrap();

        let loc = insert_class(root, &classless_sig("div", None, &[]), "mt-4").unwrap();
        assert_eq!(loc.file, "Hero.tsx");
        let updated = std::fs::read_to_string(root.join("Hero.tsx")).unwrap();
        // JSX file → `className`, inserted right after the tag name; other
        // attributes (including the `>`-bearing arrow handler) are untouched.
        assert!(
            updated.contains("<div className=\"mt-4\" id=\"hero\" data-x onClick={() => a > b}>"),
            "got: {updated}"
        );
        // The returned location points at the inserted literal's value.
        let line = updated.lines().nth(loc.line - 1).unwrap();
        assert!(line.contains("className=\"mt-4\""));
    }

    #[test]
    fn insert_pins_by_unique_text_among_candidates() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("About.tsx"),
            "export function About() {\n  return (\n    <p>\n      With over 65 years of proven performance.\n    </p>\n  );\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("Services.tsx"),
            "export function Services() {\n  return (\n    <p>\n      Custom cabinets built to last for decades.\n    </p>\n  );\n}\n",
        )
        .unwrap();

        let sig = classless_sig("p", Some("With over 65 years of proven performance."), &[]);
        let loc = insert_class(root, &sig, "lead").unwrap();
        assert_eq!(loc.file, "About.tsx");
        let updated = std::fs::read_to_string(root.join("About.tsx")).unwrap();
        assert!(updated.contains("<p className=\"lead\">"), "got: {updated}");
        // The other file is untouched.
        assert!(!std::fs::read_to_string(root.join("Services.tsx"))
            .unwrap()
            .contains("className"));
    }

    #[test]
    fn insert_narrows_by_unique_ancestor_file() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        // A classless <div> in each file; only the ancestor class pins file A.
        std::fs::write(
            root.join("A.tsx"),
            "export function A() {\n  return (\n    <section className=\"wrapper-a\">\n      <div />\n    </section>\n  );\n}\n",
        )
        .unwrap();
        std::fs::write(
            root.join("B.tsx"),
            "export function B() {\n  return (\n    <section className=\"wrapper-b\">\n      <div />\n    </section>\n  );\n}\n",
        )
        .unwrap();

        let sig = classless_sig("div", None, &["wrapper-a"]);
        let loc = insert_class(root, &sig, "grid").unwrap();
        assert_eq!(loc.file, "A.tsx");
        assert!(std::fs::read_to_string(root.join("A.tsx"))
            .unwrap()
            .contains("<div className=\"grid\" />"));
        assert!(!std::fs::read_to_string(root.join("B.tsx"))
            .unwrap()
            .contains("grid"));
    }

    #[test]
    fn insert_rejects_multiple_candidates_with_specific_error() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("A.tsx"),
            "export const A = () => <div><span /></div>;\n",
        )
        .unwrap();
        std::fs::write(
            root.join("B.tsx"),
            "export const B = () => <div><span /></div>;\n",
        )
        .unwrap();

        // Two classless <div>s, no text, no ancestor — must refuse, not guess.
        let err = insert_class(root, &classless_sig("div", None, &[]), "x").unwrap_err();
        match err {
            CommandError::Validation { reason, .. } => {
                assert!(reason.contains("2 classless <div>"), "got: {reason}");
                assert!(
                    reason.contains("A.tsx") && reason.contains("B.tsx"),
                    "got: {reason}"
                );
                assert!(reason.contains("no text"), "got: {reason}");
            }
            other => panic!("expected Validation, got {other:?}"),
        }
        // Neither file was written.
        assert!(!std::fs::read_to_string(root.join("A.tsx"))
            .unwrap()
            .contains("className"));
        assert!(!std::fs::read_to_string(root.join("B.tsx"))
            .unwrap()
            .contains("className"));
    }

    #[test]
    fn source_hint_pins_an_empty_tree_selected_div() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(root.join("A.tsx"), "export const A = () => <div></div>;\n").unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("src/Card.tsx"),
            "export const Card = () => (\n  <div></div>\n);\n",
        )
        .unwrap();

        let mut sig = classless_sig("div", None, &[]);
        sig.source_file = Some("http://localhost:5173/src/Card.tsx?t=123".into());
        sig.source_line = Some(2);
        let instance = locate_classless_instance(root, &sig).unwrap();
        assert_eq!(instance.file, "src/Card.tsx");
        assert_eq!(&instance.src[instance.start..instance.end], "<div></div>");

        let loc = insert_class(root, &sig, "selected").unwrap();

        assert_eq!(loc.file, "src/Card.tsx");
        assert!(std::fs::read_to_string(root.join("src/Card.tsx"))
            .unwrap()
            .contains("<div className=\"selected\"></div>"));
        assert_eq!(
            std::fs::read_to_string(root.join("A.tsx")).unwrap(),
            "export const A = () => <div></div>;\n"
        );
    }

    #[test]
    fn next_turbopack_hint_maps_back_to_the_authored_div() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(root.join("A.tsx"), "export const A = () => <div></div>;\n").unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        let source_path = root.join("app/page.tsx");
        std::fs::write(
            &source_path,
            "export const Page = () => (\n  <div></div>\n);\n",
        )
        .unwrap();
        let chunks = root.join(".next/dev/server/chunks/ssr");
        std::fs::create_dir_all(&chunks).unwrap();
        let generated = chunks.join("chunk.js");
        std::fs::write(&generated, "// generated\n// line two\njsxDEV();\n").unwrap();
        let source_url = url::Url::from_file_path(&source_path).unwrap().to_string();
        let map = serde_json::json!({
            "version": 3,
            "sections": [{
                "offset": { "line": 1, "column": 0 },
                "map": {
                    "version": 3,
                    "sources": [source_url],
                    "names": [],
                    // Relative generated line 1 -> original line 1 (both zero-based).
                    "mappings": ";AACA"
                }
            }]
        });
        std::fs::write(
            chunks.join("chunk.js.map"),
            serde_json::to_string(&map).unwrap(),
        )
        .unwrap();

        let mut sig = classless_sig("div", None, &[]);
        sig.source_file = Some(url::Url::from_file_path(&generated).unwrap().to_string());
        sig.source_line = Some(3);
        sig.source_column = Some(1);
        let loc = insert_class(root, &sig, "mapped").unwrap();

        assert_eq!(loc.file, "app/page.tsx");
        assert!(std::fs::read_to_string(source_path)
            .unwrap()
            .contains("<div className=\"mapped\"></div>"));
        assert!(!std::fs::read_to_string(root.join("A.tsx"))
            .unwrap()
            .contains("mapped"));
    }

    #[test]
    fn next_client_chunk_url_maps_back_to_the_authored_div() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(root.join("A.tsx"), "export const A = () => <div></div>;\n").unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        let source_path = root.join("app/page.tsx");
        std::fs::write(
            &source_path,
            "export const Page = () => (\n  <div></div>\n);\n",
        )
        .unwrap();
        // This is the on-disk layout behind `/_next/static/...` in `next dev`.
        let chunks = root.join(".next/dev/static/chunks/app");
        std::fs::create_dir_all(&chunks).unwrap();
        let generated = chunks.join("page.js");
        std::fs::write(&generated, "// generated\njsxDEV();\n").unwrap();
        let source_url = url::Url::from_file_path(&source_path).unwrap().to_string();
        let map = serde_json::json!({
            "version": 3,
            "sources": [source_url],
            "names": [],
            // Generated line 2 -> authored line 2 (both represented zero-based).
            "mappings": ";AACA"
        });
        std::fs::write(
            chunks.join("page.js.map"),
            serde_json::to_string(&map).unwrap(),
        )
        .unwrap();

        let mut sig = classless_sig("div", None, &[]);
        sig.source_file = Some("http://localhost:3000/_next/static/chunks/app/page.js".into());
        sig.source_line = Some(2);
        sig.source_column = Some(1);
        let loc = insert_class(root, &sig, "client-mapped").unwrap();

        assert_eq!(loc.file, "app/page.tsx");
        assert!(std::fs::read_to_string(source_path)
            .unwrap()
            .contains("<div className=\"client-mapped\"></div>"));
        assert!(!std::fs::read_to_string(root.join("A.tsx"))
            .unwrap()
            .contains("client-mapped"));
    }

    #[test]
    fn add_class_refills_an_existing_empty_literal() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Card.tsx"),
            "export const Card = () => <div className=\"\"></div>;\n",
        )
        .unwrap();

        insert_class(root, &classless_sig("div", None, &[]), "restored").unwrap();
        let updated = std::fs::read_to_string(root.join("Card.tsx")).unwrap();
        assert_eq!(
            updated,
            "export const Card = () => <div className=\"restored\"></div>;\n"
        );
        assert_eq!(updated.matches("className=").count(), 1);
    }

    #[test]
    fn insert_rejects_when_no_classless_tag_exists() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        // The only <div> already has a class — a DOM <div> without one must be
        // coming from elsewhere (a component, generated markup), so refuse.
        std::fs::write(
            root.join("A.tsx"),
            "export const A = () => <div className=\"x\">hi</div>;\n",
        )
        .unwrap();

        let err = insert_class(root, &classless_sig("div", None, &[]), "x").unwrap_err();
        match err {
            CommandError::Validation { reason, .. } => {
                assert!(reason.contains("Couldn't find a <div>"), "got: {reason}");
            }
            other => panic!("expected Validation, got {other:?}"),
        }
    }

    #[test]
    fn insert_uses_class_for_astro_and_matches_single_quote_style() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("index.astro"),
            "---\nconst x = 1;\n---\n<section class=\"hero\">\n  <h1>Welcome to the site</h1>\n</section>\n",
        )
        .unwrap();
        let loc = insert_class(root, &classless_sig("h1", None, &[]), "title").unwrap();
        assert_eq!(loc.file, "index.astro");
        let updated = std::fs::read_to_string(root.join("index.astro")).unwrap();
        // Astro → `class`, double quotes (the file's dominant style).
        assert!(updated.contains("<h1 class=\"title\">"), "got: {updated}");

        // A static-HTML project whose attributes use single quotes keeps them.
        let dir2 = tempfile::TempDir::new().unwrap();
        let root2 = dir2.path();
        std::fs::write(
            root2.join("index.html"),
            "<div id='a' data-role='main'>\n  <p>Some paragraph text</p>\n</div>\n",
        )
        .unwrap();
        insert_class(root2, &classless_sig("p", None, &[]), "lead").unwrap();
        let updated2 = std::fs::read_to_string(root2.join("index.html")).unwrap();
        assert!(updated2.contains("<p class='lead'>"), "got: {updated2}");
    }

    #[test]
    fn insert_handles_self_closing_tags() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("Pic.tsx"),
            "export const Pic = () => <img src=\"/a.png\" alt=\"a\" />;\n",
        )
        .unwrap();
        insert_class(root, &classless_sig("img", None, &[]), "rounded").unwrap();
        let updated = std::fs::read_to_string(root.join("Pic.tsx")).unwrap();
        assert!(
            updated.contains("<img className=\"rounded\" src=\"/a.png\" alt=\"a\" />"),
            "got: {updated}"
        );
    }

    #[test]
    fn classless_sites_skip_static_and_dynamic_class_and_comments() {
        let src = r#"
            export function C() {
              return (
                <div className="x">
                  <div className={cn("a", b)}>y</div>
                  {/* comment */}
                  <div id="target">z</div>
                </div>
              );
            }
            // <!-- <div>in an HTML comment</div> --> is skipped in .html-style sources
        "#;
        let sites = find_classless_tag_sites(src, "div");
        // Only the `id="target"` div has no class handling at all.
        assert_eq!(sites.len(), 1);
        let (insert_at, empty_value, _line) = sites[0];
        assert!(empty_value.is_none());
        assert_eq!(&src[insert_at - 4..insert_at + 12], "<div id=\"target\"");

        let html = "<!-- <div>commented out</div> -->\n<div>real</div>\n";
        assert_eq!(find_classless_tag_sites(html, "div").len(), 1);
    }

    #[test]
    fn classless_sites_ignore_member_expression_components() {
        // `<Select.Option>`'s parsed name is only the `select` prefix — must not
        // be treated as a classless <select>.
        let src = "export const C = () => <Select.Option value=\"1\">one</Select.Option>;\n";
        assert!(find_classless_tag_sites(src, "select").is_empty());
    }

    #[test]
    fn insert_rejects_markup_breaking_class_values() {
        assert!(invalid_class_value(""));
        assert!(invalid_class_value("   "));
        assert!(invalid_class_value("a\"b"));
        assert!(invalid_class_value("a'b"));
        assert!(invalid_class_value("a<b"));
        assert!(invalid_class_value("a{b}"));
        assert!(invalid_class_value("a\\b"));
        assert!(!invalid_class_value("mt-4 text-[oklch(0.62_0.18_39)]"));
        assert!(!invalid_class_value("hover:bg-red-500/50"));
    }
}
