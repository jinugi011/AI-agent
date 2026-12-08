//! 파일 → 청크 (backend/app/vector_store.py 의 청킹·잡음 제거·코딩 방법 추출을 옮긴 것).
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::util::{lazy_re, take};

pub fn code_language(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "py" => "python", "js" | "jsx" => "javascript", "ts" | "tsx" => "typescript", "java" => "java",
        "kt" | "kts" => "kotlin", "dart" => "dart", "swift" => "swift", "go" => "go", "rs" => "rust",
        "cpp" | "cc" | "hpp" | "h" => "cpp", "c" => "c", "sql" => "sql", "md" => "markdown", "yaml" | "yml" => "yaml",
        "json" => "json", "toml" => "toml", "css" => "css", "xml" => "xml", "properties" => "properties",
        "gradle" => "gradle", "adoc" => "asciidoc", "rst" => "rst", "txt" => "text", "gd" => "gdscript",
        "gdshader" => "gdshader", "cs" => "csharp", "lua" => "lua", "vue" => "vue", "svelte" => "svelte",
        "html" => "html", "scss" => "scss",
        _ => return None,
    })
}

pub fn ext_of(rel: &str) -> String {
    Path::new(rel).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

pub fn language_of(rel: &str) -> Option<&'static str> {
    code_language(&ext_of(rel))
}

pub const STYLE_CONFIG_FILES: [&str; 15] = [
    ".editorconfig", ".prettierrc", ".prettierrc.json", ".eslintrc", ".eslintrc.json", "eslint.config.js",
    "ruff.toml", ".flake8", "pyproject.toml", "rustfmt.toml", "analysis_options.yaml", ".swiftlint.yml",
    "detekt.yml", ".golangci.yml", "tsconfig.json",
];

pub const CHUNK_MIN: usize = 30;
pub const CHUNK_TARGET: usize = 60;
pub const CHUNK_MAX: usize = 100;
pub const CHUNK_OVERLAP: usize = 8;

lazy_re!(
    def_re,
    r"^[ \t]{0,4}(?:export\s+|public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|abstract\s+|final\s+|override\s+|open\s+|data\s+|default\s+|pub(?:\([^)]*\))?\s+)*(?:def|class|function|fun|func|fn|interface|struct|enum|impl|trait|object|record|type|const|let|val|var|module|mixin|extension)\s+([A-Za-z_][\w$]*)|^[ \t]{0,4}(?:public|private|protected)?\s*(?:static\s+)?[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws [\w., ]+)?\{?\s*$|^[ \t]{0,4}([A-Za-z_]\w*)\s*[:=]\s*(?:async\s*)?\([^)]*\)\s*=>"
);
lazy_re!(md_re, r"^#{1,4}\s+(.+)$");
lazy_re!(
    noise_re,
    r"(?i)(^|/)bin/(main|test)/|(^|/)static/(.+/)?(tinymce\w*|ckeditor\w*|jquery[\w.-]*|bootstrap[\w.-]*|pdfjs[\w.-]*|codemirror|ace-builds|summernote|fullcalendar|highcharts|echarts|plugins|libs?|vendors?)/|\.min\.(js|css)$|\.bundle\.js$|\.map$|(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$"
);
lazy_re!(uesc_re, r"\\u([0-9a-fA-F]{4})");
lazy_re!(
    i18n_re_,
    r"(?i)(^|/)(messages?|i18n|locales?|lang|translations?)(/|[-_.])|(^|/)(ko|en|ja|zh)(-\w+)?\.json$"
);
lazy_re!(cmt_re, r#"^\s*(?://+|/?\*+|#+|"""|'''|<!--)\s?(.*)$"#);
lazy_re!(py_def_re, r"(?m)^\s*def (\w+)\((.*?)\)\s*(->)?");
lazy_re!(other_def_re, r"(?:function|func|fun|fn)\s+(\w+)|(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\(");
lazy_re!(test_file_re, r"(^|/)(tests?|__tests__|spec)(/|$)|(_test|\.test|\.spec|Tests?)\.\w+$");

pub fn i18n_re() -> &'static Regex {
    i18n_re_()
}

