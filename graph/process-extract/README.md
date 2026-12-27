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

## Общая Swift/TS модель (`common_model.py`)

`common_model.py` переводит Swift CFG-процесс и TS-процесс в один словарь
`graphKoda.commonProcess.v1`:

```powershell
.\.venv\Scripts\python.exe graph\process-extract\common_model.py `
  --language swift --function <Fn stableId> --out common.swift.json
.\.venv\Scripts\python.exe graph\process-extract\common_model.py `
  --language typescript --function src/global/reducers/users.ts:65:7:81:1 `
  --out common.ts.json
```

Общие поля:

- `nodes[]`: `entry`, `action`, `decision`, `loop`, `return`, `throw`,
  `callback`, `boundary`; для каждого узла сохранены `sourceId` и `source`;
- `flow[]`: нормализованные `next`, `true`, `false`, `case`, `default`, `catch`,
  `defer`, `callback`; исходный `sourceRelation` также сохранён;
- `calls[]`: activity → target с `relation` (`CALLS`, `CALL`, `RESOLVES_TO`,
  `SEMANTIC_CALL_TARGET`, `DYNAMIC_CALL_TARGET` и callback-каналы) и
  `confidence` (`proved`, `syntactic`, `candidate`, `unknown`);
- `stateAccess[]`: read/write к local/parameter/property;
- `expressionEdges[]` для Swift nested expression calls;
- `diagnostics` и `common_summary`.

TS-адаптер:

- находит Fn-scope по `parentFnStableId`, стартует с CFG-источников без
  входящих `NEXT/TRUE/FALSE`, проходит достижимые события;
- синтезирует `typescript:` стабильные ID и добавляет entry-ребро от root Fn;
- поднимает `CallExpression`/`Call`/`CALLS` и `WRITES_TO`/`READS_FROM`;
- expression-only CallExpression вне CFG-цепочки добавляет как `expressionOnly`
  activity, чтобы не потерять `getUpdatedUser`-подобные вызовы.

Swift-адаптер переиспользует `extract.py` и добавляет synthetic `boundary`
узлы для `BranchArm`/option-целей, сохраняя все CFG-рёбра (включая `case/default`).

Текущий пример:

| Процесс | nodes | flow | calls | nodesByKind |
|---|---:|---:|---:|---|
| Swift `updatePeers` | 46 | 59 | 12 | action 17, decision 16, loop 3, callback 2, boundary 6, return 1, entry 1 |
| TS `updateUser` | 13 | 10 | 3 (`getUpdatedUser`, `updateContactList`, `replaceUsers`) | action 8, decision 2, return 2, entry 1 |

Общий словарь пока не доказывает бизнес-эквивалентность: он даёт
сопоставимые CFG/эффекты и confidence, а semantic atoms и bisimulation должны
строиться следующим слоем поверх него.
