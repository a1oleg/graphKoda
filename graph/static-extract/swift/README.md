# Telegram macOS: полный Swift-экстрактор function-flow

Этот каталог содержит полный (не тонкий pilot) Swift-экстрактор для
`C:\GitHub\telegram-macos`. Он разбирает production-код Swift во всём
checkout и его инициализированных сабмодулях и пишет канонический граф в
отдельный каталог graphKoda.

Тонкий пилот из `dev/swiftPilot` остаётся отдельным экспериментом; этот
экстрактор его не использует.

## Быстрый запуск

Из корня `C:\GitHub\graphKoda`:

```powershell
npm run graph:extract:swift:macos
npm run graph:neo4j:macos:import
npm run graph:neo4j:macos:status
```

По умолчанию:

| Параметр | Значение |
|---|---|
| source checkout | `C:\GitHub\telegram-macos` |
| data root | `C:\GitHub\graphKoda-data\telegram-macos` |
| DuckDB | `<data-root>\cache\function-flow.duckdb` |
| Parquet | `<data-root>\cache\function-flow-parquet\` |
| summary | `<data-root>\logs\swift-extraction-summary.json` |
| Neo4j database | `telegram-macos` (изолированная; web-база `neo4j` не используется) |

Экстрактор можно запускать с параметрами напрямую:

```powershell
node --max-old-space-size=3584 --expose-gc --import tsx `
  graph/static-extract/swift/extract.mjs `
  --source C:\GitHub\telegram-macos `
  --data-root C:\GitHub\graphKoda-data\telegram-macos
```

Флаги: `--include-tests`, `--include-generated`, repeatable `--subpath <prefix>`,
`--limit-files <n>`, `--skip-stage`, `--out-summary <file>`.

## Что покрывается

Полный прогон по production-scope:

- 10 844 Swift-файла, 173 855 317 байт исходников;
- `Telegram-Mac/`, все `packages/` (включая `packages/Loom`), `tools/`,
  `TelegramShare/`, инициализированные `submodules/telegram-ios/`;
- по умолчанию исключены `Tests`/`tests` и `Generated`/`generated` файлы
  (аналогично web-графу, где тестовые исходники не извлекались);
- `--include-tests --include-generated` расширяет scope на оставшиеся Swift-файлы.

Границы: это **Swift-экстрактор**. `.loom`-документы (декларативный UI-язык
Loom), Objective-C/C++, Rust и прочие native-сабмодули не входят в модель этого
экстрактора. Инициализированы `packages/Loom` и `submodules/telegram-ios`;
остальные сабмодули (Sparkle, libtgvoip, tgcalls, tg_owt, nova, tinyasr и т.д.)
не содержат Swift-кода приложения либо не инициализированы.

## Архитектура

Два прохода, `graph/static-extract/swift/`:

1. **Index pass** (`indexer.mjs`) — синтаксический индекс объявлений:
   типы/extension'ы, callable'ы (func/init/deinit/subscript/protocol requirements),
   параметры с external/internal labels и типами, свойства, алиасы, enum cases,
   импорты. Индекс используется для разрешения вызовов.
2. **Emission pass** (`emitter.mjs`) — обходит дерево каждого файла, создаёт
   канонические сущности/связи и передаёт их в существующий
   `FunctionFlowDuckdbStage` (`graph/static-extract/ts/functionFlowDuckdbStage.ts`).
   Тот же stage, что у TypeScript-экстрактора, делает канонизацию, provenance,
   Parquet-экспорт и `staging_stats`.

Парсер — native `tree-sitter` 0.22.4 с грамматикой `tree-sitter-swift` 0.7.1.
Native-деревья освобождаются N-API finalizer'ами, поэтому оба прохода
периодически вызывают `global.gc()`, а затем `await setImmediate(...)`. Без
этого yield'а RSS на полном репозитории уходил в >8 ГБ; с ним процесс остаётся
в пределах ~2–4 ГБ.

## Каноническая модель

Каждый узел имеет `stableId = <repo-relative-path>:<startLine>:<startCol>:<endLine>:<endCol>`
(1-based строки, 0-based колонки tree-sitter); вложенные узлы используют
суффиксы вида `#get`, `#property:<name>`, `#case:<name>`. У всех узлов есть
`source = semantic/functionFlowGraph`, `language = swift`, `swiftKind`,
`repoRelativePath`/`repo_relative_path`, координаты, `syntax`, `syntaxKind`.