const NOT_SYMBOLS: [&str; 11] = ["if", "for", "while", "switch", "return", "catch", "new", "else", "int", "str", "await"];

pub fn symbol(line: &str, markdown: bool) -> Option<String> {
    let caps = if markdown { md_re().captures(line)? } else { def_re().captures(line)? };
    let name = caps.iter().skip(1).flatten().map(|m| m.as_str()).find(|s| !s.is_empty())?;
    if NOT_SYMBOLS.contains(&name) {
        return None;
    }
    Some(take(name.trim(), 60))
}

fn dedupe(v: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for x in v {
        if !out.contains(&x) {
            out.push(x);
        }
    }
    out
}

pub fn is_markdown(rel: &str) -> bool {
    let l = rel.to_lowercase();
    l.ends_with(".md") || l.ends_with(".rst") || l.ends_with(".adoc")
}

/// Python str.splitlines() (\n · \r\n · \r) — 끝의 빈 줄은 만들지 않는다
pub fn split_lines(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let b = text.as_bytes();
    let (mut start, mut i) = (0, 0);
    while i < b.len() {
        if b[i] == b'\n' || b[i] == b'\r' {
            out.push(&text[start..i]);
            if b[i] == b'\r' && i + 1 < b.len() && b[i + 1] == b'\n' {
                i += 1;
            }
            start = i + 1;
        }
        i += 1;
    }
    if start < b.len() {
        out.push(&text[start..]);
    }
    out
}

/// 구조 기반 청킹: 함수·클래스(마크다운은 제목) 경계에서 자르고, 앞 청크 끝 8줄을 겹친다. → [(청크, 정의된 이름들)]
pub fn chunk_code(text: &str, markdown: bool) -> Vec<(String, Vec<String>)> {
    let lines = split_lines(text);
    if lines.is_empty() {
        return vec![(text.to_string(), vec![])];
    }
    let syms: Vec<Option<String>> = lines.iter().map(|l| symbol(l, markdown)).collect();
    let bounds: Vec<usize> = (0..lines.len()).filter(|i| syms[*i].is_some()).collect();
    let mut out = Vec::new();
    let mut start = 0;
    while start < lines.len() {
        let mut end = lines.len().min(start + CHUNK_MAX);
        if end < lines.len() {
            let target = (start + CHUNK_TARGET) as i64;
            if let Some(b) = bounds
                .iter()
                .filter(|b| start + CHUNK_MIN <= **b && **b <= start + CHUNK_MAX)
                .min_by_key(|b| (**b as i64 - target).abs())
            {
                end = *b;
            }
        }
        let part = lines[start..end].join("\n");
        let names = dedupe(syms[start..end].iter().flatten().cloned());
        out.push((part, names.into_iter().take(12).collect()));
        if end >= lines.len() {
            break;
        }
        start = (start + 1).max(end.saturating_sub(CHUNK_OVERLAP));
    }
    out
}

const PATH_SKIP: [&str; 13] = ["frontend", "backend", "src", "main", "java", "kotlin", "modules", "views", "component", "components", "lib", "app", "ehs"];

/// frontend/src/views/comm/TRA2010/component/QuizPickModal.tsx → 'comm TRA2010 Quiz Pick Modal'
pub fn path_words(rel: &str) -> String {
    let p = Path::new(rel);
    let dirs: Vec<String> = p
        .parent()
        .map(|d| d.iter().map(|x| x.to_string_lossy().into_owned()).filter(|x| !PATH_SKIP.contains(&x.to_lowercase().as_str())).collect())
        .unwrap_or_default();
    let dirs = &dirs[dirs.len().saturating_sub(3)..];
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut spaced = String::new();
    let chars: Vec<char> = stem.chars().collect();
    for (i, c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() && (chars[i - 1].is_ascii_lowercase() || chars[i - 1].is_ascii_digit()) {
            spaced.push(' ');
        }
        spaced.push(*c);
    }
    let stem = spaced.replace(['_', '-'], " ");
    let mut words: Vec<String> = dirs.to_vec();
    words.push(stem);
    words.join(" ")
}

