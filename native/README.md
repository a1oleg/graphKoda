# Native extractor pilot

Экспериментальные Rust-крейты для нормализации артефактов потока функций.
Основной путь экстрактора включается только переменной
`GRAPH_EXTRACT_RUST_NODE_NORMALIZER=1`.

## Состав

- `graphkoda-normalizer` — CLI: читает JSONL сырых строк и пишет JSONL
  канонических артефактов (`node` или `edge`).
- `graphkoda-normalizer-napi` — N-API addon с функцией
  `normalizeNodeBatch(jsonString)`, которую использует экстрактор.
- `graphkoda-normalizer/generate-mappings.mjs` — генерирует `mappings.rs` для
  обоих крейтов из `graph/static-extract/ts/fromASTtoPreGraphFlow.ts`.

## Сборка на Windows

Нужны Rust MSVC toolchain, Visual Studio C++ build tools и Node 22.

```powershell
node native/graphkoda-normalizer/generate-mappings.mjs
cmd /c "`"C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat`" >nul && cargo build --release --manifest-path native/graphkoda-normalizer/Cargo.toml && cargo build --release --manifest-path native/graphkoda-normalizer-napi/Cargo.toml"
Copy-Item native/graphkoda-normalizer-napi/target/release/graphkoda_normalizer_napi.dll native/graphkoda-normalizer-napi/target/release/graphkoda_normalizer_napi.node -Force
```

CLI после сборки:
`native/graphkoda-normalizer/target/release/graphkoda-artifact-normalizer.exe`.

## Использование

```powershell
$env:GRAPH_EXTRACT_RUST_NODE_NORMALIZER = '1'
# опциональные лимиты DuckDB (create и resume):
# $env:GRAPH_EXTRACT_DUCKDB_MEMORY_LIMIT = '10GB'
# $env:GRAPH_EXTRACT_DUCKDB_THREADS = '12'
```

Без переменной `GRAPH_EXTRACT_RUST_NODE_NORMALIZER=1` экстрактор не загружает
addon и работает по прежнему JS-пути.
