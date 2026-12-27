//! Reading files DuckDB's defaults give up on: a column whose type changes far down the file,
//! lines that don't fit the table, a sheet that mixes text with numbers. The extension asks for
//! a repair only after a file failed to read, so healthy files never pay for these checks.

use std::fs::File;
use std::io::Read;

use duckdb::Connection;

use crate::server::{Failure, describe};
use crate::sql::{ident, literal};

/// SQL that reads the file, and what to tell people about how it is read
pub struct Repaired {
    pub source: String,
    pub notes: Vec<String>,
}

#[derive(Clone, Copy, Default)]
pub struct Repairs {
    /// Work out column types from every row instead of the first ones
    pub types: bool,
    /// Leave out lines that don't fit the table
    pub lines: bool,
}

fn read_as_text(columns: &[String]) -> Vec<String> {
    match columns {
        [] => Vec::new(),
        [one] => vec![format!(
            "{one} mixes text with other values, so it's read as text."
        )],
        many => vec![format!(
            "These columns mix text with other values, so they're read as text: {}.",
            many.join(", ")
        )],
    }
}

fn columns(conn: &Connection, source: &str) -> Result<Vec<(String, String)>, Failure> {
    Ok(describe(conn, &format!("SELECT * FROM {source}"))?
        .iter()
        .filter_map(|c| {
            Some((
                c["name"].as_str()?.to_string(),
                c["type"].as_str()?.to_string(),
            ))
        })
        .collect())
}

pub fn csv(
    conn: &Connection,
    path: &str,
    options: &str,
    repairs: Repairs,
) -> Result<Repaired, Failure> {
    let skip = if repairs.lines {
        ", ignore_errors = true, store_rejects = true"
    } else {
        ""
    };
    let read = |more: &str| format!("read_csv({}, {options}{skip}{more})", literal(path));
    if !repairs.types {
        return Ok(Repaired {
            source: read(""),
            notes: Vec::new(),
        });
    }
    // Only the columns that turned out different are pinned, so later queries needn't scan
    // the whole file for types again
    let guessed = columns(conn, &read(""))?;
    let changed: Vec<(String, String)> = columns(conn, &read(", sample_size = -1"))?
        .into_iter()
        .filter(|column| !guessed.contains(column))
        .collect();
    let types: Vec<String> = changed
        .iter()
        .map(|(name, kind)| format!("{}: {}", literal(name), literal(kind)))
        .collect();
    let text: Vec<String> = changed
        .into_iter()
        .filter(|(_, kind)| kind == "VARCHAR")
        .map(|(name, _)| name)
        .collect();
    Ok(Repaired {
        source: if types.is_empty() {
            read("")
        } else {
            read(&format!(", types = {{{}}}", types.join(", ")))
        },
        notes: read_as_text(&text),
    })
}

pub fn json(conn: &Connection, path: &str, repairs: Repairs) -> Result<Repaired, Failure> {
    let skip = if repairs.lines {
        ", ignore_errors = true"
    } else {
        ""
    };
    let read = |more: &str| format!("read_json({}{skip}{more})", literal(path));
    let mut notes = Vec::new();
    if repairs.lines {
        notes.push("Lines that aren't valid JSON show as empty rows.".to_string());
    }
    if !repairs.types {
        return Ok(Repaired {
            source: read(""),
            notes,
        });
    }
    let types: Vec<String> = columns(conn, &read(", sample_size = -1"))?
        .iter()
        .map(|(name, kind)| format!("{}: {}", literal(name), literal(kind)))
        .collect();
    Ok(Repaired {
        source: read(&format!(", columns = {{{}}}", types.join(", "))),
        notes,
    })
}

/// Excel writes `sep=;` as the first line of some CSV files; it isn't a header
pub fn separator_line(path: &str) -> Option<char> {
    let mut head = [0u8; 16];
    let read = File::open(path).ok()?.read(&mut head).ok()?;
    let text = std::str::from_utf8(&head[..read]).ok()?;
    let mut rest = text
        .trim_start_matches('\u{feff}')
        .strip_prefix("sep=")?
        .chars();
    let separator = rest.next()?;
    matches!(rest.next(), Some('\r' | '\n')).then_some(separator)
}

/// DuckDB types a sheet's column by its first cell (an empty one counts as a number) and then
/// fails on text further down. Here every cell is read as text, and only columns whose values
/// all fit DuckDB's type are converted back.
pub fn sheet(conn: &Connection, path: &str, sheet: &str) -> Result<Repaired, Failure> {
    let strict = format!("read_xlsx({}, sheet = {})", literal(path), literal(sheet));
    let text = format!(
        "read_xlsx({}, sheet = {}, all_varchar = true)",
        literal(path),
        literal(sheet)
    );
    // A formula that returns "" counts as an empty cell. Excel stores dates and times as days
    // since 1899-12-30, exact to the millisecond.
    let typed: Vec<(String, String)> = columns(conn, &strict)?
        .into_iter()
        .filter_map(|(name, kind)| {
            let number = format!("TRY_CAST(nullif({}, '') AS DOUBLE)", ident(&name));
            let time = format!("make_timestamp_ms(round(({number} - 25569) * 86400000)::BIGINT)");
            let value = match kind.as_str() {
                "DOUBLE" => number,
                "BOOLEAN" => format!("{number} <> 0"),
                "DATE" => format!("{time}::DATE"),
                "TIME" => format!("{time}::TIME"),
                "TIMESTAMP" => time,
                _ => return None,
            };
            Some((name, value))
        })
        .collect();
    if typed.is_empty() {
        return Ok(Repaired {
            source: strict,
            notes: Vec::new(),
        });
    }
    let checks: Vec<String> = typed
        .iter()
        .map(|(name, value)| format!("count(nullif({}, '')) = count({value})", ident(name)))
        .collect();
    let fits: Vec<bool> = conn.query_row(
        &format!("SELECT {} FROM {text}", checks.join(", ")),
        [],
        |r| (0..typed.len()).map(|i| r.get(i)).collect(),
    )?;
    let mut converted = Vec::new();
    let mut mixed = Vec::new();
    for ((name, value), fits) in typed.into_iter().zip(fits) {
        if fits {
            converted.push(format!("{value} AS {}", ident(&name)));
        } else {
            mixed.push(name);
        }
    }
    Ok(Repaired {
        source: if converted.is_empty() {
            text
        } else {
            format!("(SELECT * REPLACE ({}) FROM {text})", converted.join(", "))
        },
        notes: read_as_text(&mixed),
    })
}
