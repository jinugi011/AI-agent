//! 프로젝트마다 SQLite 파일 하나 (state_dir/index/<project>.db) — FTS5 에 n-gram 토큰을 넣는다 (계획서 3-4).
//!
//! - 증분 색인: 파일 해시(blake3)가 바뀐 파일의 청크만 지우고 다시 넣는다. 한 트랜잭션.
//! - 검색 후보: FTS5 bm25(경로 가중치, 본문 가중치).
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use rayon::prelude::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::ngram::tokens;
use super::text::{chunk_code, extract_methods, file_summary, file_symbols, is_markdown, language_of, methods_to_text, path_words, prepare_docs};
use crate::util::take;

/// 색인 형식 버전 (토큰 규칙을 바꾸면 올린다 → stale 로 보고 다시 색인)
pub const FORMAT: &str = "ngram-2";
const PATH_WEIGHT: f64 = 3.0;
const BODY_WEIGHT: f64 = 1.0;
const CONTENT_MAX: usize = 4000;

#[derive(Debug, Clone)]
pub struct Cand {
    pub id: i64,
    pub source: String,
    pub kind: String,
    pub content: String,
    /// FTS5 bm25 (작을수록 좋음 · 음수) — 직접 찾은 후보는 0
    pub rank: f64,
}

pub struct ProjectIndex {
    conn: Connection,
}

/// 청크 하나 (색인 전 계산 — 병렬)
struct Row {
    path: String,
    chunk_no: usize,
    kind: &'static str,
    content: String,
    symbols: Vec<String>,
    path_tokens: String,
    body_tokens: String,
}

fn rows_for_file(rel: &str, text: &str) -> Vec<Row> {
    if text.trim().is_empty() {
        return vec![];
    }
    let md = is_markdown(rel);
    let summary = file_summary(text);
    let file_syms = file_symbols(text, md);
    let mut ptoks = tokens(rel);
    ptoks.extend(tokens(&path_words(rel)));
    let path_tokens = ptoks.join(" ");
    chunk_code(text, md)
        .into_iter()
        .enumerate()
        .map(|(i, (chunk, syms))| {
            let content = take(&chunk, CONTENT_MAX);
            let others: Vec<&String> = file_syms.iter().filter(|s| !syms.contains(s)).take(6).collect();
            let head = format!(
                "{summary} {} {}",
                syms.join(" "),
                others.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(" ")
            );
            let mut b = tokens(&head);
            b.extend(tokens(&content));
            Row {
                path: rel.to_string(),
                chunk_no: i,
                kind: "code",
                content,
                symbols: syms,
                path_tokens: path_tokens.clone(),
                body_tokens: b.join(" "),
            }
        })
        .collect()
}

pub fn hash(text: &str) -> String {
    blake3::hash(text.as_bytes()).to_hex()[..32].to_string()
}

