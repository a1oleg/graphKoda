# Extractor 1.5: parameterized Cypher templates over Neo4j primitives

`extractor 1.5` — детерминированный слой поверх уже материализованного графа
Neo4j. Он **не читает DuckDB** и не выпускает `PatternInstance` для одиночных
вызовов стандартной библиотеки.

Граница:

- первый экстрактор размечает код и primitive-узлы (`Call`, `Fn`,
  `ObjectConstruction`, `Value` и т.д.);
- extractor 1.5 ищет только **комбинации/подграфы** примитивов;
- одиночный `append(...)`, `map(...)`, `filter(...)` остаётся примитивом и
  никогда не становится `PatternInstance`;
- LLM в этом этапе не вызывается.

v1-правила `algorithm.collection.*`, `pattern.observer.subscription` и их
результаты удалены. Текущая библиотека v4 — параметризованные шаблоны, а не
7 отдельных Cypher-файлов.

## Запуск

```powershell
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target all
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target web-ts
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target macos-swift
.\.venv\Scripts\python.exe -m unittest discover -s graph\pattern-extract -p 'test_*.py' -v
```

Defaults: библиотека `pattern-library.v4.json`, credentials `graph\.env`.
`web-ts` читает/пишет database `neo4j`, `macos-swift` — `telegram-macos`.

## Библиотека v4

[`pattern-library.v4.json`](pattern-library.v4.json) содержит:

- `primitiveRoles` — словарь ролей и имён-алиасов примитивов:
  `membership`, `addition`, `removal`, `filter`, `map`, `fold`, `sort`,
  `unique`, `lookup`;
- `topologies` — допустимые варианты топологии композиции;
- `templates` — три параметризованных Cypher-шаблона;
- `rules` — 7 seed-правил (5 algorithm + 2 design-pattern).

Шаблоны:

| Template | Что делает | Параметры |
|---|---|---|
| `role_cooccurrence` | в одном `Fn` или на одном receiver-key есть все требуемые роли примитивов | `roles`, `topology`, lexicon-derived `roleDefs`/`suffixRoles`/`requiredRoles` |
| `receiver_write_cooccurrence` | в `Fn` минимум N write-вызовов на receiver с данным именем | `receiverName`, `nameRegex`, `minMatches` |
| `nested_object_spread` | объектный spread-узел соответствует структурному regex | `regex` |

Топологии `role_cooccurrence`:

- `same_scope` — все роли в одной `Fn` (широкий fallback для кандидатов, не promoted);
- `same_receiver_exact` — все роли делят один trimmed `receiverText`;
- `same_receiver_root` — все роли делят первый идентификатор receiver-выражения (promoted для role-правил);
  (например, `transition.*`).

Промотированные role-правила требуют `same_receiver_root`. Результаты v4:

| Правило | Композиция | web-ts | macos-swift |
|---|---|---:|---:|
| `algorithm.set.reconcile` | membership + addition + removal | 0 | 144 |
| `algorithm.pipeline.filter_map` | filter + map | 69 | 726 |
| `algorithm.pipeline.filter_fold` | filter + fold | 2 | 34 |
| `algorithm.pipeline.sort_unique` | sort + unique | 0 | 0 |
| `algorithm.pipeline.map_fold` | map + fold | 2 | 129 |
| `pattern.unit_of_work.transactional_write` | ≥2 writes на `transaction` | 0 | 250 |
| `pattern.immutable_nested_update` | вложенный object spread | 81 | 0 |
| **Итого** | | **154** | **1 283** |

Функций с находками: **154** / **1 154**. Evidence-связей: **259** / **4 057**.

## Variable template queries

Правило больше не содержит собственный Cypher. Extractor загружает шаблон и
строит параметры из role lexicon. Например, `algorithm.set.reconcile`
разворачивается в:

```text
template = role_cooccurrence
topology = same_receiver_root
requiredRoles = membership, addition, removal
```

Шаблон `role_cooccurrence` динамически назначает роль каждому имени:

```cypher
WITH c, n,
     CASE
       WHEN exactRole IS NOT NULL THEN exactRole
       ELSE head([s IN $suffixRoles WHERE n ENDS WITH s.suffix | s.role])
     END AS role
```

а затем группирует по `fnStableId`/receiver-key и требует все `$requiredRoles`.
Один и тот же шаблон обслуживает все algorithm/pipeline-правила; меняются
только `roles` и `topology`.

### Receiver-key нормализация

Для Swift берётся `c.receiverText`; для TS, если `name` содержит точку,
receiver извлекается из префикса `name`; иначе используется
`operation_subject_text`. `same_receiver_root` берёт первый сегмент
receiver-выражения. Это уже даёт более строгие варианты поиска; например,
`membership_addition` на `same_scope` даёт 2934 Swift-функции, а на
`same_receiver_root` — 537.

## Candidate distillation harness

[`distill_candidates.py`](distill_candidates.py) — детерминированная сторона
LLM-дистилляции. LLM может предложить только декларацию варианта
(`template`, `topology`, `roles`/`params`); скрипт:

1. валидирует кандидата и раскрывает параметры шаблона;
2. запускает read-only Cypher по обоим графам;
3. считает поддержку, evidence, файлы, samples;
4. проверяет новизну относительно текущей библиотеки;
5. присваивает решение `promote_for_review`, `existing`, `reject_low_support`
   или `invalid`.

Seed-кандидаты и команда:

```powershell
.\.venv\Scripts\python.exe graph\pattern-extract\distill_candidates.py `
  --candidates graph\pattern-extract\candidates.seed.json