### Узлы

| `swiftKind` | Смысл / основные labels |
|---|---|
| `Function` | `Fn`, `Method`/`Constructor`/`ProtocolRequirement`/`Accessor` при необходимости; свободные функции, методы, init/deinit/subscript, get/set/`_modify` accessors |
| `Parameter` | `Parameter`, `ValueSlot`; имя, external label, тип, default/variadic |
| `Type` | `TypeDeclaration` + `Class`/`Struct`/`EnumDeclaration`/`InterfaceDeclaration`/`ActorDeclaration` |
| `Extension` | `ExtensionDeclaration`; цель extension'а связана `EXTENDS` |
| `TypeAlias` | `TypeAliasDeclaration` |
| `EnumCase` | `EnumMember`; поддерживаются multi-case объявления |
| `Property` | поля/свойства типа или глобальные (`Field`, `MemberDeclaration`, `PropertyDeclaration`, `Variable`) |
| `LocalBinding` | локальные `let`/`var` (`LocalBinding`, `Variable`, `Declaration`) |
| `Call` | `Call`, `CallSite`, `Operation`, `CallResult`, `ExecutionOccurrence` |
| `Branch` | `Branch` для `if`/`guard`/`switch`; у `switch` также label `Switch` |
| `BranchArm` | `BranchArm` для `case`/`default` в `switch` |
| `Loop` | `Loop` для `for`/`while`/`repeat` |
| `Return` / `Throw` | `Return` / `Throw` |
| `Assignment` | `Assignment`, `Assign`, `ValueWrite` для `=` и compound-assignment |
| `Closure` | `CallbackFn`, `CallbackImplementation` для `lambda_literal` |
| `Import` | `ImportDeclaration`, `ModuleImport` |

`Function` props содержат `ownerType`, `ownerTypeStableId`, `callableKind`,
`signature`, `returnType`, `returnTypeBase`, `modifiers`, `accessLevel`,
`isStatic`, `isAsync`, `isThrowing`, `isGeneric`, `hasBody`, а для вложенных
функций — `parentFnStableId`.

### Связи

| Тип | Направление и смысл |
|---|---|
| `HAS_PARAMETER` | `Function -> Parameter` |
| `HAS_MEMBER` | `Type`/`Extension -> Function/Property/EnumCase/TypeAlias/вложенный Type/Accessor` |
| `EXTENDS` | `Type -> базовый тип/протокол`; `Extension -> расширяемый тип` и его conformance'ы (различаются prop `relation`) |
| `ALIASES` | `TypeAlias -> разрешённый целевой Type` |
| `TYPED_AS` | `Parameter`/`Property`/`Function` (return) `-> Type`; роль в prop `role` |
| `CALLS` | `Call -> Function` (включая init как constructor), только при однозначном разрешении |
| `INSTANTIATES` | `Call -> Type` для конструкторов и вызовов init |
| `ENCLOSED_BY` | `Call`/`Branch`/`BranchArm`/`Loop`/`Return`/`Throw`/`Assignment`/`Closure` `-> Function` (ближайший именованный callable/accessor; вложенная функция — к родительскому callable) |
| `AST_CHILD` | ближайший emitted-родитель `->` прямой emitted-потомок (param, statement, control, expression-call и т.п.) |
| `WRITES_TO` | `Assignment -> LocalBinding/Parameter/Property`, если цель однозначно разрешена (лексическая область, `self.prop`, `typedValue.prop`) |

