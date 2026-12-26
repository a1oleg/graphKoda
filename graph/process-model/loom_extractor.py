"""Deterministic Loom document extractor for ProcessModel v0.

Loom is Telegram macOS's declarative cross-platform UI language. A top-level
`on event(params) { ... }` handler is already a platform-neutral UI process
trigger; its body calls library functions (`ui.done`, `aboutFeature.accept`)
and mutates declared `state` slots. Those names become cross-platform anchors
for future web-Loom and other Loom hosts.

This is a syntax-aware Loom adapter, not a full Loom compiler: it reads
top-level declarations and handler blocks, ignores code inside strings/comments,
and records source line evidence.
"""
from __future__ import annotations

import re
from collections import Counter
from pathlib import Path
from typing import Any

from process_model import process_model, state_record, utc_now

SKIP_DIRS = {".git", "node_modules", ".build", ".swiftpm", ".cache", "__pycache__"}
KEYWORDS = {
    "if", "else", "for", "while", "switch", "case", "default", "return", "break", "continue",
    "func", "on", "state", "meta", "import", "let", "var", "true", "false", "nil", "not", "and", "or",
    "in", "is", "as", "try", "await", "match", "when",
}


def list_loom_files(source_root: Path, *, include_tests: bool = False) -> list[Path]:
    files: list[Path] = []
    for path in source_root.rglob("*.loom"):
        rel_parts = path.relative_to(source_root).parts
        if any(part in SKIP_DIRS for part in rel_parts):
            continue
        if not include_tests and any(part in {"Tests", "tests"} for part in rel_parts):
            continue
        files.append(path)
    return sorted(files)


def mask_noncode(text: str) -> str:
    """Replace string/comment contents with spaces, preserving length and newlines."""
    out = list(text)
    state = "code"
    quote = ""
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if state == "code":
            if ch == "/" and nxt == "/":
                out[i] = out[i + 1] = " "
                i += 2
                state = "line_comment"
                continue
            if ch == "/" and nxt == "*":
                out[i] = out[i + 1] = " "
                i += 2
                state = "block_comment"
                continue
            if ch in ('"', "'"):
                quote = ch
                state = "string"
                out[i] = " "
                i += 1
                continue
            i += 1
        elif state == "line_comment":
            if ch == "\n":
                state = "code"
            else:
                out[i] = " "
            i += 1
        elif state == "block_comment":
            if ch == "*" and nxt == "/":
                out[i] = out[i + 1] = " "
                i += 2
                state = "code"
                continue
            if ch != "\n":
                out[i] = " "
            i += 1
        elif state == "string":
            if ch == "\\":
                out[i] = " "
                if i + 1 < n and text[i + 1] != "\n":
                    out[i + 1] = " "
                i += 2
                continue
            if ch == quote:
                out[i] = " "
                i += 1
                state = "code"
                continue
            if ch != "\n":
                out[i] = " "
            i += 1
    return "".join(out)


def _matching_brace(masked: str, opening: int) -> int | None:
    depth = 0
    for index in range(opening, len(masked)):
        if masked[index] == "{":
            depth += 1
        elif masked[index] == "}":
            depth -= 1
            if depth == 0:
                return index
    return None


def _split_params(text: str) -> list[str]:
    return [part.strip() for part in text.split(",") if part.strip()]


def _parse_imports(raw: str) -> list[str]:
    """Normalize `import ui`, `import a, b`, `import x from "file.loom"` and path imports."""
    raw = raw.strip().rstrip(";")
    from_match = re.match(r"(.+?)\s+from\s+[\"']?([^\"']+)[\"']?\s*$", raw)
    if from_match:
        return _split_params(from_match.group(1))
    if raw.startswith(('"', "'")):
        path = raw.strip("\"'").removeprefix("./")
        if path.endswith(".loom"):
            path = path[:-5]
        return [f"doc:{path}"]
    names = []
    for part in _split_params(raw):
        token = part.split()[0] if part.split() else part
        if token:
            names.append(token)
    return names


