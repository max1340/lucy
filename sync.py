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

import hashlib
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import date, datetime, time, timedelta, timezone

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
CALNAME = "Moodle (Lucy)"
CALDESC = "Занятия, дедлайны и объявления из Moodle"
PRODID = "-//Lucy//Moodle Calendar Sync//RU"
UTC = timezone.utc

# Консоль Windows может быть в cp1251; не падаем на кириллице и стрелках.
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

EMPTY_CALENDAR = (
    "BEGIN:VCALENDAR\r\n"
    "VERSION:2.0\r\n"
    "PRODID:" + PRODID + "\r\n"
    "CALSCALE:GREGORIAN\r\n"
    "METHOD:PUBLISH\r\n"
    "X-WR-CALNAME:" + CALNAME + "\r\n"
    "X-WR-CALDESC:" + CALDESC + "\r\n"
    "REFRESH-INTERVAL;VALUE=DURATION:PT" + str(REFRESH_HOURS) + "H\r\n"
    "X-PUBLISHED-TTL:PT" + str(REFRESH_HOURS) + "H\r\n"
    "END:VCALENDAR\r\n"
)


def iso_z(dt):
    """datetime -> строка ISO 8601 в UTC, например 2026-12-13T09:00:00Z."""
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def fetch_ics(url):
    scheme = urllib.parse.urlsplit(url).scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError("поддерживаются только ссылки http(s)://")
    req = urllib.request.Request(
        url, headers={"User-Agent": "Mozilla/5.0 (compatible; LucyCalendarSync/1.1)"}
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = resp.read()
    return raw.decode("utf-8-sig", errors="replace")


def unfold(text):
    """iCal: нормализуем переводы строк и склеиваем перенесённые строки."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"\n[ \t]", "", text)


def split_unquoted(s, sep):
    """Разбить строку по разделителю, игнорируя разделители в кавычках."""
    parts, buf, quoted = [], [], False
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


def split_escaped_commas(s):
    """CATEGORIES: запятая с обратным слэшем — часть значения, а не разделитель."""
    parts, buf, i = [], [], 0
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


def parse_property(line):
    """'NAME;PARAM=V:value' -> (NAME, {PARAM: V}, value) или None."""
    parts = split_unquoted(line, ":")
    if len(parts) < 2:
        return None
    head = parts[0]
    value = ":".join(parts[1:])
    head_parts = split_unquoted(head, ";")
    name = head_parts[0].strip().upper()
    params = {}
    for p in head_parts[1:]:
        k, _, v = p.partition("=")
        if k:
            params[k.strip().upper()] = v.strip().strip('"')
    return name, params, value


def unescape_text(value):
    """Обратные экранирования iCal: \\n, \\,, \\;, \\\\."""
    return re.sub(
        r"\\([nN,;\\])",
        lambda m: "\n" if m.group(1) in ("n", "N") else m.group(1),
        value,
    )


def strip_html(text):
    """Moodle кладёт HTML в DESCRIPTION — оставляем только текст."""
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</(p|div|li|tr|h[1-6])>", "\n", text)
    text = re.sub(r"<[^>]*>", "", text)
    text = html.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def parse_duration(value):
    m = re.fullmatch(
        r"([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?",
        value.strip(),
    )
    if not m:
        return None
    sign = -1 if m.group(1) == "-" else 1
    weeks, days, hours, minutes, seconds = (int(g or 0) for g in m.groups()[1:])
    return sign * timedelta(weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds)


def parse_utc_offset(value):
    m = re.fullmatch(r"([+-])(\d{2})(\d{2})(\d{2})?", value.strip())
    if not m:
        return None
    sign = 1 if m.group(1) == "+" else -1
    return timezone(sign * timedelta(hours=int(m.group(2)), minutes=int(m.group(3)), seconds=int(m.group(4) or 0)))


def parse_dt(value, params, tz_fallbacks, unresolved=None):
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


def parse_dt_list(value, params, tz_fallbacks, unresolved=None):
    out = []
    for part in split_unquoted(value, ","):
        dt, all_day = parse_dt(part, params, tz_fallbacks, unresolved)
        if dt is not None:
            out.append((dt, all_day))
    return out


def parse_calendar(text):
    """Разбор VCALENDAR -> (события, статистика). Порядок VTIMEZONE не важен."""
    raw_events = []
    tz_fallbacks = {}
    stack = []
    current = None
    current_tzid = None
    total_vevents = 0
    for line in unfold(text).split("\n"):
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

    events = []
    cancelled = 0
    skipped = 0
    unresolved = set()
    for props in raw_events:
        ev = build_event(props, tz_fallbacks, unresolved)
        if ev is None:
            skipped += 1
            continue
        if ev["status"] == "CANCELLED":
            cancelled += 1
            continue
        events.append(ev)
    return events, {
        "source_events": total_vevents,
        "parsed_events": len(events),
        "skipped_events": skipped,
        "cancelled_events": cancelled,
        "unresolved_timezones": sorted(unresolved),
    }


def build_event(props, tz_fallbacks, unresolved=None):
    fields = {}
    for name, params, value in props:
        fields.setdefault(name, (params, value))
    if "DTSTART" not in fields:
        return None
    start, all_day = parse_dt(fields["DTSTART"][1], fields["DTSTART"][0], tz_fallbacks, unresolved)
    if start is None:
        return None
    end = None
    if "DTEND" in fields:
        end, _ = parse_dt(fields["DTEND"][1], fields["DTEND"][0], tz_fallbacks, unresolved)
    if end is None and "DURATION" in fields:
        dur = parse_duration(fields["DURATION"][1])
        if dur is not None:
            end = start + dur
    if end is None or end < start:
        end = start + timedelta(days=1) if all_day else start

    def text_of(key):
        return unescape_text(fields.get(key, ({}, ""))[1])

    summary = text_of("SUMMARY").strip() or "(без названия)"
    raw_description = text_of("DESCRIPTION")
    description = strip_html(raw_description)
    location = text_of("LOCATION").strip()
    raw_categories = fields.get("CATEGORIES", ({}, ""))[1]
    categories = [
        unescape_text(c).strip()
        for c in split_escaped_commas(raw_categories)
        if c.strip()
    ]
    uid = fields.get("UID", ({}, ""))[1].strip()
    url = fields.get("URL", ({}, ""))[1].strip()
    if not uid:
        seed = "|".join(
            [summary, start.isoformat(), location, url, ",".join(categories)]
        )
        uid = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:16] + "@lucy"

    status = fields.get("STATUS", ({}, ""))[1].strip().upper()
    rr = fields.get("RRULE", ({}, ""))[1].strip()
    rdates = parse_dt_list(fields["RDATE"][1], fields["RDATE"][0], tz_fallbacks, unresolved) if "RDATE" in fields else []
    exdates = parse_dt_list(fields["EXDATE"][1], fields["EXDATE"][0], tz_fallbacks, unresolved) if "EXDATE" in fields else []
    recurrence_id = None
    if "RECURRENCE-ID" in fields:
        rid, _ = parse_dt(fields["RECURRENCE-ID"][1], fields["RECURRENCE-ID"][0], tz_fallbacks, unresolved)
        recurrence_id = rid
    dtstamp = None
    if "DTSTAMP" in fields:
        dtstamp, _ = parse_dt(fields["DTSTAMP"][1], fields["DTSTAMP"][0], tz_fallbacks, unresolved)
    last_modified = None
    if "LAST-MODIFIED" in fields:
        last_modified, _ = parse_dt(fields["LAST-MODIFIED"][1], fields["LAST-MODIFIED"][0], tz_fallbacks, unresolved)
    sequence = fields.get("SEQUENCE", ({}, ""))[1].strip()
    return {
        "uid": uid,
        "summary": summary,
        "description": description,
        "link": find_link(url, location, raw_description),
        "location": location,
        "categories": categories,
        "url": url,
        "start": start,
        "end": end,
        "all_day": all_day,
        "status": status,
        "rrule": rr,
        "rdates": rdates,
        "exdates": exdates,
        "recurrence_id": recurrence_id,
        "dtstamp": dtstamp,
        "last_modified": last_modified,
        "sequence": sequence,
    }


def classify(summary, categories):
    text = (summary + " " + " ".join(categories)).lower()

    def has(*words):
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


def find_link(*texts):
    for t in texts:
        m = re.search(r"https?://[^\s<>\"']+", t or "")
        if m:
            return m.group(0).rstrip(").,;")
    return ""


def event_json(ev):
    if ev["all_day"]:
        start_value = ev["start"].strftime("%Y-%m-%d")
        end_value = ev["end"].strftime("%Y-%m-%d")
    else:
        start_value = iso_z(ev["start"])
        end_value = iso_z(ev["end"])
    return {
        "uid": ev["uid"],
        "title": ev["summary"],
        "course": ev["categories"][0] if ev["categories"] else "",
        "categories": ev["categories"],
        "type": classify(ev["summary"], ev["categories"]),
        "start": start_value,
        "end": end_value,
        "all_day": ev["all_day"],
        "location": ev["location"],
        "link": ev["link"],
        "description": ev["description"][:600],
        "recurring": bool(ev["rrule"]),
        "recurrence_id": iso_z(ev["recurrence_id"]) if ev["recurrence_id"] else None,
    }


def esc_text(value):
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\n")
        .replace("\n", "\\n")
    )


def fold_line(line):
    """Перенос строк iCal: не длиннее 75 октетов, продолжение с пробела."""
    out, cur, size = [], "", 0
    for ch in line:
        b = len(ch.encode("utf-8"))
        if size + b > 75:
            out.append(cur)
            cur, size = " " + ch, 1 + b
        else:
            cur += ch
            size += b
    out.append(cur)
    return "\r\n".join(out)


def fmt_dt(value, all_day=False):
    if all_day:
        return value.strftime("%Y%m%d")
    return value.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def dt_line(name, value, all_day=False):
    if all_day:
        return name + ";VALUE=DATE:" + fmt_dt(value, True)
    return name + ":" + fmt_dt(value)


def build_calendar(events):
    stamp_dt = datetime.now(UTC)
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:" + PRODID,
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:" + esc_text(CALNAME),
        "X-WR-CALDESC:" + esc_text(CALDESC),
        "REFRESH-INTERVAL;VALUE=DURATION:PT%dH" % REFRESH_HOURS,
        "X-PUBLISHED-TTL:PT%dH" % REFRESH_HOURS,
    ]
    for ev in sorted(events, key=lambda e: (e["start"], e["summary"])):
        lines.append("BEGIN:VEVENT")
        lines.append("UID:" + esc_text(ev["uid"]))
        lines.append("DTSTAMP:" + fmt_dt(ev["dtstamp"] or stamp_dt))
        if ev["all_day"]:
            end = ev["end"]
            if end <= ev["start"]:
                end = ev["start"] + timedelta(days=1)
            lines.append(dt_line("DTSTART", ev["start"], True))
            lines.append(dt_line("DTEND", end, True))
        else:
            lines.append(dt_line("DTSTART", ev["start"]))
            # RFC 5545: DTEND обязан быть позже DTSTART. Для мгновенного
            # события DTEND не пишем — такой VEVENT уже корректен.
            if ev["end"] > ev["start"]:
                lines.append(dt_line("DTEND", ev["end"]))
        lines.append("SUMMARY:" + esc_text(ev["summary"]))
        if ev["description"]:
            lines.append("DESCRIPTION:" + esc_text(ev["description"]))
        if ev["location"]:
            lines.append("LOCATION:" + esc_text(ev["location"]))
        if ev["categories"]:
            lines.append("CATEGORIES:" + ",".join(esc_text(c) for c in ev["categories"]))
        if ev["url"]:
            lines.append("URL:" + ev["url"])
        if ev["sequence"]:
            lines.append("SEQUENCE:" + ev["sequence"])
        if ev["status"]:
            lines.append("STATUS:" + ev["status"])
        if ev["last_modified"]:
            lines.append(dt_line("LAST-MODIFIED", ev["last_modified"]))
        if ev["rrule"]:
            lines.append("RRULE:" + ev["rrule"])
        if ev["rdates"]:
            lines.append(
                ("RDATE;VALUE=DATE:" if ev["all_day"] else "RDATE:")
                + ",".join(fmt_dt(d, ev["all_day"]) for d, _ in ev["rdates"])
            )
        if ev["exdates"]:
            lines.append(
                "EXDATE" + (";VALUE=DATE" if ev["all_day"] else "")
                + ":"
                + ",".join(fmt_dt(d, ev["all_day"]) for d, _ in ev["exdates"])
            )
        if ev["recurrence_id"]:
            lines.append(dt_line("RECURRENCE-ID", ev["recurrence_id"], ev["all_day"]))
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return "\r\n".join(fold_line(line) for line in lines) + "\r\n"


def write_calendar(events):
    """Записать календарь. Возвращает True, если файл реально изменился."""
    data = build_calendar(events)
    previous = ""
    try:
        with open(CALENDAR_FILE, encoding="utf-8", newline="") as f:
            previous = f.read()
    except OSError:
        previous = ""
    # DTSTAMP каждого события меняется от запуска к запуску. Сравниваем
    # содержимое без него, чтобы подписчики не перекачивали тот же календарь.
    def canonical(value):
        return "\n".join(
            line for line in value.replace("\r\n", "\n").split("\n")
            if not line.startswith("DTSTAMP:")
        )

    if previous and canonical(previous) == canonical(data):
        return False
    with open(CALENDAR_FILE, "w", encoding="utf-8", newline="") as f:
        f.write(data)
    return True


def ensure_calendar_exists():
    if not os.path.exists(CALENDAR_FILE):
        with open(CALENDAR_FILE, "w", encoding="utf-8", newline="") as f:
            f.write(EMPTY_CALENDAR)


def load_previous_summary():
    try:
        with open(SUMMARY_FILE, encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def json_event_span(event):
    """Границы события из summary.json -> (start, end) в UTC."""
    def parse(raw, is_end):
        if not raw:
            return None
        if len(raw) == 10:
            day = datetime.strptime(raw, "%Y-%m-%d").replace(tzinfo=UTC)
            return day + timedelta(days=1) if is_end else day
        try:
            return datetime.strptime(raw, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
        except ValueError:
            return None

    return parse(event.get("start"), False), parse(event.get("end"), True)


def filter_upcoming_json(events, now):
    """Отсеять прошедшие события из ранее сохранённого summary."""
    horizon = now + timedelta(days=WINDOW_DAYS)
    out = []
    for event in events:
        start, end = json_event_span(event)
        if start is None:
            continue
        end = end or start
        if end >= now and start <= horizon:
            out.append(event)
    return sorted(out, key=lambda e: e.get("start", ""))


def occurrences(events, now, horizon):
    """Развернуть повторяющиеся события в пределах окна для сводки."""
    overrides = {}
    for ev in events:
        if ev["recurrence_id"]:
            overrides.setdefault(ev["uid"], set()).add(ev["recurrence_id"])

    out = []
    for ev in events:
        if ev["recurrence_id"]:
            # Изменённый экземпляр серии — самостоятельное событие.
            if ev["end"] >= now and ev["start"] <= horizon:
                out.append(ev)
            continue
        if not ev["rrule"] or rrulestr is None:
            if ev["end"] >= now and ev["start"] <= horizon:
                out.append(ev)
            continue

        duration = ev["end"] - ev["start"]
        try:
            rule = rrulestr(ev["rrule"], dtstart=ev["start"])
        except ValueError:
            try:
                rule = rrulestr(ev["rrule"], dtstart=ev["start"].replace(tzinfo=None))
            except Exception:
                if ev["end"] >= now and ev["start"] <= horizon:
                    out.append(ev)
                continue
        except Exception:
            continue

        excluded = {dt.astimezone(UTC) for dt, _ in ev["exdates"]}
        excluded |= overrides.get(ev["uid"], set())
        starts = []
        try:
            starts.extend(rule.between(now - duration - timedelta(seconds=1), horizon, inc=True))
            starts.extend(dt for dt, _ in ev["rdates"] if now - duration <= dt <= horizon)
        except Exception:
            pass
        starts = sorted({s.astimezone(UTC) if s.tzinfo else s.replace(tzinfo=UTC) for s in starts})
        for start in starts[:MAX_OCCURRENCES]:
            if start in excluded:
                continue
            end = start + duration
            if end < now or start > horizon:
                continue
            occurrence = dict(ev)
            occurrence["start"] = start
            occurrence["end"] = end
            occurrence["uid"] = ev["uid"] + "#" + start.strftime("%Y%m%dT%H%M%SZ")
            out.append(occurrence)
    return sorted(out, key=lambda e: (e["start"], e["summary"]))


def write_summary(result):
    with open(SUMMARY_FILE, "w", encoding="utf-8", newline="\n") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
        f.write("\n")


def main():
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
        print("[lucy] not_configured: " + result["message"])
        return 0

    try:
        text = fetch_ics(url)
        unfolded = unfold(text)
        if not re.search(r"(?im)^BEGIN:VCALENDAR\s*$", unfolded):
            raise ValueError("ответ не похож на iCal-файл (нет BEGIN:VCALENDAR) — проверьте ссылку экспорта")
        events, stats = parse_calendar(text)
        if stats["source_events"] and not stats["parsed_events"] and not stats["cancelled_events"]:
            raise ValueError(
                "в ответе %d событий, но ни одно не удалось разобрать — "
                "календарь оставлен без изменений" % stats["source_events"]
            )
        changed = write_calendar(events)
        upcoming = occurrences(events, now, now + timedelta(days=WINDOW_DAYS))
        warnings = []
        if stats["skipped_events"]:
            warnings.append("пропущено событий без корректной даты: %d" % stats["skipped_events"])
        if stats["cancelled_events"]:
            warnings.append("отменённых событий: %d" % stats["cancelled_events"])
        if stats["unresolved_timezones"]:
            warnings.append(
                "не найдены часовые пояса: %s (время считано как UTC)"
                % ", ".join(stats["unresolved_timezones"][:5])
            )
        message = "Синхронизировано: %d событий, %d в ближайшие %d дней." % (
            len(events), len(upcoming), WINDOW_DAYS
        )
        if warnings:
            message += " " + "; ".join(warnings) + "."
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
        print("[lucy] ok: " + message)
    except Exception as exc:
        # При сбое не трогаем ранее опубликованный calendar.ics: лучше
        # показывать slightly устаревшие данные, чем пустую подписку.
        result["status"] = "error"
        result["message"] = "Не удалось синхронизировать календарь: %s" % exc
        ensure_calendar_exists()
        write_summary(result)
        print("[lucy] error: " + result["message"])
        return 1

    write_summary(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
