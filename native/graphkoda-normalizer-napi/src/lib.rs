use std::fmt::Write as _;

use mappings::NODE_PROPERTIES;
use napi_derive::napi;
use serde_json::{Map, Value};

mod mappings;

const SOURCE: &str = "semantic/functionFlowGraph";

struct NodeRecord {
    stable_id: String,
    labels: Vec<String>,
    props_json: String,
}

/// Normalize a JSON array of raw FlowNodeRow values.
///
/// Returns a JSON array of `[stableId, labels, propsJson]` tuples. The caller
/// can feed the already-serialized props JSON to the DuckDB appender without
/// constructing another JavaScript property-map object.
#[napi]
pub fn normalize_node_batch(input: String) -> napi::Result<String> {
    let rows: Vec<Value> = serde_json::from_str(&input)
        .map_err(|error| napi::Error::from_reason(format!("invalid node batch JSON: {error}")))?;
    let mut output = String::with_capacity(input.len());
    output.push('[');
    for (index, row) in rows.iter().enumerate() {
        let object = row.as_object().ok_or_else(|| {
            napi::Error::from_reason(format!("node batch item {index} is not an object"))
        })?;
        let record = normalize_node(object)
            .map_err(|error| napi::Error::from_reason(format!("node batch item {index}: {error}")))?;
        if index > 0 {
            output.push(',');
        }
        output.push('[');
        push_json_string(&mut output, &record.stable_id);
        output.push(',');
        output.push('[');
        for (label_index, label) in record.labels.iter().enumerate() {
            if label_index > 0 {
                output.push(',');
            }
            push_json_string(&mut output, label);
        }
        output.push_str("],");
        push_json_string(&mut output, &record.props_json);
        output.push(']');
    }
    output.push(']');
    Ok(output)
}

fn normalize_node(row: &Map<String, Value>) -> Result<NodeRecord, String> {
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

    let mut props_json = String::with_capacity(512);
    props_json.push_str("{\"source\":");
    push_json_string(&mut props_json, SOURCE);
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
                props_json.push(',');
                push_json_string(&mut props_json, target_key);
                props_json.push(':');
                push_json(&mut props_json, &value);
            }
        }
    }
    props_json.push('}');
    if !has_flow_layer {
        return Err("node.flowLayer must be assigned by extraction".into());
    }
    Ok(NodeRecord { stable_id: stable_id.to_string(), labels, props_json })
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

fn annotation_kind_for(row: &Map<String, Value>, labels: &[String]) -> Option<String> {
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
            let _ = write!(out, "{number}");
        }
        Value::String(text) => push_json_string(out, text),
        Value::Array(_) | Value::Object(_) => {
            out.push_str(&serde_json::to_string(value).expect("serializing a parsed JSON value cannot fail"));
        }
    }
}
