# graphKoda

Набор инструментов для извлечения, хранения, анализа и визуализации
графа TypeScript/JavaScript-приложений. Анализируемый проект находится в отдельном
репозитории и выбирается через `sourceRoot`, без привязки к Claude Code.
Поддержку семантики конкретных библиотек нужно проверять отдельно от синтаксиса языка.

## Что входит

- TypeScript AST/checker extractor и координатные `stableId`;
- scoped extractor daemon для быстрых повторных импортов;
- CodeQL-запросы для готовых канонических и storage-связей;
- DuckDB staging и Parquet-выгрузка полного графа;
- Python-валидатор и импорт в Neo4j;
- Redis runtime relay, трассы исполнения и статистика циклов;
- локальный orchestrator HTTP API, OpenAPI и Swagger UI;
- MCP-серверы для read-only Neo4j и Redis; Google Sheets MCP вынесен в отдельный репозиторий;
- web explorer и расширение VS Code;
- renderer диаграмм и наш fork draw.io.

```text
Selected application source
  ├─ TypeScript AST/checker ─┐
  ├─ CodeQL facts ──────────┼─> DuckDB/Parquet ─> Neo4j
  └─ runtime instrumentation ─> relay ─> Redis
                                      │
VS Code / web explorer <─ orchestrator API ─> draw.io renderer
```

## Требования

- Git;
- Node.js 22.6+ и npm 10.8+;
- Python 3.11+;
- Docker Desktop/Podman либо установленный Neo4j 5;
- Redis 7 (готовый Compose-файл включён);
- VS Code 1.90+;
- CodeQL CLI. Скрипты умеют загрузить CLI в пользовательский кеш при первом
  запуске, но для закрытой сети его можно установить заранее.

На Windows команды ниже выполняются из PowerShell.

## Установка

Клонируйте исходник и инструментарий в разные каталоги:

```powershell
git clone https://github.com/a1oleg/telegram-tt C:\work\telegram-tt
git clone https://github.com/a1oleg/graphKoda C:\work\graphKoda-tools
```

Установите зависимости инструментария в его собственном каталоге:

```powershell
cd C:\work\graphKoda-tools
npm ci
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r graph\static-extract\requirements.txt
Copy-Item graphKoda.example.json graphKoda.local.json
```

В `graphKoda.local.json` задайте `sourceRoot: "../telegram-tt"` и отдельный
`dataRoot: "../graphKoda-data/telegram-tt"`. Зависимости приложения устанавливаются
в его checkout по его README и требованиям Node/npm. Overlay не используется:
не копируйте `graph/`, `dev/`, диаграммы и учётные данные в исходник.

Загрузите официальный draw.io и наложите наш plugin (upstream не хранится в
`graphKoda`, чтобы не переносить встроенные сторонние OAuth identifiers):

```powershell
C:\work\graphKoda-tools\scripts\setup-drawio.ps1 `
  -TargetPath C:\work\graphKoda-tools
```

В каталоге инструментария создайте конфигурацию подключений:

```powershell
cd C:\work\graphKoda-tools
Copy-Item graph\.env.example graph\.env -ErrorAction SilentlyContinue
```

Минимально замените `NEO4J_PASSWORD=change-me`. `graph/.env` игнорируется Git и
не должен отправляться ни в этот, ни в upstream-репозиторий.

## Neo4j

Автоматический launcher выбирает уже работающий сервер, CLI, Docker/Podman,
Neo4j Desktop или WSL:

```powershell
node dev/neo4j/startNeo4jServer.mjs
```

Стандартные адреса: Bolt `127.0.0.1:7687`, Browser
`http://127.0.0.1:7474`. Если сервер запускается отдельно, задайте
`NEO4J_LAUNCH_MODE=external`.

### Постоянная база Telegram web

