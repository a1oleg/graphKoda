# Rust extractor pilot

Дата: 2026-12-18. Источник: `telegram-tt` `28ffcf710b15571e5a2f7bb3bdce3fc90fc8ec80` (чистый), 1824 `.ts/.tsx`-файла, 11.4 МБ. Машина: 15,75 ГиБ ОЗУ, 20 логических CPU, Node 22.22.3, Rust 1.100.1.

## Что проверено

Пилот переписывает на Rust только нормализацию потока `node`-артефактов из тела функции: `compactNodeForTransport` + `toCanonicalArtifact('node')` + `JSON.stringify(props)`. Опциональный путь включается `GRAPH_EXTRACT_RUST_NODE_NORMALIZER=1`; по умолчанию экстрактор работает по-старому.

- `native/graphkoda-normalizer` — отдельный CLI-нормализатор (node/edge), использован для честного сравнения на реальных строках.
- `native/graphkoda-normalizer-napi` — N-API addon, вызываемый из `fromASTtoPreGraphFlow.ts` пакетом на функцию. Он возвращает готовые `[stableId, labels, propsJson]`; `FunctionFlowDuckdbStage.addEntitySerialized` пишет их в DuckDB без повторного построения JS-объекта свойств и без повторного `JSON.stringify`.
- Сопоставление свойств генерируется из TS-исходника: `node native/graphkoda-normalizer/generate-mappings.mjs`.

## Эквивалентность

- CLI: `node` — 59 632 строки, вывод Rust побайтово совпал с JS (SHA-256 `4216FC42…E03E16`); `edge` — 68 855 строк, SHA-256 `AC1F759D…B19919CD3`.
- N-API: все 59 632 node-записи из `src/util` совпали с JS-проекцией `stableId`, `labels`, `propsJson` без расхождений.
- `src/util`: каталоги `util-baseline-clean` и `util-rust-nodes` совпали через `dev/compareExtractionCatalogs.py --ignore-source-state` в обе стороны: 157 254 узла, 429 648 связей, `EXCEPT ALL` = 0.
- Полный Telegram: сырой результат `2 694 660` сущностей и `5 200 650` связей; канонический — `1 807 907` узлов и `5 041 450` связей. Полный каталог с Rust-путём совпал с полным базовым каталогом в обе стороны, отличий 0 (игнорируется только `source_state_id`).

## Скорость

Реальный поднабор `GRAPH_EXTRACT_SOURCE_ROOTS=src/util` (231 файл, 240 621 сущность, 438 706 связей), 3 чередующихся пары запусков, одинаковые настройки: Node heap 4096 МиБ, DuckDB 4 ГБ / 8 потоков, без CPU/transport-профайлинга.

| Метрика | JS, среднее | Rust, среднее | Разница |
| --- | ---: | ---: | ---: |
| `stageSeconds` | 51,967 с | 50,707 с | −1,26 с (−2,42%) |
| `function-artifact-transport` | 9,253 с | 8,684 с | −0,568 с (−6,14%) |

Парные разницы `stageSeconds`: 0,237 / 0,950 / 2,593 с — разброс велик, поэтому итог по всему stage следует считать ориентировочным. Разницы по `function-artifact-transport` устойчивы: 0,653 / 0,396 / 0,656 с.

Микробенчмарк на том же реальном наборе:

- CLI, node: JS 4,504 с → Rust 1,625 с (2,77×); CLI, edge: 0,494 → 0,311 с (1,59×). Время включает чтение/запись JSONL и JSON-разбор.
- Уже в памяти JS: JS-нормализация + `JSON.stringify(props)` — 2,800 с; путь через границу N-API (`JSON.stringify` пачки → Rust → `JSON.parse` кортежей) — 2,611 с, то есть всего 1,07×. Основной выигрыш съедает сериализация на границе JS/Rust.

Полный прогон с Rust-путём прошёл: `stageSeconds=1577,9`, `extractSeconds=981,577`, из них `function-artifact-transport=405,609 с`. Но первый базовый полный прогон шёл в другом окне нагрузки хоста: `extractSeconds=1898,307`, `function-artifact-transport=825,593 с`, при этом независимые от Rust операции (построение тел, storage, syntax composition) тоже были в 1,6–2,1 раза медленнее. Поэтому **разницу полного времени нельзя приписывать Rust**; для оценки эффекта используем только чередующиеся пары на `src/util`.

## Память и настройки

На момент проверки: всего 15,75 ГиБ, свободно ~4,27 ГиБ, лимит коммита 24,19 ГиБ (файл подкачки рос динамически). Эффективные лимиты до изменений:

