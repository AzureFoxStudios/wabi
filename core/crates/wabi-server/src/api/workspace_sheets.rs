//! Workbook schema validation and owner-controlled edit protection. Neither
//! protection metadata nor permission decisions are accepted from CRDT content.
use super::{bad, valid_id};
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
type Result<T> = std::result::Result<T, AppError>;

/// What this server takes in a shared spreadsheet beyond what every server has
/// taken. `GET /workspace/capabilities` names it (`sheetRules`). One refused
/// thing holds up everything typed after it, so the page leaves out of a shared
/// spreadsheet what the server does not name here. New things need a new name.
pub(super) const RULES: [&str; 9] = [
    "functions",
    "underline",
    "color",
    "colorRules",
    "times",
    "whole",
    "charts",
    "merges",
    "codes",
];
/// Colour rules on one sheet. The page stops at 50; two people can add theirs
/// at the same moment, and neither may end up with a sheet that is refused.
const MAX_COLOR_RULES: usize = 100;
/// Charts on one sheet; the page stops at 10.
const MAX_CHARTS: usize = 40;
/// Merged cells on one sheet; the page stops at 1,000.
const MAX_MERGES: usize = 2000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::api) struct ProtectedRange {
    pub id: String,
    pub sheet_id: String,
    pub rows: Vec<String>,
    pub columns: Vec<String>,
    pub label: String,
}
fn object(value: &Value) -> Result<&Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| bad("Workbook object has an invalid shape"))
}
fn allowed(value: &Value, fields: &[&str]) -> Result<()> {
    if object(value)?
        .keys()
        .any(|key| !fields.contains(&key.as_str()))
    {
        return Err(bad("Workbook contains an unsupported field"));
    }
    Ok(())
}
fn text(value: &Value, limit: usize) -> Result<()> {
    if value.as_str().is_none_or(|text| text.len() > limit) {
        return Err(bad("Workbook text exceeds its supported limit"));
    }
    Ok(())
}
fn optional_bool(value: &Value) -> Result<()> {
    if !value.is_null() && !value.is_boolean() {
        return Err(bad("Workbook flag has an invalid type"));
    }
    Ok(())
}
fn finite(value: &Value) -> bool {
    value.as_f64().is_some_and(f64::is_finite)
}
// JavaScript/Yrs values can arrive as 140 or 140.0. Both encode the same
// bounded integer; fractional, negative and non-finite values remain invalid.
fn integer(value: &Value, min: f64, max: f64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n >= min && n <= max)
}
fn scalar(value: &Value) -> Result<()> {
    if !(value.is_null()
        || value.is_boolean()
        || finite(value)
        || value.as_str().is_some_and(|s| s.len() <= 32768))
    {
        return Err(bad("Cell scalar has an invalid type or size"));
    }
    Ok(())
}
fn reference(value: &Value) -> Result<()> {
    allowed(
        value,
        &[
            "type",
            "sheet",
            "row",
            "column",
            "absoluteRow",
            "absoluteColumn",
        ],
    )?;
    if value["type"] != "ref" {
        return Err(bad("Invalid formula reference"));
    }
    valid_id(
        value["sheet"]
            .as_str()
            .ok_or_else(|| bad("Invalid reference sheet"))?,
    )?;
    for name in ["row", "column"] {
        let id = value[name]
            .as_str()
            .ok_or_else(|| bad("Invalid reference axis"))?;
        if id != "deleted" {
            valid_id(id)?;
        }
    }
    if !value["absoluteRow"].is_boolean() || !value["absoluteColumn"].is_boolean() {
        return Err(bad("Invalid absolute reference flags"));
    }
    Ok(())
}
/// Functions that fetch from the internet or start another program. No app
/// stores them as a formula, only as text. They stay refused because the apps of
/// 2026 write every stored formula into an Excel file as a live one: whoever
/// opened that file would send the numbers in it to whoever planted the formula.
const REACHES_OUT: [&str; 25] = [
    "AI",
    "CALL",
    "COPILOT",
    "DDE",
    "DETECTLANGUAGE",
    "EXEC",
    "GEMINI",
    "GOOGLEFINANCE",
    "GOOGLETRANSLATE",
    "HYPERLINK",
    "IMAGE",
    "IMPORTCSV",
    "IMPORTDATA",
    "IMPORTFEED",
    "IMPORTHTML",
    "IMPORTRANGE",
    "IMPORTTEXT",
    "IMPORTXML",
    "PY",
    "REGISTER.ID",
    "RTD",
    "SQL.REQUEST",
    "STOCKHISTORY",
    "TRANSLATE",
    "WEBSERVICE",
];
/// A function by the shape of its name: a capital, then capitals, digits, dots
/// and underscores. The server calculates nothing, so a new function needs no
/// new server; an app that does not know the name shows an error in the cell.
fn function_name(name: &str) -> bool {
    // OpenDocument puts the maker first: "COM.MICROSOFT.WEBSERVICE".
    let reaches_out = |out: &&str| {
        name.strip_suffix(*out)
            .is_some_and(|maker| maker.is_empty() || maker.ends_with('.'))
    };
    name.len() <= 40
        && name.starts_with(|first: char| first.is_ascii_uppercase())
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'.' || b == b'_')
        && !REACHES_OUT.iter().any(reaches_out)
}
fn expression(value: &Value, depth: usize, count: &mut usize) -> Result<()> {
    *count += 1;
    if depth > 48 || *count > 512 {
        return Err(bad("Formula complexity limit exceeded"));
    }
    match value["type"].as_str() {
        Some("value") => {
            allowed(value, &["type", "value"])?;
            scalar(&value["value"])?;
        }
        Some("ref") => reference(value)?,
        Some("range") => {
            allowed(value, &["type", "from", "to", "whole"])?;
            // A:A and 1:1 grow with the sheet; the corners stay for older pages.
            if !value["whole"].is_null() && value["whole"] != "columns" && value["whole"] != "rows" {
                return Err(bad("Invalid formula range"));
            }
            reference(&value["from"])?;
            reference(&value["to"])?;
        }
        Some("unary") => {
            allowed(value, &["type", "op", "value"])?;
            if !["+", "-"].contains(&value["op"].as_str().unwrap_or("")) {
                return Err(bad("Invalid unary operator"));
            }
            expression(&value["value"], depth + 1, count)?;
        }
        Some("binary") => {
            allowed(value, &["type", "op", "left", "right"])?;
            if ![
                "+", "-", "*", "/", "^", "&", "=", "<>", ">", "<", ">=", "<=",
            ]
            .contains(&value["op"].as_str().unwrap_or(""))
            {
                return Err(bad("Invalid binary operator"));
            }
            expression(&value["left"], depth + 1, count)?;
            expression(&value["right"], depth + 1, count)?;
        }
        Some("call") => {
            allowed(value, &["type", "name", "args"])?;
            if !value["name"].as_str().is_some_and(function_name) {
                return Err(bad("Unsupported formula function"));
            }
            let args = value["args"]
                .as_array()
                .ok_or_else(|| bad("Invalid formula arguments"))?;
            if args.len() > 128 {
                return Err(bad("Too many formula arguments"));
            }
            for arg in args {
                expression(arg, depth + 1, count)?;
            }
        }
        _ => return Err(bad("Invalid formula expression")),
    }
    Ok(())
}
/// Nothing, an empty text (taken off again) or six hexadecimal digits.
fn hex_color(value: &Value, problem: &str) -> Result<()> {
    let known = match value.as_str() {
        Some(color) => {
            color.is_empty()
                || (color.len() == 7
                    && color.starts_with('#')
                    && color[1..].bytes().all(|b| b.is_ascii_hexdigit()))
        }
        None => value.is_null(),
    };
    if known {
        Ok(())
    } else {
        Err(bad(problem))
    }
}
fn style(value: &Value) -> Result<()> {
    allowed(
        value,
        &[
            "bold",
            "italic",
            "underline",
            "format",
            "align",
            "fill",
            "color",
            "wrap",
            "border",
            "precision",
            "currency",
            "code",
        ],
    )?;
    for flag in ["bold", "italic", "underline", "wrap", "border"] {
        optional_bool(&value[flag])?;
    }
    if !value["format"].is_null()
        && ![
            "general", "number", "percent", "currency", "text", "date", "time", "datetime",
        ]
        .contains(&value["format"].as_str().unwrap_or(""))
    {
        return Err(bad("Invalid number format"));
    }
    if !value["align"].is_null()
        && !["left", "center", "right"].contains(&value["align"].as_str().unwrap_or(""))
    {
        return Err(bad("Invalid alignment"));
    }
    hex_color(&value["fill"], "Invalid fill color")?;
    hex_color(&value["color"], "Invalid text color")?;
    if !value["precision"].is_null() && !integer(&value["precision"], 0.0, 10.0) {
        return Err(bad("Invalid decimal precision"));
    }
    if let Some(currency) = value["currency"].as_str() {
        if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_uppercase()) {
            return Err(bad("Invalid currency code"));
        }
    } else if !value["currency"].is_null() {
        return Err(bad("Invalid currency code"));
    }
    // How an Excel file writes the number, kept for the next file: #,##0.00
    let short = |code: &str| code.chars().count() <= 100 && !code.chars().any(char::is_control);
    if !value["code"].is_null() && !value["code"].as_str().is_some_and(short) {
        return Err(bad("Invalid number code"));
    }
    Ok(())
}
/// Whether JavaScript's `Number()` reads the text as an ordinary number: the
/// page compares with it, and it takes "0x1F" where Rust does not.
fn number_text(text: &str) -> bool {
    let text = text.trim();
    let based = |digits: &str, base: u32| !digits.is_empty() && digits.chars().all(|c| c.is_digit(base));
    match text.get(..2) {
        Some("0x" | "0X") => based(&text[2..], 16),
        Some("0o" | "0O") => based(&text[2..], 8),
        Some("0b" | "0B") => based(&text[2..], 2),
        _ => text.parse::<f64>().is_ok_and(f64::is_finite),
    }
}
/// A colour rule, stored on its sheet as `cf:<id>`: what the page checks in
/// `validateCfRule`, and a limit on every text. Its area is four row and column
/// ids. A rule whose row or column is gone colours nothing.
fn color_rule(id: &str, rule: &Value) -> Result<()> {
    valid_id(id)?;
    allowed(
        rule,
        &[
            "id", "order", "r0", "r1", "c0", "c1", "op", "a", "b", "fill", "color", "bold",
        ],
    )?;
    if rule["id"] != id || !finite(&rule["order"]) {
        return Err(bad("Invalid color rule identity"));
    }
    for corner in ["r0", "r1", "c0", "c1"] {
        valid_id(rule[corner].as_str().unwrap_or(""))?;
    }
    let (values, numeric) = match rule["op"].as_str() {
        Some("gt" | "gte" | "lt" | "lte") => (1, true),
        Some("between") => (2, true),
        Some("eq" | "neq" | "contains" | "notcontains" | "begins" | "ends") => (1, false),
        Some("empty" | "notempty" | "error") => (0, false),
        _ => return Err(bad("Unknown color rule condition")),
    };
    for (index, name) in ["a", "b"].into_iter().enumerate() {
        let needed = index < values;
        let fits = match rule[name].as_str() {
            Some(text) => {
                text.chars().count() <= 200
                    && (!needed || !text.is_empty() && (!numeric || number_text(text)))
            }
            None => !needed && rule[name].is_null(),
        };
        if !fits {
            return Err(bad("Invalid color rule value"));
        }
    }
    hex_color(&rule["fill"], "Invalid fill color")?;
    hex_color(&rule["color"], "Invalid text color")?;
    optional_bool(&rule["bold"])?;
    let colored = |name: &str| rule[name].as_str().is_some_and(|color| !color.is_empty());
    if !colored("fill") && !colored("color") && rule["bold"] != true {
        return Err(bad("A color rule needs a color or bold"));
    }
    Ok(())
}
/// A chart names the cells it draws by its corners. It holds no numbers, so it
/// neither changes nor hides a protected cell.
fn chart(id: &str, chart: &Value) -> Result<()> {
    valid_id(id)?;
    allowed(
        chart,
        &["id", "kind", "r0", "c0", "r1", "c1", "order", "turned"],
    )?;
    if chart["id"] != id || !finite(&chart["order"]) {
        return Err(bad("Invalid chart identity"));
    }
    if !["bar", "line", "pie"].contains(&chart["kind"].as_str().unwrap_or("")) {
        return Err(bad("Unsupported kind of chart"));
    }
    if !chart["turned"].is_null() && !chart["turned"].is_boolean() {
        return Err(bad("Invalid direction of a chart"));
    }
    for corner in ["r0", "c0", "r1", "c1"] {
        valid_id(chart[corner].as_str().ok_or_else(|| bad("Invalid chart range"))?)?;
    }
    Ok(())
}
/// Merged cells name their corners. The covered cells stay what they are: the
/// page only joins them while they are empty, so a merge hides nothing.
fn merge(id: &str, merge: &Value) -> Result<()> {
    valid_id(id)?;
    allowed(merge, &["id", "r0", "c0", "r1", "c1"])?;
    if merge["id"] != id {
        return Err(bad("Invalid merge identity"));
    }
    for corner in ["r0", "c0", "r1", "c1"] {
        valid_id(merge[corner].as_str().ok_or_else(|| bad("Invalid merge range"))?)?;
    }
    Ok(())
}
fn cell_parts(cell: &str) -> Result<(&str, &str)> {
    let (row, column) = cell
        .split_once('|')
        .ok_or_else(|| bad("Invalid cell identity"))?;
    valid_id(row)?;
    valid_id(column)?;
    Ok((row, column))
}