/// 파일 맨 위 설명 주석 (예: '확정 퀴즈 선택 모달')
pub fn file_summary(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for line in split_lines(text).into_iter().take(40) {
        if let Some(c) = cmt_re().captures(line) {
            let t = c[1].trim().trim_matches(|ch| " */->".contains(ch)).to_string();
            if !t.is_empty()
                && !["eslint", "@ts-", "import", "package", "@author", "Copyright", "SPDX", "!"].iter().any(|p| t.starts_with(p))
            {
                out.push(t);
            }
        } else if !out.is_empty() && !line.trim().is_empty() {
            break;
        }
    }
    take(&out.join(" "), 240)
}

pub fn file_symbols(text: &str, markdown: bool) -> Vec<String> {
    dedupe(split_lines(text).iter().filter_map(|l| symbol(l, markdown))).into_iter().take(8).collect()
}

pub fn is_noise(rel: &str, text: &str) -> bool {
    if noise_re().is_match(&rel.replace('\\', "/")) {
        return true;
    }
    if !text.is_empty() {
        let n = split_lines(text).len().max(1);
        let len = text.chars().count();
        if len > 3000 && len / n > 300 {
            return true; // 압축된 한 줄짜리 코드
        }
    }
    false
}

/// Java 메시지 번들(.properties)의 \uXXXX 를 글자로
pub fn decode_properties(text: &str) -> String {
    uesc_re()
        .replace_all(text, |c: &regex::Captures| {
            u32::from_str_radix(&c[1], 16).ok().and_then(char::from_u32).map(String::from).unwrap_or_else(|| c[0].to_string())
        })
        .into_owned()
}

/// 색인 대상만 남기고(.properties 는 글자 복원) 잡음 파일은 뺀다
pub fn prepare_docs(docs: &[(String, String)]) -> Vec<(String, String)> {
    docs.iter()
        .filter(|(rel, text)| language_of(rel).is_some() && !is_noise(rel, text))
        .map(|(rel, text)| {
            let t = if rel.to_lowercase().ends_with(".properties") { decode_properties(text) } else { text.clone() };
            (rel.clone(), t)
        })
        .collect()
}

