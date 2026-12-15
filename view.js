'use strict';

const vscode = acquireVsCodeApi();
const select = selector => document.querySelector(selector);
const component = select('#component');
const search = select('#search');
const hex = select('#hex');
const live = select('#live');
const state = select('#state');
const scvd = select('#scvd');
const stats = new TimerStatistics();
const tabs = [...document.querySelectorAll('[role="tab"]')];
let showStats = false;
let definitions = parseDefinitions([]);
const systemEvents = new Map([
    [0xff00, 'Initialize'], [0xff01, 'Start'], [0xff02, 'Stop'], [0xff03, 'Clock change']
]);
let snapshot;
let recording;
let lastNext;
let timeBases = [];

function asHex(value, width) {
    return '0x' + value.toString(16).toUpperCase().padStart(width, '0');
}

function parameter(value) {
    return hex.checked ? asHex(value, 8) : String(value);
}

function componentLabel(id) {
    const number = asHex(id, 2);
    const entry = definitions.components.get(id);
    return entry ? `${entry.brief} (${number})` : number;
}

function eventName(row, definition, marker) {
    if (definition?.property) return formatScvd(definition.property, row, snapshot.strings);
    if (marker) {
        const action = marker.stop ? 'Stop' : 'Start';
        return `${action}${marker.group}${marker.values ? 'v' : ''}(${marker.slot})`;
    }
    if (row.part === 3) return systemEvents.get(row.id) || asHex(row.id, 4);
    return ['Middle fragment', 'First fragment', 'Last fragment'][row.part];
}

function calculateTimes(data, sessionId) {
    const { rows, buffer, initCount, overflows, lastTicks } = data;
    const key = [sessionId, buffer, data.count, initCount].join('/');
    if (key !== recording || ((data.next - lastNext) >>> 0) >= 0x80000000) {
        recording = key;
        timeBases = [];
        stats.reset();
    }
    lastNext = data.next;

    // Walk back from EventStatus so a wrap between two snapshots keeps the same time base.
    let counter = overflows * 0x100000000 + lastTicks;
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        counter -= (counter - row.ticks) >>> 0;
        row.counter = counter;
    }

    // Keep the time origin after the initialization record rolls out of the ring.
    if (!rows.length) return;
    let base = timeBases.findLast(item => item.counter < rows[0].counter);
    timeBases = base ? [base] : [];
    // The current frequency cannot describe records preceding a clock change.
    const hasClockChange = rows.some(row => row.part === 3 && row.id === 0xff03);
    let frequency = base?.frequency ?? (hasClockChange ? undefined : data.frequency);
    for (const [i, row] of rows.entries()) {
        const init = row.part === 3 && row.id === 0xff00;
        const clock = row.part === 3 && row.id === 0xff03;
        const previous = rows[i - 1];
        if (init) {
            frequency = row.val2;
            base = { counter: row.counter, frequency, elapsed: 0 };
            row.elapsed = 0;
            timeBases.push(base);
        }
        if (base && row.counter >= base.counter && frequency) {
            row.elapsed = base.elapsed + (row.counter - base.counter) * 1e6 / frequency;
        }
        if (previous && !init && !clock && frequency) {
            row.delta = (row.counter - previous.counter) * 1e6 / frequency;
        }
        row.frequency = frequency;
        if (clock) {
            frequency = row.val1;
            base = undefined;
            if (row.elapsed !== undefined) {
                base = { counter: row.counter, frequency, elapsed: row.elapsed };
                timeBases.push(base);
            }
        }
    }
}

function timerValue(row) {
    if (row.id & 0x10) return [row.val1, row.val2].map(parameter).join(', ');
    const file = (row.file ?? snapshot.strings?.[row.val1])?.split(/[\\/]/).pop() || asHex(row.val1, 8);
    return `${file}:${row.val2}`;
}

function renderStatistics() {
    const fragment = document.createDocumentFragment();
    const sorted = [...stats.slots].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
    for (const [slot, { count, total, min, max, last }] of sorted) {
        const tr = document.createElement('tr');
        tr.title = [
            `Start   ${timerValue(last.start)}`,
            `Stop    ${timerValue(last)}`,
            `Total   ${total.toFixed(3)} µs`,
            `Last    ${last.duration.toFixed(3)} µs`
        ].join('\n');
        for (const value of [slot, count, min.toFixed(3), (total / count).toFixed(3), max.toFixed(3)]) {
            tr.insertCell().textContent = value;
        }
        fragment.append(tr);
    }
    select('tbody').replaceChildren(fragment);
    select('table').hidden = !stats.samples;
    select('#message').hidden = Boolean(stats.samples);
    select('#message').textContent = 'Waiting for complete Start/Stop pairs…';
    select('#summary').textContent = `${stats.samples} sample${stats.samples === 1 ? '' : 's'}`;
    const warnings = [];
    if (stats.partial) warnings.push('Earlier records unavailable');
    if (stats.missed) warnings.push(`${stats.missed} missed`);
    if (stats.dropped) warnings.push(`${stats.dropped} dropped by target`);
    if (stats.unavailable) warnings.push(`${stats.unavailable} with unknown duration`);
    select('#loss').hidden = !warnings.length;
    select('#loss').textContent = warnings.join(' · ');
}