- Node heap по умолчанию — 4144 МиБ;
- полный импорт Python задавал `GRAPH_FULL_EXTRACTOR_HEAP_MB=12288`; после замеров значение по умолчанию снижено до 8192;
- оркестратор и `dev/profileFunctionFlowPipeline.mjs` — heap 8192 МиБ;
- `FunctionFlowDuckdbStage.create` не задавал `memory_limit`/`threads`, поэтому DuckDB брал defaults: **12,5 ГиБ и 20 потоков** на 16-ГиБ машине;
- `FunctionFlowDuckdbStage.resume` был жёстко ограничен 4 ГБ / 2 потока.

Теперь `GRAPH_EXTRACT_DUCKDB_MEMORY_LIMIT` и `GRAPH_EXTRACT_DUCKDB_THREADS` переопределяют ресурсы и для `create`, и для `resume`. Без переменных используются вычисляемые defaults: `min(10, floor(0.65 × ОЗУ)) ГБ` и `min(12, max(2, логических CPU))`; на этой машине — 10 ГБ / 12 потоков.

Результаты проверок лимитов:

- Node heap 4096 МиБ на полном извлечении падает с `JavaScript heap out of memory` через ~147,5 с — ещё до `canonical-references`. Для полного Telegram нужен heap около 8192 МиБ.
- DuckDB 4 ГБ / 8 потоков в том же процессе после извлечения: `validate-endpoints` 246,5 с, `merge-entities` 84,1 с, затем OOM в `merge-relationships` (3,7/4 ГиБ).
- Те же сырые таблицы в **свежем процессе**: 10 ГБ / 12 потоков — весь `finalize` занял 78,5 с (`validate-endpoints` 0,93 с, `merge-entities` 48,97 с, `merge-relationships` 10,98 с, экспорт ~12 с).
- Полный прогон с Rust-путём и 10 ГБ / 12 потоков завершился, но `finalize` в том же Node-процессе занял 596,3 с: после извлечения RSS оставался ~4,4–6,7 ГиБ, и DuckDB работал под давлением памяти. Запуск финализации отдельным процессом с теми же сырыми таблицами — главный найденный рычаг, не связанный с Rust.

Практический вывод по памяти: не поднимать Node heap и DuckDB одновременно «в потолок» и не финализировать DuckDB в процессе, который только что держал большой V8-heap. Для полного извлечения нужен Node около 8 ГиБ; финализация вынесена в отдельный процесс (см. ниже).

## Изоляция финализации DuckDB (реализовано)

- `FunctionFlowDuckdbStage.closeForHandoff()` закрывает appenders, соединение и инстанс после извлечения, оставляя сырые таблицы для нового процесса.
- Полный CLI `--output-format duckdb` по умолчанию больше не строит `ts.Program` в родителе: он запускает извлечение дочерним процессом с `--stage-only`, дожидается его выхода и затем финализирует stage в лёгком процессе через `FunctionFlowDuckdbStage.resume(...).finalize()`. JSON-контракт для Python/оркестратора сохранён, добавлены `handoffSeconds`, `finalizeSeconds`, `finalizationIsolated`.
- После закрытия DuckDB дочерний extraction-процесс делает `process.exit(0)` после подтверждённой записи stdout, чтобы не тратить время на разрушение многогигабайтной V8-кучи.
- Для внешних оркестраторов доступны `--stage-only` и `--finalize-only --confirmed-provenance-id <id>`; `dev/profileFunctionFlowPipeline.mjs` использует именно их и оставляет CPU-профиль на фазе извлечения.
- `GRAPH_EXTRACT_FINALIZE_IN_PROCESS=1` (а также запуск с `--cpu-prof` в командной строке) возвращает прежний in-process путь.
- Учёт: `stageSeconds = извлечение + handoff + свежая финализация`; `finalizeSeconds`/`canonicalizeSeconds` включают `handoffSeconds` (закрытие appenders), как раньше включали закрытие внутри `stage.finalize()`.
- `dev/profileFunctionFlowPipeline.mjs` пишет summary после обеих фаз; `GRAPH_EXTRACT_PROFILE_TRANSPORT=1` по-прежнему работает на фазе извлечения.

Проверки на реальных данных (дефолтные ресурсы, 8 ГиБ heap для полного корпуса):

- `src/util`: `util-isolated-js-3` — `stageSeconds=40,106`, `extractSeconds=36,205`, `handoffSeconds=0,511`, `finalizeSeconds=3,600` (свежая часть ~3,09), `commandWallSeconds=46,186`, `finalizationIsolated=true`. Каталог совпал с прежним базовым: 157 254 узла / 429 648 связей, `EXCEPT ALL` = 0 в обе стороны.
- Полный Telegram: `full-isolated-js-2` — `stageSeconds=937,899`, `extractSeconds=841,990`, `handoffSeconds=13,927`, `finalizeSeconds=95,494` (свежая финализация ~81,57 с), `commandWallSeconds=1095,616`, `finalizationIsolated=true`. Каталог совпал с полным базовым: 1 807 907 узлов / 5 041 450 связей, `EXCEPT ALL` = 0 в обе стороны. Это сильно лучше прежних in-process прогонов, где только `finalize` занимал 596 с; прямое сравнение абсолютных секунд всё равно частично зависит от нагрузки хоста.
- `dev/canonicalFullRun.integration.test.mjs` проходит и проверяет `finalizationIsolated=true`; путь двухфазного wrapper проверен на `src/util` и полном корпусе.

