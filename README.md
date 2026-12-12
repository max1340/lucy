# Lucy — календарь Moodle на GitHub Pages

Бесплатный веб-проект без сторонних серверов: импортирует календарь Moodle по
iCal-ссылке (`.ics`), регулярно обновляет его через GitHub Actions и показывает
сводку предстоящих занятий и дедлайнов на GitHub Pages.

**Сайт:** https://max1340.github.io/lucy/
**Подписка на календарь:** `https://max1340.github.io/lucy/calendar.ics`
(или `webcal://max1340.github.io/lucy/calendar.ics`)

## Как это работает

1. `sync.py` (Python 3, стандартная библиотека) скачивает `.ics` из Moodle,
   разбирает события (часовые пояса, переносы строк, HTML в описаниях),
   сохраняет очищенный `calendar.ics` и `summary.json` (статус + события на 14 дней).
2. Workflow `.github/workflows/sync.yml` запускается по cron (по умолчанию
   ежедневно в 06:00 UTC) или вручную, коммитит обновления в `main` от имени
   `github-actions[bot]` и деплоит сайт на GitHub Pages.
3. `index.html` + `styles.css` + `app.js` — лёгкая светлая страница с вкладками
   «Календарь» и «Настройки»: ближайшее занятие с обратным отсчётом, группы
   «Сегодня / Завтра / Далее на неделе», поиск, кнопки подписки и параметры
   синхронизации. RTL-названия событий отображаются изолированно от LTR-интерфейса.

## Быстрый старт

### 1. Включите GitHub Pages
В репозитории: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
После первого запуска workflow сайт появится на `https://max1340.github.io/lucy/`.

### 2. Возьмите ссылку экспорта в Moodle
Moodle → **Календарь** → внизу **«Экспорт календаря»**:
- события: все события; курсы: все; период: ближайшие 60 дней;
- нажмите **«Получить ссылку на календарь»** и скопируйте URL вида
  `https://moodle.example.com/calendar/export_execute.php?userid=…&authtoken=…`.

⚠️ Ссылка содержит секретный `authtoken` — не публикуйте её. В репозитории она
хранится как переменная Actions, в файлах остаётся только имя хоста.

### 3. Укажите ссылку
Любой из способов:
- **Проще всего:** откройте сайт, перейдите на вкладку «Настройки», вставьте
  ссылку, добавьте GitHub-токен (см. ниже) и нажмите
  **«Сохранить и обновить сейчас»**.
- Вручную: **Settings → Secrets and variables → Actions → Variables →
  New repository variable**: имя `MOODLE_ICS_URL`, значение — ссылка.
  Затем **Actions → Sync Moodle calendar → Run workflow**.

### 4. Подпишитесь на календарь
На сайте нажмите «В Google Календарь» / «В Apple Календарь» или скопируйте
ссылку и добавьте её вручную (инструкция есть на странице).

## Настройки со страницы (GitHub-токен)

Токен хранится **только в localStorage вашего браузера** и отправляется только
на `api.github.com`. Создайте fine-grained PAT
(GitHub → Settings → Developer settings → Fine-grained tokens) для репозитория
`max1340/lucy` с правами:
- **Actions: Read and write** — запуск синхронизации;
- **Variables: Read and write** — сохранение `MOODLE_ICS_URL`;
- **Contents: Read and write** — чтение репозитория.

Для смены cron-расписания из интерфейса workflow-файл коммитит сам GitHub
Actions: добавьте в репозиторий секрет **`SETTINGS_PAT`** (classic-токен со
scope `repo` + `workflow`, либо fine-grained с Contents/Variables/Workflows
write). Без него ссылка всё равно передаётся в каждый ручной запуск, а
расписание можно поменять, отредактировав `cron` в `sync.yml` вручную.

Без токена страница умеет **локальный предпросмотр**: пробует загрузить `.ics`
напрямую или через публичный CORS-прокси и рисует сводку только в вашем браузере.
После успешной загрузки сайт автоматически открывает вкладку «Календарь».

## Расписание

По умолчанию `0 6 * * *` (раз в день, 06:00 UTC). Меняется на странице
(раз в день / каждые 12, 6, 3 часа / свой cron) или правкой строки `- cron:`
в `.github/workflows/sync.yml`. Время в cron — UTC.

## Локальный запуск

```bash
pip install -r requirements.txt   # только tzdata, для Windows
# Windows (cmd):
set MOODLE_ICS_URL=https://moodle.example.com/calendar/export_execute.php?...
python sync.py
# Linux/macOS:
MOODLE_ICS_URL='https://...' python sync.py
```

Если `MOODLE_ICS_URL` не задана, скрипт завершится без ошибки и запишет в
`summary.json` статус `not_configured`. Страницу можно открыть любым
статическим сервером, например `python -m http.server 8000`.

## Ограничения

- Повторяющиеся события (`RRULE`) не разворачиваются: экспорт Moodle обычно
  уже содержит отдельные события; строки RRULE при очистке отбрасываются.
- «Плавающее» время без `TZID` трактуется как UTC (Moodle экспортирует в UTC).
- Календарные приложения обновляют подписку по своему графику (часы — сутки).