/// 코딩 방법(관례) 휴리스틱 추출 (LLM 없음)
pub fn extract_methods(docs: &[(String, String)], config_names: &[String]) -> Value {
    let mut langs: HashMap<&str, usize> = HashMap::new();
    let mut lang_order: Vec<&str> = Vec::new();
    let (mut tabs, mut two, mut four) = (0usize, 0usize, 0usize);
    let (mut q_single, mut q_double) = (0usize, 0usize);
    let mut naming: HashMap<&str, usize> = HashMap::new();
    let mut naming_order: Vec<&str> = Vec::new();
    let (mut semi, mut js_lines, mut typed, mut py_defs, mut async_uses) = (0usize, 0usize, 0usize, 0usize, 0usize);
    let bump = |m: &mut HashMap<&'static str, usize>, order: &mut Vec<&'static str>, k: &'static str| {
        if !m.contains_key(k) {
            order.push(k);
        }
        *m.entry(k).or_default() += 1;
    };
    for (rel, text) in docs {
        let Some(lang) = language_of(rel) else { continue };
        if matches!(lang, "markdown" | "json" | "yaml" | "toml") {
            continue;
        }
        bump(&mut langs, &mut lang_order, lang);
        for line in split_lines(text).into_iter().take(400) {
            let stripped = line.trim_start();
            if stripped.is_empty() {
                continue;
            }
            let lead = &line[..line.len() - stripped.len()];
            if lead.starts_with('\t') {
                tabs += 1;
            } else if !lead.is_empty() {
                let n = lead.chars().count();
                if n % 4 == 0 {
                    four += 1;
                } else if n % 2 == 0 {
                    two += 1;
                }
            }
            if lang == "javascript" || lang == "typescript" {
                js_lines += 1;
                if stripped.trim_end().ends_with(';') {
                    semi += 1;
                }
                q_single += stripped.matches('\'').count();
                q_double += stripped.matches('"').count();
            }
            if stripped.contains("async ") || stripped.contains("await ") {
                async_uses += 1;
            }
        }
        if lang == "python" {
            for c in py_def_re().captures_iter(text) {
                py_defs += 1;
                if c.get(3).is_some() || c[2].contains(':') {
                    typed += 1;
                }
                let name = &c[1];
                let k = if name.contains('_') || name.chars().all(|ch| !ch.is_uppercase()) { "snake_case" } else { "camelCase" };
                bump(&mut naming, &mut naming_order, k);
            }
        } else {
            for c in other_def_re().captures_iter(text) {
                let Some(name) = c.get(1).or(c.get(2)).map(|m| m.as_str()) else { continue };
                let k = if name.contains('_') {
                    "snake_case"
                } else if name.chars().next().is_some_and(|ch| ch.is_uppercase()) {
                    "PascalCase"
                } else {
                    "camelCase"
                };
                bump(&mut naming, &mut naming_order, k);
            }
        }
    }
    let spaced = two + four;
    let indent = if tabs > spaced {
        "tabs".to_string()
    } else if spaced > 0 {
        if two as f64 > 0.15 * spaced as f64 { "2 spaces".into() } else { "4 spaces".into() }
    } else {
        "unknown spaces".into()
    };
    // Counter.most_common: 많은 순, 같으면 먼저 나온 순
    let most = |m: &HashMap<&str, usize>, order: &Vec<&str>, n: usize| -> Vec<(String, usize)> {
        let mut v: Vec<(usize, &str)> = order.iter().enumerate().map(|(i, k)| (i, *k)).collect();
        v.sort_by_key(|(i, k)| (std::cmp::Reverse(m[k]), *i));
        v.into_iter().take(n).map(|(_, k)| (k.to_string(), m[k])).collect()
    };
    let rels: Vec<&String> = docs.iter().map(|(r, _)| r).collect();
    let mut top_dirs: Vec<String> = rels
        .iter()
        .filter_map(|r| {
            let parts: Vec<&str> = r.split('/').collect();
            (parts.len() > 1).then(|| parts[0].to_string())
        })
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .take(15)
        .collect();
    top_dirs.sort();
    let tests: Vec<&String> = rels.iter().copied().filter(|r| test_file_re().is_match(r)).collect();
    let mut m = Map::new();
    let langs_obj: Map<String, Value> = most(&langs, &lang_order, 6).into_iter().map(|(k, v)| (k, json!(v))).collect();
    m.insert("languages".into(), Value::Object(langs_obj));
    m.insert("indentation".into(), json!(indent));
    m.insert("naming".into(), json!(most(&naming, &naming_order, 1).first().map(|x| x.0.clone()).unwrap_or("unknown".into())));
    m.insert("top_level_dirs".into(), json!(top_dirs));
    m.insert("style_configs".into(), json!(STYLE_CONFIG_FILES.iter().filter(|f| config_names.iter().any(|c| c == *f)).collect::<Vec<_>>()));
    m.insert("test_files_sample".into(), json!(tests.iter().take(10).collect::<Vec<_>>()));
    m.insert("has_tests".into(), json!(!tests.is_empty()));
    m.insert("uses_async".into(), json!(async_uses > 5));
    if py_defs > 0 {
        m.insert("python_type_hint_ratio".into(), json!(((typed as f64 / py_defs as f64) * 100.0).round() / 100.0));
    }
    if js_lines > 0 {
        m.insert("js_semicolons".into(), json!(semi as f64 / js_lines as f64 > 0.3));
        m.insert("js_quotes".into(), json!(if q_single >= q_double { "single" } else { "double" }));
    }
    Value::Object(m)
}

fn py_repr(v: &Value) -> String {
    match v {
        Value::String(s) => format!("'{s}'"),
        Value::Bool(b) => if *b { "True".into() } else { "False".into() },
        Value::Array(a) => format!("[{}]", a.iter().map(py_repr).collect::<Vec<_>>().join(", ")),
        Value::Object(o) => format!("{{{}}}", o.iter().map(|(k, v)| format!("'{k}': {}", py_repr(v))).collect::<Vec<_>>().join(", ")),
        other => other.to_string(),
    }
}

