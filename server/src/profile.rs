//! 프로젝트 유형 감지 (backend/app/profiles.py 의 detect_profile_from 과 remote.py 의 main_languages · detect_stack).
use std::collections::{BTreeMap, HashMap};

use serde_json::Value;

/// (프로필 키, 언어)
pub fn detect(exists: &dyn Fn(&str) -> bool, read: &dyn Fn(&str) -> Option<String>) -> Option<(&'static str, &'static str)> {
    if exists("project.godot") {
        return Some(("godot", "gdscript"));
    }
    if exists("pubspec.yaml") {
        return Some(("flutter", "dart"));
    }
    if exists("app/build.gradle.kts") || exists("app/build.gradle") {
        return Some(("android-kotlin", "kotlin"));
    }
    if exists("Package.swift") {
        return Some(("ios-swift", "swift"));
    }
    if exists("Cargo.toml") {
        return Some(("rust", "rust"));
    }
    if exists("go.mod") {
        return Some(("go-server", "go"));
    }
    if ["build.gradle.kts", "build.gradle", "pom.xml"].iter().any(|m| exists(m)) {
        return Some(("spring-boot", "kotlin"));
    }
    if exists("package.json") {
        let deps: Value = read("package.json").and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        let has = |n: &str| deps["dependencies"].get(n).is_some() || deps["devDependencies"].get(n).is_some();
        if has("react-native") || has("expo") {
            return Some(("react-native", "typescript"));
        }
        if has("react") && (has("vite") || exists("vite.config.js") || exists("vite.config.ts")) {
            return Some(("react-web", "javascript"));
        }
        return Some(("node-server", "typescript"));
    }
    if ["pyproject.toml", "requirements.txt", "setup.py"].iter().any(|m| exists(m)) {
        return Some(("python-fastapi", "python"));
    }
    None
}

pub fn detect_docs(docs: &BTreeMap<String, String>, prefix: &str) -> Option<(&'static str, &'static str)> {
    detect(&|n| docs.contains_key(&format!("{prefix}{n}")), &|n| docs.get(&format!("{prefix}{n}")).cloned())
}

fn lang_of_ext(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "ts" | "tsx" => "typescript", "js" | "jsx" => "javascript", "java" => "java", "kt" => "kotlin", "py" => "python",
        "dart" => "dart", "swift" => "swift", "go" => "go", "rs" => "rust", "cpp" | "cc" => "cpp", "c" => "c",
        "gd" => "gdscript", "cs" => "csharp", "vue" => "vue", "lua" => "lua",
        _ => return None,
    })
}

/// 실제 파일 수로 주 언어 (10% 넘는 언어를 많은 순으로)
pub fn main_languages(docs: &BTreeMap<String, String>) -> String {
    let mut cnt: HashMap<&str, usize> = HashMap::new();
    let mut order: Vec<&str> = Vec::new();
    for rel in docs.keys() {
        if let Some(l) = lang_of_ext(&crate::index::text::ext_of(rel)) {
            if !cnt.contains_key(l) {
                order.push(l);
            }
            *cnt.entry(l).or_default() += 1;
        }
    }
    let total: usize = cnt.values().sum();
    if total == 0 {
        return String::new();
    }
    let mut v: Vec<(usize, &str)> = order.iter().enumerate().map(|(i, l)| (i, *l)).collect();
    v.sort_by_key(|(i, l)| (std::cmp::Reverse(cnt[l]), *i));
    let s = v.into_iter().filter(|(_, l)| cnt[l] as f64 / total as f64 >= 0.1).map(|(_, l)| l).collect::<Vec<_>>().join(", ");
    crate::util::take(&s, 60)
}

const MARKERS: [&str; 9] =
    ["package.json", "pubspec.yaml", "build.gradle", "build.gradle.kts", "pom.xml", "Cargo.toml", "go.mod", "pyproject.toml", "requirements.txt"];

/// 모노레포: 하위 폴더(2단계까지)의 프로젝트 마커마다 '폴더: 프로필' (예: 'frontend: react-web · .: spring-boot')
pub fn detect_stack(docs: &BTreeMap<String, String>) -> String {
    let mut roots: Vec<String> = Vec::new();
    for rel in docs.keys() {
        let parts: Vec<&str> = rel.split('/').collect();
        if parts.len() <= 3 && MARKERS.contains(parts.last().unwrap()) {
            let base = parts[..parts.len() - 1].join("/");
            let base = if base.is_empty() { ".".to_string() } else { base };
            if !roots.contains(&base) {
                roots.push(base);
            }
        }
    }
    roots.sort_by_key(|b| (b != ".", b.clone()));
    let mut out: Vec<(String, &str)> = Vec::new();
    for base in roots {
        let pre = if base == "." { String::new() } else { format!("{base}/") };
        let Some((key, _)) = detect_docs(docs, &pre) else { continue };
        let parent_same = out.iter().any(|(b, k)| *k == key && (b == "." || base.starts_with(&format!("{b}/"))));
        if !parent_same {
            out.push((base, key));
        }
    }
    out.iter().take(6).map(|(b, k)| format!("{b}: {k}")).collect::<Vec<_>>().join(" · ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_languages_and_stack() {
        let docs: BTreeMap<String, String> = [
            ("requirements.txt", "fastapi\n"),
            ("shop/cart.py", "x"),
            ("frontend/package.json", r#"{"dependencies":{"react":"18","vite":"5"}}"#),
            ("frontend/src/App.jsx", "x"),
        ]
        .iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect();
        assert_eq!(detect_docs(&docs, "").unwrap().0, "python-fastapi");
        assert_eq!(detect_stack(&docs), ".: python-fastapi · frontend: react-web");
        assert_eq!(main_languages(&docs), "javascript, python"); // 같은 수면 경로 순
    }
}