def _scan_top_level(text: str) -> dict[str, Any]:
    """Extract top-level Loom declarations from one document."""
    masked = mask_noncode(text)
    lines = text.splitlines(keepends=True)
    masked_lines = masked.splitlines(keepends=True)
    depth = 0
    offset = 0
    result = {"metas": {}, "imports": [], "states": [], "functions": [], "handlers": []}
    for line_no, line in enumerate(lines):
        masked_line = masked_lines[line_no] if line_no < len(masked_lines) else ""
        if depth == 0:
            stripped = line.strip()
            meta_match = re.match(r"meta\s+([A-Za-z_]\w*)\s*=\s*(.*?)\s*$", stripped)
            import_match = re.match(r"import\s+(.+?)\s*$", stripped)
            state_match = re.match(r"state\s+([A-Za-z_]\w*)\s*=\s*(.*?)\s*$", stripped)
            function_match = re.match(r"func\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=\s*(.*?)\s*$", stripped)
            handler_match = re.match(r"on\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{", stripped)
            if meta_match:
                result["metas"][meta_match.group(1)] = meta_match.group(2).strip().strip('"')
            elif import_match:
                raw = import_match.group(1).strip()
                result["imports"].extend(_parse_imports(raw))
            elif state_match:
                result["states"].append({
                    "name": state_match.group(1), "initial": state_match.group(2).strip(),
                    "line": line_no + 1,
                })
            elif function_match:
                result["functions"].append({
                    "name": function_match.group(1), "params": _split_params(function_match.group(2)),
                    "value": function_match.group(3).strip(), "line": line_no + 1,
                })
            elif handler_match:
                open_in_line = masked_line.find("{")
                opening = offset + open_in_line
                closing = _matching_brace(masked, opening)
                if closing is not None:
                    result["handlers"].append({
                        "event": handler_match.group(1), "params": _split_params(handler_match.group(2)),
                        "line": line_no + 1, "start": opening, "end": closing,
                        "bodyMasked": masked[opening + 1:closing],
                    })
        depth += masked_line.count("{") - masked_line.count("}")
        offset += len(line)
    return result


def _parse_handler_steps(body_masked: str, state_names: set[str]) -> tuple[list[dict[str, Any]], list[str]]:
    """Extract ordered calls and state mutations from a masked Loom handler body."""
    tokens: list[tuple[int, dict[str, Any]]] = []
    occupied: list[tuple[int, int]] = []
    # Dotted member calls (library functions and method-like host calls).
    for match in re.finditer(r"(?<![\w.])([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)\s*\(", body_masked):
        name = match.group(1)
        tokens.append((match.start(), {"kind": "call", "target": name, "callStyle": "dotted"}))
        occupied.append(match.span())
    # Bare calls; skip ones already inside a dotted call and language keywords.
    for match in re.finditer(r"(?<![\w.])([A-Za-z_]\w*)\s*\(", body_masked):
        if any(start <= match.start() < end for start, end in occupied):
            continue
        name = match.group(1)
        if name in KEYWORDS:
            continue
        tokens.append((match.start(), {"kind": "call", "target": name, "callStyle": "bare"}))
    # Only mutations of declared state slots count as state writes.
    for match in re.finditer(r"(?<![\w.])([A-Za-z_]\w*)\s*=(?!=)", body_masked):
        name = match.group(1)
        if name in state_names:
            tokens.append((match.start(), {"kind": "mutate", "target": name}))
    tokens.sort(key=lambda item: item[0])
    steps: list[dict[str, Any]] = []
    state_writes: list[str] = []
    for index, (_pos, token) in enumerate(tokens, start=1):
        if token["kind"] == "mutate":
            state_writes.append(token["target"])
            steps.append({"id": f"step:{index}:mutate:{token['target']}", "kind": "mutate", "target": token["target"], "label": f"mutate state {token['target']}"})
        else:
            steps.append({"id": f"step:{index}:call:{token['target']}", "kind": "call", "target": token["target"], "callStyle": token["callStyle"], "label": f"call {token['target']}"})
    return steps, sorted(set(state_writes))