Для постоянной работы с дампом Telegram web используется отдельный Docker-сервис
`graphkoda-telegram-neo4j` с named volume `graphkoda-telegram-neo4j-data`.
Дамп загружается один раз при bootstrap; обычные up/down не удаляют volume.
Образ закреплён как `neo4j:2026.10-enterprise`, потому что дамп использует
block format более новый, чем Neo4j 5 community.

```powershell
# один раз: загрузить дамп в постоянный volume
npm run graph:neo4j:telegram:bootstrap -- --dump "C:\Users\a1ole\OneDrive\neo4j-2026-10-04T11-37-29.dump"

npm run graph:neo4j:telegram:up
npm run graph:neo4j:telegram:status
npm run graph:neo4j:telegram:down
```

`graph/.env` уже указывает `NEO4J_URI=neo4j://127.0.0.1:7687`; этот же профиль
`local` использует Neo4j MCP из `.vscode/mcp.json`. Оркестратор, MCP и ручные
запросы работают с одним постоянным графом. Для замены дампа:
`npm run graph:neo4j:telegram:reload -- --dump "<path>"`. Для просмотра логов:
`npm run graph:neo4j:telegram:logs`.

## Redis и runtime relay

```powershell
docker compose -f docker-compose.redis.yml up -d
node dev/redis/startRuntimeRelayToRedis.mjs
```

Redis слушает `6379`, relay — `http://127.0.0.1:8787/graph-relay`.
Instrumented-приложение отправляет события в relay; Redis хранит события,
значения `set`, ветви, repeat/iteration и данные для подсветки runtime-пути.

Проверки:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/health
Invoke-RestMethod http://127.0.0.1:8787/stats
```

## Полная экстракция: TypeScript → DuckDB/Parquet → Neo4j

```powershell
node dev/runGraphExtract.mjs func
```

Промежуточные данные создаются в `dataRoot/cache/`:

- `function-flow.duckdb` — staging и статистика;
- `function-flow-parquet/` — канонические entities/relationships в Parquet.

После успешной экстракции Python проверяет контракт и загружает граф в Neo4j.
Полный импорт очищает базу, поэтому не используйте одну Neo4j database для
посторонних данных. Для изоляции задайте отдельную `NEO4J_DATABASE`.

Scoped-импорт функции запускается через orchestrator API по координатному ID:

```powershell
$body = @{ fnStableId = '<stableId выбранной функции>' } | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:8791/api/actions/import-functions `
  -Method Post -ContentType application/json -Body $body
```

Daemon сохраняет TypeScript `Program` и semantic context между запросами.

## Telegram macOS (Swift)

Полный Swift-экстрактор для `C:\GitHub\telegram-macos` живёт в
[`graph/static-extract/swift/`](graph/static-extract/swift/README.md). Он
разбирает production Swift по всему checkout (включая инициализированные
`packages/Loom` и `submodules/telegram-ios`), пишет отдельный канонический
DuckDB/Parquet-каталог и загружает его в изолированную Neo4j-базу
`telegram-macos`; web-данные (`C:/GitHub/graphKoda-data` и Neo4j `neo4j`) не
затрагиваются.

```powershell
npm run graph:extract:swift:macos
npm run graph:neo4j:macos:import
npm run graph:neo4j:macos:status
```

Каталог по умолчанию: `C:\GitHub\graphKoda-data\telegram-macos`. Модель, флаги,
ограничения и метрики полного прогона — в README экстрактора.

