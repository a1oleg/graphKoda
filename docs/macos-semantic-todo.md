# Что сделать на macOS для Swift semantic-слоя

Дата снимка: 2026-12-27. Это отдельный backlog для машины/CI с Xcode и macOS SDK.

## Текущая граница

Source-level слои Swift-экстрактора уже построены и проверены: CFG (`try/catch`, `defer`, effects), value/callback/dataflow, property/member reads, callback aliases и container points-to, generic parameters/signatures/constraints/type-uses, syntactic overload candidate sets, `DYNAMIC_CALL_TARGET`, module/import graph.

Реальный `swiftc -typecheck` в Linux-контейнерах Swift 5.10/6.2 прошли только:

- `ChatHistoryChanges` — 22 semantic call target;
- `MTProtoRustEngineMapping` — 9;
- `XMLCoder` — 1;
- `LoomAudioPayload` — 17;
- `LoomWireBytes` — typecheck OK, 0 project call targets;
- `Candidate` — typecheck OK, 0 project call targets.

Итог: 6 `SwiftSemanticCheck`, 49 `SEMANTIC_CALL_TARGET`, 357 `SEMANTIC_MEMBER_TARGET` (property reads) и 357 `SEMANTIC_MEMBER_USE_IN_FN`.

Остальные модули не проходят Linux-typecheck: `@objc`/ObjC runtime, `NSXPCInterface`, `Darwin`, `AppKit`, `UIKit`, `Combine` и другие Apple-only SDK-зависимости. Это не доказывает отсутствие паттернов в коде — это отсутствие semantic-слоя для таких модулей.

## 1. Снять полный compiler-индекс проекта

На macOS с Xcode:

```bash
xcodebuild -version
xcrun swiftc --version
xcrun --show-sdk-path
```

Найти актуальную точку сборки проекта (`*.xcworkspace` / `*.xcodeproj` / `Package.swift` в `telegram-macos`), затем сделать сборку с индексом:

```bash
xcodebuild \
  -workspace <workspace> -scheme <scheme> \
  -configuration Debug -sdk macosx \
  -derivedDataPath <dir>/DerivedData \
  -enableIndexStore yes \
  build
```

Если проект собирается SwiftPM-командами, использовать `swift build --build-path <dir> --enable-index-store` (или `swift build --index-store-path <dir>` для доступной версии toolchain). Сохранить:

- версию Xcode, Swift, macOS SDK;
- source revision `telegram-macos`;
- index-store и compile_commands/response-файлы, если они есть;
- список реально собранных targets и файлов.

Полезнее опираться на index-store/Xcode build, а не только на regex по `swiftc -dump-ast`: index-store даёт USR, declaration/reference roles, call/member relations и устойчивее к синтаксическому форматированию.

## 2. Реализовать полноценный semantic overlay

Расширить `graph/static-extract/swift/applySwiftSemanticOverlay.py` или добавить отдельный `applyXcodeSemanticOverlay.py`. Сохранить текущую модель provenance:

- новые факты писать только как `SEMANTIC_*`/`swiftc-typechecked`;
- не перезаписывать синтаксические `SPECIALIZES_SIGNATURE`, `OVERLOAD_CANDIDATE`, `DYNAMIC_CALL_TARGET`;
- для каждого факта хранить `compiler`, `sdk`, source file/line/column, target stableId/USR.

Минимальный набор:

1. **`SEMANTIC_CALL_TARGET`** для всех разрешённых call-expression:
   - выбранный overload/declaration;
   - фактический return type;
   - generic substitutions (конкретные type arguments и witness);
   - `@objc`/dynamic dispatch пометка.
2. **`SEMANTIC_MEMBER_TARGET`**:
   - property/method/subscript/initializer;
   - extension/protocol requirement → concrete witness;
   - unresolved/dynamic случаи явно оставлять unknown/candidate, а не выбирать случайный overload.
3. **`SEMANTIC_GENERIC_SPECIALIZATION`**:
   - связь generic use/call → `SwiftGenericSignature`;
   - позиции аргументов → `SwiftGenericParameter`;
   - подтверждённые `where`-constraints/conformance witnesses;
   - отдельный статус, если specialization не прошла typecheck.
4. **`SEMANTIC_TYPE` / `SEMANTIC_CONFORMS_TO`**:
   - resolved type каждого expression/declaration (если не раздувает граф — хотя бы на Call/Property/LocalBinding/Closure);
   - conformance/protocol witness edges;
   - typealias resolution.
5. **Objective-C / runtime**:
   - `SEMANTIC_OBJC_SELECTOR` для `@objc`, `#selector`, KVC/KVO, `perform`;
   - `DYNAMIC_DISPATCH`/`MAY_INVOKE` для сообщений ObjC и dynamic class/protocol dispatch;
   - отличать статически выбранную цель от возможного runtime target.

