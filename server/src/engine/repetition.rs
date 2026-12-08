//! 같은 문장을 되풀이하는지 (플러그인 findRepetition · ollama_bridge.find_repetition 과 같은 규칙).

/// 끝부분에서 문장 1~6개 묶음이 연달아 `times` 번 이상 반복되면 첫 묶음이 끝나는 위치(글자 수), 아니면 None.
/// 아직 닫히지 않은 <<<FILE · <<<EDIT 블록 안이면 코드라서 보지 않는다.
pub fn find_repetition(text: &str, min_chars: usize, times: usize) -> Option<usize> {
    let o = text.rfind("<<<FILE").into_iter().chain(text.rfind("<<<EDIT")).max();
    if let Some(o) = o {
        let tail = &text[o..];
        let closed = tail.lines().any(|l| l.starts_with("FILE>>>") || l.starts_with("EDIT>>>"));
        if !closed {
            return None;
        }
    }
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut units: Vec<(String, usize)> = Vec::new();
    let mut start = 0;
    for i in 0..n {
        let ch = chars[i];
        if ch == '\n' || (".!?。".contains(ch) && i + 1 < n && chars[i + 1].is_whitespace()) {
            let s: String = chars[start..=i].iter().collect();
            let u = s.split_whitespace().collect::<Vec<_>>().join(" ");
            if !u.is_empty() {
                units.push((u, i + 1));
            }
            start = i + 1;
        }
    }
    let len = units.len();
    for k in 1..=6 {
        if len < k * times {
            break;
        }
        let block: Vec<&str> = units[len - k..].iter().map(|(u, _)| u.as_str()).collect();
        if block.join(" ").chars().count() < min_chars {
            continue;
        }
        let mut r = 1;
        while (r + 1) * k <= len
            && units[len - (r + 1) * k..len - r * k].iter().map(|(u, _)| u.as_str()).eq(block.iter().copied())
        {
            r += 1;
        }
        if r >= times {
            return Some(units[len - r * k + k - 1].1);
        }
    }
    None
}

/// 생각 조각이 문장 끝인가 (반복 검사는 문장이 끝날 때만)
pub fn sentence_end(chunk: &str) -> bool {
    chunk.contains('\n') || chunk.trim_end().ends_with(['.', '?', '!'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_repeated_sentences() {
        let s = "Let me check the whole file right now. ".repeat(3);
        let cut = find_repetition(&s, 30, 3).expect("반복");
        assert_eq!(cut, 38); // Python find_repetition 과 같은 값
        // 두 번은 아직 반복이 아니다 · 30자 미만 문장은 보지 않는다
        assert!(find_repetition(&"Let me check the whole file right now. ".repeat(2), 30, 3).is_none());
        assert!(find_repetition(&"Let me check the file now. ".repeat(3), 30, 3).is_none());
        // 짧은 문장은 무시
        assert!(find_repetition(&"ok. ".repeat(5), 30, 3).is_none());
    }

    #[test]
    fn multi_sentence_blocks_and_korean() {
        let s = format!("시작합니다.\n{}", "파일을 처음부터 읽어 보겠습니다. 그다음 전체 테스트를 실행합니다.\n".repeat(3));
        let cut = find_repetition(&s, 30, 3).expect("반복");
        let head: String = s.chars().take(cut).collect();
        assert_eq!(cut, 44); // Python find_repetition 과 같은 값
        assert!(head.ends_with("테스트를 실행합니다."));
        assert_eq!(head.matches("처음부터 읽어").count(), 1);
    }

    #[test]
    fn ignores_open_code_blocks() {
        let open = format!("<<<FILE a.py\n{}", "x = 1\n".repeat(20));
        assert!(find_repetition(&open, 3, 3).is_none());
        let closed = format!("<<<FILE a.py\nx\nFILE>>>\n{}", "Same line repeated here again.\n".repeat(3));
        assert!(find_repetition(&closed, 30, 3).is_some());
    }

    #[test]
    fn sentence_end_rules() {
        assert!(sentence_end("done.") && sentence_end("a\nb") && sentence_end("why? "));
        assert!(!sentence_end("abc"));
    }
}
