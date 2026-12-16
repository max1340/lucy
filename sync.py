#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Lucy — синхронизация календаря Moodle (.ics) для GitHub Pages.

Читает MOODLE_ICS_URL из окружения, скачивает iCal-экспорт Moodle,
разбирает события и сохраняет:
  * calendar.ics  — очищенный валидный календарь для подписки;
  * summary.json  — статус синхронизации и события на 14 дней вперёд.

Ссылка Moodle содержит секретный authtoken, поэтому она передаётся только
через GitHub Actions Secrets (переменную окружения) и никогда не попадает
в файлы: в summary.json записывается лишь имя хоста.

Зависимости: tzdata (база часовых поясов для Windows) и python-dateutil
(разворачивание RRULE для сводки). На Linux база часовых поясов системная.
"""

from dataclasses import dataclass, field, replace
import hashlib
import html
import json
import os
import re
import sys
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python < 3.9
    ZoneInfo = None

try:
    from dateutil.rrule import rrulestr
except ImportError:  # сводка всё равно работает, повторения — без разворота
    rrulestr = None

WINDOW_DAYS = 14
REFRESH_HOURS = 6
MAX_OCCURRENCES = 500
CALENDAR_FILE = "calendar.ics"
SUMMARY_FILE = "summary.json"
WORKFLOW_FILE = ".github/workflows/sync.yml"
CALNAME = "Moodle (Lucy)"
CALDESC = "Занятия, дедлайны и объявления из Moodle"
PRODID = "-//Lucy//Moodle Calendar Sync//RU"
UTC = timezone.utc

CRON_RANGES = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))
CRON_MONTHS = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
CRON_DAYS = {"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}
CRON_NAMES: tuple[dict[str, int] | None, ...] = (None, None, None, CRON_MONTHS, CRON_DAYS)

# Консоль Windows может быть в cp1251; не падаем на кириллице и стрелках.
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


@dataclass
class CalendarEvent:
    uid: str
    summary: str
    description: str
    link: str
    location: str
    categories: list[str]
    url: str
    start: datetime
    end: datetime
    all_day: bool
    status: str = ""
    rrule: str = ""
    rdates: list[tuple[datetime, bool]] = field(default_factory=list)
    exdates: list[tuple[datetime, bool]] = field(default_factory=list)
    recurrence_id: datetime | None = None
    dtstamp: datetime | None = None
    last_modified: datetime | None = None
    sequence: str = ""


@dataclass
class ParseStats:
    source_events: int = 0
    parsed_events: int = 0
    skipped_events: int = 0
    cancelled_events: int = 0
    unresolved_timezones: list[str] = field(default_factory=list)


def iso_z(dt: datetime) -> str:
    """datetime -> строка ISO 8601 в UTC, например 2026-12-13T09:00:00Z."""
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def sanitize_error(exc: Exception | str, secret_url: str = "") -> str:
    """Удаляет секретный URL и query-токены из текста ошибки перед публикацией."""
    text = str(exc)
    if secret_url:
        host = urllib.parse.urlsplit(secret_url).hostname or "<secret-host>"
        text = text.replace(secret_url, f"https://{host}/***")
    text = re.sub(
        r"([?&](?:authtoken|token|key|secret|password|auth)=)[^&\s'\"]+",
        r"\1***",
        text,
        flags=re.IGNORECASE,
    )
    return text


def _atomic_write(path: str, content: str, newline: str = "\n") -> None:
    """Атомарная запись файла через временный файл в той же директории."""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".lucy_", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline=newline) as f:
            f.write(content)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def fetch_ics(url: str) -> str:
    scheme = urllib.parse.urlsplit(url).scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError("поддерживаются только ссылки http(s)://")
    req = urllib.request.Request(
        url, headers={"User-Agent": "Mozilla/5.0 (compatible; LucyCalendarSync/1.1)"}
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = resp.read()
    return raw.decode("utf-8-sig", errors="replace")


def unfold(text: str) -> str:
    """iCal: нормализуем переводы строк и склеиваем перенесённые строки."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"\n[ \t]", "", text)