Всего в полном прогоне с primitive overlay: **3 556 586 узлов** и
**8 540 405 связей** (raw: 3 556 669 / 8 540 484; 83 duplicate entity IDs и
79 duplicate relationship signatures смержены stage'ом).

| `swiftKind` | Узлов |
|---|---:|
| `Call` | 1 264 642 |
| `Assignment` | 378 900 |
| `Branch` | 315 802 |
| `LocalBinding` | 303 339 |
| `Parameter` | 262 318 |
| `Return` | 244 618 |
| `Property` | 195 097 |
| `Function` | 179 795 |
| `Closure` | 152 658 |
| `BranchArm` | 81 995 |
| `Import` | 67 695 |
| `Type` | 34 329 |
| `Loop` | 33 205 |
| `EnumCase` | 31 718 |
| `Extension` | 4 646 |
| `Throw` | 4 371 |
| `TypeAlias` | 1 458 |

| Тип связи | Связей |
|---|---:|
| `AST_CHILD` | 3 439 930 |
| `LEXICAL_NEXT` | 1 074 103 |
| `ENCLOSED_BY` | 2 414 932 |
| `HAS_MEMBER` | 394 896 |
| `CALLS` | 289 161 |
| `HAS_PARAMETER` | 262 318 |
| `WRITES_TO` | 261 366 |
| `TYPED_AS` | 229 233 |
| `INSTANTIATES` | 124 830 |
| `RECEIVER_CALL` | 31 686 |
| `EXTENDS` | 17 032 |
| `ALIASES` | 918 |

## Разрешение вызовов

`resolutionStatus` у `Call`:

- `resolved` — единственный кандидат после matching'а external labels/arity,
  типа получателя (если receiver — выражение), и ранжирования по module/import
  affinity, типу-владельцу и глубине наследования;
- `constructor` — тип-конструктор известен однозначно, но явный `init` не
  выбран (нет объявления или несколько перегрузок) — есть `INSTANTIATES`;
- `ambiguous` — несколько равных кандидатов;
- `unresolved` — нет подходящего объявления или receiver-тип неизвестен.

У `Call` сохраняются `calleeName`, `receiverText`, `argumentLabels`,
`trailingClosureCount`, `resolutionReason`, `candidateStableIds` (до 16),
`targetTypeStableId` для конструктора, `targetInSlice` не используется в полном
экстракторе.

Итог полного прогона:

| Статус | Вызовов | Доля |
|---|---:|---:|
| `resolved` | 289 161 | 22.9% |
| `constructor` | 68 996 | 5.5% |
| `ambiguous` | 168 926 | 13.4% |
| `unresolved` | 737 559 | 58.3% |

Всего вызовов: 1 264 642 (canonical).

| Причина `unresolved`/`ambiguous` | Вызовов |
|---|---:|
| `receiver-type-unknown` | 198 739 |
| `member-not-found-in-index` | 153 952 |
| `not-in-index` | 150 386 |
| `ambiguous-type-name` | 125 843 |
| `unsupported-callee-expression` | 124 425 |
| `no-overload-matched-labels-or-arity` | 66 187 |
| `static-member-not-found-in-index` | 43 116 |
| `multiple-candidates-same-score` | 43 087 |
| `unsupported-member-callee` | 330 |
| `no-callee-expression` | 256 |
| `constructor-target-unknown` | 119 |
| `callable-value-call-not-modelled` | 45 |

Основные причины неразрешённых вызовов — stdlib/SDK-методы (`append`, `map`,
`CGPoint`, `CGRect`, ...), вывод типов локальных переменных/замыканий и
перегрузки. Это ограничение эвристического резолвера, а не модели графа.

## Primitive overlay: System и call-dataflow

Первый Swift-экстрактор теперь сам размечает primitive-вызовы. Классификатор
[`primitiveClassifier.mjs`](primitiveClassifier.mjs) работает детерминированно:

- вызов, разрешённый в workspace-объявление, **не** считается системным
  (`hasResolvedTarget` побеждает);
- при известном built-in receiver type (`Array`, `Dictionary`, `Set`, `String`,
  numeric, Foundation и т.д.) вызов без workspace-target получает
  `primitiveFamily` по типу;
- иначе используется консервативный список stdlib API-имён;
- конструкторы известных системных типов получают `primitiveEvidence=stdlib-type`.

На Call-узле появляются:

- labels `System`, `SystemPrimitive`;
- properties `systemPrimitive: true`, `primitiveFamily`, `primitiveEvidence`
  (`builtin-receiver`, `stdlib-api-name`, `stdlib-type`);
- для всех вызовов: `primitiveName` (lower-case callee) и
  `receiverRoot` (первый идентификатор receiver-выражения).

Это именно примитивы первого слоя, **не** `PatternInstance`; extractor 1.5
по-прежнему ищет только их композиции.

Фактический прогон 2026-12-26: **158 073** Call-узла (canonical) получили
`System`/`SystemPrimitive` и `systemPrimitive=true`
(`collection` 129 325, `numeric` 10 375, `core` 9 685, `string` 8 688;
`primitiveEvidence`: `stdlib-api-name` 157 893, `builtin-receiver` 180).
Остальные Call-узлы, включая разрешённые workspace-методы, системными не
считаются. `primitiveName`/`receiverRoot` записаны на всех Call-узлах.

Для Swift-графа добавлена call-dataflow разметка:

- `RECEIVER_CALL`: `outerCall -> innerCall`, если receiver outer-вызова —
  непосредственно результат вложенного `call_expression`
  (`items.filter { }.map { }` даёт `map -[:RECEIVER_CALL]-> filter`);
- `LEXICAL_NEXT`: последовательные Call-узлы внутри одного `parentFnStableId`,
  отсортированные по `startLine/startColumn` (при равном старте — по end
  позиции, то есть вложенный вызов раньше внешнего). Свойства:
  `orderBasis=start-position`, `fromIndex`, `toIndex`. Это лексический порядок
  исходника, а не CFG.

`RECEIVER_CALL` позволяет extractor 1.5 отличать настоящую цепочку
`filter -> map` от простого co-occurrence в одной функции; `LEXICAL_NEXT`
даёт порядок для последующих ordered-шаблонов.

## Проверка

```powershell
# структурная проверка каталога (read-only)
.\.venv\Scripts\python.exe graph\static-extract\swift\validate_catalog.py `
  --data-root C:\GitHub\graphKoda-data\telegram-macos `
  --out C:\GitHub\graphKoda-data\telegram-macos\logs\validation.json

# unit/regression tests экстрактора
npm run graph:test:swift
```

`validate_catalog.py` проверяет: counts `staging_stats`, отсутствие дублей
`stable_id`/`signature`, целостность всех концов связей, непустые labels,
JSON props, provenance, семантические типы целей `CALLS`/`ENCLOSED_BY`/
`HAS_PARAMETER`, наличие разрешённых вызовов у `updatePeers`.

Neo4j-загрузка: `npm run graph:neo4j:macos:import` вызывает существующий
`fromPreGraphToNeo4j.py func --catalog-only` с `NEO4J_DATABASE=telegram-macos`.
Обёртка `dev/neo4j/macosGraph.mjs` отказывается работать с базами `neo4j` и
`system`; импорт очищает только `telegram-macos`. Web-граф в `neo4j`
остаётся без изменений.

Полный прогон и Neo4j-импорт прошли успешно; `validation.json` содержит
`ok: true`, `failures: []`.

Полный импорт после primitive-overlay занял 2352.1 c (~39.2 мин). В базе
`telegram-macos`: 3 556 588 узлов (3 556 586 канонических + 2 служебных
`GraphImportRun`/`ExtractionProvenance`) и **8 540 405** связей. Контрольный запрос по
`updatePeers` находит 11 различных разрешённых callee'ов (15 вызовов), включая
`Transaction.getPeer`, `Transaction.setStoryItemsInexactMaxId`,
`TelegramUser.merge`, `updatePeersCustom` и `updatePeerPresences`.

Web-база `neo4j` после импорта не изменилась: 1 811 405 узлов и 5 145 942 связи
(те же значения, что до полного прогона).

### Оркестратор API

В `apiContract.js` и `docs/openapi.json` добавлены area-совместимые разделы
`Infrastructure · macOS Extraction` и `Infrastructure · macOS Neo4j`
(area `infrastructure`), 6 операций и 2 схемы тел:

| Метод и путь | Параметры / тело | Описание |
|---|---|---|
| `GET /api/macos/extract/plan` | — | source/data roots, database, default scope, лимиты, reference full-run метрики и artifact status |
| `GET /api/macos/extract/status` | query: `tailLog: boolean`, `tailLines: integer 1..200` | active/last run, artifacts, summary, validation, ограниченный log tail |
| `POST /api/actions/macos/run-extract` | `MacosExtractRequest`: `includeTests?`, `includeGenerated?`, `subpaths?: string[]`, `limitFiles?: 1..100000` | запускает полный Swift-экстрактор в managed background; `409` при активной macOS-операции |
| `POST /api/actions/macos/stop` | пустое/GenericObject | останавливает process tree активной macOS-экстракции/импорта; no-op без активной задачи |
| `GET /api/macos/neo4j/status` | — | read-only counts/provenance/latest import из базы `telegram-macos` |
| `POST /api/actions/macos/import` | `MacosImportRequest`: `batchSize?: integer 1000..500000` (default 100000) | импорт существующего macOS каталога только в `telegram-macos`; `404` если каталога нет, `409` при конфликте |

`MacosExtractRequest` имеет `additionalProperties: false`; `subpaths` принимает
только repo-relative префиксы (абсолютные пути и `..` отклоняются с `400`).
`includeTests`/`includeGenerated` по умолчанию `false`.

Примеры:

```powershell
Invoke-RestMethod http://127.0.0.1:8791/api/macos/extract/plan
Invoke-RestMethod http://127.0.0.1:8791/api/macos/extract/status?tailLines=20
$body = @{ includeTests = $false; subpaths = @('packages/ChatUI') } | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:8791/api/actions/macos/run-extract `
  -Method Post -ContentType application/json -Body $body
Invoke-RestMethod http://127.0.0.1:8791/api/macos/neo4j/status
Invoke-RestMethod http://127.0.0.1:8791/api/actions/macos/import `
  -Method Post -ContentType application/json -Body '{"batchSize":100000}'
Invoke-RestMethod http://127.0.0.1:8791/api/actions/macos/stop -Method Post
```

Состояние managed-задач хранится в
`<data-root>/logs/orchestrator-macos-state.json`, логи — в
`<data-root>/logs/orchestrator/`. Web-БД `neo4j` и web-DuckDB эти ручки не
затрагивают. После запуска оркестратора документация доступна в Swagger UI:
`http://127.0.0.1:8791/api/docs` (фильтр по тегам `macOS`).

## Известные ограничения

- Нет Swift compiler/type checker: резолвинг основан на синтаксисе, типах
  параметров/свойств/возвращаемых значений, конструкторах и простом выводе
  типов локальных переменных. Динамическая диспетчеризация протоколов,
  generics-specialization и перегрузки по типам аргументов не моделируются.
- Не извлекаются expression-level data-flow (аналогичные `VALUE_FROM`/
  `READS_FROM` из TS-графа), аннотации и runtime trace. Есть структурный
  function-flow (вызовы, ветвления, циклы, возвраты, присваивания) и базовые
  `TYPED_AS`/`WRITES_TO`.
- Closures — `Closure`-узлы, а не полноценные `Fn`; их вызовы принадлежат
  объемлющему именованному callable через `ENCLOSED_BY`, а ближайший closure
  отмечен в `enclosingClosureStableId`.
- `_modify`/`get`/`set`/`willSet`/`didSet` моделируются как synthetic `Accessor`
  `Function`-узлы; локальные привязки внутри них принадлежат accessor'у.
- В 368 из 10 844 Swift-файлов tree-sitter 0.7.1 нашёл syntax errors
  (`ERROR`/`MISSING` узлы); дерево всё равно обходится частично. Полный список
  в `indexErrorsSample` summary. Это ограничение грамматики, не пропуск файлов.
- Не включены тесты и generated-код по умолчанию.
- В Neo4j не загружались web-подобные derived visual proxy/annotation слои;
  это базовый канонический function-flow граф.

## Файлы

- `extract.mjs` — CLI, provenance, два прохода, запись DuckDB/Parquet, summary.
- `indexer.mjs` — индекс типов, callable'ов, свойств, импортов.
- `emitter.mjs` — разбор AST и генерация канонических узлов/связей.
- `syntax.mjs` — AST-хелперы и нормализация Swift-типов.
- `extractor.test.mjs` — регрессионные тесты (member-call, constructor,
  control flow, `_modify`/accessor scope).
- `validate_catalog.py` — валидатор DuckDB-каталога.
- `extract.mjs` зависит от `dev/extractionProvenance.mjs` и
  `graph/static-extract/ts/functionFlowDuckdbStage.ts` из graphKoda.
