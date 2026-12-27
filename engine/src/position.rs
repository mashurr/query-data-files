//! Where in someone's query an error is. DuckDB points at a place in the statement it was
//! given, which has our `CREATE TABLE … AS` in front, and quotes that line.

/// How much of a long line the message quotes on each side of the error
const CONTEXT: usize = 50;

/// Columns a character takes up on screen, the way DuckDB counts them to place its carets
fn width(c: char) -> usize {
    match c as u32 {
        0..0x20 | 0x7f..0xa0 | 0x300..0x370 | 0x200b..=0x200f | 0xfe00..=0xfe0f => 0,
        0x1100..=0x115f
        | 0x2e80..=0xa4cf
        | 0xac00..=0xd7a3
        | 0xf900..=0xfaff
        | 0xfe30..=0xfe6f
        | 0xff00..=0xff60
        | 0xffe0..=0xffe6
        | 0x1f300..=0x1faff
        | 0x20000..=0x3fffd => 2,
        _ => 1,
    }
}

/// Length in bytes of the characters at the start of `text` that fill `columns`
fn bytes_in(text: &str, columns: usize) -> usize {
    let mut seen = 0;
    for (at, c) in text.char_indices() {
        if seen + width(c) > columns {
            return at;
        }
        seen += width(c);
    }
    text.len()
}

pub struct Located {
    /// The message, quoting the query as typed
    pub message: String,
    /// In UTF-16 units, as JavaScript counts
    pub start: usize,
    pub length: usize,
}

/// `sent` is the statement DuckDB got and `prefix` the length of what we put before the query;
/// `typed` is the query as typed, which may start with blank space that wasn't sent.
pub fn locate(message: &str, sent: &str, prefix: usize, typed: &str) -> Option<Located> {
    let at = message.rfind("\nLINE ")? + 1;
    let quoted = &message[at..];
    let (first, carets) = quoted.split_once('\n')?;
    let (number, excerpt) = first.strip_prefix("LINE ")?.split_once(": ")?;
    let number: usize = number.parse().ok()?;
    let label = first.chars().count() - excerpt.chars().count();
    let column = carets.chars().position(|c| c == '^')?.checked_sub(label)?;
    let carets = carets.chars().filter(|c| *c == '^').count();

    // Long lines are quoted in part, with dots where they are cut
    let cut = if excerpt.starts_with("...") { 3 } else { 0 };
    let shown = excerpt[cut..]
        .strip_suffix("...")
        .unwrap_or(&excerpt[cut..]);
    let blank = |text: &str| text.replace('\t', " ");
    let line_start = sent
        .split_inclusive('\n')
        .take(number - 1)
        .map(str::len)
        .sum::<usize>();
    let line = sent[line_start..].split('\n').next()?;
    let shown_at = blank(line).find(blank(shown).trim_end())?;
    let error_at = line_start + shown_at + bytes_in(shown, column.checked_sub(cut)?);
    let length = bytes_in(&sent[error_at..], carets);

    let lead = typed.len() - typed.trim_start().len();
    let start = error_at.checked_sub(prefix)? + lead;
    let end = (start + length).min(typed.len());
    let before = typed.get(..start)?;
    let word = typed.get(start..end)?;

    let line_number = before.matches('\n').count() + 1;
    let line_from = before.rfind('\n').map_or(0, |i| i + 1);
    let left: Vec<char> = typed[line_from..start].chars().collect();
    let skipped = left.len().saturating_sub(CONTEXT);
    let right: Vec<char> = typed[start..].chars().take_while(|c| *c != '\n').collect();
    let kept = right.len().min(word.chars().count() + CONTEXT);
    let columns = |text: &str| text.chars().map(width).sum::<usize>();
    let head = blank(&format!(
        "LINE {line_number}: {}{}",
        if skipped > 0 { "..." } else { "" },
        left[skipped..].iter().collect::<String>()
    ));
    Some(Located {
        message: format!(
            "{}{head}{}{}\n{}{}",
            &message[..at],
            right[..kept].iter().collect::<String>(),
            if kept < right.len() { "..." } else { "" },
            " ".repeat(columns(&head)),
            "^".repeat(columns(word).max(1)),
        ),
        start: before.encode_utf16().count(),
        length: word.encode_utf16().count(),
    })
}