Swift-экстрактор теперь строит **структурный CFG/expression-flow** без лексических эвристик:
`NEXT` (1 048 741), `TRUE` (301 557), `FALSE` (257 731), `CATCH` (2 412),
`OPTION_CASE`/`OPTION_DEFAULT`, `ARGUMENT_CALL` (312 158),
`RETURN_CALL` (82 255), `ASSIGNMENT_CALL` (99 108) и `RECEIVER_CALL` (31 686).
Добавлены value/callback слои: `READS_FROM` (1 201 048), `CAPTURES_VALUE` (123 920), `READS_PROPERTY` (447 770), `INVOKES_CALLBACK_PROPERTY` (10 068), `ALIASES_CALLBACK` (3 948), `CALLBACK_STORED_IN_PROPERTY` (9 714), `CALLBACK_STORED_IN_CONTAINER` (191), `INVOKES_CALLBACK_IN_CONTAINER` (113), `ALIASES_CONTAINER` (77); `DEFER_EXECUTES` (5 943); generic signatures 1 771, overload groups 7 757, `DYNAMIC_CALL_TARGET` 22 807,
`ARGUMENT_BINDS_TO` (506 999), `CALLBACK_ARGUMENT` (133 758),
`CALLBACK_PARAMETER` (9 927), `INVOKES_CLOSURE` (4 772),
`INVOKES_CALLBACK_PARAMETER` (9 837); call effects await/try — 19 143 вызова.
`LEXICAL_NEXT` и name-based `System`/`SystemPrimitive`/`primitiveName`/
`receiverRoot` удалены из кода и графа. Это syntax-level слой, не type checker и
не `PatternInstance`; он доступен для следующих шаблонов extractor 1.5.

### HTTP API оркестратора

В OpenAPI/Swagger добавлены два раздела (`Infrastructure · macOS Extraction`
и `Infrastructure · macOS Neo4j`) и шесть управляемых операций:

| Метод и путь | Назначение |
|---|---|
| `GET /api/macos/extract/plan` | Конфигурация, дефолты scope, лимиты и последний summary |
| `GET /api/macos/extract/status` | Статус active/last запуска, артефакты, summary, validation; `tailLog`, `tailLines` 1..200 |
| `POST /api/actions/macos/run-extract` | Запуск полного Swift-экстрактора; body: `includeTests`, `includeGenerated`, `subpaths`, `limitFiles` |
| `POST /api/actions/macos/stop` | Остановка активного процесса macOS-экстракции/импорта |
| `GET /api/macos/neo4j/status` | Онлайн-статус, counts, provenance и последний импорт изолированной БД `telegram-macos` |
| `POST /api/actions/macos/import` | Импорт готового каталога в `telegram-macos`; body: `batchSize` 1000..500000 |