def split_unquoted(s: str, sep: str) -> list[str]:
    """Разбить строку по разделителю, игнорируя разделители в кавычках."""
    parts: list[str] = []
    buf: list[str] = []
    quoted = False
    for ch in s:
        if ch == '"':
            quoted = not quoted
            buf.append(ch)
        elif ch == sep and not quoted:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    return parts


def split_escaped_commas(s: str) -> list[str]:
    """CATEGORIES: запятая с обратным слэшем — часть значения, а не разделитель."""
    parts: list[str] = []
    buf: list[str] = []
    i = 0
    while i < len(s):
        ch = s[i]
        if ch == "\\" and i + 1 < len(s):
            buf.append(ch)
            buf.append(s[i + 1])
            i += 2
            continue
        if ch == ",":
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
        i += 1
    parts.append("".join(buf))
    return parts


def parse_property(line: str) -> tuple[str, dict[str, str], str] | None:
    """'NAME;PARAM=V:value' -> (NAME, {PARAM: V}, value) или None."""
    parts = split_unquoted(line, ":")
    if len(parts) < 2:
        return None
    head = parts[0]
    value = ":".join(parts[1:])
    head_parts = split_unquoted(head, ";")
    name = head_parts[0].strip().upper()
    params: dict[str, str] = {}
    for p in head_parts[1:]:
        k, _, v = p.partition("=")
        if k:
            params[k.strip().upper()] = v.strip().strip('"')
    return name, params, value


def unescape_text(value: str) -> str:
    """Обратные экранирования iCal: \\n, \\,, \\;, \\\\."""
    return re.sub(
        r"\\([nN,;\\])",
        lambda m: "\n" if m.group(1) in ("n", "N") else m.group(1),
        value,
    )


def strip_html(text: str) -> str:
    """Moodle кладёт HTML в DESCRIPTION — оставляем только текст."""
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</(p|div|li|tr|h[1-6])>", "\n", text)
    text = re.sub(r"<[^>]*>", "", text)
    text = html.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def parse_duration(value: str) -> timedelta | None:
    m = re.fullmatch(
        r"([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?",
        value.strip(),
    )
    if not m:
        return None
    sign = -1 if m.group(1) == "-" else 1
    weeks, days, hours, minutes, seconds = (int(g or 0) for g in m.groups()[1:])
    return sign * timedelta(weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds)


def parse_utc_offset(value: str) -> timezone | None:
    m = re.fullmatch(r"([+-])(\d{2})(\d{2})(\d{2})?", value.strip())
    if not m:
        return None
    sign = 1 if m.group(1) == "+" else -1
    return timezone(
        sign * timedelta(hours=int(m.group(2)), minutes=int(m.group(3)), seconds=int(m.group(4) or 0))
    )


def parse_dt(
    value: str,
    params: dict[str, str],
    tz_fallbacks: dict[str, timezone],
    unresolved: set[str] | None = None,
) -> tuple[datetime | None, bool]:
    """DTSTART/DTEND -> (aware datetime в UTC, all_day) или (None, False)."""
    value = value.strip()
    if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", value):
        try:
            return datetime.strptime(value, "%Y%m%d").replace(tzinfo=UTC), True
        except ValueError:
            return None, False
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)", value)
    if not m:
        return None, False
    y, mo, da, h, mi, s, z = m.groups()
    try:
        dt = datetime(int(y), int(mo), int(da), int(h), int(mi), int(s))
    except ValueError:
        return None, False
    if z:
        tz = UTC
    else:
        tz = None
        tzid = params.get("TZID")
        if tzid:
            if ZoneInfo is not None:
                try:
                    tz = ZoneInfo(tzid)
                except Exception:
                    tz = None
            if tz is None:
                tz = tz_fallbacks.get(tzid)
            if tz is None and unresolved is not None:
                unresolved.add(tzid)
        # «Плавающее» время без TZID Moodle экспортирует редко; считаем UTC.
    dt = dt.replace(tzinfo=tz or UTC)
    return dt.astimezone(UTC), False


def parse_dt_list(
    value: str,
    params: dict[str, str],
    tz_fallbacks: dict[str, timezone],
    unresolved: set[str] | None = None,
) -> list[tuple[datetime, bool]]:
    out: list[tuple[datetime, bool]] = []
    for part in split_unquoted(value, ","):
        dt, all_day = parse_dt(part, params, tz_fallbacks, unresolved)
        if dt is not None:
            out.append((dt, all_day))
    return out