## 3. Overload и generic resolution

На semantic overlay заменить/дополнить синтаксические кандидаты там, где Xcode реально выбрал overload:

- `Call -> Fn` — выбранный overload;
- `Call -> SwiftGenericSignature` — instantiated signature;
- `SwiftGenericTypeUse -> SwiftGenericParameter` — подтверждённый positional type argument;
- `ProtocolRequirement -> WitnessFn` или `Type -> ProtocolWitness` — conformance witness;
- для generic constraints сохранять witness/type, а не только `arityMatch`.

После этого pattern queries смогут различать:

- настоящее наличие `Factory`, `Observer`, `Visitor`, `Unit of Work`, callback/strategy и т.п.;
- синтаксический candidate, который не typecheck-ится;
- честное `unknown` из-за отсутствующего модуля/SDK.

## 4. Heap / points-to и closures через SIL

Там, где Xcode собрал SIL, использовать `swiftc -emit-silgen`/`-emit-sil` (с debug info) для дополнительного слоя:

- allocation sites классов/замыканий → `HeapObject`/`ClosureValue` (если вводим узлы);
- поля объекта и `self` → field-sensitive alias;
- запись/чтение callback в массивы, словари, `Set`, вложенные контейнеры;
- escaping closures и захват параметров;
- вызовы function values: closure/parameter/property/container → возможные concrete targets;
- distinguishing `@escaping`, `@autoclosure`, `withoutActuallyEscaping` — если нужно для точности.

Цель — не пытаться статически «доказать» весь runtime, а дать доказуемые `MAY_INVOKE`/points-to факты с указанием provenance и full path. Для динамического ObjC/KVO всё равно останется `unknown/dynamic`.

## 5. Прогнать оверлей на macOS и проверить

1. Запустить extractor/overlay на замороженном snapshot.
2. Записать в отчёт:
   - Xcode/Swift/SDK версии;
   - количество typechecked модулей/файлов;
   - `SEMANTIC_CALL_TARGET`, `SEMANTIC_MEMBER_TARGET`, generic specialization/witness counts;
   - unresolved/ambiguous semantic counts;
   - coverage по модулям (сколько Call/Fn/TypeDeclaration осталось без semantic resolution).
3. Проверить endpoint integrity и отсутствие дублей (аналогично `validate_catalog.py`).
4. Прогнать тесты:

```bash
.venv/bin/python -m unittest discover -s graph/pattern-extract -p 'test_*.py'
node --test \
  graph/packages/orchestrator/src/orchestrator/apiContract.test.js \
  graph/packages/orchestrator/src/orchestrator/patternExtraction.test.js \
  graph/packages/orchestrator/src/orchestrator/macosExtraction.test.js \
  graph/static-extract/swift/extractor.test.mjs
node dev/exportOrchestratorOpenApi.mjs
```

5. Обновить counts в `README.md`, `graph/static-extract/swift/README.md`, `graph/pattern-extract/README.md`, `apiContract.js` и OpenAPI.

## 6. Что проверять в первую очередь на macOS

- [ ] Собирается ли весь `telegram-macos` targets через Xcode/SwiftPM с мостом к SDK.
- [ ] Index-store содержит USR/relations для unresolved call/member из текущего синтаксического графа.
- [ ] Overload choice на всех test-модулях совпадает с `CALLS`/`SEMANTIC_CALL_TARGET`.
- [ ] Generic specialization/witnesses для `WHERE`/`arityMatch=false` случаев.
- [ ] Protocol witness → concrete Fn; extensions из других файлов.
- [ ] `@objc`/KVO/Cocoa targets: пометка dynamic, без ложного PRESENT.
- [ ] `Closure`/callbacks: escaping closures, containers, `Set`/Dictionary, nested containers, `map`/`compactMap` callbacks.
- [ ] Все существующие pattern-rule выдачи не растут от синтаксического шума без evidence.
- [ ] Отчёт о покрытии и оставшихся `unknown` причинах.

## Полезные ориентиры в текущем графе

- Текущие source-level counts: см. `graph/static-extract/swift/README.md`.
- Текущий semantic overlay: `graph/static-extract/swift/applySwiftSemanticOverlay.py`.
- CFG/values: `cfg.mjs`, `valueflow.mjs`, `buildCfgOverlay.mjs`.
- Generic overlay: `buildTypeNameIndex.py`, `buildGenericsOverlay.mjs`, `applyGenericsOverlay.py`.
- Callback containers: `CALLBACK_STORED_IN_CONTAINER`, `INVOKES_CALLBACK_IN_CONTAINER`, `ALIASES_CONTAINER`.
- Syntactic candidates (не принимать за доказательство): `OVERLOAD_CANDIDATE`, `SPECIALIZES_SIGNATURE`, `DYNAMIC_CALL_TARGET`.

