'use strict';

function durationAt(timer, row) {
    if (!row.frequency || timer.us === undefined) return undefined;
    return timer.us + (row.counter - timer.since) * 1e6 / row.frequency;
}

// CMSIS 0xEFxx: group [7:6], stop [5], values [4], slot [3:0].
function timerInfo(row) {
    if (row.part !== 3 || (row.id >>> 8) !== 0xef) return undefined;
    return {
        group: 'ABCD'[(row.id >> 6) & 3],
        slot: row.id & 15,
        stop: Boolean(row.id & 0x20),
        values: Boolean(row.id & 0x10)
    };
}

// Only Statistics consumes completed pairs. Keep the original event rows intact.
function* pairTimers(rows, active, strings) {
    for (const [i, row] of rows.entries()) {
        const previous = rows[i - 1];
        if ((previous && ((row.index - previous.index) >>> 0) !== 1) ||
            (row.part === 3 && row.id >= 0xff00 && row.id <= 0xff02)) {
            active.clear();
        }
        if (row.part === 3 && row.id === 0xff03) {
            for (const timer of active.values()) {
                timer.us = durationAt(timer, row);
                timer.since = row.counter;
            }
        }
        const marker = timerInfo(row);
        if (!marker) continue;
        const { group, slot } = marker;
        const name = `${group}(${slot})`;
        const endpoint = marker.values ? row : { ...row, file: strings?.[row.val1] };
        if (!marker.stop) {
            active.set(name, { start: endpoint, since: row.counter, us: 0, group });
            continue;
        }
        for (const [key, timer] of active) {
            // Stop(15) ends every active slot in the group.
            if (slot === 15 ? timer.group !== group : key !== name) continue;
            active.delete(key);
            yield { ...endpoint, timer: key, start: timer.start, duration: durationAt(timer, row) };
        }
    }
}

class TimerStatistics {
    slots = new Map();
    active = new Map();

    constructor() {
        this.reset();
    }

    reset(data) {
        this.slots.clear();
        this.active.clear();
        // Manual reset establishes a boundary, even if the same buffer is read again.
        this.expected = data?.next;
        this.frequency = data?.frequency;
        this.dumped = data?.dumped ?? 0;
        this.missed = 0;
        this.partial = false;
        this.dropped = 0;
        this.samples = 0;
        this.unavailable = 0;
    }

    update(data) {
        const { rows, next, count, dumped = 0, strings } = data;
        if (this.expected === undefined) {
            // .noinit may contain events from before the latest initialization.
            const init = rows.findLast(row => row.part === 3 && row.id === 0xff00);
            this.expected = init?.index ?? rows[0]?.index ?? next;
            this.partial = !init && (next > count || rows[0]?.index > 0);
        }
        this.dropped += (dumped - this.dumped) >>> 0;
        this.dumped = dumped;

        const fresh = [];
        for (const row of rows) {
            // Compare unsigned record indices, not physical slots or timestamps.
            const gap = (row.index - this.expected) >>> 0;
            if (gap >= 0x80000000) continue;
            if (gap) {
                this.missed += gap;
                this.frequency = undefined;
                // Gaps between fresh rows are handled inside pairTimers.
                if (!fresh.length) this.active.clear();
            }
            this.expected = (row.index + 1) >>> 0;
            // A clock change can outlive the initialization record in the ring.
            // Only reuse an earlier observation if no records were skipped.
            fresh.push(row.frequency === undefined && this.frequency
                ? { ...row, frequency: this.frequency } : row);
            if (row.part === 3 && row.id === 0xff03) this.frequency = row.val1;
            else if (row.frequency !== undefined) this.frequency = row.frequency;
        }
        // A locked tail may still be committed on the next read. Do not skip it.
        for (const row of pairTimers(fresh, this.active, strings)) {
            const us = row.duration;
            if (!Number.isFinite(us) || us < 0) {
                this.unavailable++;
                continue;
            }
            const key = row.timer;
            const stat = this.slots.get(key) ?? { count: 0, total: 0, min: us, max: us };
            stat.count++;
            stat.total += us;
            stat.min = Math.min(stat.min, us);
            stat.max = Math.max(stat.max, us);
            stat.last = row;
            this.slots.set(key, stat);
            this.samples++;
        }
    }
}

if (typeof module !== 'undefined') module.exports = { timerInfo, TimerStatistics };