def parse_calendar(text: str, *, unfolded: bool = False) -> tuple[list[CalendarEvent], ParseStats]:
    """Разбор VCALENDAR -> (события, статистика). Порядок VTIMEZONE не важен."""
    raw_events: list[list[tuple[str, dict[str, str], str]]] = []
    tz_fallbacks: dict[str, timezone] = {}
    stack: list[str] = []
    current: list[tuple[str, dict[str, str], str]] | None = None
    current_tzid: str | None = None
    total_vevents = 0

    body = text if unfolded else unfold(text)
    for line in body.split("\n"):
        if not line.strip():
            continue
        prop = parse_property(line)
        if prop is None:
            continue
        name, params, value = prop
        if name == "BEGIN":
            comp = value.strip().upper()
            stack.append(comp)
            if comp == "VEVENT":
                total_vevents += 1
                current = []
            continue
        if name == "END":
            comp = value.strip().upper()
            if stack and stack[-1] == comp:
                stack.pop()
            if comp == "VEVENT" and current is not None:
                raw_events.append(current)
                current = None
            if comp == "VTIMEZONE":
                current_tzid = None
            continue
        if "VTIMEZONE" in stack:
            if name == "TZID":
                current_tzid = value.strip()
            elif name == "TZOFFSETTO" and current_tzid:
                # Предпочитаем STANDARD; DAYLIGHT — только как запасной вариант.
                if "DAYLIGHT" not in stack or current_tzid not in tz_fallbacks:
                    off = parse_utc_offset(value)
                    if off is not None:
                        tz_fallbacks[current_tzid] = off
            continue
        if current is not None and "VEVENT" in stack and "VALARM" not in stack:
            current.append((name, params, value))

    events: list[CalendarEvent] = []
    cancelled = 0
    skipped = 0
    unresolved: set[str] = set()
    for props in raw_events:
        ev = build_event(props, tz_fallbacks, unresolved)
        if ev is None:
            skipped += 1
            continue
        if ev.status == "CANCELLED":
            cancelled += 1
            continue
        events.append(ev)

    stats = ParseStats(
        source_events=total_vevents,
        parsed_events=len(events),
        skipped_events=skipped,
        cancelled_events=cancelled,
        unresolved_timezones=sorted(unresolved),
    )
    return events, stats


def build_event(
    props: list[tuple[str, dict[str, str], str]],
    tz_fallbacks: dict[str, timezone],
    unresolved: set[str] | None = None,
) -> CalendarEvent | None:
    fields_list: dict[str, list[tuple[dict[str, str], str]]] = {}
    for name, params, value in props:
        fields_list.setdefault(name, []).append((params, value))

    if "DTSTART" not in fields_list:
        return None

    start_params, start_val = fields_list["DTSTART"][0]
    start, all_day = parse_dt(start_val, start_params, tz_fallbacks, unresolved)
    if start is None:
        return None

    end: datetime | None = None
    if "DTEND" in fields_list:
        end_params, end_val = fields_list["DTEND"][0]
        end, _ = parse_dt(end_val, end_params, tz_fallbacks, unresolved)
    if end is None and "DURATION" in fields_list:
        dur = parse_duration(fields_list["DURATION"][0][1])
        if dur is not None:
            end = start + dur
    if end is None or end < start:
        end = start + timedelta(days=1) if all_day else start

    def first_val(key: str) -> tuple[dict[str, str], str]:
        entries = fields_list.get(key)
        return entries[0] if entries else ({}, "")

    def text_of(key: str) -> str:
        return unescape_text(first_val(key)[1])

    def parse_optional_dt(key: str) -> datetime | None:
        if key not in fields_list:
            return None
        params, val = fields_list[key][0]
        dt, _ = parse_dt(val, params, tz_fallbacks, unresolved)
        return dt

    summary = text_of("SUMMARY").strip() or "(без названия)"
    raw_description = text_of("DESCRIPTION")
    description = strip_html(raw_description)
    location = text_of("LOCATION").strip()

    categories: list[str] = []
    for _, raw_cat in fields_list.get("CATEGORIES", []):
        for item in split_escaped_commas(raw_cat):
            cleaned = unescape_text(item).strip()
            if cleaned and cleaned not in categories:
                categories.append(cleaned)

    uid = first_val("UID")[1].strip()
    url = first_val("URL")[1].strip()
    if not uid:
        seed = "|".join([summary, start.isoformat(), location, url, ",".join(categories)])
        uid = f"{hashlib.sha1(seed.encode('utf-8')).hexdigest()[:16]}@lucy"

    rdates: list[tuple[datetime, bool]] = []
    for params, val in fields_list.get("RDATE", []):
        rdates.extend(parse_dt_list(val, params, tz_fallbacks, unresolved))

    exdates: list[tuple[datetime, bool]] = []
    for params, val in fields_list.get("EXDATE", []):
        exdates.extend(parse_dt_list(val, params, tz_fallbacks, unresolved))

    return CalendarEvent(
        uid=uid,
        summary=summary,
        description=description,
        link=find_link(url, location, raw_description),
        location=location,
        categories=categories,
        url=url,
        start=start,
        end=end,
        all_day=all_day,
        status=first_val("STATUS")[1].strip().upper(),
        rrule=first_val("RRULE")[1].strip(),
        rdates=rdates,
        exdates=exdates,
        recurrence_id=parse_optional_dt("RECURRENCE-ID"),
        dtstamp=parse_optional_dt("DTSTAMP"),
        last_modified=parse_optional_dt("LAST-MODIFIED"),
        sequence=first_val("SEQUENCE")[1].strip(),
    )