pub(crate) fn validate(value: &Value) -> Result<()> {
    allowed(value, &["schema", "sheets"])?;
    if !integer(&value["schema"], 1.0, 1.0) {
        return Err(bad("Unsupported workbook schema"));
    }
    let sheets = object(&value["sheets"])?;
    if sheets.is_empty() || sheets.len() > 20 {
        return Err(bad("Workbook must contain 1–20 sheets"));
    }
    for (sheet_id, sheet) in sheets {
        valid_id(sheet_id)?;
        let (mut rules, mut charts, mut merges) = (0, 0, 0);
        for (key, item) in object(sheet)? {
            if let Some(id) = key.strip_prefix("cf:") {
                rules += 1;
                color_rule(id, item)?;
            } else if let Some(id) = key.strip_prefix("chart:") {
                charts += 1;
                chart(id, item)?;
            } else if let Some(id) = key.strip_prefix("merge:") {
                merges += 1;
                merge(id, item)?;
            } else if ![
                "name",
                "position",
                "removed",
                "rows",
                "columns",
                "ops",
                "styles",
                "structureEdits",
            ]
            .contains(&key.as_str())
            {
                return Err(bad("Workbook contains an unsupported field"));
            }
        }
        if rules > MAX_COLOR_RULES {
            return Err(bad("Color rule limit exceeded"));
        }
        if charts > MAX_CHARTS {
            return Err(bad("Chart limit exceeded"));
        }
        if merges > MAX_MERGES {
            return Err(bad("Merge limit exceeded"));
        }
        text(&sheet["name"], 400)?;
        if !finite(&sheet["position"]) {
            return Err(bad("Invalid sheet position"));
        }
        optional_bool(&sheet["removed"])?;
        for (name, limit) in [("rows", 12000), ("columns", 512)] {
            let axis = object(&sheet[name])?;
            if axis.is_empty() || axis.len() > limit {
                return Err(bad("Workbook axis limit exceeded"));
            }
            let mut active = 0;
            for (id, item) in axis {
                valid_id(id)?;
                allowed(item, &["id", "position", "removed", "width"])?;
                if item["id"] != id.as_str() || !finite(&item["position"]) {
                    return Err(bad("Invalid row or column identity"));
                }
                optional_bool(&item["removed"])?;
                if item["removed"] != true {
                    active += 1;
                }
                if !item["width"].is_null() && !integer(&item["width"], 60.0, 600.0) {
                    return Err(bad("Invalid column width"));
                }
            }
            if active == 0 || active > if name == "rows" { 10000 } else { 256 } {
                return Err(bad("Unsupported active grid dimensions"));
            }
        }
        let ops = object(&sheet["ops"])?;
        if ops.len() > 200000 {
            return Err(bad("Workbook edit-history limit exceeded"));
        }
        for (id, op) in ops {
            valid_id(id)?;
            allowed(
                op,
                &[
                    "id",
                    "cell",
                    "input",
                    "parents",
                    "expression",
                    "parseError",
                    "literal",
                    "cached",
                    "imported",
                    "shows",
                ],
            )?;
            if op["id"] != id.as_str() {
                return Err(bad("Cell version identity mismatch"));
            }
            text(&op["input"], 32768)?;
            let (row, col) = cell_parts(
                op["cell"]
                    .as_str()
                    .ok_or_else(|| bad("Missing cell identity"))?,
            )?;
            if sheet["rows"].get(row).is_none() || sheet["columns"].get(col).is_none() {
                return Err(bad("Cell version refers to an unknown axis"));
            }
            let parents = op["parents"]
                .as_array()
                .ok_or_else(|| bad("Missing cell version parents"))?;
            if parents.len() > 2000 {
                return Err(bad("Cell conflict limit exceeded"));
            }
            for parent in parents {
                let parent_id = parent.as_str().ok_or_else(|| bad("Invalid cell parent"))?;
                valid_id(parent_id)?;
                if parent_id == id {
                    return Err(bad("Cell version cannot supersede itself"));
                }
                if let Some(old) = ops.get(parent_id) {
                    if old["cell"] != op["cell"] {
                        return Err(bad("A cell version cannot supersede a different cell"));
                    }
                }
            }
            if !op["expression"].is_null() {
                expression(&op["expression"], 0, &mut 0)?;
            }
            if !op["parseError"].is_null() {
                text(&op["parseError"], 100)?;
            }
            scalar(&op["literal"])?;
            scalar(&op["cached"])?;
            optional_bool(&op["imported"])?;
            // The format that came with what was typed: 30/12/2026 stays a day beside somebody else's bold.
            if !op["shows"].is_null() {
                allowed(&op["shows"], &["format", "currency", "precision"])?;
                style(&op["shows"])?;
            }
        }
        let styles = object(&sheet["styles"])?;
        if styles.len() > 200000 {
            return Err(bad("Formatting limit exceeded"));
        }
        for (cell, value) in styles {
            let (row, col) = cell_parts(cell)?;
            if sheet["rows"].get(row).is_none() || sheet["columns"].get(col).is_none() {
                return Err(bad("Formatting refers to an unknown axis"));
            }
            style(value)?;
        }
        let history = object(&sheet["structureEdits"])?;
        if history.len() > 20000 {
            return Err(bad("Structure history limit exceeded"));
        }
        for (id, entry) in history {
            valid_id(id)?;
            text(entry, 100)?;
        }
    }
    Ok(())
}

