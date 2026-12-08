//! 검색 (vector_store.search 를 옮긴 것): 임베딩 대신 n-gram FTS5 가 전체 청크에서 후보를 뽑고,
//! 예전 재순위(BM25 · RRF · 정의 일치 +0.30 · 화면 코드 경로 · 문서/테스트 감점 · 파일당 하나 · 화면 문구 → 코드)를 그대로 쓴다.
use std::collections::HashSet;

use regex::Regex;
use serde_json::{json, Value};

use super::ngram::{query_tokens, strip_particle};
use super::store::{Cand, ProjectIndex};
use super::text::i18n_re;
use crate::util::{lazy_re, re, take};

lazy_re!(word_re, r"[A-Za-z_][A-Za-z0-9_]{2,}|[가-힣]{2,}|\d{3,}");
lazy_re!(ident_re, r"[A-Za-z_$][A-Za-z0-9_$-]{3,}");
lazy_re!(screen_re, r"\b([A-Za-z]{2,5}\d{3,5})\b");
lazy_re!(quoted_re, "['\"`“”‘’]([^'\"`“”‘’\\n]{2,36})['\"`“”‘’]");
lazy_re!(doc_path_re, r"(?i)(^|/)(docs?|documentation|notes?|changelog|readme)(/|$)|\.(md|rst|adoc|txt)$");
lazy_re!(junk_path_re, r"(?i)(^|/)\.yang/|(^|/)\.cxx/|(^|/)CMakeFiles/|(^|/)\.abacusai/|(^|/)\.claude/");
lazy_re!(test_path_re, r"(?i)(^|/)(tests?|__tests__|spec|e2e|integration_test)(/|$)|(\.test\.|\.spec\.|_test\.|Tests?\.\w+$)");
lazy_re!(wants_docs_re, r"(?i)문서|가이드|docs?|readme|명세|설계서");
lazy_re!(wants_test_re, r"(?i)테스트|test|spec|단위\s*검증");
lazy_re!(simple_ident_re, r"^[A-Za-z0-9_$-]+$");
lazy_re!(hangul3_re, r"^[가-힣]{3,}$");
lazy_re!(hangul2_re, r"^[가-힣]{2,}$");
lazy_re!(kv_re, r#"^\s*"?([\w.$-]{3,})"?\s*[:=]\s*"?(.+?)"?,?\s*$"#);
lazy_re!(mixed_re, r"[a-z][A-Z]|[0-9_$-]");

const COMMON: [&str; 14] = ["this", "that", "with", "from", "file", "page", "color", "background", "button", "change", "update", "style", "status", "progress"];
const COMMON_ALL: [&str; 15] = ["this", "that", "with", "from", "file", "page", "color", "background", "button", "change", "update", "style", "status", "progress", "error"];

fn push_unique(out: &mut Vec<String>, s: String) {
    if !out.contains(&s) {
        out.push(s);
    }
}

/// 글자 그대로 찾을 코드 식별자·화면코드·따옴표 문구
pub fn query_identifiers(q: &str) -> Vec<String> {
    let _ = COMMON;
    let mut out: Vec<String> = Vec::new();
    for c in screen_re().captures_iter(q) {
        push_unique(&mut out, c[1].to_string());
    }
    for c in quoted_re().captures_iter(q) {
        let s = c[1].trim().to_string();
        if s.chars().count() >= 2 && !COMMON_ALL.contains(&s.to_lowercase().as_str()) {
            push_unique(&mut out, s);
        }
    }
    for m in ident_re().find_iter(q) {
        let w = m.as_str().trim_matches('-');
        if COMMON_ALL.contains(&w.to_lowercase().as_str()) || w.len() < 4 {
            continue;
        }
        if mixed_re().is_match(w) || w.len() >= 6 {
            push_unique(&mut out, w.to_string());
        }
    }
    out.truncate(8);
    out
}

/// 키워드 재순위용 검색어: 영문 camelCase/snake_case 분리 + 한국어 조사 제거 + 인접 한글 붙여쓰기
pub fn query_terms(q: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut ko: Vec<String> = Vec::new();
    for m in word_re().find_iter(q) {
        let w = m.as_str();
        let low = w.to_lowercase();
        terms.push(low.clone());
        // Python: _CAMEL_RE.split — 소문자/숫자 뒤 대문자 · '_' 에서 나눈 조각 중 3자 이상
        let parts: Vec<String> = camel_parts(w).into_iter().filter(|x| x.chars().count() >= 3).collect();
        if parts.len() > 1 {
            terms.extend(parts);
        }
        if hangul2_re().is_match(&low) {
            ko.push(strip_particle(&low));
        } else {
            ko.push(String::new());
        }
    }
    for w in ko.windows(2) {
        let (a, b) = (&w[0], &w[1]);
        if !a.is_empty() && !b.is_empty() && a.chars().count() + b.chars().count() <= 12 {
            terms.push(format!("{a}{b}"));
        }
    }
    let mut out = Vec::new();
    for t in terms {
        let t = strip_particle(&t);
        if t.chars().count() >= 2 {
            push_unique(&mut out, t);
        }
    }
    out.truncate(28);
    out
}

fn camel_parts(w: &str) -> Vec<String> {
    let chars: Vec<char> = w.chars().collect();
    let mut parts = Vec::new();
    let mut cur = String::new();
    for (i, c) in chars.iter().enumerate() {
        if *c == '_' {
            parts.push(std::mem::take(&mut cur).to_lowercase());
            continue;
        }
        if i > 0 && c.is_ascii_uppercase() && (chars[i - 1].is_ascii_lowercase() || chars[i - 1].is_ascii_digit()) {
            parts.push(std::mem::take(&mut cur).to_lowercase());
        }
        cur.push(*c);
    }
    parts.push(cur.to_lowercase());
    parts
}

pub fn keyword_score(terms: &[String], text: &str) -> f64 {
    if terms.is_empty() {
        return 0.0;
    }
    let low = text.to_lowercase();
    terms.iter().filter(|t| low.contains(t.as_str())).count() as f64 / terms.len() as f64
}

/// 후보 풀 안의 BM25 (부분 문자열 기준 · 최고점 1로 정규화)
pub fn bm25_scores(terms: &[String], docs: &[String]) -> Vec<f64> {
    let n = docs.len();
    if n == 0 || terms.is_empty() {
        return vec![0.0; n];
    }
    let (k1, b) = (1.5, 0.75);
    let lows: Vec<String> = docs.iter().map(|d| d.to_lowercase()).collect();
    let lengths: Vec<f64> = lows.iter().map(|d| (d.chars().count() as f64 / 4.0).max(1.0)).collect();
    let avgdl = lengths.iter().sum::<f64>() / n as f64;
    let df: Vec<usize> = terms.iter().map(|t| lows.iter().filter(|d| d.contains(t.as_str())).count()).collect();
    let scores: Vec<f64> = lows
        .iter()
        .zip(&lengths)
        .map(|(d, dl)| {
            terms
                .iter()
                .zip(&df)
                .map(|(t, df)| {
                    let tf = d.matches(t.as_str()).count() as f64;
                    if tf <= 0.0 {
                        return 0.0;
                    }
                    let idf = ((n as f64 - *df as f64 + 0.5) / (*df as f64 + 0.5) + 1.0).ln();
                    idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / avgdl))
                })
                .sum()
        })
        .collect();
    let mx = scores.iter().cloned().fold(0.0, f64::max);
    if mx > 0.0 {
        scores.iter().map(|s| s / mx).collect()
    } else {
        scores
    }
}