def classify(summary: str, categories: list[str]) -> str:
    text = f"{summary} {' '.join(categories)}".lower()

    def has(*words: str) -> bool:
        return any(w in text for w in words)

    if "closes" in text or "תאריך הגשה" in text:
        return "deadline"
    if "opens" in text or "פתיחת" in text:
        return "opening"
    if has("quiz", "exam", "тест", "экзамен", "контрольн", "מבחן", "בוחן"):
        return "quiz"
    if has("due", "deadline", "assign", "submission", "дедлайн", "срок", "задолж", "הגשה", "מטלה"):
        return "deadline"
    if has("lecture", "lesson", "class", "занят", "лекци", "урок", "семинар", "практик", "שיעור", "הרצאה", "תרגול"):
        return "lesson"
    return "event"


def find_link(*texts: str) -> str:
    for t in texts:
        m = re.search(r"https?://[^\s<>\"']+", t or "")
        if m:
            return m.group(0).rstrip(").,;")
    return ""


def event_json(ev: CalendarEvent) -> dict[str, object]:
    if ev.all_day:
        start_value = ev.start.strftime("%Y-%m-%d")
        end_value = ev.end.strftime("%Y-%m-%d")
    else:
        start_value = iso_z(ev.start)
        end_value = iso_z(ev.end)
    return {
        "uid": ev.uid,
        "title": ev.summary,
        "course": ev.categories[0] if ev.categories else "",
        "categories": ev.categories,
        "type": classify(ev.summary, ev.categories),
        "start": start_value,
        "end": end_value,
        "all_day": ev.all_day,
        "location": ev.location,
        "link": ev.link,
        "description": ev.description[:600],
        "recurring": bool(ev.rrule),
        "recurrence_id": iso_z(ev.recurrence_id) if ev.recurrence_id else None,
    }


def esc_text(value: str) -> str:
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\n")
        .replace("\n", "\\n")
    )


def fold_line(line: str) -> str:
    """Перенос строк iCal: не длиннее 75 октетов, продолжение с пробела."""
    out: list[str] = []
    cur = ""
    size = 0
    for ch in line:
        b = len(ch.encode("utf-8"))
        if size + b > 75:
            out.append(cur)
            cur, size = f" {ch}", 1 + b
        else:
            cur += ch
            size += b
    out.append(cur)
    return "\r\n".join(out)


def fmt_dt(value: datetime, all_day: bool = False) -> str:
    if all_day:
        return value.strftime("%Y%m%d")
    return value.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def dt_line(name: str, value: datetime, all_day: bool = False) -> str:
    if all_day:
        return f"{name};VALUE=DATE:{fmt_dt(value, True)}"
    return f"{name}:{fmt_dt(value)}"