/// 코딩 방법 요약 글 (Python methods_to_text 와 같은 모양: '- key: value')
pub fn methods_to_text(project: &str, methods: &Value) -> String {
    let mut lines = vec![format!("# {project} 코딩 방법 요약")];
    if let Some(o) = methods.as_object() {
        for (k, v) in o {
            let shown = match v {
                Value::String(s) => s.clone(),
                other => py_repr(other),
            };
            lines.push(format!("- {k}: {shown}"));
        }
    }
    lines.join("\n")
}

/// 원격 업로드 파일 중 스타일 설정
pub fn style_configs(docs: &BTreeMap<String, String>) -> Vec<(String, String)> {
    STYLE_CONFIG_FILES.iter().filter_map(|f| docs.get(*f).map(|c| (f.to_string(), c.clone()))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_code_splits_at_definitions_with_overlap_and_symbols() {
        let src: String = (0..10).map(|i| format!("def f{i}():\n{}", "    x = 1\n".repeat(20))).collect();
        let chunks = chunk_code(&src, false);
        assert!(chunks.len() > 1);
        let (first, syms) = &chunks[0];
        assert!(syms.contains(&"f0".to_string()) && first.starts_with("def f0"));
        let lines = split_lines(&src);
        let n0 = first.split('\n').count();
        let second: Vec<&str> = chunks[1].0.split('\n').take(CHUNK_OVERLAP).collect();
        assert_eq!(second, lines[n0 - CHUNK_OVERLAP..n0].to_vec());
        assert_eq!(chunk_code("# 제목\n본문", true)[0].1, vec!["제목".to_string()]);
    }

    #[test]
    fn noise_properties_and_prepare() {
        assert!(is_noise("src/main/resources/static/js/jquery-3.1/jquery.js", ""));
        assert!(is_noise("a/b.min.js", ""));
        assert!(!is_noise("modules/system/src/main/resources/static/js/law/legal-version/parsers/generic-parser.js", ""));
        assert!(!is_noise("frontend/src/views/safety/PTW2010/PTW2011.tsx", &"const a = 1\n".repeat(50)));
        assert_eq!(decode_properties("ptw.title=\\uc9c4\\ud589 \\ud604\\ud669"), "ptw.title=진행 현황");
        let docs = prepare_docs(&[
            ("src/main/resources/message/message-common_ko.properties".into(), "a=\\uc548\\ub155".into()),
            ("bin/main/x.java".into(), "class X {}".into()),
            ("a.png".into(), "".into()),
        ]);
        assert_eq!(docs, vec![("src/main/resources/message/message-common_ko.properties".to_string(), "a=안녕".to_string())]);
    }

    #[test]
    fn path_words_and_summary() {
        assert_eq!(path_words("frontend/src/views/comm/TRA2010/component/QuizPickModal.tsx"), "comm TRA2010 Quiz Pick Modal");
        assert_eq!(file_summary("// 확정 퀴즈 선택 모달\n// (레거시 팝업)\nimport x\n"), "확정 퀴즈 선택 모달 (레거시 팝업)");
        assert_eq!(symbol("export const StatusFlow = () => null", false).as_deref(), Some("StatusFlow"));
        assert_eq!(symbol("    public void save(User u) {", false).as_deref(), Some("save"));
        assert_eq!(symbol("if (x) {", false), None);
    }

    #[test]
    fn methods_summary() {
        let docs = vec![
            ("src/a.ts".to_string(), "const a = 1;\nfunction doThing() {\n  return 'x';\n}\n".to_string()),
            ("tests/a.test.ts".to_string(), "it('x', () => {});\n".to_string()),
        ];
        let m = extract_methods(&docs, &["tsconfig.json".into()]);
        assert_eq!(m["languages"]["typescript"], 2);
        assert_eq!(m["indentation"], "2 spaces");
        assert_eq!(m["naming"], "camelCase");
        assert_eq!(m["has_tests"], true);
        assert_eq!(m["style_configs"], json!(["tsconfig.json"]));
        assert_eq!(m["js_quotes"], "single");
        let t = methods_to_text("p", &m);
        assert!(t.starts_with("# p 코딩 방법 요약\n- languages: {'typescript': 2}"));
        assert!(t.contains("- has_tests: True"));
    }
}
