# Swift process extraction из нового графа

Новый слой читает **только канонический граф** (`function-flow.duckdb` / Parquet)
и строит детерминированную CFG-проекцию процесса для выбранной Swift-функции.
Исходники не парсятся, LLM не вызывается, семантические атомы вручную не
назначаются.

Старые `ProcessModel v0/v1` из `graph/process-model` были пилотными
(`user.update` + Loom) и удалены из рабочей копии; их история остаётся в Git.

## Запуск

```powershell
.\.venv\Scripts\python.exe graph\process-extract\extract.py --list updatePeers
.\.venv\Scripts\python.exe graph\process-extract\extract.py --name updatePeersCustom
.\.venv\Scripts\python.exe graph\process-extract\extract.py --function <Fn stableId> --out out.json
.\.venv\Scripts\python.exe -m unittest discover -s graph/process-extract -p 'test_*.py' -v
```

По умолчанию JSON пишется в `graphKoda-data/process-extract/<hash>.process.json`.

## Что считается процессом

Корень — выбранный `Fn`. В scope входят:

- все события, достижимые по CFG-рёбрам:
  `NEXT`, `TRUE`, `FALSE`, `OPTION_CASE`, `OPTION_DEFAULT`, `CATCH`, `DEFER_EXECUTES`;
- inline callback bodies: `CALLBACK_ARGUMENT` и `INVOKES_CLOSURE` из Call-событий
  (closure-литералы, переданные в вызов или вызванные локально);
- для каждого Call-события — все известные graph-факты о целях:
  `CALLS`, `SEMANTIC_CALL_TARGET`, `DYNAMIC_CALL_TARGET`, `INVOKES_CLOSURE`,
  `INVOKES_CALLBACK_PARAMETER`, `INVOKES_CALLBACK_PROPERTY`,
  `INVOKES_CALLBACK_IN_CONTAINER`;
- вложенные expression calls внутри событий (`ASSIGNMENT_CALL`, `RETURN_CALL`,
  `ARGUMENT_CALL`, `RECEIVER_CALL`) — отдельно в `event.nestedCalls`, с теми же
  targets;
- Assignment-события с `WRITES_TO` (state writes);
- параметры корневой функции.

События: `call`, `branch`, `loop`, `assignment`, `return`, `throw`, `closure`.
Каждое событие хранит stableId, kind, имя, файл/строку, обрезанный syntax,
а для Call — targets с relation/resolution/returnType/via.

## Формат

`schema: graphKoda.swiftProcess.v1`:

- `processId`, `root`, `parameters`;
- `events[]`, `edges[]`;
- `entryEventIds[]`, `exitEventIds[]`;
- `stateAccess[]`;
- `diagnostics[]`: counts по events/edges/call targets;
- `graphProvenanceId`.

Рёбра процесса сохраняют исходный вид CFG (`NEXT`, `TRUE`, `FALSE`, `CATCH`,
`DEFER_EXECUTES`…) и inline-callback связи (`CALLBACK_ARGUMENT`,
`INVOKES_CLOSURE`). Выходы процесса — узлы без исходящих CFG-рёбер.

## Пример

`updatePeersCustom` на текущем Swift-графе:

- 69 events, 121 edges;
- 30 calls, у 22 есть graph targets;
- 4 nested expression calls: `merge`, `mergeChannel`, `mergeCommunity` привязаны
  к Assignment-событиям, `update` — к Return-событию;
- 28 branches, 3 closure bodies (callback argument вызова
  `updatePeersInternal`);
- resolved target `updatePeersInternal` через `CALLS`, плюс assignment-записи
  в локальные `updated`, `wasMember`, `wasHidden`.

## Граница слоя

Это **структурный CFG-процесс**, а не доказательство бизнес-эквивалентности:

- межфункциональные вызовы пока не инлайнятся (для них есть targets);
- `semanticCallTargets` заполняется только там, где есть compiler-typechecked
  `SEMANTIC_CALL_TARGET`; остальное — `CALLS`/dynamic/candidate факты;
- async-семантика, исключения из внешнего кода, `@objc`/runtime dispatch и
  произвольная heap-точность не доказываются;
- процессы — per-root артефакты; автоматического выбора корней и сравнения
  двух реализаций в этом MVP нет.