fn definition_re(ident: &str) -> Option<Regex> {
    let i = regex::escape(ident);
    Regex::new(&format!(
        r#"(?mi)^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var|function|class|interface|type|enum|def|fun|val)\s+{i}\b|^\s*['"]?{i}['"]?\s*[:=(]"#
    ))
    .ok()
}

#[derive(Debug, Clone)]
pub struct Hit {
    pub source: String,
    pub kind: String,
    pub content: String,
    pub score: f64,
}

/// 검색 → [{score, source, project, kind, content}] (Python search 와 같은 형식)
#[allow(dead_code)]
pub fn search(ix: &ProjectIndex, project: &str, query: &str, top_k: usize) -> Vec<Value> {
    search_with_extra(ix, project, query, &[], top_k)
}

/// 원본 질문과 확장 식별자(용어집·LLM)를 분리해 가중치를 적용한다 (Phase 5)
pub fn search_with_extra(ix: &ProjectIndex, project: &str, query: &str, extra: &[String], top_k: usize) -> Vec<Value> {
    search_hits_with_extra(ix, query, extra, top_k)
        .into_iter()
        .map(|h| json!({"score": h.score, "source": h.source, "project": project, "kind": h.kind, "content": take(&h.content, 1200)}))
        .collect()
}

#[allow(dead_code)]
pub fn search_hits(ix: &ProjectIndex, query: &str, top_k: usize) -> Vec<Hit> {
    search_hits_with_extra(ix, query, &[], top_k)
}

