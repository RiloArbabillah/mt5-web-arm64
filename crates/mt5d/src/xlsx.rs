//! Reads the cells of the only sheet in a tester report. Just enough of zip and xlsx for
//! the files that the terminal writes.

use std::ops::Range;

use miniz_oxide::inflate::decompress_to_vec_with_limit;

/// Larger parts are refused: about 100,000 deals and orders.
const MAX_PART: usize = 128 * 1024 * 1024;

/// The cells of a row, by column from 0. Empty cells are empty texts.
pub type Row = Vec<String>;

/// Calls `see` with each row, top down.
pub fn rows(file: &[u8], mut see: impl FnMut(Row) -> Result<(), String>) -> Result<(), String> {
    let strings = part(file, "xl/sharedStrings.xml")?;
    let strings: Vec<String> = elements(&strings, "si").map(|(_, si)| text(si)).collect();
    let sheet = part(file, "xl/worksheets/sheet1.xml")?;
    for (_, row) in elements(&sheet, "row") {
        let mut cells = Row::new();
        for (attributes, cell) in elements(row, "c") {
            let column = attribute(attributes, "r")
                .and_then(column)
                .ok_or("a cell without a position")?;
            let value = elements(cell, "v").next().map_or("", |(_, v)| v);
            let value = if attribute(attributes, "t") == Some("s") {
                let index: usize = value.parse().map_err(|_| "a bad text number")?;
                strings.get(index).ok_or("an unknown text number")?.clone()
            } else {
                unescape(value)
            };
            if cells.len() <= column {
                cells.resize(column + 1, String::new());
            }
            cells[column] = value;
        }
        see(cells)?;
    }
    Ok(())
}

/// Finds a file in the zip through the central directory and decodes its text.
fn part(zip: &[u8], name: &str) -> Result<String, String> {
    let bad = || format!("the report file is damaged ({name})");
    let end = zip
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or_else(bad)?;
    let count = number(zip, end + 10..end + 12).ok_or_else(bad)?;
    let mut at = number(zip, end + 16..end + 20).ok_or_else(bad)?;
    for _ in 0..count {
        let field = |range: Range<usize>| number(zip, at + range.start..at + range.end);
        let header = || Some((field(28..30)?, field(30..32)?, field(32..34)?));
        let (name_len, extra, comment) = header().ok_or_else(bad)?;
        if zip.get(at + 46..at + 46 + name_len) == Some(name.as_bytes()) {
            let place = || Some((field(10..12)?, field(20..24)?, field(42..46)?));
            let (method, size, local) = place().ok_or_else(bad)?;
            let skip = || {
                Some((
                    number(zip, local + 26..local + 28)?,
                    number(zip, local + 28..local + 30)?,
                ))
            };
            let (name_len, extra) = skip().ok_or_else(bad)?;
            let start = local + 30 + name_len + extra;
            let data = zip.get(start..start + size).ok_or_else(bad)?;
            let data = match method {
                0 => data.to_vec(),
                8 => decompress_to_vec_with_limit(data, MAX_PART).map_err(|_| bad())?,
                _ => return Err(bad()),
            };
            return decode(&data).ok_or_else(bad);
        }
        at += 46 + name_len + extra + comment;
    }
    Err(bad())
}

/// A little-endian number of up to 4 bytes.
fn number(bytes: &[u8], range: Range<usize>) -> Option<usize> {
    let bytes = bytes.get(range)?;
    Some(bytes.iter().rev().fold(0, |n, b| n << 8 | usize::from(*b)))
}

/// UTF-16 with a byte order mark, or UTF-8.
pub fn decode(bytes: &[u8]) -> Option<String> {
    let wide = |from: fn([u8; 2]) -> u16| {
        let units: Vec<u16> = bytes[2..]
            .as_chunks()
            .0
            .iter()
            .map(|pair| from(*pair))
            .collect();
        String::from_utf16(&units).ok()
    };
    match bytes {
        [0xFF, 0xFE, ..] => wide(u16::from_le_bytes),
        [0xFE, 0xFF, ..] => wide(u16::from_be_bytes),
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8(rest.to_vec()).ok(),
        _ => String::from_utf8(bytes.to_vec()).ok(),
    }
}

/// The attributes and content of each `name` element. They must not be nested.
fn elements<'a>(xml: &'a str, name: &'a str) -> impl Iterator<Item = (&'a str, &'a str)> {
    let mut rest = xml;
    std::iter::from_fn(move || {
        loop {
            rest = &rest[rest.find('<')? + 1..];
            let Some(tag) = rest.strip_prefix(name) else {
                continue;
            };
            if !tag.starts_with([' ', '>', '/', '\r', '\n', '\t']) {
                continue;
            }
            let (attributes, body) = tag.split_once('>')?;
            if let Some(attributes) = attributes.strip_suffix('/') {
                rest = body;
                return Some((attributes, ""));
            }
            let end = body.find(&format!("</{name}>"))?;
            rest = &body[end..];
            return Some((attributes, &body[..end]));
        }
    })
}

fn attribute<'a>(attributes: &'a str, name: &str) -> Option<&'a str> {
    attributes.split_ascii_whitespace().find_map(|a| {
        let value = a.strip_prefix(name)?.strip_prefix('=')?;
        value.strip_prefix('"')?.strip_suffix('"')
    })
}

/// "C12" is 2.
fn column(position: &str) -> Option<usize> {
    let letters = position.trim_end_matches(|c: char| c.is_ascii_digit());
    if letters.is_empty() || letters.len() > 2 {
        return None;
    }
    letters
        .bytes()
        .try_fold(0, |n, b| {
            b.is_ascii_uppercase()
                .then(|| n * 26 + usize::from(b - b'A') + 1)
        })
        .map(|n| n - 1)
}

/// The text without the tags.
fn text(xml: &str) -> String {
    let mut text = String::new();
    for piece in xml.split('<') {
        text.push_str(piece.split_once('>').map_or(piece, |(_, t)| t));
    }
    unescape(&text)
}

fn unescape(text: &str) -> String {
    if !text.contains('&') {
        return text.into();
    }
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}
