'use strict';

// SCVD allows IDs such as 0xFF00+0x01. Only parse numeric terms.
function scvdId(text, limit) {
    const terms = (text || '').split('+').map(term => term.trim());
    if (!terms.every(term => /^(?:0x[\da-f]+|\d+)$/i.test(term))) return undefined;
    const id = terms.reduce((sum, term) => sum + Number(term), 0);
    return id <= limit ? id : undefined;
}

function parseDefinitions(files) {
    const components = new Map();
    const events = new Map();
    const warnings = [];
    const parser = new DOMParser();
    for (const file of files) {
        if (file.error) {
            warnings.push(file.name + ' — ' + file.error);
            continue;
        }
        if (/<!DOCTYPE/i.test(file.xml)) {
            warnings.push(file.name + ' — XML document types are not supported.');
            continue;
        }
        const doc = parser.parseFromString(file.xml, 'application/xml');
        if (doc.querySelector('parsererror') || !doc.querySelector('component_viewer > events')) {
            warnings.push(file.name + ' — Expected an SCVD document with an events section.');
            continue;
        }
        let skipped = 0;
        for (const node of doc.querySelectorAll('events component[no]')) {
            const id = scvdId(node.getAttribute('no'), 255);
            if (id === undefined) {
                skipped++;
                continue;
            }
            const name = node.getAttribute('name') || node.getAttribute('brief');
            if (name) components.set(id, { name, brief: node.getAttribute('brief') || name });
        }
        for (const node of doc.querySelectorAll('events event')) {
            const id = scvdId(node.getAttribute('id'), 65535);
            if (id === undefined) {
                skipped++;
                continue;
            }
            events.set(id, {
                property: node.getAttribute('property') || '',
                value: node.getAttribute('value') || '',
                level: node.getAttribute('level') || '',
                info: node.getAttribute('info') || '',
                file: file.name
            });
        }
        if (skipped) warnings.push(`${file.name} — Skipped ${skipped} unsupported IDs.`);
    }
    return { components, events, warnings };
}

// Handle scalar parameters and the byte extraction used by CMSIS-View's stdout event.
// Keep unsupported expressions visible instead of executing them as JavaScript.
function formatScvd(template, row, strings) {
    return template.replace(/%%|%([a-zA-Z])\s*\[([^\]]+)\]/g, (token, format, expression) => {
        if (token === '%%') return '%';
        const match = expression.replace(/\s/g, '').match(
            /^(?:\((u?int)(8|16|32)_t\))?\(?(val[1-4])(?:>>(\d+))?\)?$/
        );
        if (!match) return token;
        const [, type, bits, field, shift = 0] = match;
        if (row[field] === undefined || Number(shift) > 31) return token;
        const value = row[field] >>> shift;
        const pad = 32 - Number(bits || 32);
        const unsigned = (value << pad) >>> pad;
        const signed = (value << pad) >> pad;
        switch (format) {
            case 'd': return String(type === 'uint' ? unsigned : signed);
            case 'u': return String(unsigned);
            case 'x': return asHex(unsigned, 2);
            case 'F':
            case 'N':
            case 't': return strings?.[unsigned] ?? asHex(unsigned, 8);
            default: return token;
        }
    });
}