impl ProjectIndex {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        if let Some(d) = path.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let conn = Connection::open(path)?;
        // 형식이 다른 예전 색인은 비우고 새로 만든다 (status 는 missing → 플러그인이 다시 올린다)
        let old: Option<String> = conn
            .query_row("SELECT v FROM meta WHERE k='format'", [], |r| r.get(0))
            .optional()
            .unwrap_or(None);
        if old.as_deref().is_some_and(|f| f != FORMAT) {
            conn.execute_batch("DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS sources; DROP TABLE IF EXISTS meta; VACUUM;")?;
        }
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
             CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, hash TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS sources(path TEXT PRIMARY KEY, content TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, path TEXT NOT NULL, chunk_no INT NOT NULL,
                 kind TEXT NOT NULL, content TEXT NOT NULL, symbols TEXT NOT NULL DEFAULT '');
             CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
             CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(path_tokens, body_tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');",
        )?;
        Ok(ProjectIndex { conn })
    }

    pub fn meta(&self, k: &str) -> Option<String> {
        self.conn.query_row("SELECT v FROM meta WHERE k=?", [k], |r| r.get(0)).optional().ok().flatten()
    }

    fn set_meta(tx: &rusqlite::Transaction, k: &str, v: &str) -> rusqlite::Result<()> {
        tx.execute("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [k, v])?;
        Ok(())
    }

    pub fn methods(&self) -> Option<String> {
        self.meta("methods_text")
    }

    pub fn counts(&self) -> (i64, i64) {
        let f = self.conn.query_row("SELECT count(*) FROM files", [], |r| r.get(0)).unwrap_or(0);
        let c = self.conn.query_row("SELECT count(*) FROM chunks", [], |r| r.get(0)).unwrap_or(0);
        (f, c)
    }

    /// files 표의 키(설정은 'config:<이름>')에 해당하는 청크를 지운다 — 설정 청크와 같은 이름의 코드 파일을 구분
    fn remove_path(tx: &rusqlite::Transaction, key: &str) -> rusqlite::Result<usize> {
        let (path, config) = match key.strip_prefix("config:") {
            Some(name) => (name, true),
            None => (key, false),
        };
        let ids: Vec<i64> = {
            let mut st = tx.prepare_cached("SELECT id FROM chunks WHERE path=?1 AND ((kind='style-config') = ?2)")?;
            let v = st.query_map(params![path, config], |r| r.get(0))?.collect::<Result<Vec<i64>, _>>()?;
            v
        };
        for id in &ids {
            tx.execute("DELETE FROM chunks_fts WHERE rowid=?", [id])?;
            tx.execute("DELETE FROM chunks WHERE id=?", [id])?;
        }
        if !config {
            tx.execute("DELETE FROM sources WHERE path=?", [path])?;
        }
        Ok(ids.len())
    }

    fn put_source(tx: &rusqlite::Transaction, path: &str, text: &str) -> rusqlite::Result<()> {
        tx.execute("INSERT OR REPLACE INTO sources(path,content) VALUES(?,?)", [path, text])?;
        Ok(())
    }

    /// 파일 전체 내용 (MCP code_task 가 원본과 비교해 diff 를 만든다).
    /// 원본이 없으면(Qdrant 백업에서 가져온 색인) 청크를 이어 붙인 것 — 두 번째 값이 false.
    pub fn file_text(&self, path: &str) -> Option<(String, bool)> {
        if let Some(t) = self.conn.query_row("SELECT content FROM sources WHERE path=?", [path], |r| r.get::<_, String>(0)).optional().ok().flatten() {
            return Some((t, true));
        }
        let mut st = self.conn.prepare("SELECT content FROM chunks WHERE path=? AND kind='code' ORDER BY chunk_no").ok()?;
        let parts: Vec<String> = st.query_map([path], |r| r.get(0)).ok()?.flatten().collect();
        (!parts.is_empty()).then(|| (parts.join("\n"), false))
    }

    fn insert_rows(tx: &rusqlite::Transaction, rows: &[Row]) -> rusqlite::Result<()> {
        let mut ins = tx.prepare_cached("INSERT INTO chunks(path,chunk_no,kind,content,symbols) VALUES(?,?,?,?,?)")?;
        let mut fts = tx.prepare_cached("INSERT INTO chunks_fts(rowid,path_tokens,body_tokens) VALUES(?,?,?)")?;
        for r in rows {
            ins.execute(params![r.path, r.chunk_no as i64, r.kind, r.content, r.symbols.join(",")])?;
            let id = tx.last_insert_rowid();
            fts.execute(params![id, r.path_tokens, r.body_tokens])?;
        }
        Ok(())
    }

    /// 전체 색인: 바뀐 파일만 다시 넣고, 없어진 파일은 지운다. progress(done, total)
    pub fn index_full(
        &mut self,
        project: &str,
        docs: &[(String, String)],
        configs: &[(String, String)],
        progress: &(dyn Fn(usize, usize) + Sync),
    ) -> rusqlite::Result<Value> {
        let docs = prepare_docs(docs);
        let methods = extract_methods(&docs, &configs.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>());
        let old: HashMap<String, String> = {
            let mut st = self.conn.prepare("SELECT path, hash FROM files")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
            v
        };
        let mut want: BTreeMap<String, (String, &str)> = docs.iter().map(|(p, t)| (p.clone(), (hash(t), t.as_str()))).collect();
        for (name, content) in configs {
            want.insert(format!("config:{name}"), (hash(content), content.as_str()));
        }
        let changed: Vec<(&String, &(String, &str))> = want.iter().filter(|(p, (h, _))| old.get(*p) != Some(h)).collect();
        let total = changed.len();
        let done = std::sync::atomic::AtomicUsize::new(0);
        let rows: Vec<(String, String, Vec<Row>)> = changed
            .par_iter()
            .map(|(p, (h, text))| {
                let rows = if let Some(name) = p.strip_prefix("config:") {
                    vec![Row {
                        path: name.to_string(),
                        chunk_no: 0,
                        kind: "style-config",
                        content: take(text, CONTENT_MAX),
                        symbols: vec![],
                        path_tokens: tokens(name).join(" "),
                        body_tokens: tokens(&format!("{project} style config {name}\n{}", take(text, CONTENT_MAX))).join(" "),
                    }]
                } else {
                    rows_for_file(p, text)
                };
                let n = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                if n % 200 == 0 {
                    progress(n, total);
                }
                ((*p).clone(), h.clone(), rows)
            })
            .collect();
        progress(total, total);
        let stale: Vec<&String> = old.keys().filter(|p| !want.contains_key(*p)).collect();
        let tx = self.conn.transaction()?;
        let mut removed = 0;
        for p in &stale {
            removed += Self::remove_path(&tx, p)?;
            tx.execute("DELETE FROM files WHERE path=?", [p])?;
        }
        let mut inserted = 0;
        for (p, h, rs) in &rows {
            removed += Self::remove_path(&tx, p)?;
            Self::insert_rows(&tx, rs)?;
            inserted += rs.len();
            if !p.starts_with("config:") {
                Self::put_source(&tx, p, want[p].1)?;
            }
            tx.execute("INSERT INTO files(path,hash) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET hash=excluded.hash", [p, h])?;
        }
        let mtext = methods_to_text(project, &methods);
        Self::set_meta(&tx, "methods_text", &mtext)?;
        Self::set_meta(&tx, "format", FORMAT)?;
        Self::set_meta(&tx, "indexed_at", &crate::util::now_str())?;
        tx.commit()?;
        let (_, chunks) = self.counts();
        Ok(json!({"files": docs.len(), "chunks": chunks + 1, "embedded": inserted, "removed": removed, "methods": methods,
                  "backend": "ngram", "changed_files": total}))
    }

    /// 바뀐 파일만 (에이전트가 고친 직후). 코딩 방법 요약은 전체 색인 때만.
    pub fn index_partial(&mut self, docs: &[(String, String)], deleted: &[String]) -> rusqlite::Result<Value> {
        let prepared = prepare_docs(docs);
        let keep: HashSet<&String> = prepared.iter().map(|(p, _)| p).collect();
        let rows: Vec<(String, String, Vec<Row>)> =
            prepared.par_iter().map(|(p, t)| (p.clone(), hash(t), rows_for_file(p, t))).collect();
        let texts: HashMap<&String, &String> = prepared.iter().map(|(p, t)| (p, t)).collect();
        let tx = self.conn.transaction()?;
        let mut removed = 0;
        // 올라온 파일 중 색인 대상이 아닌 것(잡음 등)과 지워진 파일은 지운다
        for (p, _) in docs.iter().filter(|(p, _)| !keep.contains(p)) {
            removed += Self::remove_path(&tx, p)?;
            tx.execute("DELETE FROM files WHERE path=?", [p])?;
        }
        for p in deleted {
            removed += Self::remove_path(&tx, p)?;
            tx.execute("DELETE FROM files WHERE path=?", [p])?;
        }
        let mut chunks = 0;
        for (p, h, rs) in &rows {
            removed += Self::remove_path(&tx, p)?;
            Self::insert_rows(&tx, rs)?;
            chunks += rs.len();
            Self::put_source(&tx, p, texts[p])?;
            tx.execute("INSERT INTO files(path,hash) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET hash=excluded.hash", [p, h])?;
        }
        tx.commit()?;
        Ok(json!({"files": prepared.len(), "chunks": chunks, "embedded": chunks, "removed": removed, "partial": true}))
    }

    /// 예전 Qdrant 백업(청크 JSONL)에서 바로 채운다 — 원본 파일 없이 검색을 이어 가기 위해 (`yang-server import-export`)
    pub fn import_chunks(&mut self, project: &str, chunks: &[(String, i64, String, String)]) -> rusqlite::Result<usize> {
        let rows: Vec<Row> = chunks
            .par_iter()
            .filter(|(_, _, kind, _)| kind == "code" || kind == "style-config")
            .map(|(src, no, kind, content)| {
                let syms = file_symbols(content, is_markdown(src));
                let mut p = tokens(src);
                p.extend(tokens(&path_words(src)));
                let mut b = tokens(&format!("{} {}", file_summary(content), syms.join(" ")));
                b.extend(tokens(content));
                Row {
                    path: src.clone(),
                    chunk_no: *no as usize,
                    kind: if kind == "code" { "code" } else { "style-config" },
                    content: take(content, CONTENT_MAX),
                    symbols: syms,
                    path_tokens: p.join(" "),
                    body_tokens: b.join(" "),
                }
            })
            .collect();
        let tx = self.conn.transaction()?;
        tx.execute_batch("DELETE FROM chunks; DELETE FROM chunks_fts; DELETE FROM files; DELETE FROM sources;")?;
        Self::insert_rows(&tx, &rows)?;
        let paths: HashSet<&String> = rows.iter().map(|r| &r.path).collect();
        for p in paths {
            tx.execute("INSERT OR REPLACE INTO files(path,hash) VALUES(?,'imported')", [p])?;
        }
        Self::set_meta(&tx, "format", FORMAT)?;
        Self::set_meta(&tx, "indexed_at", &crate::util::now_str())?;
        let _ = project;
        tx.commit()?;
        Ok(rows.len())
    }

    pub fn set_methods(&self, text: &str) {
        let _ = self.conn.execute("INSERT INTO meta(k,v) VALUES('methods_text',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [text]);
    }

    /// FTS 후보: 토큰 OR 검색 → bm25 순
    pub fn candidates(&self, toks: &[String], limit: usize) -> Vec<Cand> {
        if toks.is_empty() {
            return vec![];
        }
        let expr = toks.iter().map(|t| format!("\"{}\"", t.replace('"', ""))).collect::<Vec<_>>().join(" OR ");
        let sql = format!(
            "SELECT c.id, c.path, c.kind, c.content, bm25(chunks_fts, {PATH_WEIGHT}, {BODY_WEIGHT}) AS r
             FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE chunks_fts MATCH ?1 ORDER BY r LIMIT ?2"
        );
        let Ok(mut st) = self.conn.prepare_cached(&sql) else { return vec![] };
        st.query_map(params![expr, limit as i64], |r| {
            Ok(Cand { id: r.get(0)?, source: r.get(1)?, kind: r.get(2)?, content: r.get(3)?, rank: r.get(4)? })
        })
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
    }

    /// 글자 그대로 일치: 본문(content) 또는 파일 경로(source)에 들어 있는 청크 (대소문자 무시)
    pub fn lexical(&self, idents: &[String], kind: Option<&str>, per: usize) -> Vec<Cand> {
        let mut out = Vec::new();
        let Ok(mut st) = self.conn.prepare_cached(
            "SELECT id, path, kind, content FROM chunks
             WHERE (instr(lower(content), ?1) > 0 OR instr(lower(path), ?1) > 0) AND (?2 IS NULL OR kind = ?2) LIMIT ?3",
        ) else {
            return out;
        };
        for ident in idents.iter().take(8) {
            let low = ident.to_lowercase();
            if let Ok(it) = st.query_map(params![low, kind, per as i64], |r| {
                Ok(Cand { id: r.get(0)?, source: r.get(1)?, kind: r.get(2)?, content: r.get(3)?, rank: 0.0 })
            }) {
                out.extend(it.flatten());
            }
        }
        out
    }

    /// 경로 목록 (MCP·진단용)
    pub fn paths(&self, limit: usize) -> Vec<String> {
        let Ok(mut st) = self.conn.prepare("SELECT path FROM files WHERE path NOT LIKE 'config:%' ORDER BY path LIMIT ?") else {
            return vec![];
        };
        st.query_map([limit as i64], |r| r.get(0)).map(|it| it.flatten().collect()).unwrap_or_default()
    }

    /// 용어집 자동 생성용: 색인된 코드 파일의 경로와 앞부분 텍스트를 모은다
    pub fn sample_docs(&self, limit: usize) -> HashMap<String, String> {
        let mut out = HashMap::new();
        let Ok(mut st) = self.conn.prepare(
            "SELECT path, content FROM chunks WHERE kind='code' AND chunk_no=0 ORDER BY path LIMIT ?",
        ) else {
            return out;
        };
        if let Ok(rows) = st.query_map([limit as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for (p, c) in rows.flatten() {
                out.insert(p, c);
            }
        }
        out
    }

    pub fn has_language(path: &str) -> bool {
        language_of(path).is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("yang-idx-{}-{name}.db", std::process::id()))
    }

    #[test]
    fn incremental_index_only_touches_changed_files() {
        let p = tmp("inc");
        let _ = std::fs::remove_file(&p);
        let mut ix = ProjectIndex::open(&p).unwrap();
        let docs = vec![
            ("a.py".to_string(), "def alpha():\n    return 1\n".to_string()),
            ("b.py".to_string(), "def beta():\n    return 2\n".to_string()),
            ("logo.png".to_string(), "x".to_string()),
        ];
        let s = ix.index_full("p", &docs, &[("tsconfig.json".into(), "{}".into())], &|_, _| {}).unwrap();
        assert_eq!(s["files"], 2);
        assert_eq!(s["embedded"], 3); // a · b · 설정
        assert!(ix.methods().unwrap().starts_with("# p 코딩 방법 요약"));
        assert_eq!(ix.meta("format").as_deref(), Some(FORMAT));
        // 같은 내용이면 다시 넣지 않는다 · 바뀐 파일만
        let docs2 = vec![docs[0].clone(), ("b.py".to_string(), "def beta2():\n    return 3\n".to_string())];
        let s2 = ix.index_full("p", &docs2, &[("tsconfig.json".into(), "{}".into())], &|_, _| {}).unwrap();
        assert_eq!(s2["embedded"], 1);
        assert_eq!(s2["removed"], 1);
        assert_eq!(ix.lexical(&["beta2".into()], None, 8).len(), 1);
        assert!(ix.lexical(&["return 2".into()], None, 8).is_empty());
        // 사라진 파일 정리
        let s3 = ix.index_full("p", &docs2[..1], &[], &|_, _| {}).unwrap();
        assert_eq!(s3["removed"], 2); // b.py · 설정
        assert_eq!(ix.counts(), (1, 1));
        // 부분 색인: 추가 + 삭제
        let s4 = ix.index_partial(&[("c.ts".into(), "export const gamma = 1\n".into())], &["a.py".into()]).unwrap();
        assert_eq!(s4["chunks"], 1);
        assert_eq!(ix.counts(), (1, 1));
        let hits = ix.candidates(&tokens("gamma"), 10);
        assert_eq!(hits[0].source, "c.ts");
        drop(ix);
        let _ = std::fs::remove_file(&p);
    }
}