pub fn search_hits_with_extra(ix: &ProjectIndex, query: &str, extra: &[String], top_k: usize) -> Vec<Hit> {
    let top_k = top_k.max(1);
    let pool = (top_k * 10).max(60);
    let toks = query_tokens(query);
    let fts = ix.candidates(&toks, pool);
    // FTS 점수 → 예전 벡터 점수와 비슷한 범위(0.5~0.9)
    let best = fts.iter().map(|c| c.rank).fold(0.0, f64::min);
    let mut hits: Vec<(Cand, f64, usize)> = fts
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            let base = if best < 0.0 { 0.5 + 0.4 * (c.rank / best) } else { 0.5 };
            (c, base, i + 1)
        })
        .collect();
    let mut seen: HashSet<(String, String)> = hits.iter().map(|h| (h.0.source.clone(), take(&h.0.content, 200))).collect();

    // 확장된 영어 식별자(용어집·LLM)로도 후보를 별도로 모은다 — 한국어 문서가 원본 FTS 풀을 채워도 코드 파일이 후보에 들어오게
    let extra_str = extra.join(" ");
    if !extra_str.trim().is_empty() {
        let extra_toks = query_tokens(&extra_str);
        let efts = ix.candidates(&extra_toks, pool);
        let ebest = efts.iter().map(|c| c.rank).fold(0.0, f64::min);
        for (i, c) in efts.into_iter().enumerate() {
            let key = (c.source.clone(), take(&c.content, 200));
            if seen.insert(key) {
                let base = if ebest < 0.0 { 0.46 + 0.34 * (c.rank / ebest) } else { 0.46 };
                hits.push((c, base, i + 1));
            }
        }
        let extra_idents: Vec<String> = extra
            .iter()
            .map(|e| e.trim().to_string())
            .filter(|e| e.len() >= 3 && simple_ident_re().is_match(e) && !COMMON_ALL.contains(&e.to_lowercase().as_str()))
            .take(8)
            .collect();
        if !extra_idents.is_empty() {
            let floor = hits.iter().map(|h| h.1).fold(f64::INFINITY, f64::min);
            let floor = if floor.is_finite() { floor.max(0.5) } else { 0.6 };
            for c in ix.lexical(&extra_idents, Some("code"), 4) {
                let key = (c.source.clone(), take(&c.content, 200));
                if seen.insert(key) {
                    hits.push((c, floor, pool + 10));
                }
            }
        }
    }

    // 글자 그대로 일치·정의 보너스는 원본 질문의 식별자만 (확장 추측어가 barCard·PTW2011 같은 실제 식별자를 덮지 않게)
    let idents = query_identifiers(query);
    let screen_ids: Vec<String> = screen_re().captures_iter(query).map(|c| c[1].to_lowercase()).collect();
    if !idents.is_empty() {
        let floor = hits.iter().map(|h| h.1).fold(f64::INFINITY, f64::min);
        let floor = if floor.is_finite() { floor } else { 0.8 };
        for c in ix.lexical(&idents, None, 8) {
            let key = (c.source.clone(), take(&c.content, 200));
            if seen.insert(key) {
                hits.push((c, floor, pool + 10));
            }
        }
    }
    let terms = query_terms(query);
    let extra_terms: Vec<String> = if extra_str.trim().is_empty() {
        vec![]
    } else {
        query_terms(&extra_str)
            .into_iter()
            .filter(|t| !terms.contains(t) && !COMMON_ALL.contains(&t.as_str()))
            .collect()
    };
    let docs_text: Vec<String> = hits.iter().map(|h| format!("{}\n{}", h.0.source, h.0.content)).collect();
    let bm25 = bm25_scores(&terms, &docs_text);
    let bm25_ex = bm25_scores(&extra_terms, &docs_text);
    let wants_docs = wants_docs_re().is_match(query);
    let wants_test = wants_test_re().is_match(query);
    let mut order: Vec<usize> = (0..hits.len()).collect();
    order.sort_by(|a, b| {
        let sa = bm25[*a] + 0.55 * bm25_ex[*a];
        let sb = bm25[*b] + 0.55 * bm25_ex[*b];
        sb.partial_cmp(&sa).unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut lex_rank = vec![0usize; hits.len()];
    for (r, idx) in order.iter().enumerate() {
        lex_rank[*idx] = r + 1;
    }
    let def_res: Vec<Regex> = idents.iter().filter(|i| simple_ident_re().is_match(i)).filter_map(|i| definition_re(i)).collect();
    let mut scored: Vec<Hit> = hits
        .iter()
        .enumerate()
        .map(|(idx, (c, base, frank))| {
            let src_low = c.source.to_lowercase();
            let kw = keyword_score(&terms, &docs_text[idx]);
            let src_kw = keyword_score(&terms, &c.source);
            let kw_ex = keyword_score(&extra_terms, &docs_text[idx]);
            let src_kw_ex = keyword_score(&extra_terms, &c.source);
            let defined = def_res.iter().any(|r| r.is_match(&c.content));
            let screen_hit = screen_ids.iter().any(|s| src_low.contains(s.as_str()));
            let rrf = 1.0 / (60.0 + *frank as f64) + 1.0 / (60.0 + lex_rank[idx] as f64);
            let penalty = if !wants_docs && junk_path_re().is_match(&c.source) {
                -0.45
            } else if !wants_docs && doc_path_re().is_match(&c.source) {
                -0.38
            } else if !wants_test && test_path_re().is_match(&c.source) {
                -0.10
            } else {
                0.0
            };
            let extra_boost = if extra_terms.is_empty() {
                0.0
            } else {
                0.15 * bm25_ex[idx] + 0.08 * kw_ex + 0.18 * src_kw_ex
            };
            let score = base + 4.0 * rrf + 0.24 * bm25[idx] + 0.14 * kw + 0.16 * src_kw + extra_boost
                + if defined { 0.30 } else { 0.0 }
                + if screen_hit { 0.24 } else { 0.0 }
                + penalty;
            Hit { source: c.source.clone(), kind: c.kind.clone(), content: c.content.clone(), score }
        })
        .collect();
    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    // 같은 파일의 여러 청크가 자리를 다 차지하지 않게: 파일마다 가장 좋은 청크 하나
    let mut seen_src = HashSet::new();
    scored.retain(|h| seen_src.insert(h.source.clone()));
    let mut out = ui_text_usages(ix, query, scored, top_k);
    out.truncate(top_k);
    out
}

fn extract_keys(content: &str, terms: &[String]) -> Vec<(String, String)> {
    let need = 1.max(2.min(terms.len() / 2));
    content
        .lines()
        .filter_map(|line| {
            let c = kv_re().captures(line)?;
            let val = c[2].to_lowercase();
            (terms.iter().filter(|t| val.contains(t.as_str())).count() >= need).then(|| (c[1].to_string(), take(&c[2], 60)))
        })
        .collect()
}

fn usage_hit(u: &Cand, key: &str, text: &str, score: f64) -> Hit {
    let line = u.content.lines().find(|l| l.contains(key)).map(|l| take(l.trim(), 200)).unwrap_or_default();
    Hit {
        source: u.source.clone(),
        kind: u.kind.clone(),
        content: format!("[화면 문구 '{text}' (키 {key}) 를 쓰는 코드]\n{line}\n\n{}", u.content),
        score,
    }
}

/// n-gram 은 키를 쓰는 화면 코드를 이미 직접 찾기도 한다 → 그 결과에 문구 설명만 붙인다 (이미 붙었으면 false)
fn annotate(out: &mut [Hit], u: &Cand, key: &str, text: &str) -> bool {
    match out.iter_mut().find(|o| o.source == u.source) {
        Some(o) if !o.content.starts_with("[화면 문구") => {
            o.content = usage_hit(u, key, text, o.score).content;
            true
        }
        _ => false,
    }
}

/// 화면 문구 → 코드: 메시지 번들(.properties · locales/*.json)의 키를 쓰는 코드를 바로 뒤에 붙인다
fn ui_text_usages(ix: &ProjectIndex, query: &str, hits: Vec<Hit>, top_k: usize) -> Vec<Hit> {
    let terms: Vec<String> = query_terms(query).into_iter().filter(|t| t.chars().count() >= 2).collect();
    if terms.is_empty() {
        return hits;
    }
    let mut out: Vec<Hit> = Vec::new();
    let mut rest: std::collections::VecDeque<Hit> = hits.into();
    let mut added = 0;
    while let Some(h) = rest.pop_front() {
        let score = h.score;
        let is_i18n = i18n_re().is_match(&h.source);
        let content = h.content.clone();
        out.push(h);
        if added >= 3 || out.len() > top_k || !is_i18n {
            continue;
        }
        for (key, text) in extract_keys(&content, &terms).into_iter().take(2) {
            for u in ix.lexical(&[key.clone()], Some("code"), 6) {
                if i18n_re().is_match(&u.source) {
                    continue;
                }
                if annotate(&mut out, &u, &key, &text) {
                    added += 1;
                    break;
                }
                if out.iter().any(|o| o.source == u.source) {
                    continue;
                }
                rest.retain(|r| r.source != u.source); // 뒤에 있던 같은 파일은 끌어올린다
                out.push(usage_hit(&u, &key, &text, score - 0.001));
                added += 1;
                break;
            }
        }
    }
    if added == 0 {
        // 상위에 메시지 파일이 없어도 따옴표 문구·한글 도메인어로 i18n 키를 직접 찾아 화면 코드와 잇는다
        let quoted: Vec<String> =
            quoted_re().captures_iter(query).map(|c| c[1].trim().to_string()).filter(|q| q.chars().count() >= 2).collect();
        let ko: Vec<String> = terms.iter().filter(|t| hangul3_re().is_match(t)).take(3).cloned().collect();
        let probes: Vec<String> = quoted.into_iter().chain(ko).take(3).collect();
        if !probes.is_empty() {
            let top = out.first().map(|h| h.score).unwrap_or(0.85);
            let i18n: Vec<Cand> = ix.lexical(&probes, Some("code"), 8).into_iter().filter(|p| i18n_re().is_match(&p.source)).collect();
            'outer: for ih in i18n.iter().take(2) {
                for (key, text) in extract_keys(&ih.content, &terms).into_iter().take(2) {
                    if added >= 2 {
                        break 'outer;
                    }
                    for u in ix.lexical(&[key.clone()], Some("code"), 6) {
                        if i18n_re().is_match(&u.source) {
                            continue;
                        }
                        if annotate(&mut out, &u, &key, &text) {
                            added += 1;
                            break;
                        }
                        if out.iter().any(|o| o.source == u.source) {
                            continue;
                        }
                        let pos = out.len().min(2);
                        out.insert(pos, usage_hit(&u, &key, &text, top - 0.01 * (added + 1) as f64));
                        added += 1;
                        break;
                    }
                }
            }
        }
    }
    out
}

