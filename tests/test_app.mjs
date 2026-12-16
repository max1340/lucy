import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  countdownText,
  normalizeEvent,
  pluralEvents,
  splitCourse,
  visibleEvents,
} from '../js/events.js';
import { parseICS } from '../js/ics-parser.js';
import { isValidCron, validateMoodleUrl } from '../js/github.js';

describe('isValidCron', () => {
  it('accepts valid 5-field cron expressions', () => {
    for (const expr of [
      '7 */6 * * *',
      '0 8 * * MON-FRI',
      '*/15 9-17 1,15 * 1-5',
    ]) {
      assert.equal(isValidCron(expr), true, `expected valid: ${expr}`);
    }
  });

  it('rejects invalid cron expressions', () => {
    for (const expr of [
      '99 99 * * *',
      '0 0 * *',
      'foo bar baz qux quux',
      '0 */0 * * *',
      '',
    ]) {
      assert.equal(isValidCron(expr), false, `expected invalid: ${expr}`);
    }
  });
});

describe('validateMoodleUrl', () => {
  it('handles required and optional empty values', () => {
    assert.equal(validateMoodleUrl(''), '');
    assert.notEqual(validateMoodleUrl('', { required: true }), '');
  });

  it('accepts http and https URLs', () => {
    assert.equal(validateMoodleUrl('http://moodle.example.com/cal.ics'), '');
    assert.equal(validateMoodleUrl('https://moodle.example.com/cal.ics', { required: true }), '');
  });

  it('rejects non-http(s) protocols', () => {
    assert.notEqual(validateMoodleUrl('ftp://moodle.example.com/cal.ics'), '');
    assert.notEqual(validateMoodleUrl('javascript:alert(1)'), '');
  });
});

describe('normalizeEvent', () => {
  it('trusts raw.type from server even when title has no matching keyword', () => {
    const ev = normalizeEvent({
      uid: 'u1',
      title: 'Обычная встреча',
      type: 'quiz',
      start: '2026-12-16T10:00:00Z',
      end: '2026-12-16T11:00:00Z',
    });
    assert.ok(ev);
    assert.equal(ev.type, 'quiz');
  });

  it('normalizes all-day events and ensures end > start', () => {
    const ev = normalizeEvent({
      uid: 'allday-1',
      title: 'Сессия',
      all_day: true,
      start: '2026-12-16',
      end: '2026-12-16',
    });
    assert.ok(ev);
    assert.equal(ev.allDay, true);
    assert.ok(ev.start instanceof Date);
    assert.ok(ev.end instanceof Date);
    assert.equal(ev.end.getTime() - ev.start.getTime(), 86400000);
  });

  it('normalizes timed events and clamps end >= start', () => {
    const ev = normalizeEvent({
      uid: 'timed-1',
      title: 'Лекция по алгоритмам',
      all_day: false,
      start: '2026-12-16T12:00:00Z',
      end: '2026-12-16T11:00:00Z',
    });
    assert.ok(ev);
    assert.equal(ev.allDay, false);
    assert.equal(ev.type, 'lesson');
    assert.equal(ev.start.toISOString(), '2026-12-16T12:00:00.000Z');
    assert.equal(ev.end.toISOString(), '2026-12-16T12:00:00.000Z');
  });

  it('returns null on invalid start date', () => {
    assert.equal(normalizeEvent({ title: 'Bad timed', start: 'not-a-date' }), null);
    assert.equal(normalizeEvent({ title: 'Bad all-day', all_day: true, start: 'not-a-date' }), null);
    assert.equal(normalizeEvent(null), null);
  });
});

describe('splitCourse', () => {
  it('extracts numeric code and course name', () => {
    assert.deepEqual(splitCourse('80125-מתמטיקה למדעים 1'), {
      code: '80125',
      name: 'מתמטיקה למדעים 1',
    });
  });

  it('returns empty code when no numeric prefix is present', () => {
    assert.deepEqual(splitCourse('Математика для науки'), {
      code: '',
      name: 'Математика для науки',
    });
    assert.deepEqual(splitCourse('CS-Введение'), {
      code: '',
      name: 'CS-Введение',
    });
  });
});

describe('countdownText', () => {
  const now = new Date(2026, 11, 16, 10, 0, 0);

  it('formats all-day today and tomorrow', () => {
    assert.equal(
      countdownText({ allDay: true, start: new Date(2026, 11, 16), end: new Date(2026, 11, 17) }, now),
      'сегодня',
    );
    assert.equal(
      countdownText({ allDay: true, start: new Date(2026, 11, 17), end: new Date(2026, 11, 18) }, now),
      'завтра',
    );
  });

  it('formats ongoing timed events', () => {
    assert.equal(
      countdownText(
        { allDay: false, start: new Date(2026, 11, 16, 9, 30), end: new Date(2026, 11, 16, 10, 30) },
        now,
      ),
      'идёт сейчас',
    );
  });

  it('formats minutes, hours+minutes, and days', () => {
    assert.equal(
      countdownText(
        { allDay: false, start: new Date(2026, 11, 16, 10, 25), end: new Date(2026, 11, 16, 11, 0) },
        now,
      ),
      'через 25 мин',
    );
    assert.equal(
      countdownText(
        { allDay: false, start: new Date(2026, 11, 16, 12, 30), end: new Date(2026, 11, 16, 13, 30) },
        now,
      ),
      'через 2 ч 30 мин',
    );
    assert.equal(
      countdownText(
        { allDay: false, start: new Date(2026, 11, 19, 10, 0), end: new Date(2026, 11, 19, 11, 0) },
        now,
      ),
      'через 3 дн.',
    );
  });
});

