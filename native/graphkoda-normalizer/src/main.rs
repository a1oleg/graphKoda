//! Measurement pilot: normalize raw function-flow transport rows into the
//! canonical artifact shape without a JavaScript object round-trip.
//!
//! Usage:
//!   graphkoda-artifact-normalizer node <raw-node.jsonl> <canonical-node.jsonl>
//!   graphkoda-artifact-normalizer edge <raw-edge.jsonl> <canonical-edge.jsonl>

mod mappings;

use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::process::ExitCode;
use std::time::Instant;

use mappings::{EDGE_PROPERTIES, NODE_PROPERTIES};
use serde_json::{Map, Value};

const SOURCE: &str = "semantic/functionFlowGraph";

type MapValue = Map<String, Value>;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    if args.len() != 4 || !matches!(args[1].as_str(), "node" | "edge") {
        return Err("usage: graphkoda-artifact-normalizer <node|edge> <input.jsonl> <output.jsonl>".into());
    }
    let kind = args[1].as_str();
    let started = Instant::now();
    let input = File::open(&args[2]).map_err(|error| format!("open {}: {error}", args[2]))?;
    let output = File::create(&args[3]).map_err(|error| format!("create {}: {error}", args[3]))?;
    let mut reader = BufReader::with_capacity(4 * 1024 * 1024, input);
    let mut writer = BufWriter::with_capacity(4 * 1024 * 1024, output);
    let mut line = Vec::with_capacity(8192);
    let mut normalized = String::with_capacity(8192);
    let mut rows = 0u64;
    let mut line_number = 0u64;
    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        line_number += 1;
        while matches!(line.last(), Some(b'\n' | b'\r')) {
            line.pop();
        }
        if line.is_empty() {
            continue;
        }
        let row: Value = serde_json::from_slice(&line)
            .map_err(|error| format!("line {line_number}: invalid JSON: {error}"))?;
        let object = row.as_object().ok_or_else(|| format!("line {line_number}: row is not an object"))?;
        normalized.clear();
        if kind == "node" {
            normalize_node(object, &mut normalized)
                .map_err(|error| format!("line {line_number}: {error}"))?;
        } else {
            normalize_edge(object, &mut normalized)
                .map_err(|error| format!("line {line_number}: {error}"))?;
        }
        writer.write_all(normalized.as_bytes()).map_err(|error| error.to_string())?;
        writer.write_all(b"\n").map_err(|error| error.to_string())?;
        rows += 1;
    }
    writer.flush().map_err(|error| error.to_string())?;
    eprintln!("{kind}: {rows} rows in {:.3}s", started.elapsed().as_secs_f64());
    Ok(())
}

fn normalize_node(row: &MapValue, out: &mut String) -> Result<(), String> {
    let labels = row.get("labels").and_then(Value::as_array)
        .ok_or_else(|| "labels must be a non-empty array".to_string())?;
    if labels.is_empty() {
        return Err("labels must be a non-empty array".into());
    }
    let labels: Vec<String> = labels.iter().map(js_label_string).collect();
    validate_graph_names(&labels)?;

    let stable_id_value = row.get("stableId").ok_or_else(|| "missing stableId".to_string())?;
    let stable_id = stable_id_key(stable_id_value);
    let stable_id = stable_id.trim();
    if stable_id.is_empty() {
        return Err("stableId must be a non-empty string".into());
    }
    let descriptor = stable_id_value.as_object();
    let parent_key = stable_id_key(row.get("parentFnStableId").unwrap_or(&Value::Null));
    if parent_key.trim().is_empty() {
        return Err("parentFnStableId must be a non-empty string".into());
    }

    let annotation_kind = annotation_kind_for(row, &labels);
    let operation_detail = row.get("operationDetailJson");
    let operation_detail_present = operation_detail.map(is_truthy).unwrap_or(false);
    let operation_detail_size = match operation_detail {
        Some(Value::String(text)) if operation_detail_present => text.len(),
        _ => 0,
    };
    let repo_relative_path = js_truthy(row.get("repoRelativePath"))
        .then(|| row.get("repoRelativePath"))
        .flatten()
        .or_else(|| descriptor.and_then(|descriptor| descriptor.get("repoRelativePath")))
        .cloned()
        .unwrap_or_else(|| Value::String(String::new()));
    let mut has_flow_layer = false;

    out.push_str("{\"stableId\":");
    push_json_string(out, stable_id);
    out.push_str(",\"labels\":[");
    for (index, label) in labels.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        push_json_string(out, label);
    }
    out.push_str("],\"props\":{\"source\":");
    push_json_string(out, SOURCE);
    for (source_key, target_key) in NODE_PROPERTIES {
        let value: Option<Value> = match *source_key {
            "sourceStateId" => descriptor.and_then(|d| d.get("sourceStateId")).cloned(),
            "filePath" => descriptor.and_then(|d| d.get("filePath")).cloned(),
            "repoRelativePath" => Some(repo_relative_path.clone()),
            "startLine" => descriptor.and_then(|d| d.get("startLine")).cloned(),
            "startColumn" => descriptor.and_then(|d| d.get("startColumn")).cloned(),
            "endLine" => descriptor.and_then(|d| d.get("endLine")).cloned(),
            "endColumn" => descriptor.and_then(|d| d.get("endColumn")).cloned(),
            "stableIdSuffix" => descriptor.and_then(|d| d.get("suffix")).cloned(),
            "parentFnStableId" => Some(Value::String(parent_key.clone())),
            "calleeStableId" => row.get("calleeStableId").filter(|value| js_truthy(Some(value)))
                .map(|value| Value::String(stable_id_key(value))),
            "conditionStableId" => row.get("conditionStableId").filter(|value| js_truthy(Some(value)))
                .map(|value| Value::String(stable_id_key(value))),
            "operationDetailPresent" => Some(Value::Bool(operation_detail_present)),
            "operationDetailSize" => Some(Value::Number(operation_detail_size.into())),
            "primaryLabel" => Some(Value::String(labels[0].clone())),
            "annotationKind" => annotation_kind.clone().map(Value::String),
            "flowLayer" => {
                if js_truthy(row.get("flowLayer")) {
                    has_flow_layer = true;
                }
                row.get("flowLayer").cloned()
            }
            _ => row.get(*source_key).cloned(),
        };
        if let Some(value) = value {
            if !value.is_null() {
                out.push(',');
                push_json_string(out, target_key);
                out.push(':');
                push_json(out, &value);
            }
        }
    }
    out.push_str("}}");
    if !has_flow_layer {
        return Err("node.flowLayer must be assigned by extraction".into());
    }
    Ok(())
}

