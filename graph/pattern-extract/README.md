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
результаты удалены. Текущая библиотека v3 — параметризованные шаблоны, а не
7 отдельных Cypher-файлов.

## Запуск

```powershell
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target all
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target web-ts
.\.venv\Scripts\python.exe graph\pattern-extract\extract.py --target macos-swift
.\.venv\Scripts\python.exe -m unittest discover -s graph\pattern-extract -p 'test_*.py' -v
```

Defaults: библиотека `pattern-library.v3.json`, credentials `graph\.env`.
`web-ts` читает/пишет database `neo4j`, `macos-swift` — `telegram-macos`.

## Библиотека v3

[`pattern-library.v3.json`](pattern-library.v3.json) содержит:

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

- `same_scope` — все роли в одной `Fn` (текущие seed-правила);
- `same_receiver_exact` — все роли делят один trimmed `receiverText`;
- `same_receiver_root` — все роли делят первый идентификатор receiver-выражения
  (например, `transition.*`).

Текущие seed-правила и результаты (все с `same_scope`, чтобы сохранить
воспроизводимость базового замера):

| Правило | Композиция | web-ts | macos-swift |
|---|---|---:|---:|
| `algorithm.set.reconcile` | membership + addition + removal | 4 | 922 |
| `algorithm.pipeline.filter_map` | filter + map | 70 | 1 321 |
| `algorithm.pipeline.filter_fold` | filter + fold | 3 | 118 |
| `algorithm.pipeline.sort_unique` | sort + unique | 9 | 3 |
| `algorithm.pipeline.map_fold` | map + fold | 5 | 305 |
| `pattern.unit_of_work.transactional_write` | ≥2 writes на `transaction` | 0 | 250 |
| `pattern.immutable_nested_update` | вложенный object spread | 81 | 0 |
| **Итого** | | **172** | **2 919** |

Функций с находками: **169** / **2 572**. Evidence-связей: **321** / **18 741**.

## Variable template queries

Правило больше не содержит собственный Cypher. Extractor загружает шаблон и
строит параметры из role lexicon. Например, `algorithm.set.reconcile`
разворачивается в:

```text
template = role_cooccurrence
topology = same_scope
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
| `GET /api/pattern-extraction/plan` | v3 templates, roles/topologies, targets, Neo4j databases, limits; `duckdbUsed=false` |
| `GET /api/pattern-extraction/status` | active/last process + latest `PatternExtractionRun` из Neo4j |
| `GET /api/pattern-extraction/library` | v3 library: lexicon, topologies, 7 rule declarations |
| `GET /api/pattern-extraction/instances` | bounded read `PatternInstance` + `EVIDENCE` из Neo4j |
| `POST /api/actions/pattern-extraction/run` | subprocess исполняет шаблоны v3 по Neo4j и пишет композитный subgraph |
| `POST /api/actions/pattern-extraction/stop` | идемпотентная остановка активного process tree |

`/status` и `/instances` читают Neo4j; JSONL и summary-файлов нет. `run` не
принимает и не использует `--data-root`/DuckDB.

## Ограничения и следующий шаг

- Все 7 seed-правил пока `same_scope`: это co-occurrence в `Fn`, а не
  доказанный data-flow. `same_receiver_root` и `same_receiver_exact` уже
  доступны для кандидатов, но ещё не promoted в библиотеку.
- Первый Swift-экстрактор теперь сам размечает primitive-слой: в
  `telegram-macos` **158 073** Call-узла имеют `:System`/`:SystemPrimitive`
  и `systemPrimitive=true`, `primitiveFamily`, `primitiveName`, `receiverRoot`;
  добавлены `RECEIVER_CALL` (31 686) и `LEXICAL_NEXT` (1 074 103).
  Текущие 7 seed-правил пока не требуют `:SystemPrimitive` и не используют
  `RECEIVER_CALL`/`LEXICAL_NEXT`: они остаются на role-lexicon + `same_scope`.
- Следующий шаг для 1.5 — promoted-шаблоны `receiver_chain`/ordered pipeline
  поверх новых `RECEIVER_CALL`/`LEXICAL_NEXT` и SystemPrimitive-only
  фильтрация для Swift. Эти связи уже пригодны для кандидатного поиска, но
  seed-результаты выше намеренно не менялись.
- Swift-граф пока не имеет полного набора TS-совместимых dataflow-связей
  (`ARG`, `CONSUMES_VALUE`, control `NEXT` и т.д.); `RECEIVER_CALL` покрывает
  только прямые цепочки receiver-call, `LEXICAL_NEXT` — лексический порядок,
  а не CFG.
- Кандидатная оценка — эвристический скор (`support * topologyWeight`) и
  ручной review; она не является доказательством семантической точности.
- LLM-дистилляция должна предлагать только template/params, исполняемые
  детерминированным Cypher; LLM не размечает граф и не пишет
  `PatternInstance`.

## Файлы

- `extract.py` — v3 template runner + Neo4j writer;
- `pattern-library.v3.json` — lexicon, topologies, templates, 7 rules;
- `templates/*.cypher` — параметризованные Cypher-шаблоны;
- `candidates.seed.json` и `distill_candidates.py` — seed-поиск и
  детерминированная проверка кандидатов;
- `test_extract.py` — проверки v3-библиотеки, разворачивания параметров,
  графа, ролей/evidence.
