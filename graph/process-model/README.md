# ProcessModel v0: language-neutral процессы из логики

Слой над существующими evidence-графами graphKoda. Цель — описывать
функциональность как **процессы** (состояния, решения, эффекты), а не как
AST/`Fn`-графы. Экстракторы для конкретных языков переводят синтаксис в
семантические атомы; сопоставление моделей читает **только id логических
атомов**, без имён функций, файлов, синтаксических меток и без LLM.

## Запуск

Из корня `C:\GitHub\graphKoda`:

```powershell
.\.venv\Scripts\python.exe graph\process-model\build_process_model.py
.\.venv\Scripts\python.exe -m unittest discover -s graph\process-model -p 'test_*.py' -v
```

Требуются существующие каталоги:

- web evidence: `C:\GitHub\graphKoda-data\cache\function-flow.duckdb`;
- macOS evidence: `C:\GitHub\graphKoda-data\telegram-macos\cache\function-flow.duckdb`;
- Loom-документы: `C:\GitHub\telegram-macos`.

Выход по умолчанию — `C:\GitHub\graphKoda-data\process-model\`.

## Слои

```text
raw graph evidence (Swift / TS / Loom syntax)
        │  language adapter + semantic lift
        ▼
ProcessModel v0  (states, steps, logicAtoms, evidence)
        │  logicAtoms[].id only
        ▼
alignment report (shared / reference-only / legacy-only / required-core coverage)
```

### Evidence layer

`graph_facts.py` читает из существующих DuckDB-каталогов source-backed факты
для явно заданных единиц процесса: `Call`, `Branch`, `Assignment`/`ValueWrite`,
`LocalBinding`/`Property`, `Parameter`, `Return`. Каждый факт сохраняет
`stableId`, файл, диапазон строк и исходный `syntax`. Это доказательная база,
а не язык сопоставления.

### ProcessModel v0

Схема: [`schema/process-model.v0.schema.json`](schema/process-model.v0.schema.json).

Модель содержит:

- `processKey` — семантический ключ (например `user.update`), используется для
  группировки, но **не** для similarity;
- `platform`/`role` — `macos-swift`/reference, `web-ts-legacy`/legacy,
  `macos-loom`/ui-reference;
- `triggers` — что запускает процесс;
- `states` — нормализованные слоты состояния (`UserRecord`, `ContactState`,
  `StoryVisibility`, `PresenceRecord`, `UserStore`) с операциями и полями;
- `steps` — шаги процесса, связанные с `logicAtoms`;
- `logicAtoms` — словарь смысла процесса; это главный результат абстракции;
- `evidence` — исходные узлы/строки, на которые опирается каждый атом;
- `metadata` — provenance графа и диагностика.

### Loom

`loom_extractor.py` разбирает `.loom` как **UI-процессы уже сейчас**:
верхнеуровневые `state`, `func`, `on event(params) { ... }`, `import`, `meta`.
Для каждого `on`-хендлера создаётся `ProcessModel` с ролью `ui-reference`,
триггером `loom.handler` и упорядоченными шагами:

- `call` — вызовы `ui.done`, `aboutFeature.accept`, локальных/библиотечных
  функций в порядке появления в теле;
- `mutate` — присваивания объявленным `state`-слотам.

Строки и комментарии маскируются до разбора, чтобы `ui.foo()` внутри строки не
попадал в шаги.

Полный прогон по production `.loom`:

| Метрика | Значение |
|---|---:|
| `.loom` файлов | 922 |
| documents | 922 |
| уникальных stem-имён | 893 |
| `state` | 4 201 |
| `func` | 2 819 |
| `on` handlers | 3 066 |
| handlers с вызовами | 2 749 |
| handlers с mutate state | 1 497 |
| calls | 8 335 |
| уникальных call targets | 2 491 |
| imports | 1 590 |
| уникальных imports | 501 |
| meta записей | 2 915 |

Дублирующиеся stem-имена (`bg`, `chrome`, `main`, `widget`) не используются как
глобальный ID: process id содержит относительный путь документа и событие
(`loom:<doc>#on:<event>@<line>`). В Loom-процессах `logicAtoms` пока пусты:
это UI-каркас для будущего сопоставления с web-Loom и host-вызовами, а не
семантическая лифтовка Loom-выражений.

Пример: `loom:packages/AboutFeatureUI/Sources/AboutFeatureUI/Loom/about.feature#on:appear@17`.

### Loom → Swift host links

`loom_host_linker.py` связывает вызовы Loom с их платформенными хост-реализациями
через **явные регистрации** в Swift:

```swift
libraries.implementAction("aboutFeature.accept") { args, call in ... }
```

Это не эвристический матчинг по имени функции: строка `aboutFeature.accept` —
это контракт Loom-вызова, а `implementAction`/`implementAsync` — место, где хост
явно назначает реализацию. Линкер читает эти регистрации из Swift-графа и
добавляет каждому call-шагу Loom `hostBinding` со списком регистраций,
`hostFunctionStableId`, файлом и строкой.

| Метрика | Значение |
|---|---:|
| registration call sites в Swift | 2 713 |
| статических литеральных регистраций | 2 680 |
| динамических/неразобранных регистраций | 33 |
| зарегистрированных target names | 2 572 |
| Loom call steps всего | 8 335 |
| связано с Swift host | 3 639 |
| handlers/процессов с host-связями | 2 100 из 3 066 |
| dotted library calls: связано / всего | 3 639 / 3 899 (93.3%) |
| dotted library calls без регистрации | 260 |
| bare calls (Loom builtins: `l10n`, `emit`, `count`, …) | 4 436 — не host actions |
| bindings по типу: action / async | 4 514 / 369 |