def build_calendar(events: list[CalendarEvent]) -> str:
    stamp_dt = datetime.now(UTC)
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        f"PRODID:{PRODID}",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{esc_text(CALNAME)}",
        f"X-WR-CALDESC:{esc_text(CALDESC)}",
        f"REFRESH-INTERVAL;VALUE=DURATION:PT{REFRESH_HOURS}H",
        f"X-PUBLISHED-TTL:PT{REFRESH_HOURS}H",
    ]
    for ev in sorted(events, key=lambda e: (e.start, e.summary)):
        lines.append("BEGIN:VEVENT")
        lines.append(f"UID:{esc_text(ev.uid)}")
        lines.append(f"DTSTAMP:{fmt_dt(ev.dtstamp or stamp_dt)}")
        if ev.all_day:
            end = ev.end if ev.end > ev.start else ev.start + timedelta(days=1)
            lines.append(dt_line("DTSTART", ev.start, True))
            lines.append(dt_line("DTEND", end, True))
        else:
            lines.append(dt_line("DTSTART", ev.start))
            # RFC 5545: DTEND обязан быть позже DTSTART. Для мгновенного
            # события DTEND не пишем — такой VEVENT уже корректен.
            if ev.end > ev.start:
                lines.append(dt_line("DTEND", ev.end))
        lines.append(f"SUMMARY:{esc_text(ev.summary)}")
        if ev.description:
            lines.append(f"DESCRIPTION:{esc_text(ev.description)}")
        if ev.location:
            lines.append(f"LOCATION:{esc_text(ev.location)}")
        if ev.categories:
            lines.append(f"CATEGORIES:{','.join(esc_text(c) for c in ev.categories)}")
        if ev.url:
            lines.append(f"URL:{ev.url}")
        if ev.sequence:
            lines.append(f"SEQUENCE:{ev.sequence}")
        if ev.status:
            lines.append(f"STATUS:{ev.status}")
        if ev.last_modified:
            lines.append(dt_line("LAST-MODIFIED", ev.last_modified))
        if ev.rrule:
            lines.append(f"RRULE:{ev.rrule}")
        if ev.rdates:
            prefix = "RDATE;VALUE=DATE:" if ev.all_day else "RDATE:"
            lines.append(prefix + ",".join(fmt_dt(d, ev.all_day) for d, _ in ev.rdates))
        if ev.exdates:
            prefix = "EXDATE;VALUE=DATE:" if ev.all_day else "EXDATE:"
            lines.append(prefix + ",".join(fmt_dt(d, ev.all_day) for d, _ in ev.exdates))
        if ev.recurrence_id:
            lines.append(dt_line("RECURRENCE-ID", ev.recurrence_id, ev.all_day))
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return "\r\n".join(fold_line(line) for line in lines) + "\r\n"


EMPTY_CALENDAR = build_calendar([])


def write_calendar(events: list[CalendarEvent]) -> bool:
    """Записать календарь. Возвращает True, если файл реально изменился."""
    data = build_calendar(events)
    try:
        with open(CALENDAR_FILE, encoding="utf-8", newline="") as f:
            previous = f.read()
    except OSError:
        previous = ""

    # DTSTAMP каждого события меняется от запуска к запуску. Сравниваем
    # содержимое без него, чтобы подписчики не перекачивали тот же календарь.
    def canonical(value: str) -> str:
        return "\n".join(
            line for line in value.replace("\r\n", "\n").split("\n")
            if not line.startswith("DTSTAMP:")
        )

    if previous and canonical(previous) == canonical(data):
        return False
    _atomic_write(CALENDAR_FILE, data, newline="")
    return True


def ensure_calendar_exists() -> None:
    if not os.path.exists(CALENDAR_FILE):
        _atomic_write(CALENDAR_FILE, EMPTY_CALENDAR, newline="")