pub(super) fn validate_ranges(data: &Value, ranges: &[ProtectedRange]) -> Result<()> {
    if ranges.len() > 100 {
        return Err(bad("Use at most 100 protected ranges"));
    }
    let mut ids = BTreeSet::new();
    for range in ranges {
        valid_id(&range.id)?;
        valid_id(&range.sheet_id)?;
        if !ids.insert(&range.id)
            || range.label.len() > 200
            || range.rows.is_empty()
            || range.columns.is_empty()
            || range.rows.len() > 1000
            || range.columns.len() > 256
        {
            return Err(bad("Invalid protected range"));
        }
        let sheet = &data["sheets"][&range.sheet_id];
        if !sheet.is_object() || sheet["removed"] == true {
            return Err(bad("Protected sheet is unavailable"));
        }
        for (name, axis) in [("rows", &range.rows), ("columns", &range.columns)] {
            let mut seen = BTreeSet::new();
            for id in axis {
                valid_id(id)?;
                if !seen.insert(id)
                    || !sheet[name][id].is_object()
                    || sheet[name][id]["removed"] == true
                {
                    return Err(bad("Protected range contains an unavailable row or column"));
                }
            }
        }
    }
    Ok(())
}
/// The colour rules that reach into a protected range, each with the rows and
/// columns of the range it covers: one of them can make a protected number
/// invisible. A rule covers what lies between its corners in the sheet's order,
/// so moving a protected row into it counts too. A removed corner keeps its
/// place in that order; a removed row of the range has nothing left to hide.
fn rules_over(sheet: &Value, range: &ProtectedRange) -> BTreeMapCompat {
    fn place<'a>(axis: &Value, id: &'a str) -> Option<(f64, &'a str)> {
        axis[id]["position"].as_f64().map(|position| (position, id))
    }
    fn covered<'a>(axis: &Value, from: &Value, to: &Value, ids: &'a [String]) -> Vec<&'a str> {
        let corner = |id| place(axis, id);
        let (Some(from), Some(to)) = (
            from.as_str().and_then(corner),
            to.as_str().and_then(corner),
        ) else {
            return Vec::new();
        };
        let (first, last) = if from <= to { (from, to) } else { (to, from) };
        ids.iter()
            .filter(|id| axis[id.as_str()]["removed"] != true)
            .filter_map(|id| place(axis, id))
            .filter(|at| first <= *at && *at <= last)
            .map(|(_, id)| id)
            .collect()
    }
    sheet
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| key.starts_with("cf:"))
        .filter_map(|(key, rule)| {
            let rows = covered(&sheet["rows"], &rule["r0"], &rule["r1"], &range.rows);
            let columns = covered(&sheet["columns"], &rule["c0"], &rule["c1"], &range.columns);
            (!rows.is_empty() && !columns.is_empty()).then(|| {
                (key.clone(), json!({"rule":rule,"rows":rows,"columns":columns}))
            })
        })
        .collect()
}
fn protected_view(data: &Value, range: &ProtectedRange) -> Value {
    let sheet = &data["sheets"][&range.sheet_id];
    let contains = |cell: &str| {
        cell.split_once('|').is_some_and(|(r, c)| {
            range.rows.iter().any(|id| id == r) && range.columns.iter().any(|id| id == c)
        })
    };
    let ops: BTreeMapCompat = sheet["ops"]
        .as_object()
        .map(|ops| {
            ops.iter()
                .filter(|(_, op)| op["cell"].as_str().is_some_and(contains))
                .map(|(id, op)| (id.clone(), op.clone()))
                .collect()
        })
        .unwrap_or_default();
    let styles: BTreeMapCompat = sheet["styles"]
        .as_object()
        .map(|styles| {
            styles
                .iter()
                .filter(|(cell, _)| contains(cell))
                .map(|(id, value)| (id.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default();
    let rows: Vec<_> = range
        .rows
        .iter()
        .map(|id| {
            sheet["rows"]
                .get(id)
                .map(|v| v["removed"] != true)
                .unwrap_or(false)
        })
        .collect();
    let columns: Vec<_> = range
        .columns
        .iter()
        .map(|id| {
            sheet["columns"]
                .get(id)
                .map(|v| v["removed"] != true)
                .unwrap_or(false)
        })
        .collect();
    json!({"exists":sheet.is_object()&&sheet["removed"]!=true,"rows":rows,"columns":columns,"ops":ops,"styles":styles,"rules":rules_over(sheet, range)})
}
type BTreeMapCompat = std::collections::BTreeMap<String, Value>;
pub(crate) fn enforce(before: &Value, after: &Value, ranges: &[ProtectedRange]) -> Result<()> {
    for range in ranges {
        if protected_view(before, range) != protected_view(after, range) {
            return Err(AppError::Forbidden("This update changes an owner-protected range. Your local work is retained; make a private copy or ask the owner to remove protection.".into()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_protection_blocks_value_style_and_deletion_but_not_other_cells() {
        let (sheet, row, column) = ("a", "r", "c");
        let before = json!({"sheets":{"a":{"rows":{"r":{"removed":false}},"columns":{"c":{"removed":false}},"ops":{},"styles":{}}}});
        let range = ProtectedRange {
            id: "range".into(),
            sheet_id: sheet.into(),
            rows: vec![row.into()],
            columns: vec![column.into()],
            label: "Protected".into(),
        };
        let mut after = before.clone();
        after["sheets"][sheet]["ops"]["new"] = json!({"cell":"other|c","input":"3"});
        assert!(enforce(&before, &after, std::slice::from_ref(&range)).is_ok());
        after["sheets"][sheet]["ops"]["new"] = json!({"cell":"r|c","input":"3"});
        assert!(enforce(&before, &after, std::slice::from_ref(&range)).is_err());
        after = before.clone();
        after["sheets"][sheet]["styles"]["r|c"] = json!({"bold":true});
        assert!(enforce(&before, &after, std::slice::from_ref(&range)).is_err());
        after = before.clone();
        after["sheets"][sheet]["rows"][row]["removed"] = json!(true);
        assert!(enforce(&before, &after, &[range]).is_err());
    }
    #[test]
    fn workspace_formula_validator_rejects_executable_and_unknown_nodes() {
        let call = |name: Value| {
            expression(
                &json!({"type":"call","name":name,"args":[]}),
                0,
                &mut 0,
            )
        };
        for name in ["SUM", "VLOOKUP", "T.DIST.2T", "LOG10", "FOO_BAR", "LET"] {
            assert!(call(json!(name)).is_ok(), "{name}");
        }
        assert!(call(json!("A".repeat(40))).is_ok());
        for name in [
            "", "sum", "Sum", "1SUM", "_SUM", ".SUM", "SUM ", "S UM", "SUM(", "SUM\"", "SUM'",
            "SUM!A1", "SÜM", "SUM\n", "=SUM", "SUM-1",
        ] {
            assert!(call(json!(name)).is_err(), "{name:?}");
        }
        assert!(call(json!("A".repeat(41))).is_err());
        for name in [json!(null), json!(4), json!(["SUM"]), json!({"SUM":1})] {
            assert!(call(name.clone()).is_err(), "{name}");
        }
        for name in REACHES_OUT {
            assert!(call(json!(name)).is_err(), "{name}");
            assert!(call(json!(format!("COM.MICROSOFT.{name}"))).is_err(), "{name}");
        }
        for node in [
            json!({"type":"script","value":1}),
            json!({"type":"value","value":{"script":"evil"}}),
            json!({"type":"call","name":"SUM"}),
            json!({"type":"call","name":"SUM","args":[],"then":1}),
            json!({"type":"binary","op":"||","left":{"type":"value","value":1},"right":{"type":"value","value":1}}),
        ] {
            assert!(expression(&node, 0, &mut 0).is_err(), "{node}");
        }
        assert!(expression(&json!({"type":"value","value":4}), 0, &mut 0).is_ok());
        let corner = json!({"type":"ref","sheet":SHEET,"row":ROWS[0],"column":COLUMN,"absoluteRow":false,"absoluteColumn":false});
        let range = |whole: Value| {
            expression(
                &json!({"type":"range","from":corner,"to":corner,"whole":whole}),
                0,
                &mut 0,
            )
        };
        for whole in [json!("columns"), json!("rows"), json!(null)] {
            assert!(range(whole.clone()).is_ok(), "{whole}");
        }
        for whole in [json!("sheet"), json!(true), json!(["rows"]), json!("")] {
            assert!(range(whole.clone()).is_err(), "{whole}");
        }
        for format in ["time", "datetime", "date", "general"] {
            assert!(style(&json!({ "format": format })).is_ok(), "{format}");
        }
        for format in [json!("[h]:mm"), json!("Time"), json!(1)] {
            assert!(style(&json!({ "format": format })).is_err(), "{format}");
        }
    }
    /// `sharedSheet.test.ts` writes the file with the app's own code, so what
    /// the app can put into a sheet and what is accepted here cannot drift apart.
    #[test]
    fn workspace_takes_everything_the_app_can_put_into_a_sheet() {
        let sheet: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/shared_sheet.json")).unwrap();
        validate(&sheet).unwrap();
    }
    const ROWS: [&str; 5] = [
        "00000000-0000-4000-8000-0000000000a1",
        "00000000-0000-4000-8000-0000000000a2",
        "00000000-0000-4000-8000-0000000000a3",
        "00000000-0000-4000-8000-0000000000a4",
        "00000000-0000-4000-8000-0000000000a5",
    ];
    const COLUMN: &str = "00000000-0000-4000-8000-0000000000c1";
    const SHEET: &str = "00000000-0000-4000-8000-0000000000e1";
    const RULE: &str = "00000000-0000-4000-8000-0000000000f1";
    fn rule(from: usize, to: usize) -> Value {
        json!({"id":RULE,"order":0,"r0":ROWS[from],"r1":ROWS[to],"c0":COLUMN,"c1":COLUMN,"op":"gt","a":"5","b":null,"fill":"#ffffff","color":"#FFFFFF","bold":null})
    }
    fn workbook() -> Value {
        let rows: Map<String, Value> = ROWS
            .iter()
            .enumerate()
            .map(|(at, id)| (id.to_string(), json!({"id":id,"position":at})))
            .collect();
        json!({"schema":1,"sheets":{SHEET:{"name":"Sheet 1","position":1,"rows":rows,"columns":{COLUMN:{"id":COLUMN,"position":0}},"ops":{},"styles":{},"structureEdits":{}}}})
    }
    fn with_rule(id: &str, rule: Value) -> Value {
        let mut book = workbook();
        book["sheets"][SHEET][format!("cf:{id}")] = rule;
        book
    }
    #[test]
    fn workspace_merges_and_number_codes_are_checked_by_shape() {
        let with = |id: &str, changes: Value| {
            let mut book = workbook();
            let mut one = json!({"id":RULE,"r0":ROWS[0],"r1":ROWS[1],"c0":COLUMN,"c1":COLUMN});
            for (key, value) in changes.as_object().unwrap() {
                one[key] = value.clone();
            }
            book["sheets"][SHEET][format!("merge:{id}")] = one;
            validate(&book)
        };
        assert!(with(RULE, json!({})).is_ok());
        for changes in [json!({"id":ROWS[0]}), json!({"r0":"A1"}), json!({"c1":null}), json!({"text":"x"})] {
            assert!(with(RULE, changes.clone()).is_err(), "{changes}");
        }
        assert!(with("first", json!({})).is_err());
        let crowd = |count: usize| {
            let mut book = workbook();
            for at in 0..count {
                let id = format!("00000000-0000-4000-8000-{at:012}");
                book["sheets"][SHEET][format!("merge:{id}")] = json!({"id":id,"r0":ROWS[0],"r1":ROWS[1],"c0":COLUMN,"c1":COLUMN});
            }
            validate(&book)
        };
        assert!(crowd(MAX_MERGES).is_ok());
        assert!(crowd(MAX_MERGES + 1).is_err());
        for (code, fits) in [(json!("#,##0.00 \"฿\""), true), (json!("฿".repeat(100)), true), (json!(null), true), (json!("฿".repeat(101)), false), (json!("0\n0"), false), (json!(1), false)] {
            assert_eq!(style(&json!({"format":"number","code":code})).is_ok(), fits, "{code}");
        }
    }
    #[test]
    fn workspace_charts_are_checked_by_shape() {
        let with = |id: &str, changes: Value| {
            let mut book = workbook();
            let mut one = json!({"id":RULE,"kind":"bar","order":0,"r0":ROWS[0],"r1":ROWS[1],"c0":COLUMN,"c1":COLUMN});
            for (key, value) in changes.as_object().unwrap() {
                one[key] = value.clone();
            }
            book["sheets"][SHEET][format!("chart:{id}")] = one;
            validate(&book)
        };
        // A corner that is gone draws less; undoing a new row must not hold up the sheet.
        for changes in [json!({}), json!({"kind":"pie","turned":true}), json!({"turned":null}), json!({"kind":"line","r1":ROWS[4]}), json!({"r0":"00000000-0000-4000-8000-0000000000af"})] {
            assert!(with(RULE, changes.clone()).is_ok(), "{changes}");
        }
        for changes in [json!({"kind":"script"}), json!({"kind":null}), json!({"order":"1"}), json!({"id":ROWS[0]}), json!({"r0":"A1"}), json!({"c1":null}), json!({"title":"x"}), json!({"turned":"yes"})] {
            assert!(with(RULE, changes.clone()).is_err(), "{changes}");
        }
        assert!(with("first", json!({})).is_err());
        let crowd = |count: usize| {
            let mut book = workbook();
            for at in 0..count {
                let id = format!("00000000-0000-4000-8000-{at:012}");
                book["sheets"][SHEET][format!("chart:{id}")] = json!({"id":id,"kind":"bar","order":at,"r0":ROWS[0],"r1":ROWS[1],"c0":COLUMN,"c1":COLUMN});
            }
            validate(&book)
        };
        assert!(crowd(MAX_CHARTS).is_ok());
        assert!(crowd(MAX_CHARTS + 1).is_err());
    }
    #[test]
    fn workspace_color_rules_are_checked_by_shape() {
        validate(&with_rule(RULE, rule(0, 1))).unwrap();
        let with = |changes: Value| {
            let mut changed = rule(0, 1);
            for (key, value) in changes.as_object().unwrap() {
                changed[key] = value.clone();
            }
            validate(&with_rule(RULE, changed))
        };
        for changes in [
            json!({"op":"between","a":"-1.5","b":" 2e3 "}),
            json!({"op":"lte","a":"0x1F"}),
            json!({"op":"contains","a":"ไทย".repeat(66)}),
            json!({"op":"eq","a":"yes"}),
            json!({"op":"empty","a":null}),
            json!({"fill":"","color":null,"bold":true}),
            json!({"order":1.5}),
            // The row is gone: such a rule colours nothing, and undoing a new row must not hold up the sheet.
            json!({"r0":"00000000-0000-4000-8000-0000000000af"}),
        ] {
            assert!(with(changes.clone()).is_ok(), "{changes}");
        }
        for changes in [
            json!({"op":"script"}),
            json!({"op":null}),
            json!({"a":null}),
            json!({"a":""}),
            json!({"a":"many"}),
            json!({"a":"inf"}),
            json!({"a":"NaN"}),
            json!({"a":5}),
            json!({"op":"between"}),
            json!({"op":"between","b":"x"}),
            json!({"op":"contains","a":"x".repeat(201)}),
            json!({"op":"empty","a":"x".repeat(201)}),
            json!({"fill":"red"}),
            json!({"fill":"#fff"}),
            json!({"color":"#12345g"}),
            json!({"color":{"css":"evil"}}),
            json!({"bold":"yes"}),
            json!({"fill":"","color":"","bold":false}),
            json!({"order":"first"}),
            json!({"order":null}),
            json!({"id":ROWS[0]}),
            json!({"r1":"A1"}),
            json!({"c0":null}),
            json!({"icon":"flame"}),
        ] {
            assert!(with(changes.clone()).is_err(), "{changes}");
        }
        assert!(validate(&with_rule("first", rule(0, 1))).is_err());
        assert!(validate(&with_rule(RULE, json!("red"))).is_err());

        let crowd = |rules: usize| {
            let mut book = workbook();
            for at in 0..rules {
                let id = format!("00000000-0000-4000-8000-{at:012}");
                let mut one = rule(0, 1);
                one["id"] = json!(id);
                book["sheets"][SHEET][format!("cf:{id}")] = one;
            }
            validate(&book)
        };
        assert!(crowd(MAX_COLOR_RULES).is_ok());
        assert!(crowd(MAX_COLOR_RULES + 1).is_err());
    }
    #[test]
    fn workspace_underline_and_text_color_are_style_fields() {
        for ok in [
            json!({"underline":true,"color":"#9c0006"}),
            json!({"underline":null,"color":""}),
            json!({"fill":"#FFF3b0","color":null}),
        ] {
            assert!(style(&ok).is_ok(), "{ok}");
        }
        for wrong in [
            json!({"underline":"yes"}),
            json!({"color":"red"}),
            json!({"color":"#9c00066"}),
            json!({"color":7}),
            json!({"fill":"#9c000"}),
            json!({"font":"Arial"}),
        ] {
            assert!(style(&wrong).is_err(), "{wrong}");
        }
    }
    #[test]
    fn workspace_protection_sees_color_rules_over_the_range() {
        let range = ProtectedRange {
            id: "range".into(),
            sheet_id: SHEET.into(),
            rows: vec![ROWS[2].into()],
            columns: vec![COLUMN.into()],
            label: "Protected".into(),
        };
        let changes = |before: &Value, after: &Value| {
            enforce(before, after, std::slice::from_ref(&range)).is_err()
        };
        let plain = workbook();
        // Somebody hides the protected number behind its own colour, from either corner.
        assert!(changes(&plain, &with_rule(RULE, rule(2, 2))));
        assert!(changes(&plain, &with_rule(RULE, rule(4, 1))));
        assert!(!changes(&plain, &with_rule(RULE, rule(0, 1))));
        assert!(!changes(&plain, &with_rule(RULE, rule(3, 4))));
        // The owner's own rule over it can't be taken away, changed or pushed behind another.
        let ruled = with_rule(RULE, rule(1, 3));
        assert!(changes(&ruled, &plain));
        for (field, value) in [("a", json!("6")), ("fill", json!("#000000")), ("order", json!(7))] {
            let mut other = ruled.clone();
            other["sheets"][SHEET][format!("cf:{RULE}")][field] = value;
            assert!(changes(&ruled, &other), "{field}");
        }
        // Two harmless steps make the forbidden one: a rule beside the range, then the row moves into it.
        let beside = with_rule(RULE, rule(0, 1));
        let mut moved = beside.clone();
        moved["sheets"][SHEET]["rows"][ROWS[2]]["position"] = json!(0.5);
        assert!(changes(&beside, &moved));
        // And out of it.
        let mut out = ruled.clone();
        out["sheets"][SHEET]["rows"][ROWS[2]]["position"] = json!(9);
        assert!(changes(&ruled, &out));
        // Other rows come and go as before, a corner of the rule too: it keeps its place.
        let mut shorter = ruled.clone();
        shorter["sheets"][SHEET]["rows"][ROWS[1]]["removed"] = json!(true);
        assert!(!changes(&ruled, &shorter));
        // The owner removed the protected row: nothing is left there to hide.
        let mut empty = plain.clone();
        empty["sheets"][SHEET]["rows"][ROWS[2]]["removed"] = json!(true);
        let mut free = empty.clone();
        free["sheets"][SHEET][format!("cf:{RULE}")] = rule(1, 3);
        assert!(!changes(&empty, &free));
    }
    #[test]
    fn workspace_protection_counts_every_cell_a_color_rule_covers() {
        let range = |rows: &[usize]| ProtectedRange {
            id: "range".into(),
            sheet_id: SHEET.into(),
            rows: rows.iter().map(|at| ROWS[*at].into()).collect(),
            columns: vec![COLUMN.into()],
            label: "Protected".into(),
        };
        let mut before = with_rule(RULE, rule(3, 4));
        let mut after = before.clone();
        // The rule already covers one row of the range. Another one moves in.
        after["sheets"][SHEET]["rows"][ROWS[1]]["position"] = json!(3.5);
        assert!(enforce(&before, &after, &[range(&[1, 2, 3])]).is_err());
        assert!(enforce(&before, &after, &[range(&[2, 3])]).is_ok());
        // Two ranges under one rule: each is looked at for itself.
        before = with_rule(RULE, rule(0, 2));
        after = before.clone();
        after["sheets"][SHEET]["rows"][ROWS[1]]["position"] = json!(9);
        assert!(enforce(&before, &after, &[range(&[1]), range(&[2])]).is_err());
        assert!(enforce(&before, &after, &[range(&[2]), range(&[0])]).is_ok());
        // Columns count like rows.
        let other = "00000000-0000-4000-8000-0000000000c2";
        before = with_rule(RULE, rule(0, 2));
        before["sheets"][SHEET]["columns"][other] = json!({"id":other,"position":1});
        after = before.clone();
        let mut wide = range(&[1]);
        wide.columns.push(other.into());
        after["sheets"][SHEET][format!("cf:{RULE}")]["c1"] = json!(other);
        assert!(enforce(&before, &after, &[wide]).is_err());
    }
    #[test]
    fn workspace_integer_fields_accept_equivalent_yjs_numbers_only() {
        assert!(integer(&json!(140), 60.0, 600.0));
        assert!(integer(&json!(140.0), 60.0, 600.0));
        assert!(!integer(&json!(140.5), 60.0, 600.0));
        assert!(!integer(&json!("140"), 60.0, 600.0));
        assert!(style(&json!({"precision":2.0})).is_ok());
        assert!(style(&json!({"precision":2.5})).is_err());
    }
}