function render() {
    if (!snapshot) return;
    const { rows, written, dumped, frequency, buffer, count } = snapshot;
    select('footer').title = `Buffer ${rows.length}/${count} · Written ${written} · Dropped ${dumped}\n` +
        `${asHex(buffer, 8)} · ${frequency.toLocaleString('en-US')} Hz · ${snapshot.time}`;
    if (showStats) return renderStatistics();
    const query = search.value.trim().toLowerCase();
    const fragment = document.createDocumentFragment();
    let shown = 0;
    rows.forEach(row => {
        const number = row.id >>> 8;
        const group = asHex(number, 2);
        if (component.value && component.value !== group) return;
        const definition = (row.part & 1) ? definitions.events.get(row.id) : undefined;
        const entry = definitions.components.get(number);
        const marker = timerInfo(row);
        const elapsed = row.elapsed?.toFixed(3) ?? '—';
        const delta = row.delta?.toFixed(3) ?? '—';
        const source = row.irq ? 'IRQ' : 'Thread';
        const raw = [row.val1, row.val2, row.val3, row.val4].filter(value => value !== undefined);
        // A named SCVD event without a value template has no parameters to display.
        const decoded = formatScvd(definition?.value || '', row, snapshot.strings).trim();
        const useRaw = definition?.value ? !decoded || /%[a-zA-Z]\s*\[/.test(decoded) : !definition?.property;
        const location = marker && !marker.values && (!definition || definition.value === 'File=%F[val1](%d[val2])');
        const value = location ? timerValue(row)
            : useRaw ? raw.slice(0, 2).map(parameter).join(', ') : decoded;
        const name = eventName(row, definition, marker);
        const fields = [row.index, elapsed, entry?.brief || group, name, value];
        const details = [
            `#${row.index}   ${componentLabel(number)}   ${asHex(row.id, 4)}   ${source}   Δt ${delta} µs`,
            location && snapshot.strings?.[row.val1],
            entry?.name, definition?.level, definition?.info,
            raw.map((v, i) => `v${i + 1} = ${v} (${asHex(v, 8)})`).join('   '),
            `EventBuffer[${row.slot}]   ${row.ticks} ticks   info = ${asHex(row.info, 8)}`,
            definition?.file
        ].filter(Boolean);
        if (query && ![...fields, ...details].join(' ').toLowerCase().includes(query)) return;
        const tr = document.createElement('tr');
        if (row.elapsed === undefined) details.push('Missing initialization time or clock frequency.');
        tr.title = details.join('\n');
        for (const field of fields) tr.insertCell().textContent = field;
        if (elapsed === '—') tr.cells[1].className = 'missing';
        fragment.append(tr);
        shown++;
    });
    select('tbody').replaceChildren(fragment);
    select('table').hidden = shown === 0;
    select('#message').hidden = shown > 0;
    select('#message').textContent = rows.length ? 'No matching events' : 'No valid records in the buffer';
    select('#summary').textContent = `${shown}/${rows.length} events` + (dumped ? ` · ${dumped} dropped` : '');
}

function updateView() {
    if (showStats) return render();
    const selected = component.value;
    const groups = new Set(snapshot.rows.map(row => asHex(row.id >>> 8, 2)));
    if (selected) groups.add(selected);
    component.replaceChildren(new Option('All components', ''));
    for (const group of [...groups].sort()) component.add(new Option(componentLabel(Number(group)), group));
    component.value = selected;
    const main = select('main');
    const follow = main.scrollHeight - main.clientHeight - main.scrollTop < 4;
    render();
    if (follow) main.scrollTop = main.scrollHeight;
}

window.addEventListener('message', event => {
    if (event.data.type === 'scvd') {
        const files = event.data.files;
        definitions = parseDefinitions(files);
        scvd.title = ['Select SCVD files', `${definitions.events.size} event definitions`, ...files.map(file => file.name)].join('\n');
        select('#warning').textContent = definitions.warnings.join(' · ');
        select('#warning').hidden = definitions.warnings.length === 0;
        if (snapshot) updateView();
        return;
    }
    snapshot = event.data.data;
    state.classList.toggle('active', Boolean(snapshot?.active));
    select('footer').hidden = !snapshot;
    if (!snapshot) {
        state.textContent = 'Waiting for data';
        select('#loss').hidden = true;
        select('#reset').disabled = true;
        select('table').hidden = true;
        select('#message').hidden = false;
        select('#message').textContent = event.data.message;
        return;
    }
    calculateTimes(snapshot, event.data.sessionId);
    stats.update(snapshot);
    select('#reset').disabled = false;
    state.textContent = snapshot.active ? 'Recording' : 'Stopped';
    snapshot.time = new Date().toLocaleTimeString('en-GB');
    updateView();
});

function selectTab(tab) {
    showStats = tab.id === 'statistics';
    for (const item of tabs) {
        item.setAttribute('aria-selected', String(item === tab));
        item.tabIndex = item === tab ? 0 : -1;
    }
    select('main').setAttribute('aria-labelledby', tab.id);
    select('table').className = tab.id;
    select('#eventColumns').hidden = showStats;
    select('#statColumns').hidden = !showStats;
    select('#filters').hidden = showStats;
    select('#reset').hidden = !showStats;
    select('#loss').hidden = true;
    if (snapshot) updateView();
}

for (const tab of tabs) {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find(t => t !== tab);
        next.focus();
        selectTab(next);
    });
}
select('#reset').addEventListener('click', () => {
    stats.reset(snapshot);
    render();
});
component.addEventListener('change', render);
hex.addEventListener('change', render);
search.addEventListener('input', render);
scvd.addEventListener('click', () => vscode.postMessage({ type: 'scvd' }));
select('#refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
live.addEventListener('change', () => vscode.postMessage({ type: 'live', enabled: live.checked }));
vscode.postMessage({ type: 'ready' });