def load_previous_summary() -> dict:
    try:
        with open(SUMMARY_FILE, encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def json_event_span(event: dict) -> tuple[datetime | None, datetime | None]:
    """Границы события из summary.json -> (start, end) в UTC."""
    def parse(raw: str | None, is_end: bool) -> datetime | None:
        if not raw or not isinstance(raw, str):
            return None
        try:
            if len(raw) == 10:
                day = datetime.strptime(raw, "%Y-%m-%d").replace(tzinfo=UTC)
                return day + timedelta(days=1) if is_end else day
            return datetime.strptime(raw, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
        except ValueError:
            return None

    return parse(event.get("start"), False), parse(event.get("end"), True)


def filter_upcoming_json(events: list[dict], now: datetime) -> list[dict]:
    """Отсеять прошедшие события из ранее сохранённого summary."""
    horizon = now + timedelta(days=WINDOW_DAYS)
    out: list[dict] = []
    for event in events:
        if not isinstance(event, dict):
            continue
        start, end = json_event_span(event)
        if start is None:
            continue
        end = end or start
        if end >= now and start <= horizon:
            out.append(event)
    return sorted(out, key=lambda e: e.get("start", ""))


def occurrences(events: list[CalendarEvent], now: datetime, horizon: datetime) -> list[CalendarEvent]:
    """Развернуть повторяющиеся события в пределах окна для сводки."""
    overrides: dict[str, set[datetime]] = {}
    for ev in events:
        if ev.recurrence_id:
            overrides.setdefault(ev.uid, set()).add(ev.recurrence_id)

    out: list[CalendarEvent] = []
    for ev in events:
        if ev.recurrence_id:
            # Изменённый экземпляр серии — самостоятельное событие.
            if ev.end >= now and ev.start <= horizon:
                out.append(ev)
            continue
        if not ev.rrule or rrulestr is None:
            if ev.end >= now and ev.start <= horizon:
                out.append(ev)
            continue

        duration = ev.end - ev.start
        try:
            rule = rrulestr(ev.rrule, dtstart=ev.start)
        except ValueError:
            try:
                rule = rrulestr(ev.rrule, dtstart=ev.start.replace(tzinfo=None))
            except Exception:
                if ev.end >= now and ev.start <= horizon:
                    out.append(ev)
                continue
        except Exception:
            continue

        excluded = {dt.astimezone(UTC) for dt, _ in ev.exdates}
        excluded |= overrides.get(ev.uid, set())
        starts: list[datetime] = []
        try:
            starts.extend(rule.between(now - duration - timedelta(seconds=1), horizon, inc=True))
            starts.extend(dt for dt, _ in ev.rdates if now - duration <= dt <= horizon)
        except Exception:
            pass
        sorted_starts = sorted({s.astimezone(UTC) if s.tzinfo else s.replace(tzinfo=UTC) for s in starts})
        for start in sorted_starts[:MAX_OCCURRENCES]:
            if start in excluded:
                continue
            end = start + duration
            if end < now or start > horizon:
                continue
            out.append(
                replace(
                    ev,
                    start=start,
                    end=end,
                    uid=f"{ev.uid}#{start.strftime('%Y%m%dT%H%M%SZ')}",
                )
            )
    return sorted(out, key=lambda e: (e.start, e.summary))


def write_summary(result: dict) -> None:
    payload = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    _atomic_write(SUMMARY_FILE, payload, newline="\n")


def _cron_number(token: str, names: dict[str, int] | None) -> int | None:
    if token.isdigit():
        return int(token)
    if names is not None:
        return names.get(token.lower())
    return None


def _valid_cron_field(field_str: str, bounds: tuple[int, int], names: dict[str, int] | None) -> bool:
    for part in field_str.split(","):
        if not part:
            return False
        pieces = part.split("/")
        if len(pieces) > 2:
            return False
        if len(pieces) == 2 and (not pieces[1].isdigit() or int(pieces[1]) == 0):
            return False
        base = pieces[0]
        if base == "*":
            continue
        m = re.fullmatch(r"([A-Za-z0-9]+)-([A-Za-z0-9]+)", base)
        if m:
            a = _cron_number(m.group(1), names)
            b = _cron_number(m.group(2), names)
            if a is None or b is None or a > b or a < bounds[0] or b > bounds[1]:
                return False
            continue
        val = _cron_number(base, names)
        if val is None or val < bounds[0] or val > bounds[1]:
            return False
    return True


def is_valid_cron(expr: str) -> bool:
    """Строгая проверка 5-польного cron-выражения."""
    parts = str(expr or "").strip().split()
    if len(parts) != 5:
        return False
    return all(_valid_cron_field(part, CRON_RANGES[i], CRON_NAMES[i]) for i, part in enumerate(parts))


def update_workflow_cron(expr: str, path: str = WORKFLOW_FILE) -> bool:
    """Обновляет `- cron: '...'` в файле workflow. Возвращает True при успешном изменении."""
    cron = " ".join(str(expr or "").strip().split())
    if not is_valid_cron(cron):
        print(f"::warning::Некорректное cron-выражение: {cron!r} — расписание не изменено")
        return False
    with open(path, encoding="utf-8") as f:
        src = f.read()
    out, count = re.subn(
        r"(- cron: ')[^']*(')",
        lambda m: f"{m.group(1)}{cron}{m.group(2)}",
        src,
        count=1,
    )
    if not count:
        print("::warning::В workflow не найден блок schedule cron")
        return False
    if out != src:
        _atomic_write(path, out, newline="\n")
    print(f"Cron-расписание обновлено: {cron}")
    return True


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args and args[0] == "--update-cron":
        cron_expr = args[1] if len(args) > 1 else ""
        wf_path = args[2] if len(args) > 2 else WORKFLOW_FILE
        update_workflow_cron(cron_expr, wf_path)
        return 0

    url = os.environ.get("MOODLE_ICS_URL", "").strip()
    now = datetime.now(UTC)
    checked_at = iso_z(now)
    prev = load_previous_summary()
    prev_events = filter_upcoming_json(prev.get("events", []), now)
    result = {
        "status": "not_configured",
        "message": "",
        "checked_at": checked_at,
        "updated_at": prev.get("updated_at"),
        "source_host": prev.get("source_host", ""),
        "event_count": prev.get("event_count", 0),
        "upcoming_count": len(prev_events),
        "window_days": WINDOW_DAYS,
        "refresh_interval_hours": REFRESH_HOURS,
        "events": prev_events,
    }

    if not url:
        result["message"] = (
            "Ссылка Moodle не задана. Добавьте секрет MOODLE_ICS_URL в "
            "Settings -> Secrets and variables -> Actions -> Secrets."
        )
        ensure_calendar_exists()
        write_summary(result)
        print(f"[lucy] not_configured: {result['message']}")
        return 0

    try:
        text = fetch_ics(url)
        unfolded = unfold(text)
        if not re.search(r"(?im)^BEGIN:VCALENDAR\s*$", unfolded):
            raise ValueError("ответ не похож на iCal-файл (нет BEGIN:VCALENDAR) — проверьте ссылку экспорта")
        events, stats = parse_calendar(unfolded, unfolded=True)
        if stats.source_events and not stats.parsed_events and not stats.cancelled_events:
            raise ValueError(
                f"в ответе {stats.source_events} событий, но ни одно не удалось разобрать — "
                "календарь оставлен без изменений"
            )
        changed = write_calendar(events)
        upcoming = occurrences(events, now, now + timedelta(days=WINDOW_DAYS))
        warnings: list[str] = []
        if stats.skipped_events:
            warnings.append(f"пропущено событий без корректной даты: {stats.skipped_events}")
        if stats.cancelled_events:
            warnings.append(f"отменённых событий: {stats.cancelled_events}")
        if stats.unresolved_timezones:
            warnings.append(
                f"не найдены часовые пояса: {', '.join(stats.unresolved_timezones[:5])} (время считано как UTC)"
            )
        message = f"Синхронизировано: {len(events)} событий, {len(upcoming)} в ближайшие {WINDOW_DAYS} дней."
        if warnings:
            message += f" {'; '.join(warnings)}."
        result.update(
            status="ok",
            message=message,
            updated_at=checked_at,
            source_host=urllib.parse.urlsplit(url).hostname or "",
            event_count=len(events),
            upcoming_count=len(upcoming),
            calendar_changed=changed,
            events=[event_json(e) for e in upcoming],
        )
        print(f"[lucy] ok: {message}")
    except Exception as exc:
        # При сбое не трогаем ранее опубликованный calendar.ics: лучше
        # показывать слегка устаревшие данные, чем пустую подписку.
        safe_err = sanitize_error(exc, url)
        result["status"] = "error"
        result["message"] = f"Не удалось синхронизировать календарь: {safe_err}"
        ensure_calendar_exists()
        write_summary(result)
        print(f"[lucy] error: {result['message']}")
        return 1

    write_summary(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