describe('pluralEvents', () => {
  it('selects correct Russian plural forms', () => {
    assert.equal(pluralEvents(1), 'событие');
    assert.equal(pluralEvents(2), 'события');
    assert.equal(pluralEvents(5), 'событий');
    assert.equal(pluralEvents(11), 'событий');
    assert.equal(pluralEvents(21), 'событие');
  });
});

describe('visibleEvents', () => {
  const now = new Date('2026-12-16T10:00:00Z');
  const events = [
    normalizeEvent({
      uid: 'past',
      title: 'Прошедшая лекция',
      course: '80125-Математика',
      type: 'lesson',
      start: '2026-12-15T08:00:00Z',
      end: '2026-12-15T09:00:00Z',
    }),
    normalizeEvent({
      uid: 'in-window-deadline',
      title: 'Сдача лабораторной работы',
      course: '80125-Математика',
      type: 'deadline',
      start: '2026-12-17T18:00:00Z',
      end: '2026-12-17T18:00:00Z',
    }),
    normalizeEvent({
      uid: 'in-window-quiz',
      title: 'Контрольный тест',
      course: '32100-Химия',
      type: 'quiz',
      start: '2026-12-18T12:00:00Z',
      end: '2026-12-18T13:00:00Z',
    }),
    normalizeEvent({
      uid: 'too-far',
      title: 'Дальний дедлайн',
      course: '80125-Математика',
      type: 'deadline',
      start: '2027-01-10T10:00:00Z',
      end: '2027-01-10T10:00:00Z',
    }),
  ];

  it('filters by horizon windowDays', () => {
    const res = visibleEvents(events, { now, windowDays: 7 });
    assert.deepEqual(
      res.map((e) => e.uid),
      ['in-window-deadline', 'in-window-quiz'],
    );
  });

  it('filters by case-insensitive query', () => {
    const res = visibleEvents(events, { now, windowDays: 7, query: 'ЛАБОРАТОРНОЙ' });
    assert.deepEqual(
      res.map((e) => e.uid),
      ['in-window-deadline'],
    );
  });

  it('filters by deadline filter', () => {
    const res = visibleEvents(events, { now, windowDays: 7, filter: 'deadlines' });
    assert.deepEqual(
      res.map((e) => e.uid),
      ['in-window-deadline'],
    );
  });

  it('filters by course', () => {
    const res = visibleEvents(events, { now, windowDays: 7, course: '32100-Химия' });
    assert.deepEqual(
      res.map((e) => e.uid),
      ['in-window-quiz'],
    );
  });
});

describe('parseICS', () => {
  it('skips STATUS:CANCELLED events', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:cancelled-1',
      'DTSTART:20261216T100000Z',
      'DTEND:20261216T110000Z',
      'SUMMARY:Отменённая пара',
      'STATUS:CANCELLED',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:active-1',
      'DTSTART:20261216T120000Z',
      'DTEND:20261216T130000Z',
      'SUMMARY:Активная пара',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseICS(ics);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].uid, 'active-1');
  });

  it('trims trailing ).,; from links on both timed and all-day events', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:timed-link',
      'DTSTART:20261216T100000Z',
      'DTEND:20261216T110000Z',
      'SUMMARY:Событие со ссылкой',
      'DESCRIPTION:Смотрите (https://moodle.example.com/mod/assign/view.php?id=42).,;',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:allday-link',
      'DTSTART;VALUE=DATE:20261217',
      'SUMMARY:Весь день со ссылкой',
      'DESCRIPTION:Подробности: https://moodle.example.com/course/view.php?id=7);,',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseICS(ics);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].all_day, false);
    assert.equal(parsed[0].link, 'https://moodle.example.com/mod/assign/view.php?id=42');
    assert.equal(parsed[1].all_day, true);
    assert.equal(parsed[1].link, 'https://moodle.example.com/course/view.php?id=7');
  });

  it('parses escaped commas in CATEGORIES and merges multiple CATEGORIES lines', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:cats-1',
      'DTSTART:20261216T100000Z',
      'DTEND:20261216T110000Z',
      'SUMMARY:Лекция',
      'CATEGORIES:72153-Биология\\, продвинутая,32100-Химия',
      'CATEGORIES:Практикум,32100-Химия',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseICS(ics);
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].categories, [
      '72153-Биология, продвинутая',
      '32100-Химия',
      'Практикум',
    ]);
    assert.equal(parsed[0].course, '72153-Биология, продвинутая');
  });

  it('applies DURATION:PT1H30M when DTEND is absent', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:dur-1',
      'DTSTART:20261216T100000Z',
      'DURATION:PT1H30M',
      'SUMMARY:Семинар',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseICS(ics);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].start, '2026-12-16T10:00:00.000Z');
    assert.equal(parsed[0].end, '2026-12-16T11:30:00.000Z');
  });
});