Пример цепочки: `about.feature` handler `on primary` → шаг `aboutFeature.accept`
→ регистрация `AboutFeatureLoomLibrary.swift:45` → `AboutFeatureLoomLibrary.make`.
`ui.done`, `ui.toast` и т.д. привязываются к `LoomUIInstall.swift` или другим
зарегистрированным backend'ам; при нескольких регистрациях одного target
сохраняются все явные варианты.

Артефакты: `loom/loom-host-model.json` (процессы с `hostBinding` + registry).

## Пилот `user.update`

Манифест: [`pilots/user-update.json`](pilots/user-update.json).
Он **задаёт seed-единицы** для извлечения evidence (какие диапазоны функций
смотреть). Это не матчинг: имена и диапазоны не участвуют в сравнении.

- reference: macOS/Swift, `UpdatePeers.swift` + `TelegramUser.swift`
  (`updatePeers`, `TelegramUser.merge` ×2, `_internal_updatePeerIsContact`,
  `updatePeersCustom`, `updatePeerPresences`) — 405 raw facts;
- legacy: Telegram web/TS, `src/global/reducers/users.ts`
  (`updateUser`, `getUpdatedUser`, `updateContactList`, `replaceUsers`) — 80 raw facts.

`user_update_lift.py` независимо для каждой платформы отображает факты в
семантические атомы. Например, TS-объектный spread и Swift-вызов
`TelegramUser.merge` дают один атом `transform.merge_user_snapshot`; TS
`if (userUpdate.isMin && ...)` и Swift `if !isMin` в merge дают один
`guard.min_preserves_full`. Это и есть «модели сошлись из логики».

### Результат

Общие (core) атомы — присутствуют в обеих реализациях:

| Атом | Смысл | Где видно в логике |
|---|---|---|
| `guard.min_preserves_full` | min-копия не должна затирать полный User | TS `isMin` guard; Swift `if !isMin` в merge |
| `transform.merge_user_snapshot` | слияние частичного snapshot с существующей записью | TS spread `...user` + `omit`; Swift `TelegramUser.merge` |
| `conditional.contact_update` | флаг контакта ветвит обновление связанного состояния | TS `'isContact' in userUpdate`/`updateContactList`; Swift `_internal_updatePeerIsContact` |
| `effect.persist_user_record` | запись итогового пользователя в store | TS новый `users.byId`; Swift `transaction.updatePeersInternal` |

Reference-only:

- `effect.reconcile_story_subscriptions` — Swift-реконсиляция story-подписок;
- `effect.update_presence` — обновление presence/status.

Legacy-only:

- `validation.require_identity` — проверка наличия `id`/`type` у результата;
- `cleanup.omit_undefined_fields` — удаление `undefined`-полей.

Метрики (`alignment.json`):

| Метрика | Значение |
|---|---:|
| Basis | `logic-atoms-only` |
| Name-based signals used | `[]` |
| Reference / legacy atoms | 6 / 6 |
| Shared | 4 |
| All-atoms Jaccard | 0.5 |
| Reference atoms covered by legacy | 66.7% |
| Legacy atoms present in reference | 66.7% |
| Required core coverage (reference / legacy) | 100% / 100% |
| Core converged | `true` |

Итог: **общая логика ядра сошлась 4/4 без имён и синтаксических метчей**.
Различия — не шум, а явные расширения/легаси-детали:
macOS-референс добавляет story/presence-эффекты; старый web-редьюсер имеет
проверку identity и очистку undefined. Их не надо маскировать под общий знаменатель.

## Проверки

`test_process_model.py` проверяет:

- Loom: разбор `on`-хендлеров, порядок call/mutate, игнорирование строк и
  комментариев, aliases/from-imports;
- alignment игнорирует имена процессов/функций: при одинаковых атомах
  similarity = 1.0 даже с разными id/title; при одинаковых именах, но разных
  атомах similarity = 0;
- сгенерированные ProcessModel проходят JSON Schema 2020-12;
- core-атомы `user.update` сходятся на обеих сторонах, у каждого атома есть
  существующие evidence records.

## Ограничения v0

- это первый process pack (`user.update`), а не универсальный семантический
  анализатор. Новые процессы требуют своих ontology/lift-правил; LLM может
  предлагать правила/кандидаты офлайн, но не участвует в runtime-сопоставлении;
- Loom-адаптер разбирает top-level декларации и тела `on`-хендлеров, но пока не
  строит CFG выражений, вложенные `.onTap { ... }` замыкания, вызовы host-кода
  и не маппит Loom library functions на Swift/TS реализации;
- `logicAtoms` — курируемый словарь группы «пользователь». Jaccard 0.5 по всем
  атомам означает совпадение core-логики и честно показывает расширения, а не
  полную эквивалентность процессов;
- модели пока materialized в JSON; интеграция в Neo4j/DuckDB и отдельный API
  orchestrator для process-model — следующий шаг;
- алиасы имён и произвольные AST-формы не сопоставляются: язык-адаптер обязан
  поднять их до общего семантического атома, иначе совпадения не будет.

## Файлы

- `process_model.py` — константы, identification helpers, ProcessModel validator.
- `loom_extractor.py` — извлечение Loom-документов и UI-процессов.
- `loom_host_linker.py` — явные Loom→Swift `implementAction`/`implementAsync` связи.
- `graph_facts.py` — чтение source-backed фактов из DuckDB.
- `user_update_lift.py` — словарь атомов и детерминированная логическая лифтовка пилота.
- `alignment.py` — сравнение только по `logicAtoms[].id`.
- `build_process_model.py` — сборка всех артефактов.
- `pilots/user-update.json` — манифест seed-единиц и required-core атомов.
- `schema/process-model.v0.schema.json` — JSON Schema.
- `test_process_model.py` — тесты.
