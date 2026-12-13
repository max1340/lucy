# -*- coding: utf-8 -*-
"""Регрессионные тесты разбора и генерации iCal для Lucy."""

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import sync  # noqa: E402

UTC = timezone.utc

SOURCE = """\
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//EN
BEGIN:VTIMEZONE
TZID:Asia/Jerusalem
BEGIN:STANDARD
DTSTART:19700101T000000
TZOFFSETFROM:+0300
TZOFFSETTO:+0200
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:19700101T000000
TZOFFSETFROM:+0200
TZOFFSETTO:+0300
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:timed@test
DTSTAMP:20261201T120000Z
DTSTART;TZID=Asia/Jerusalem:20261214T120000
DTEND;TZID=Asia/Jerusalem:20261214T140000
SUMMARY:Лекция
DESCRIPTION:<p>Текст</p><a href="https://moodle.example.com/mod/1">Материал</a>
LOCATION:Корпус 2
CATEGORIES:72153-Биология\\, продвинутая,32100-Химия
END:VEVENT
BEGIN:VEVENT
UID:instant@test
DTSTAMP:20261201T120000Z
DTSTART:20261215T215900Z
DTEND:20261215T215900Z
SUMMARY:Мгновенное событие
END:VEVENT
BEGIN:VEVENT
UID:allday@test
DTSTAMP:20261201T120000Z
DTSTART;VALUE=DATE:20261216
DTEND;VALUE=DATE:20261219
SUMMARY:Конференция
END:VEVENT
BEGIN:VEVENT
UID:weekly@test
DTSTAMP:20261201T120000Z
DTSTART:20261217T100000Z
DTEND:20261217T113000Z
RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=5
EXDATE:20261231T100000Z
SUMMARY:Семинар
END:VEVENT
BEGIN:VEVENT
UID:cancelled@test
DTSTAMP:20261201T120000Z
DTSTART:20261218T100000Z
DTEND:20261218T110000Z
STATUS:CANCELLED
SUMMARY:Отмена
END:VEVENT
BEGIN:VEVENT
UID:duration@test
DTSTAMP:20261201T120000Z
DTSTART:20261219T090000Z
DURATION:PT2H30M
SUMMARY:С DURATION
END:VEVENT
END:VCALENDAR
"""

BAD_SOURCE = """\
BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:broken@test
SUMMARY:Без даты
END:VEVENT
END:VCALENDAR
"""


class ParseTests(unittest.TestCase):
    def setUp(self):
        self.events, self.stats = sync.parse_calendar(SOURCE)
        self.by_uid = {event["uid"]: event for event in self.events}

    def test_cancelled_event_is_skipped(self):
        self.assertNotIn("cancelled@test", self.by_uid)
        self.assertEqual(self.stats["cancelled_events"], 1)

    def test_timezone_is_converted(self):
        self.assertEqual(sync.iso_z(self.by_uid["timed@test"]["start"]), "2026-12-14T10:00:00Z")

    def test_escaped_comma_in_categories(self):
        self.assertEqual(
            self.by_uid["timed@test"]["categories"][0],
            "72153-Биология, продвинутая",
        )
        self.assertEqual(self.by_uid["timed@test"]["categories"][1], "32100-Химия")

    def test_link_is_extracted_before_html_stripping(self):
        self.assertEqual(self.by_uid["timed@test"]["link"], "https://moodle.example.com/mod/1")

    def test_duration_is_applied(self):
        event = self.by_uid["duration@test"]
        self.assertEqual(sync.iso_z(event["end"]), "2026-12-19T11:30:00Z")

    def test_recurrence_is_expanded_and_exdate_respected(self):
        upcoming = sync.occurrences(self.events, datetime(2026, 12, 13, tzinfo=UTC),
                                    datetime(2026, 12, 31, 23, 59, tzinfo=UTC))
        weekly = [event for event in upcoming if event["uid"].startswith("weekly@test#")]
        self.assertEqual(len(weekly), 2)
        self.assertFalse(any("20261231" in event["uid"] for event in weekly))


class CalendarOutputTests(unittest.TestCase):
    def setUp(self):
        self.events, _ = sync.parse_calendar(SOURCE)
        self.ics = sync.build_calendar(self.events)

    def test_instant_event_has_no_dtend(self):
        chunk = self.ics.split("UID:instant@test", 1)[1].split("END:VEVENT", 1)[0]
        self.assertNotIn("DTEND", chunk)

    def test_all_day_is_date_only(self):
        self.assertIn("DTSTART;VALUE=DATE:20261216", self.ics)
        self.assertIn("DTEND;VALUE=DATE:20261219", self.ics)

    def test_refresh_interval_present(self):
        self.assertIn("REFRESH-INTERVAL;VALUE=DURATION:PT6H", self.ics)
        self.assertIn("X-PUBLISHED-TTL:PT6H", self.ics)

    def test_rrule_and_exdate_are_preserved(self):
        self.assertIn("RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=5", self.ics)
        self.assertIn("EXDATE:20261231T100000Z", self.ics)

    def test_categories_are_escaped(self):
        self.assertIn("CATEGORIES:72153-Биология\\, продвинутая,32100-Химия", self.ics)


class SummaryJsonTests(unittest.TestCase):
    def test_all_day_json_uses_dates(self):
        events, _ = sync.parse_calendar(SOURCE)
        event = next(item for item in events if item["uid"] == "allday@test")
        data = sync.event_json(event)
        self.assertTrue(data["all_day"])
        self.assertEqual(data["start"], "2026-12-16")
        self.assertEqual(data["end"], "2026-12-19")


class FailureSafetyTests(unittest.TestCase):
    def test_empty_parse_keeps_previous_calendar(self):
        with tempfile.TemporaryDirectory() as tmp:
            old_cwd = os.getcwd()
            os.chdir(tmp)
            try:
                with open(sync.CALENDAR_FILE, "w", encoding="utf-8", newline="") as f:
                    f.write(sync.EMPTY_CALENDAR)
                with open(sync.CALENDAR_FILE, encoding="utf-8", newline="") as f:
                    before = f.read()
                with mock.patch.object(sync, "fetch_ics", return_value=BAD_SOURCE), \
                        mock.patch.dict(os.environ, {"MOODLE_ICS_URL": "https://example.com/x.ics"}):
                    code = sync.main()
                with open(sync.CALENDAR_FILE, encoding="utf-8", newline="") as f:
                    after = f.read()
                with open(sync.SUMMARY_FILE, encoding="utf-8") as f:
                    summary = json.load(f)
                self.assertEqual(code, 1)
                self.assertEqual(before, after)
                self.assertEqual(summary["status"], "error")
            finally:
                os.chdir(old_cwd)

    def test_not_configured_message_has_no_authenticated_url(self):
        with tempfile.TemporaryDirectory() as tmp:
            old_cwd = os.getcwd()
            os.chdir(tmp)
            try:
                with mock.patch.dict(os.environ, {"MOODLE_ICS_URL": ""}):
                    code = sync.main()
                with open(sync.SUMMARY_FILE, encoding="utf-8") as f:
                    summary = json.load(f)
                self.assertEqual(code, 0)
                self.assertEqual(summary["status"], "not_configured")
                self.assertNotIn("authtoken", json.dumps(summary))
            finally:
                os.chdir(old_cwd)


if __name__ == "__main__":
    unittest.main(verbosity=2)
