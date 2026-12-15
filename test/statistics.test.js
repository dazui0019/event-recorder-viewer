'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TimerStatistics } = require('../timers');

function frame(index, entries, dumped = 0) {
    const rows = entries.map(([id, counter, frequency = 1e6], i) => ({
        index: (index + i) >>> 0, part: 3, id, counter, frequency, val1: 0x8000000
    }));
    return { rows, next: (index + rows.length) >>> 0, count: 8, dumped };
}

test('overlapping reads keep one sample per completed pair after ring overwrite', () => {
    const stats = new TimerStatistics();
    const pairs = Array.from({ length: 5 }, (_, i) => [[0xef00, 10 * i], [0xef20, 11 * i + 1]]).flat();
    stats.update(frame(0, pairs.slice(0, 8)));
    stats.update(frame(0, pairs.slice(0, 8)));
    assert.equal(stats.samples, 4);
    stats.update(frame(2, pairs.slice(2)));
    const a = stats.slots.get('A(0)');
    assert.deepEqual([a.count, a.min, a.total / a.count, a.max, a.last.duration], [5, 1, 3, 5, 5]);
    assert.equal(stats.missed, 0);
});

test('a pending Start survives index wrap, a clock change and a delayed Stop', () => {
    const stats = new TimerStatistics();
    const start = frame(0xfffffffe, [[0xef00, 10]]);
    start.strings = { 0x8000000: 'elog.c' };
    stats.update(start);
    const clock = frame(0xffffffff, [[0xff03, 20]]);
    clock.rows[0].frequency = undefined;
    clock.rows[0].val1 = 2e6;
    clock.next = 1; // Stop is still locked when the first read completes.
    stats.update(clock);
    stats.update(frame(0, [[0xef20, 60, 2e6]]));
    const a = stats.slots.get('A(0)');
    assert.equal(a.last.start.file, 'elog.c');
    assert.equal(a.total, 30);
    assert.equal(stats.missed, 0);
});

test('manual reset skips old pairs and cancels in-flight measurements', () => {
    const stats = new TimerStatistics();
    const initial = frame(0, [[0xef00, 1], [0xef20, 2], [0xef01, 3]], 4);
    stats.update(initial);
    stats.reset(initial);
    stats.update(initial);
    stats.update(frame(3, [[0xef21, 4], [0xef00, 5], [0xef20, 11]], 4));
    assert.equal(stats.samples, 1);
    assert.equal(stats.slots.get('A(0)').total, 6);
    assert.equal(stats.dropped, 0);
});

test('gaps invalidate pending timers and repeated reads do not repeat loss counts', () => {
    const stats = new TimerStatistics();
    stats.update(frame(0, [[0xef00, 10]]));
    const fresh = frame(3, [[0xef20, 99], [0xef40, 100], [0xef60, 105]], 1);
    stats.update(fresh);
    stats.update(fresh);
    assert.deepEqual([stats.missed, stats.dropped, stats.samples], [2, 1, 1]);
    assert.equal(stats.slots.has('A(0)'), false);
});

test('retained pre-init records are ignored and Stop(15) only closes its own group', () => {
    const stats = new TimerStatistics();
    stats.update(frame(20, [
        [0xef00, 1], [0xef20, 2], [0xff00, 3], [0xef10, 4],
        [0xef01, 5], [0xef40, 6], [0xef2f, 10], [0xef60, 14]
    ]));
    assert.deepEqual([...stats.slots].map(([slot, s]) => [slot, s.total]),
        [['A(0)', 6], ['A(1)', 5], ['B(0)', 8]]);
    assert.equal(stats.samples, 3);
});

test('zero clock frequency never produces an infinite duration or a sample', () => {
    const stats = new TimerStatistics();
    stats.update(frame(0, [[0xef00, 1, 0], [0xef20, 3, 0]]));
    assert.equal(stats.samples, 0);
    assert.equal(stats.unavailable, 1);
});