Запуск `POST /api/actions/macos/run-extract` и `/import` возвращает `409`, если
уже выполняется другая macOS-операция; отсутствие каталога для импорта — `404`.
Схемы тел запросов — `MacosExtractRequest` и `MacosImportRequest` в
`/api/openapi.json`. Подробности — в
[`graph/static-extract/swift/README.md`](graph/static-extract/swift/README.md#оркестратор-api).

## Swift process extraction из нового графа

Старые пилотные `ProcessModel v0/v1` (`user.update` + Loom) удалены из рабочей
копии; история сохранена в Git. Вместо ручных semantic-atoms новый слой читает
**только канонический граф** (`function-flow.duckdb` / Parquet) и строит
детерминированную CFG-проекцию процесса для выбранной Swift-функции:

- события `call`, `branch`, `loop`, `assignment`, `return`, `throw`, `closure`;
- CFG-рёбра `NEXT`/`TRUE`/`FALSE`/`OPTION_CASE`/`OPTION_DEFAULT`/`CATCH`/`DEFER_EXECUTES`;
- inline callback bodies по `CALLBACK_ARGUMENT`/`INVOKES_CLOSURE`;
- Call targets из `CALLS`, `SEMANTIC_CALL_TARGET`, `DYNAMIC_CALL_TARGET` и
  `INVOKES_CLOSURE`/`INVOKES_CALLBACK_*`;
- Assignment `WRITES_TO`, параметры корня и provenance.

Подробности и формат JSON — в [`graph/process-extract/README.md`](graph/process-extract/README.md).

```powershell
.\.venv\Scripts\python.exe graph\process-extract\extract.py --list updatePeers
.\.venv\Scripts\python.exe graph\process-extract\extract.py --name updatePeersCustom
.\.venv\Scripts\python.exe -m unittest discover -s graph\process-extract -p 'test_*.py' -v
```

Пример `updatePeersCustom`: 69 events, 121 edges, 30 calls (22 с targets),
28 branches и 3 inline closure body; запись `updated`/`wasMember`/`wasHidden`
присутствует как `WRITES_TO`.

`common_model.py` переводит Swift и TS процессы в общий `graphKoda.commonProcess.v1`
(`entry/action/decision/loop/return/callback/boundary`, `flow`, `calls` с confidence,
`stateAccess`); например Swift `updatePeers` и TS `updateUser` уже сравнимы в одном
словаре (46/59 и 13/11 узлов/рёбер соответственно).

`interpreter.py` исполняет общий IR без Camunda по branch-policy тест-кейсам
(`choices`, `loopIterations`) и сравнивает абстрактные трассы. Первый прогон
`updatePeers` ↔ `updateUser`: 0 совпавших трасс из 4, mean trace similarity ≈0.189,
histogram similarity ≈0.354, общих имён call targets нет; TS-ветка `[false,true]`
реально проходит `updateContactList → replaceUsers → return`.

`refinement.py` + `refinements/update-v1.json` добавляют versioned effect mapping:
после раскрытия Swift call graph (`updatePeers → updatePeersCustom`) общий effect
closure содержит `conditional_contact_update`, `merge_user_snapshot`,
`persist_user_record`; Swift-only — `reconcile_story_subscriptions` и
`update_presence`; Jaccard 0.6. Mapping остаётся явной гипотезой, не proof.

## Canonical Architecture Graph v0

Следующий уровень — семь независимых проекций над Syntax Graph/commonProcess:
`process`, `event`, `state`, `dependency`, `effect`, `contract`, `lifecycle`.
Они объединяются в evidence-carrying `graphKoda.canonicalArchitecture.v0`
(`graph/architecture-extract/architecture_extract.py`):

- TS `updateUser`: 14 nodes / 13 edges; 4 state-узла (3 параметра + `users`),
  3 dependency, 3 effect, event/process/contract/lifecycle по одному;
- Swift `updatePeers`: 20 nodes / 19 edges; 3 state-параметра, 8 dependency,
  5 effect (3 shared + story/presence), event/process/contract/lifecycle.

v0 явно размечен как гипотезы/синтаксические проекции: UI/queue event,
object lifecycle, behavioral contracts и Business Process Graph (actors,
business objects, outcome) — следующий уровень, а не часть этого extractor'а.

## Extractor 1.5: композитные паттерны и алгоритмы в Neo4j

Детерминированный Cypher-слой поверх уже размеченных примитивов графа.
Паттерном считается только комбинация/подграф из нескольких примитивных
вызовов или структурных узлов; одиночные системные вызовы
(`map`, `filter`, `append`, `contains` и т.п.) остаются примитивами первого
экстрактора и больше не выпускаются как `PatternInstance`. DuckDB в этом
этапе не используется; LLM не вызывается. Подробности —
[`graph/pattern-extract/README.md`](graph/pattern-extract/README.md).

```powershell
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target all
.\.venv\Scripts\python.exe -m unittest discover -s graph\pattern-extract -p 'test_*.py' -v
```

Текущие результаты v4 (только композитные находки):

| target | rules evaluated | functions matched | instances |
|---|---:|---:|---:|
| `web-ts` | 7 | 154 | 154 |
| `macos-swift` | 6 | 1 154 | 1 283 |

- 7 правил: 5 algorithm + 2 design-pattern;
- library `pattern-library.v4.json`: параметризованные шаблоны
  `role_cooccurrence`, `receiver_write_cooccurrence`,
  `nested_object_spread` в `graph/pattern-extract/templates/*.cypher`;
- lexicon ролей и топологии `same_scope` / `same_receiver_exact` /
  `same_receiver_root`; promoted role-правила используют `same_receiver_root`;
- `distill_candidates.py` + `candidates.seed.json` — детерминированная
  проверка кандидатов для LLM-дистилляции; отчёт
  `graphKoda-data/logs/pattern-extract/candidate-report.json`;
- алгоритмы: `algorithm.set.reconcile` и четыре пайплайна
  `algorithm.pipeline.{filter_map,filter_fold,map_fold,sort_unique}`;
- паттерны: `pattern.unit_of_work.transactional_write` и
  `pattern.immutable_nested_update`;
- старые атомарные правила `algorithm.collection.*`, `pattern.observer.subscription`
  и их результаты удалены из библиотеки и обоих графов;
- результат в графе: `PatternInstance` (+ `AlgorithmInstance` /
  `DesignPatternInstance`), `PatternRule`, `PatternExtractionRun`;
  связи `PRODUCED`, `INSTANCE_OF`, `HAS_PATTERN`, `EVIDENCE {role}`;
  web-ts → database `neo4j`, macos-swift → `telegram-macos`; файловых
  результатов больше нет.

Оркестратор (OpenAPI/Swagger + gateway catalog):

- `GET /api/pattern-extraction/plan`
- `GET /api/pattern-extraction/status`
- `GET /api/pattern-extraction/library`
- `GET /api/pattern-extraction/instances`
- `POST /api/actions/pattern-extraction/run`
- `POST /api/actions/pattern-extraction/stop`

`POST run` принимает `{"target":"all"|"web-ts"|"macos-swift"}` и запускает
шаблоны библиотеки v4 напрямую по существующему графу. `/status` и
`/instances` читают Neo4j. Это слой композитной разметки паттернов/алгоритмов,
а не замена Swift process extraction.

## CodeQL

Первый запуск создаёт JavaScript/TypeScript database в
`.cache/codeql/databases/javascript`, устанавливает qlpack и выполняет запросы:

```powershell
node dev/codeqlCanonicalReferenceLinks.mjs
node dev/codeqlStructuralStorageFacts.mjs
```

`canonical-reference-links.ql` уточняет `RESOLVES_TO`, aliases/re-exports и
канонические объявления. Storage-запросы находят устойчивые accessor-операции.
CodeQL дополняет AST extractor; локальная структура `if`, assignments, calls и
мозаики не зависят от CodeQL.

## Orchestrator, OpenAPI и Swagger

```powershell
node dev/startOrchestrator.mjs
```

- health: `http://127.0.0.1:8791/health`;
- OpenAPI JSON: `http://127.0.0.1:8791/openapi.json`;
- Swagger UI: `http://127.0.0.1:8791/docs`;
- каталог API: `http://127.0.0.1:8791/api`.

Orchestrator управляет импортом, рендерингом, аннотациями, runtime-анализом и
локальными сервисами. По умолчанию он слушает только loopback.

## VS Code extension gkExplorer

Расширение перенесено в отдельный репозиторий
[gkExplorer](https://github.com/a1oleg/gkExplorer) и лежит в
`C:\GitHub\gkExplorer\extension`. В боковой панели остались только две кнопки:

- **Нарисовать userUpdate — macOS** — эталонная Swift-логика Telegram macOS;
- **Нарисовать userUpdate — TS** — legacy-логика Telegram Web/TS.

Исторически обе кнопки строили редактируемые `.drawio` файлы из удалённого
`ProcessModel v0` (`userUpdate`, 4 общих core-атома). После удаления старого
пилотного слоя их нужно перевести на новый `graph/process-extract`; текущая
кнопка без нового адаптера опирается на отсутствующие артефакты. Остальные
старые кнопки Graph Explorer (Fisher-Yates, список функций, runtime analysis,
stub app, helpers segment, refresh) удалены из боковой панели.

```powershell
# из корня graphKoda
cd ..\gkExplorer\extension
npx @vscode/vsce package
code --install-extension gk-explorer-0.1.0.vsix --force
```

## MCP

Neo4j MCP запускается из рабочей копии исходника:

```powershell
.venv\Scripts\python.exe graph\mcp\neo4j_mcp_server.py
```

Redis MCP:

```powershell
node graph\mcp\redis_mcp_server.mjs
```

Оба используют локальные настройки; пароль Neo4j читается из `graph/.env`.
Google Sheets MCP вынесен в отдельный репозиторий
[google-sheets-mcp](https://github.com/a1oleg/google-sheets-mcp).
Добавьте его папку в workspace; настройки service account находятся в его
игнорируемом `.env`, а подключение — в `.vscode/mcp.json` этого репозитория.

## Renderer и draw.io

Renderer строит `.drawio` из Neo4j-сегмента, а не из заранее сохранённой
картинки. Сгенерированные файлы попадают в `graph/draw/generated/` и не
коммитятся. `setup-drawio.ps1` получает официальный draw.io в
`graph/vendor/drawio` и сохраняет наш
`graph/vendor/drawio/src/main/webapp/plugins/codexGraph.js` с формами, портами,
folding и runtime-подсветкой.

## Проверка установки

```powershell
node --test graph/packages/orchestrator/src/orchestrator/*.test.js `
  graph/packages/runtime-relay/src/*.test.mjs ../gkExplorer/extension/*.test.js `
  graph/vscode-extension/codexGraphPlugin.test.js `
  dev/functionDiagramScope.structure.test.mjs dev/runtimePathDrawio.test.mjs `
  dev/runtimeSetValues.test.mjs dev/runtimeTraceStableId.test.mjs dev/stableId.test.mjs
.venv\Scripts\python.exe -m unittest discover -s graph/static-extract/py -p 'test_*.py'
node dev/checkOrchestratorHealth.mjs
```

Готовая диаграмма Фишера проверяется через draw.io MCP: `npm run fisher:audit`.
Проверяется реальный файл `graph/draw/generated/Fisher-Yates.drawio`, без
синтетических графов. Новые проверки добавляются по коллизиям, обнаруженным
пользователем в конкретном кейсе.

## Fisher Runtime

`npm run fisher:up` запускает Redis в Docker (только localhost) и runtime-relay.
`npm run fisher:run` инструментирует реальный `shuffle.ts` через Babel и выполняет
перемешивание A-H в новой сессии, не удаляя предыдущие прогоны.

В контекстном меню диаграммы доступны Trace функции и значения; для узла `for`
доступна статистика цикла. Панель показывает итерации и проверки условия.
После обновления расширения перезагрузите окно VS Code и откройте диаграмму заново.

Runtime Swagger: http://127.0.0.1:8787/api/docs (отдельно от Swagger оркестратора).
`POST /fisher/run` запускает тот же прогон. `GET /runtime-trace` и
`GET /runtime-values` принимают `stableId` функции; `GET /runtime-analysis` принимает
`stableId` цикла. Необязательный `sessionId` выбирает конкретный прогон, иначе последний.
`npm run fisher:runtime:check` проверяет реальные данные через API и Execute в Swagger.
Отчёты и инструментированный код находятся в `tmp/fisher-yates/runtime/`.
Панель `for` показывает `cases`: семь `continue` и завершающий `break` при
ложном условии; `totalIterations` остаётся равным семи, `totalCases` равен восьми.
`npm run fisher:panel:check` проверяет реальные кейсы, их связи через draw.io MCP
и отображение светлой панели с коробкой переменной вместо заголовка Item.

## Безопасность

- никогда не коммитьте `graph/.env`, service-account JSON, `.cache`, `.venv`,
  Parquet/DuckDB, Redis/Neo4j data, runtime traces и `.vsix`;
- не публикуйте orchestrator, Neo4j, Redis и relay наружу без отдельной
  аутентификации и TLS;
- перед push запускайте secret scan (`gitleaks detect --source .` либо
  `trufflehog filesystem . --no-update`);
