# Клиентская часть

[Экраны](../docs/screens.md) · [API](../docs/api.md)

Стек интерфейса — React, TypeScript, Vite, React Router, TanStack Query и CSS Modules. На этапе 3 описана структура. Компоненты и зависимости клиента добавляются при разработке интерфейса.

| Путь | Роль | Основные данные |
|---|---|---|
| /login, /profile | Все пользователи | session, me/password |
| /calendar, /calendar/lessons/:id | Все авторизованные | calendar, lookups, calendar/export |
| /teacher/workload, /teacher/blocks | Преподаватель | me/workload, me/blocks |
| /planning, /planning/loads | Диспетчер | schedules, loads, loads/summary |
| /planning/drafts/:id | Диспетчер | entries, availability, calendar/preview |
| /planning/generation/:id | Диспетчер | generations, cancel, resolve |
| /planning/publish, /planning/archive | Диспетчер | schedules, diff, publications |
| /planning/changes | Диспетчер | audit, calendar/lessons |
| /admin/catalog/:resource, /admin/accounts | Администратор | catalog, accounts |

В src/app размещаются маршруты, оболочка, провайдер сеанса и обработка ошибок. В src/features — calendar, teacher, planning, admin, auth. Общие элементы интерфейса живут в src/ui. Клиент API использует типы из shared и отправляет запросы только на относительные адреса.

Период, вид и разрешённые фильтры хранятся в URL, локальный ввод редактора — в состоянии формы. Ключ запроса учитывает пользователя, область просмотра, даты и фильтры. После публикации или замены обновляются сетка, карточка, занятость, нагрузка и журнал. После выхода очищается клиентский кэш. Прогресс задания запрашивается раз в две секунды только во время поиска.

На компьютере главный элемент — недельная сетка с фиксированной колонкой времени. На телефоне — хронологическая лента выбранного дня и переключатель дат. Кнопки замены и переноса остаются в карточке. Дефицит нагрузки и ошибки сопровождаются текстом и ссылкой на конкретное занятие. Клиент не вычисляет окончательную доступность ресурсов самостоятельно.