```

Отчёт: `graphKoda-data/logs/pattern-extract/candidate-report.json`. Это
**поисковый отчёт**, а не размеченные результаты; он не создаёт
`PatternInstance`.

Некоторые результаты seed-поиска (support web + macOS):

| Кандидат | Support |
|---|---:|
| `membership + addition`, `same_scope` | 2 982 |
| `addition + removal`, `same_scope` | 2 668 |
| `membership + addition`, `same_receiver_root` | 565 |
| `map + fold`, `same_receiver_root` | 131 |
| `filter + unique`, `same_scope` | 14 |

`same_receiver_root` уменьшил `membership+addition` с 2982 до 565, `map+fold`
с 310 до 131 — это как раз эффект более сильной topology-связи. Кандидаты
пока только предложения для проверки; автоматически в библиотеку они не
попадают.

## Граф результата

```text
(PatternExtractionRun)-[:PRODUCED]->(PatternInstance)
(PatternInstance)-[:INSTANCE_OF]->(PatternRule)
(Fn)-[:HAS_PATTERN]->(PatternInstance)
(PatternInstance)-[:EVIDENCE {role: ...}]->(существующий Call / ObjectConstruction)
```

`PatternInstance` имеет `AlgorithmInstance` или `DesignPatternInstance`,
свойства `id`, `target`, `patternId`, `ruleId`, `category`, `title`,
`scopeFnStableId`, `scopeFnName`, `scopeFile`, `scopeStartLine`, `rolesJson`,
`derivationJson`, `evidenceCount`, `runId`, `extractorVersion`, `libraryId`,
`libraryVersion`. `derivationJson` теперь содержит `template`, `topology`,
`topologyKey`, `queryFile`, `components`, `evidenceCount`.

`rolesJson`: `function` + поля вида `membershipCallIds`, `mapCallIds`,
`writesCallIds`, `matchedExpressionIds`. `EVIDENCE` ведёт на существующие
primitive-узлы, роль задаётся свойством связи.

Повторный запуск удаляет только pattern-subgraph target (три метки и их
relationships) и записывает новый; source nodes/relationships не изменяются.

## Orchestrator API

| Метод и путь | Описание |
|---|---|
| `GET /api/pattern-extraction/plan` | v4 templates, roles/topologies, targets, Neo4j databases, limits; `duckdbUsed=false` |
| `GET /api/pattern-extraction/status` | active/last process + latest `PatternExtractionRun` из Neo4j |
| `GET /api/pattern-extraction/library` | v4 library: lexicon, topologies, 7 rule declarations |
| `GET /api/pattern-extraction/instances` | bounded read `PatternInstance` + `EVIDENCE` из Neo4j |
| `POST /api/actions/pattern-extraction/run` | subprocess исполняет шаблоны v4 по Neo4j и пишет композитный subgraph |
| `POST /api/actions/pattern-extraction/stop` | идемпотентная остановка активного process tree |

`/status` и `/instances` читают Neo4j; JSONL и summary-файлов нет. `run` не
принимает и не использует `--data-root`/DuckDB.

## Ограничения и следующий шаг

- Promoted role-правила (v4) требуют `same_receiver_root`: все роли должны
  делить один receiver-root в `Fn`. `same_scope` и `same_receiver_exact`
  остаются доступными для кандидатного поиска, но не promoted.
- Swift-экстрактор теперь строит структурный CFG/expression-flow без
  лексических эвристик и без SDK type checking. В `telegram-macos`:
  `NEXT` 1 048 741, `TRUE` 301 557, `FALSE` 257 731,
  `OPTION_CASE` 63 550, `OPTION_DEFAULT` 6 289, `CATCH` 2 412, `ARGUMENT_CALL` 312 158,
  `RETURN_CALL` 82 255, `ASSIGNMENT_CALL` 99 108, `RECEIVER_CALL` 31 686;
  value/callback: `READS_FROM` 1 201 048, `CAPTURES_VALUE` 123 920,
  `READS_PROPERTY` 447 770, `INVOKES_CALLBACK_PROPERTY` 10 068,
  `ALIASES_CALLBACK` 3 948, `CALLBACK_STORED_IN_PROPERTY` 9 714,
  `CALLBACK_STORED_IN_CONTAINER` 191, `INVOKES_CALLBACK_IN_CONTAINER` 113,
  `ALIASES_CONTAINER` 77, `DEFER_EXECUTES` 5 943; generic signatures 1 771,
  syntactic overload groups 7 757, `DYNAMIC_CALL_TARGET` 22 807,
  `ARGUMENT_BINDS_TO` 506 999, `CALLBACK_ARGUMENT` 133 758,
  `CALLBACK_PARAMETER` 9 927, `INVOKES_CLOSURE` 4 772,
  `INVOKES_CALLBACK_PARAMETER` 9 837; Call effects await/try 19 143.
  `LEXICAL_NEXT` и name-based `System`/`SystemPrimitive`/`primitiveName`/
  `receiverRoot` удалены из кода, Parquet и Neo4j.
- Promoted role-правила v4 используют `same_receiver_root` (receiver constraint),
  но пока не используют новый CFG (`NEXT`/`TRUE`/`FALSE`/loop-back). CFG уже
  доступен для следующих ordered templates; `receiver_chain` поверх
  `RECEIVER_CALL` — следующий кандидат на promotion.
- CFG теперь моделирует `do/catch` (`CATCH` 2 412); syntax-level без type checker/macOS SDK; `defer` и точная Swift evaluation order пока не моделируются полностью;
  stdlib/SDK-вызовы не имеют `SystemPrimitive` без компиляторного backend.
- Кандидатная оценка — эвристический скор (`support * topologyWeight`) и
  ручной review; она не является доказательством семантической точности.
- LLM-дистилляция должна предлагать только template/params, исполняемые
  детерминированным Cypher; LLM не размечает граф и не пишет
  `PatternInstance`.

## Файлы

- `extract.py` — v4 template runner + Neo4j writer;
- `pattern-library.v4.json` — lexicon, topologies, templates, 7 rules;
- `templates/*.cypher` — параметризованные Cypher-шаблоны;
- `candidates.seed.json` и `distill_candidates.py` — seed-поиск и
  детерминированная проверка кандидатов;
- `test_extract.py` — проверки v4-библиотеки, разворачивания параметров,
  графа, ролей/evidence.
