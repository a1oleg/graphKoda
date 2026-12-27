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

Всего в каноническом каталоге после CFG + value/callback/effect + module overlay: **3 613 115 узлов** и
**12 382 193 связей**. Исходный emitter-прогон дал raw 3 556 669 / 8 540 484
(83 duplicate entity IDs и 79 duplicate relationship signatures смержены stage'ом);
CFG/dataflow overlay применён инкрементально к canonical Parquet.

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
| `ENCLOSED_BY` | 2 414 932 |
| `NEXT` | 1 046 636 |
| `TRUE` | 301 738 |
| `FALSE` | 257 932 |
| `OPTION_CASE` | 63 697 |
| `OPTION_DEFAULT` | 6 307 |
| `CATCH` | 2 412 |
| `DEFER_EXECUTES` | 5 943 |
| `HAS_MEMBER` | 394 896 |
| `CALLS` | 289 161 |
| `HAS_PARAMETER` | 262 318 |
| `WRITES_TO` | 261 366 |
| `TYPED_AS` | 229 233 |
| `INSTANTIATES` | 124 830 |
| `ARGUMENT_CALL` | 312 158 |
| `RETURN_CALL` | 82 255 |
| `ASSIGNMENT_CALL` | 99 108 |
| `RECEIVER_CALL` | 31 686 |
| `READS_FROM` | 1 201 048 |
| `CAPTURES_VALUE` | 123 920 |
| `ARGUMENT_BINDS_TO` | 506 999 |
| `CALLBACK_ARGUMENT` | 133 758 |
| `CALLBACK_PARAMETER` | 9 927 |
| `INVOKES_CLOSURE` | 4 925 |
| `INVOKES_CALLBACK_PARAMETER` | 9 844 |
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

## Структурный CFG и expression-flow (без macOS SDK)

Лексические эвристики первого Swift-экстрактора удалены: нет `LEXICAL_NEXT`,
нет `SystemPrimitive`/name-based `primitiveName`/`receiverRoot`/`primitiveFamily`.
Системные вызовы stdlib/SDK без type checker не размечаются: это честно
оставлено для будущего macOS/SourceKit backend.

Что добавлено из tree-sitter AST:

- `NEXT`, `TRUE`, `FALSE`, `OPTION_CASE`, `OPTION_DEFAULT`;
- `ARGUMENT_CALL`, `RETURN_CALL`, `ASSIGNMENT_CALL`;
- сохранён структурный `RECEIVER_CALL` (outer call → вложенный receiver-call).

CFG строится по statement/control AST, а не по номерам строк:

- `if`: `Branch -[:TRUE]->` первая операция then-ветки,
  `Branch -[:FALSE]->` первая операция else-ветки; пустые ветви ведут
  непосредственно к продолжению;
- `guard`: успешный путь — `TRUE`-продолжение, failure-body получает `FALSE`;
- `switch`: `Branch -[:OPTION_CASE|OPTION_DEFAULT]-> BranchArm`, затем поток
  операций внутри arm;
- `while`/`for`: `Loop -[:TRUE]->` тело, нормальное завершение/`continue` →
  `Loop` (loop-back `NEXT`), `Loop -[:FALSE]->` продолжение после цикла;
- `break` выходит из ближайшего цикла/switch, `return`/`throw` завершают путь
  без normal-продолжения; вложенные циклы/switch обрабатываются отдельно;
- `repeat while` пока обрабатывается как цикл с заголовком (ограничение);
- closures — отдельные CFG roots: поток внутри `lambda_literal` не смешивается
  с enclosing function.

Фактически в `telegram-macos` после overlay:

- `NEXT` 1 046 636, `TRUE` 301 738, `FALSE` 257 932,
  `OPTION_CASE` 63 697, `OPTION_DEFAULT` 6 307, `CATCH` 2 412, `DEFER_EXECUTES` 5 943;
- `ARGUMENT_CALL` 312 158, `RETURN_CALL` 82 255,
  `ASSIGNMENT_CALL` 99 108, `RECEIVER_CALL` 31 686;
- `LEXICAL_NEXT` 0, `System`/`SystemPrimitive` 0,
  heuristic properties 0.

`ARGUMENT_CALL`: `outerCall -> innerCall`, если inner-call является
непосредственным выражением аргумента (без захода внутрь closure).
`RETURN_CALL`/`ASSIGNMENT_CALL`: call, который является выражением
return/assignment RHS. `RECEIVER_CALL` уже был структурным AST-ребром:
`outer -[:RECEIVER_CALL]-> inner`, если receiver outer-вызова — inner call.
Это syntax-level expression flow, не доказательство runtime alias.

CFG теперь моделирует `do/catch`: явные `throw` и direct-call под non-optional `try` получают рёбра `CATCH` к входу catch-блоков (2 412 рёбер). `try?`/`try!` не считаются уходящими в catch. `defer`-блоки маршрутизируются через LIFO-цепочку `DEFER_EXECUTES` для normal/return/break/continue/fallthrough/throw выходов; `try/catch` получает `CATCH` из try-вызова и явного throw. Точная Swift evaluation order, async-actor semantics и type checking без SDK по-прежнему не гарантируются;
`repeat while` пока приблизителен; вызовы внутри условий/итераторов не
разворачиваются в отдельные CFG-события и остаются в `AST_CHILD`.
Это существенно лучше лексического
`LEXICAL_NEXT`, но не заменяет компиляторный CFG/SIL.

### Инкрементальный overlay

Полный re-extract 10 844 Swift-файлов занимает десятки минут, поэтому CFG
накатывается отдельным скриптом:

```powershell
node --expose-gc graph\static-extract\swift\buildCfgOverlay.mjs
.\.venv\Scripts\python.exe graph\static-extract\swift\applyCfgOverlay.py
```

`buildCfgOverlay.mjs` парсит source AST и пишет
`graphKoda-data\telegram-macos\logs\swift-cfg-overlay.jsonl` (2 168 751
валидная edge-строка, 2 168 863 с двумя десятками отфильтрованных dangling).
`applyCfgOverlay.py`:

- удаляет `LEXICAL_NEXT`, `SystemPrimitive` и heuristic props из Swift Parquet
  (`nodes.parquet`, `relationships.parquet`) и Neo4j;
- вставляет CFG/expression edges и обновляет `staging_stats.canonicalRelationships`;
- оставляет backup `*.pre_cfg` в `function-flow-parquet` (после проверки можно удалить);
- обновляет Neo4j точечно, без полного переимпорта.

`validate_catalog.py` после overlay: `ok: true`, `failures: []`,
canonical 3 613 115 nodes / 12 382 193 relationships.

## Value, callback и dataflow overlay

После CFG добавлен ещё один синтаксический слой:

| Связь | Кол-во | Что означает |
|---|---:|---|
| `READS_FROM` | 1 201 048 | ближайший исполняемый anchor (`Call`/`Assignment`/`Return`/`Branch`/`Loop`/`LocalBinding`/`Closure`) читает локальный `Parameter`/`LocalBinding` |
| `CAPTURES_VALUE` | 123 920 | `CallbackFn` (closure) читает объявление из внешней lexical scope — захват |
| `READS_PROPERTY` | 447 770 | чтение property: текущий тип (`self.name` / bare) или receiver с синтаксически известным типом |
| `ARGUMENT_BINDS_TO` | 506 999 | resolved `Call` связан с конкретным `Parameter` callee по позиции и external label |
| `CALLBACK_PARAMETER` | 9 927 | trailing-closure аргумент связан с closure-параметром callee |
| `CALLBACK_ARGUMENT` | 133 758 | `Call -[:CALLBACK_ARGUMENT]-> CallbackFn` по прямому `AST_CHILD` |
| `INVOKES_CLOSURE` | 4 925 | прямой вызов локальной переменной, инициализированной closure |
| `INVOKES_CALLBACK_PARAMETER` | 9 844 | прямой вызов параметра с function-типом |
| `INVOKES_CALLBACK_PROPERTY` | 10 068 | прямой/optional вызов property с function-типом (`self.onTap?()`, `model.onTap?()`) |
| `ALIASES_CALLBACK` | 3 948 | локальный alias/переприсваивание closure, callback-параметра или callback-property |
| `CALLBACK_STORED_IN_PROPERTY` | 9 714 | closure/параметр/property-значение записывается в callback-property |
| `CALLBACK_STORED_IN_CONTAINER` | 191 | callback добавляется в локальный/типизированный callback-массив (`append`/`insert`, array literal) |
| `INVOKES_CALLBACK_IN_CONTAINER` | 113 | вызов элемента callback-контейнера в `for-in` |
| `ALIASES_CONTAINER` | 77 | локальная переменная/присваивание ссылается на существующий callback-контейнер |

`ARGUMENT_BINDS_TO` строится консервативно: требуется совпадение числа
аргументов и параметров, затем каждого label с `externalName` (для unlabeled —
`_`/пустой, для trailing closure — параметр с function type). 48 430 вызовов
пропущены, а не связаны догадкой. `CALLBACK_ARGUMENT` — структурная связь
`AST_CHILD`, не вывод из имени.

`READS_FROM` резолвит только **локальные** имена через lexical scope:
параметры функции, локальные `let/var` из `property_declaration`, включая
вложенные блоки; shadowing и closure-параметры учитываются. Property/member
reads без type checker не угадываются. `CAPTURES_VALUE` — это пересечение
чтения с границей closure: `CallbackFn -> внешний Parameter/LocalBinding`.

`READS_PROPERTY` резолвит 341 267 чтений членов **текущего типа** (bare и `self.name`) и 106 503 чтения через receiver с синтаксически известным типом (`model.value`, где `model: Model`, `let x: Model` или инициализирован конструктором этого типа). Для cross-file используется `buildTypeMemberIndex.py`: 161 119 уникальных пар `(typeName, propertyName)` по 19 941 имени типа; 10 166 неоднозначных пар пропущены, а не угаданы. Это всё ещё не type-aware member lookup: `otherObj` без выводимого типа, generic-члены/ограничения и цепочки произвольной глубины остаются `unknown`.

Для callback-значений добавлен локальный points-to слой: `ALIASES_CALLBACK`
связывает `LocalBinding` с closure/параметром/property при инициализации или
присваивании, а `CALLBACK_STORED_IN_PROPERTY` — closure/параметр/property с
callback-типизированным `PropertyDeclaration` при `self.onTap = handler` или
`self.onTap = { ... }`. Это позволяет видеть пути вроде `handler -> onTap ->
invoke`; массивы/словари/контейнеры и глубокая heap-точность пока не входят.

Контейнерный points-to слой (`CALLBACK_STORED_IN_CONTAINER`, `INVOKES_CALLBACK_IN_CONTAINER`)
покрывает локальные/типизированные массивы и словари callback-ов:
`listeners.append(handler)`, `listeners.append { ... }`, `handlers.updateValue(...)`,
`let xs = [handler]`, `listeners = [handler]`, `map[key] = handler`,
`for listener in listeners { listener() }`, `handlers[key]?()` и
`if let h = handlers[key] { h() }`. Это 191 запись в контейнер и 113 вызовов элемента; `ALIASES_CONTAINER` (77)
связывает локальный alias/присваивание с исходным контейнером. Множества/вложенные
и произвольные коллекции и глубокая heap-точность пока не входят.

Call effects (await/try) записаны свойствами `callHasAwait` и `callTryKind`
(`try`/`optional`/`force`): затронуто **19 143** Call-узла, из них await 1 290,
try 14 648, try? 3 776, try! 227. Это только непосредственный call под
`await_expression`/`try_expression`; вложенные аргументные вызовы не помечаются
как ожидаемые. Эффект не заменяет type checking и не разворачивает async semantics.

Скрипты incremental overlay:

```powershell
node --expose-gc graph\static-extract\swift\buildCfgOverlay.mjs --valueflow-only `
  --output C:\GitHub\graphKoda-data\telegram-macos\logs\swift-valueflow-overlay.jsonl
.\.venv\Scripts\python.exe graph\static-extract\swift\buildCallBindings.py
.\.venv\Scripts\python.exe graph\static-extract\swift\applyCfgOverlay.py `
  --overlay C:\GitHub\graphKoda-data\telegram-macos\logs\swift-value-overlay.jsonl
```

`buildCallBindings.py` использует уже существующие `calleeStableId`,
`argumentLabels`, `Parameter.ownerCallableStableId/index/externalName/typeText`
и `AST_CHILD`; `applyCfgOverlay.py` после этого обновляет Parquet и Neo4j по
батчам. Эмиттер для будущих полных прогонов уже включает `valueflow.mjs`
автоматически; call-binding слой пока является отдельным post-import pass.

Source-level остаточный список реализован синтаксически: generic signatures и
argument bindings, overload groups/candidates, вложенные/словарные контейнеры,
container aliases и unified DYNAMIC_CALL_TARGET. За пределами синтаксического
слоя остаются type-checked overload choice/witness tables, произвольная heap-точность
и ObjC/runtime dynamic dispatch; им нужен macOS SDK/рантайм. Cross-file syntactic
property reads и вызовы callback-свойств реализованы консервативно.
Module/import graph, await/try effects, `try/catch`, `defer` CFG и syntactic receiver reads уже реализованы. Это не подменяется именами методов.

## Module/import graph

Из существующих `ImportDeclaration` (67 695) без парсинга исходников построен
модульный граф:

- **1 427** `SwiftModule` узлов, из них **436** локальных владельцев импортов;
- `IN_MODULE` — 67 695: import принадлежит своему модулю;
- `IMPORTS_MODULE` — 67 695: import указывает на импортируемый модуль;
- `IMPORTS` — **6 756** агрегированных рёбер `module -> module` с `importCount`.

Пример: `LoomUI -> AppKit`; самые частые зависимости — `telegram-ios ->
Foundation` (3 632 import-объявления), `UIKit` (2 653), `Display` (2 118).
Граф строится и применяется скриптом `applyModuleGraph.py`; обратно в Parquet
и Neo4j пишутся только новые Module-узлы и три типа связей. Это граф
модульных зависимостей по import-объявлениям, не граф SwiftPM-пакетов.

## Generic parameter declarations

`applyGenericParams.py` материализует уже извлечённые `typeParameterNames` из
`Fn`/`TypeDeclaration` в адресуемые узлы:

- **4 022** `SwiftGenericParameter` узла;
- **4 022** связи `HAS_GENERIC_PARAMETER`;
- **1 771** owner-объявление (1 267 `Fn` + 504 `TypeDeclaration`);
- у параметра есть `name`, `index`, `ownerStableId`, `ownerName`, `ownerKind`.

Это синтаксические объявления параметров, а не type checker. Отдельный overlay
`buildGenericsOverlay.mjs` + `applyGenericsOverlay.py` добавляет:

- **39 608** узлов `SwiftGenericTypeUse` (`baseType`, `typeArguments`, syntax);
- **1 581** узел `SwiftGenericConstraint` (`constraintText`, `constraintType`, `kind`);
- `HAS_TYPE_USE` — **39 601**;
- `USES_TYPE` — **7 753**;
- `TYPE_ARGUMENT` — **10 929**;
- `HAS_GENERIC_CONSTRAINT` — **1 577**;
- `CONSTRAINS_TO_TYPE` — **377**.

Разрешение имён типов консервативное: из 35 787 `TypeDeclaration` имён
уникальны 23 801; 2 530 неоднозначных имён не угадываются. Это синтаксические
generic uses/constraints и syntactic specialization/overload candidates;
полное type-checker разрешение остаётся за semantic backend.

## Generic signatures, overloads и dynamic targets

- **1 771** `SwiftGenericSignature` узлов;
- `HAS_GENERIC_SIGNATURE` — **1 771**;
- `SIGNATURE_PARAMETER` — **4 022**;
- `SPECIALIZES_SIGNATURE` — **6 435** (6 222 с совпавшей arity, 213 — несовпавшей);
- `GENERIC_ARGUMENT_BINDS_PARAMETER` — **6 529** (syntactic position binding);
- **7 757** `SwiftOverloadGroup` узлов, `HAS_OVERLOAD_MEMBER` — **19 090**;
- `OVERLOAD_CANDIDATE` — **7 573** для ambiguous call'ов (кандидаты по owner type + имени, не type-checked выбор);
- `DYNAMIC_CALL_TARGET` — **22 807**:
  - direct-callback-parameter — 9 844;
  - callback-property — 7 984;
  - direct-closure — 4 925;
  - callback-container — 54.

Скрипты: `applyGenericSignatures.py`, `applyOverloadGroups.py`,
`applyDynamicCallTargets.py`. `DYNAMIC_CALL_TARGET` объединяет локально
наблюдаемые callback-потоки: direct closure/parameter, значение, сохранённое в
property или контейнере, включая алиасы. Полный runtime dispatch/ObjC остаётся
вне source-level модели.

## Compiler-typechecked semantic overlay (реальный Swift 5.10)

Проверены реальным `swiftc -typecheck` в Docker `swift:5.10` (Linux):

- **ChatHistoryChanges** — 4 файла, `Foundation` only, typecheck OK — 22 call targets (12 уникальных callee);
- **MTProtoRustEngineMapping** — 1 файл, `Foundation` only, typecheck OK — 9 call targets;
- **XMLCoder** — 33 файла (`Auxiliaries`+`Decoder`+`Encoder` package targets), typecheck OK — 1 call target;
- **Candidate** — `LineRangeIndex.swift` + `RangeBench.swift`, typecheck OK — 0 mapped project call targets;
- **LoomWireBytes** — 2 файла, typecheck OK в **Swift 6.2** (`unsafe` syntax) — 0 mapped project call targets (вызовы в основном stdlib);
- **LoomAudioPayload** — 1 файл, typecheck OK в Swift 6.2 против собранного `LoomWireBytes.swiftmodule` — **17** call targets (9 уникальных).

Итого добавлены:

- **6** узлов `SwiftSemanticCheck` (`status=typechecked`; 4 на Swift 5.10, 2 на Swift 6.2);
- `SEMANTIC_CHECK_OF_MODULE` — **8** (XMLCoder package связан с 3 target-модулями);
- `SEMANTIC_CALL_TARGET` — **49** (22 + 9 + 1 + 17): компиляторно разрешённые callee'ы;
- 23 вызова имеют `genericSubstitution` из `substitution_map`;
- **357** explicit `member_ref_expr` → `SEMANTIC_MEMBER_TARGET` (компиляторно подтверждённые property-чтения) и 357 `SEMANTIC_MEMBER_USE_IN_FN`;
- каждый `SEMANTIC_CALL_TARGET` хранит `returnType`, `compiler`, `resolution=swiftc-typechecked`.

Это единственные факты в semantic overlay, которые прошли реальный компилятор. Остальные Swift-модули импортируют Apple-only frameworks или требуют зависимости/рантайм и не
могут быть typechecked в Linux-контейнере без macOS SDK. Остаточные синтаксические
overlays (`SPECIALIZES_SIGNATURE`, `OVERLOAD_CANDIDATE`, `DYNAMIC_CALL_TARGET`) явно
помечены как candidate/syntactic и не смешиваются с `SEMANTIC_CALL_TARGET`.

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

Полный импорт после пересборки первого слоя занял 2352.1 c (~39.2 мин). Сразу
после импорта в `telegram-macos`: 3 556 588 узлов (3 556 586 канонических + 2 служебных
`GraphImportRun`/`ExtractionProvenance`) и 8 540 405 связей. После инкрементального
CFG overlay — 9 635 053 канонические связи; после value/callback overlay —
**12 382 193** (а с pattern-overlay текущего графа — 12 390 099 связей; узлов в графе — 3 614 407). Контрольный запрос по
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
