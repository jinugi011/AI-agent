//! n-gram 토큰화 (계획서 3-4): 색인과 검색어에 같은 규칙.
//!
//! | 대상 | 규칙 |
//! | 식별자 | camelCase·snake_case·kebab-case 를 나눈 단어 + 원래 식별자(기호 제거) |
//! | 영문·숫자 | 소문자 단어 + 3-gram |
//! | 한글 | 단어 전체 + 2-gram (두 글자 단어 '목록'·'카드'·'번호'를 찾으려고) + 조사를 뗀 단어 |
//!
//! SQLite FTS5 의 unicode61 토크나이저는 공백·기호로만 나누므로 토큰은 글자·숫자로만 만든다.
use crate::util::lazy_re;

lazy_re!(ident_re, r"[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+");
lazy_re!(hangul_re, r"[가-힣]+");

const PARTICLES: [&str; 18] = [
    "에서는", "으로는", "에게서", "에서는", "에서", "으로", "까지", "부터", "에게", "처럼", "하고", "보다", "라도", "이나", "에는", "에도", "와는", "과는",
];

/// 한국어 1~2글자 조사 떼기 (vector_store._strip_ko_particle)
pub fn strip_particle(t: &str) -> String {
    if t.is_empty() || !t.chars().all(|c| ('가'..='힣').contains(&c)) {
        return t.to_string();
    }
    let n = t.chars().count();
    for suf in PARTICLES {
        let sl = suf.chars().count();
        if n > sl + 1 && t.ends_with(suf) {
            return t.chars().take(n - sl).collect();
        }
    }
    if n >= 3 && "을를이가은는에의로와과도만".contains(t.chars().last().unwrap()) {
        return t.chars().take(n - 1).collect();
    }
    t.to_string()
}

/// camelCase · snake_case · kebab-case 조각 (소문자)
pub fn split_ident(w: &str) -> Vec<String> {
    let chars: Vec<char> = w.chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    for (i, c) in chars.iter().enumerate() {
        if *c == '_' || *c == '$' || *c == '-' {
            if !cur.is_empty() {
                parts.push(std::mem::take(&mut cur));
            }
            continue;
        }
        let boundary = i > 0
            && c.is_ascii_uppercase()
            && (chars[i - 1].is_ascii_lowercase()
                || chars[i - 1].is_ascii_digit()
                || (chars[i - 1].is_ascii_uppercase() && chars.get(i + 1).is_some_and(|n| n.is_ascii_lowercase())));
        if boundary && !cur.is_empty() {
            parts.push(std::mem::take(&mut cur));
        }
        cur.push(c.to_ascii_lowercase());
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    parts
}

fn grams(word: &str, n: usize, out: &mut Vec<String>) {
    let c: Vec<char> = word.chars().collect();
    if c.len() <= n {
        return;
    }
    for i in 0..=c.len() - n {
        out.push(c[i..i + n].iter().collect());
    }
}

/// 글 → 토큰 목록 (색인·검색 공통)
pub fn tokens(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for m in ident_re().find_iter(text) {
        let w = m.as_str();
        let whole: String = w.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
        if whole.is_empty() {
            continue;
        }
        let parts = split_ident(w);
        if whole.len() >= 2 {
            out.push(whole.clone());
        }
        if parts.len() > 1 {
            for p in &parts {
                if p.len() >= 2 {
                    out.push(p.clone());
                }
            }
        }
        for p in if parts.is_empty() { vec![whole] } else { parts } {
            grams(&p, 3, &mut out);
        }
    }
    for m in hangul_re().find_iter(text) {
        let w = m.as_str();
        out.push(w.to_string());
        let s = strip_particle(w);
        if s != w && s.chars().count() >= 2 {
            out.push(s);
        }
        grams(w, 2, &mut out);
    }
    out
}

/// 검색어 토큰: 같은 규칙 + 중복 제거 (FTS MATCH 식에 넣을 것)
pub fn query_tokens(text: &str) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tokens(text).into_iter().filter(|t| seen.insert(t.clone())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifiers_grams_and_korean() {
        let t = tokens("PtwListScreen");
        for want in ["ptwlistscreen", "ptw", "list", "screen", "lis", "ist", "scr", "een"] {
            assert!(t.contains(&want.to_string()), "{want} 없음: {t:?}");
        }
        let k = tokens("작업허가서");
        for want in ["작업허가서", "작업", "업허", "허가", "가서"] {
            assert!(k.contains(&want.to_string()), "{want} 없음: {k:?}");
        }
        assert!(tokens("목록에서").contains(&"목록".to_string()));
        assert!(tokens("user_name").contains(&"username".to_string()));
        assert!(tokens("user_name").contains(&"user".to_string()));
        assert_eq!(split_ident("HTTPServerError"), vec!["http", "server", "error"]);
        assert_eq!(split_ident("ptw2011Status"), vec!["ptw2011", "status"]);
        assert_eq!(strip_particle("장바구니를"), "장바구니");
        assert_eq!(strip_particle("기본정보에서"), "기본정보");
        assert_eq!(strip_particle("작업"), "작업");
    }
}