fn normalize_edge(row: &MapValue, out: &mut String) -> Result<(), String> {
    let from_id = required_trimmed_string(row, "fromId")?;
    let to_id = required_trimmed_string(row, "toId")?;
    let relation_type = row.get("type").and_then(Value::as_str)
        .ok_or_else(|| "type must be a non-empty string".to_string())?;
    if !is_graph_name(relation_type) {
        return Err(format!("invalid relationship type {relation_type:?}"));
    }

    let mut has_flow_layer = false;
    out.push_str("{\"fromId\":");
    push_json_string(out, &from_id);
    out.push_str(",\"toId\":");
    push_json_string(out, &to_id);
    out.push_str(",\"type\":");
    push_json_string(out, relation_type);
    out.push_str(",\"props\":{\"source\":");
    push_json_string(out, SOURCE);
    for (source_key, target_key) in EDGE_PROPERTIES {
        let Some(value) = row.get(*source_key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        if *source_key == "flowLayer" {
            if !js_truthy(Some(value)) {
                return Err("edge.flowLayer must be assigned by extraction".into());
            }
            has_flow_layer = true;
        }
        out.push(',');
        push_json_string(out, target_key);
        out.push(':');
        push_json(out, value);
    }
    if !has_flow_layer {
        return Err("edge.flowLayer must be assigned by extraction".into());
    }
    out.push_str("}}");
    Ok(())
}

fn required_trimmed_string(row: &MapValue, key: &str) -> Result<String, String> {
    let value = row.get(key).and_then(Value::as_str)
        .ok_or_else(|| format!("{key} must be a non-empty string"))?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{key} must be a non-empty string"));
    }
    Ok(trimmed.to_string())
}

fn stable_id_key(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Object(descriptor) => match descriptor.get("value") {
            Some(Value::String(text)) => text.clone(),
            _ => String::new(),
        },
        _ => String::new(),
    }
}

fn js_label_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        Value::Bool(false) => String::new(),
        Value::Bool(true) => "true".into(),
        Value::Number(number) if number.as_f64() == Some(0.0) => String::new(),
        Value::Number(number) => number.to_string(),
        _ => String::new(),
    }
}

fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().map(|value| value != 0.0 && !value.is_nan()).unwrap_or(true),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn is_truthy(value: &Value) -> bool {
    js_truthy(Some(value))
}

fn annotation_kind_for(row: &MapValue, labels: &[String]) -> Option<String> {
    if let Some(value) = row.get("annotationKind") {
        if js_truthy(Some(value)) {
            if let Some(text) = value.as_str() {
                return Some(text.to_string());
            }
            return Some(value.to_string());
        }
    }
    let has = |label: &str| labels.iter().any(|candidate| candidate == label);
    if has("VisualProxy") || has("PresentationOnly") {
        None
    } else if has("FnDeclaration") {
        Some("Callable".into())
    } else if has("Step") {
        Some("Step".into())
    } else if has("Flow") && has("Block") {
        Some("FlowBlock".into())
    } else if has("Primitive") {
        Some("ExecutionPrimitive".into())
    } else if has("ValueSlot") {
        Some("Binding".into())
    } else if has("UiSurface") {
        Some("UiSurface".into())
    } else if has("DetachedAsyncCall") || has("AwaitedAsyncCall") {
        Some("AsyncFlow".into())
    } else if has("Call") || has("Request") || has("Op") {
        Some("CallSite".into())
    } else {
        None
    }
}

fn is_graph_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn validate_graph_names(labels: &[String]) -> Result<(), String> {
    if labels.is_empty() {
        return Err("labels must be a non-empty list".into());
    }
    for (index, label) in labels.iter().enumerate() {
        if !is_graph_name(label) {
            return Err(format!("invalid graph label {label:?}"));
        }
        if labels[..index].contains(label) {
            return Err("labels must not contain duplicates".into());
        }
    }
    Ok(())
}

fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if (ch as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", ch as u32);
            }
            ch => out.push(ch),
        }
    }
    out.push('"');
}

fn push_json(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => {
            use std::fmt::Write as _;
            let _ = write!(out, "{number}");
        }
        Value::String(text) => push_json_string(out, text),
        Value::Array(_) | Value::Object(_) => {
            out.push_str(&serde_json::to_string(value).expect("serializing a parsed JSON value cannot fail"));
        }
    }
}