def extract_loom_model(source_root: Path, *, include_tests: bool = False) -> dict[str, Any]:
    root = Path(source_root).resolve()
    files = list_loom_files(root, include_tests=include_tests)
    documents: list[dict[str, Any]] = []
    processes: list[dict[str, Any]] = []
    aggregate_calls: Counter[str] = Counter()
    aggregate_imports: Counter[str] = Counter()
    duplicate_stems: Counter[str] = Counter()
    for path in files:
        text = path.read_text(encoding="utf-8-sig")
        rel = path.relative_to(root).as_posix()
        stem = path.stem
        duplicate_stems[stem] += 1
    duplicate_stem_names = {name for name, count in duplicate_stems.items() if count > 1}
    for path in files:
        text = path.read_text(encoding="utf-8-sig")
        rel = path.relative_to(root).as_posix()
        stem = path.stem
        extracted = _scan_top_level(text)
        state_names = {state["name"] for state in extracted["states"]}
        doc_id = rel[:-len(".loom")] if rel.endswith(".loom") else rel
        screen_id = stem if stem not in duplicate_stem_names else f"{doc_id} (duplicate stem: {stem})"
        document = {
            "id": doc_id,
            "screenId": stem,
            "file": rel,
            "package": rel.split("/")[1] if rel.startswith("packages/") and len(rel.split("/")) > 1 else rel.split("/")[0],
            "metas": extracted["metas"],
            "imports": extracted["imports"],
            "states": [{key: value for key, value in state.items() if key != "initial"} for state in extracted["states"]],
            "functions": [{"name": f["name"], "params": f["params"], "line": f["line"]} for f in extracted["functions"]],
            "handlers": [],
        }
        for imported in extracted["imports"]:
            aggregate_imports[imported] += 1
        for handler in extracted["handlers"]:
            steps, state_writes = _parse_handler_steps(handler["bodyMasked"], state_names)
            for step in steps:
                if step["kind"] == "call":
                    aggregate_calls[step["target"]] += 1
            handler_summary = {
                "event": handler["event"], "params": handler["params"], "line": handler["line"],
                "steps": steps, "stateWrites": state_writes,
            }
            document["handlers"].append(handler_summary)
            trigger_id = f"loom:{doc_id}#on:{handler['event']}@{handler['line']}"
            model = process_model(
                process_id=trigger_id,
                process_key=f"loom.screen-event.{doc_id}.{handler['event']}",
                title=f"{stem} · on {handler['event']}",
                platform="macos-loom",
                role="ui-reference",
                summary="Loom top-level event handler with ordered library/host calls and state mutations.",
                triggers=[{"kind": "loom.handler", "event": handler["event"], "params": handler["params"], "documentId": doc_id}],
                states=[
                    state_record(name, operations=["mutate"], fields=[])
                    for name in state_writes
                ],
                steps=steps,
                atoms=[],
                evidence=[{
                    "stableId": trigger_id, "unit": rel, "file": rel, "kind": "loom.handler",
                    "syntax": f"on {handler['event']}({', '.join(handler['params'])})", "line": handler["line"],
                }],
                metadata={
                    "sourceFile": rel,
                    "documentId": doc_id,
                    "screenId": stem,
                    "imports": extracted["imports"],
                    "metas": extracted["metas"],
                    "handlerLine": handler["line"],
                    "stateNames": sorted(state_names),
                    "parser": "graphkoda-loom-top-level/0.1",
                },
            )
            processes.append(model)
        documents.append(document)
    counts = {
        "files": len(files),
        "documents": len(documents),
        "uniqueScreenStems": len({doc["screenId"] for doc in documents}),
        "duplicateScreenStems": sorted(duplicate_stem_names),
        "states": sum(len(doc["states"]) for doc in documents),
        "functions": sum(len(doc["functions"]) for doc in documents),
        "handlers": sum(len(doc["handlers"]) for doc in documents),
        "handlersWithCalls": sum(1 for process in processes if any(step["kind"] == "call" for step in process["steps"])),
        "handlersWithStateMutations": sum(1 for process in processes if any(step["kind"] == "mutate" for step in process["steps"])),
        "calls": sum(aggregate_calls.values()),
        "uniqueCallTargets": len(aggregate_calls),
        "imports": sum(aggregate_imports.values()),
        "uniqueImports": len(aggregate_imports),
        "metas": sum(len(doc["metas"]) for doc in documents),
    }
    return {
        "schema": "graphKoda.loomModel.v0",
        "generatedAt": utc_now(),
        "sourceRoot": str(root),
        "includeTests": include_tests,
        "counts": counts,
        "topCallTargets": aggregate_calls.most_common(50),
        "topImports": aggregate_imports.most_common(50),
        "documents": documents,
        "processes": processes,
    }