/// 한국어 요청에 섞인 영어 식별자 후보(LLM 확장 · 용어집)를 더한 검색어
#[allow(dead_code)]
pub fn expand(query: &str, extra: &[String]) -> String {
    if extra.is_empty() {
        query.to_string()
    } else {
        format!("{query} {}", extra.join(" "))
    }
}

pub fn has_hangul(q: &str) -> bool {
    re("[가-힣]").is_match(q)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(name: &str, docs: &[(&str, &str)]) -> (ProjectIndex, std::path::PathBuf) {
        let p = std::env::temp_dir().join(format!("yang-search-{}-{name}.db", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let mut ix = ProjectIndex::open(&p).unwrap();
        let d: Vec<(String, String)> = docs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        ix.index_full("p", &d, &[], &|_, _| {}).unwrap();
        (ix, p)
    }

    #[test]
    fn terms_and_identifiers() {
        let t = query_terms("CartButton 옆의 장바구니를 없애줘 user_name");
        for w in ["cartbutton", "cart", "button", "장바구니", "user_name", "user", "name"] {
            assert!(t.contains(&w.to_string()), "{w}: {t:?}");
        }
        let t = query_terms("작업 기본정보에서 barCard 색상으로 변경");
        for w in ["작업", "기본정보", "작업기본정보", "barcard", "색상"] {
            assert!(t.contains(&w.to_string()), "{w}: {t:?}");
        }
        let i = query_identifiers("PTW2011의 '작업 기본정보' barCard 배경색");
        for w in ["PTW2011", "작업 기본정보", "barCard"] {
            assert!(i.contains(&w.to_string()), "{w}: {i:?}");
        }
        assert_eq!(keyword_score(&["a".into(), "b".into()], "A only"), 0.5);
    }

    #[test]
    fn reranks_by_keywords() {
        let (ix, p) = index(
            "kw",
            &[("lib/home.dart", "class Home {}"), ("lib/header.tsx", "<Link>장바구니</Link><ThemeToggle/>"), ("lib/misc.py", "x = 1")],
        );
        let hits = search_hits(&ix, "장바구니 옆 ThemeToggle 버튼 지워줘", 2);
        assert_eq!(hits[0].source, "lib/header.tsx");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn one_hit_per_file_and_ui_text_to_code() {
        let other = format!("export const Other = () => null\n{}", "const progress = 1\n".repeat(200));
        let (ix, p) = index(
            "ui",
            &[
                ("src/main/resources/message/message-common_en.properties", "ptw.status.title=Progress Status\nptw.list=Work Permit List\n"),
                ("frontend/src/views/PTW2011/StatusFlow.tsx", "export function StatusFlow() {\n  return t('ptw.status.title')\n}\n"),
                ("frontend/src/views/Other.tsx", &other),
            ],
        );
        let hits = search_hits(&ix, "Progress Status 바 색상", 6);
        let srcs: Vec<&str> = hits.iter().map(|h| h.source.as_str()).collect();
        assert_eq!(srcs.len(), srcs.iter().collect::<HashSet<_>>().len());
        let ui = hits.iter().find(|h| h.source.ends_with("StatusFlow.tsx")).expect("StatusFlow");
        assert!(ui.content.contains("화면 문구 'Progress Status'") && ui.content.contains("ptw.status.title"), "{}", ui.content);
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn definitions_screen_codes_and_proactive_i18n() {
        let readme = "PTW2011 작업 기본정보 안내 문서\n".repeat(5);
        let (ix, p) = index(
            "def",
            &[
                ("docs/modules/safety/README.md", &readme),
                ("src/main/resources/message/message_ko.properties", "ptw.basic.title=작업 기본정보\n"),
                ("frontend/src/views/safety/PTW2010/PTW2011.tsx", "export function PTW2011() {\n  return <div>{t('ptw.basic.title')}</div>\n}\n"),
                ("frontend/src/styles/ehscommon/common-wizard.ts", "export const wizStep = {\n  barCard: 'bg-white',\n}\n"),
            ],
        );
        let hits = search_hits(&ix, "PTW2011 barCard 배경 변경", 4);
        let srcs: Vec<&str> = hits.iter().map(|h| h.source.as_str()).collect();
        assert!(["frontend/src/styles/ehscommon/common-wizard.ts", "frontend/src/views/safety/PTW2010/PTW2011.tsx"].contains(&srcs[0]), "{srcs:?}");
        assert!(srcs[..2].contains(&"frontend/src/styles/ehscommon/common-wizard.ts"), "{srcs:?}");
        let pos = |s: &str| srcs.iter().position(|x| *x == s).unwrap_or(99);
        assert!(pos("docs/modules/safety/README.md") > pos("frontend/src/views/safety/PTW2010/PTW2011.tsx"), "{srcs:?}");
        let hits2 = search_hits(&ix, "'작업 기본정보' 카드 수정", 4);
        assert!(hits2.iter().any(|h| h.source.ends_with("PTW2011.tsx")), "{:?}", hits2.iter().map(|h| &h.source).collect::<Vec<_>>());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn korean_two_letter_words_are_found() {
        let (ix, p) = index("ko", &[("a/list.dart", "// 작업 허가서 목록 화면\nclass PtwList {}"), ("b/other.dart", "class Other {}")]);
        let hits = search_hits(&ix, "허가서 목록 카드에 번호 표시", 2);
        assert_eq!(hits[0].source, "a/list.dart");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn doc_penalty_and_separate_extra_weights() {
        let (ix, p) = index(
            "mob",
            &[
                ("APP_OVERVIEW.md", "# PTW 목록 카드\n작업 허가서 번호 표시 가이드 문서입니다.\n작업 허가서 목록 카드 설명."),
                ("lib/features/ptw/presentation/screens/ptw_list_screen.dart", "class PtwListScreen {\n  Widget buildCard(String ptwNo) => Text(ptwNo);\n}"),
                ("frontend/src/styles/common-wizard.ts", "export const wiz = {\n  barCard: 'bg-white',\n}"),
                ("frontend/src/views/ApprovalCard.tsx", "export function ApprovalCard() {\n  const cardStyle = 'blue';\n  return <div/>;\n}"),
            ],
        );
        // 1) 코드 수정 요청에서 .md 문서보다 실제 코드(.dart)가 위로 와야 한다
        let hits = search_hits_with_extra(&ix, "PTW 목록 카드 상단에 작업 허가서 번호 표시", &["ptw".into(), "list".into(), "screen".into(), "permit".into()], 3);
        assert_eq!(hits[0].source, "lib/features/ptw/presentation/screens/ptw_list_screen.dart", "{hits:?}");
        // 2) 확장 추측어가 원본 식별자(barCard)를 덮어쓰지 않아야 한다
        let hits2 = search_hits_with_extra(&ix, "barCard 배경색을 연한 파랑으로", &["ApprovalCard".into(), "cardStyle".into(), "blue".into()], 3);
        assert_eq!(hits2[0].source, "frontend/src/styles/common-wizard.ts", "{hits2:?}");
        let _ = std::fs::remove_file(p);
    }
}