## API оркестратора

В OpenAPI и роутер оркестратора добавлены ручки для двухфазного сценария:

- `GET /api/extract/stage/status` (`?tailLog=1` опционально) — состояние staging: пути, размеры и время файлов, provenance id, последняя экстракция/финализация, флаг `readyToFinalize`, активный stage-run и `plan.stagePipeline` со ссылкой на замеры.
- `POST /api/actions/run-extract-stage` — запускает `--stage-only` (тело: необязательный `{metadataOnly?: boolean}`). Возвращает run с `operation='extract-stage'`, логом и pid; прогресс/результат доступны через stage status. После успеха рядом со staging пишется sidecar `${stagingPath}.stage.json` с provenance id.
- `POST /api/actions/finalize-extract-stage` — запускает `--finalize-only` в новом процессе (тело: необязательный `{confirmedProvenanceId?: string}`; без него берётся id из sidecar). Возвращает run с `operation='finalize-stage'`; результат и `lastFinalization` сохраняются в sidecar.
- `POST /api/actions/stop-extract` останавливает также активные stage-операции; `POST /api/actions/run-extract` и `/api/actions/import-functions` не запускаются, пока идёт stage-операция.

Описания операций в [apiContract.js](../graph/packages/orchestrator/src/orchestrator/apiContract.js) и [docs/openapi.json](../docs/openapi.json) явно ссылаются на результаты замеров из этого отчёта: полный Telegram-прогон — `stageSeconds=937.899` (извлечение 841,99 с, handoff 13,927 с, свежая финализация ~81,57 с), in-process finalize — 596,3 с, каталоги совпали (1 807 907 узлов, 5 041 450 связей, отличий 0). В `getExtractPlan().stagePipeline.measurements` эти же числа доступны в машиночитаемом виде.

Проверено реальным HTTP-сценарием на `src/util` через `startOrchestrator`: `run-extract-stage` → опрос `stage/status` → `finalize-extract-stage`; получены 157 254 узла и 429 648 связей, `EXCEPT ALL = 0` относительно базового каталога. Контрактные тесты проверяют покрытие роутов, request body schemas и наличие ссылок/чисел замеров в OpenAPI.

## Вывод

Rust-пилот корректен и ускоряет конкретную пакетную нормализацию node-строк, но после границы JS/Rust и при текущей архитектуре выигрыш end-to-end мал: около 6% времени `function-artifact-transport` на `src/util` и статистически шумные ~2% всего staging. Переписывать целиком AST/type-checker часть на Rust смысла не видно. Более перспективны: отдельный процесс финализации, управление памятью/GC и сокращение аллокаций в JS-транспорте; Rust имеет смысл развивать только при переходе к колоночному/бинарному обмену без JSON round-trip через JS.

Воспроизведение:

```powershell
node native/graphkoda-normalizer/generate-mappings.mjs
# сборка native-крейтов описана в README рядом с ними; результат сборки:
# native/graphkoda-normalizer-napi/target/release/graphkoda_normalizer_napi.node
$env:GRAPH_EXTRACT_SOURCE_ROOTS='src/util'
$env:NODE_OPTIONS='--max-old-space-size=4096'
$env:GRAPH_EXTRACT_DUCKDB_MEMORY_LIMIT='4GB'
$env:GRAPH_EXTRACT_DUCKDB_THREADS='8'
$env:GRAPH_EXTRACT_RUST_NODE_NORMALIZER='1' # убрать для базового JS-пути
node dev/profileFunctionFlowPipeline.mjs tmp/rust-pilot/run --overwrite
.venv\Scripts\python.exe dev/compareExtractionCatalogs.py tmp/rust-pilot/base/parquet tmp/rust-pilot/run/parquet --ignore-source-state
```

Артефакты измерений лежат в `tmp/rust-pilot/`:

- `util-baseline-clean*/summary.json`, `util-rust-nodes*/summary.json` — три пары;
- `util-profile/cpu-summary.json`, `util-profile/summary.json` — профиль транспорта;
- `baseline/extraction-report.json` — полный базовый прогон и возобновлённая финализация;
- `full-rust-nodes/summary.json`, `full-rust-nodes/parquet/` — полный Rust-прогон и каталог.
