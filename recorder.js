'use strict';

const net = require('node:net');
const path = require('node:path');
const { readFirmware } = require('./elf');

const signature = 0xe1a5276b;

// OpenOCD Tcl RPC terminates both requests and replies with Ctrl-Z.
function readWords(socket, address, count) {
    return new Promise((resolve, reject) => {
        if (socket.destroyed) {
            reject(new Error('OpenOCD disconnected.'));
            return;
        }
        let reply = '';
        const timeout = setTimeout(() => socket.destroy(new Error('OpenOCD read timed out.')), 2000);
        function cleanup() {
            clearTimeout(timeout);
            socket.off('data', receive);
            socket.off('close', disconnected);
        }
        function disconnected() {
            cleanup();
            reject(socket.errored || new Error('OpenOCD disconnected.'));
        }
        function receive(chunk) {
            reply += chunk;
            if (reply.length > count * 12 + 1024) {
                socket.destroy(new Error('OpenOCD returned more data than expected.'));
                return;
            }
            if (!reply.includes('\x1a')) return;
            cleanup();
            const words = reply.split('\x1a')[0].trim().split(/\s+/).map(Number);
            if (words.length !== count || words.some(value => !Number.isInteger(value) || value < 0 || value > 0xffffffff)) {
                reject(new Error(`Cannot read memory at 0x${address.toString(16)}. Check the target and debug session.`));
                return;
            }
            resolve(words);
        }
        socket.once('close', disconnected);
        socket.on('data', receive);
        socket.write(`read_memory 0x${address.toString(16)} 32 ${count}\x1a`);
    });
}

async function connect(session) {
    const config = await session.customRequest('get-arguments');
    const port = config.pvtPorts?.tclPort;
    if (config.servertype !== 'openocd' || !Number.isInteger(port) || !config.executable) {
        throw new Error('Start a local Cortex-Debug session with OpenOCD.');
    }
    const executable = path.resolve(session.workspaceFolder?.uri.fsPath || '.', config.cwd || '.', config.executable);
    const { address, segments } = await readFirmware(executable);
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setEncoding('ascii');
    // readWords reports socket.errored on close, including errors between polls.
    socket.on('error', () => socket.destroy());
    try {
        const [protocol, count, buffer, , status] = await readWords(socket, address, 6);
        if (protocol !== 0x01010001 || count < 8 || count > 65536 || (count & (count - 1)) ||
            !buffer || !status || buffer % 4 || status % 4) {
            throw new Error('Invalid EventRecorderInfo. Check that the ELF matches the board firmware and uses the 32-bit Event Recorder protocol v1.1.');
        }
        return { socket, count, buffer, status, segments };
    } catch (error) {
        socket.destroy();
        throw error;
    }
}

// The high bit in each word is a commit toggle. The original high bits live in info[30:28].
function restore(word, info, bit) {
    return ((word & 0x7fffffff) | ((info >>> bit) << 31)) >>> 0;
}

function decode(words, count, next) {
    const rows = [];
    const starts = new Map();
    for (let back = count; back > 0; back--) {
        const index = (next - back) >>> 0;
        const slot = index % count;
        const offset = slot * 4;
        const info = words[offset + 3];
        if ((info & 0x0c000000) !== 0x08000000) continue; // valid and unlocked
        if (((info >>> 20) & 15) !== (Math.floor(index / count) & 15)) continue;
        const ts = words[offset];
        const val1 = words[offset + 1];
        const val2 = words[offset + 2];
        if (((ts ^ info) | (val1 ^ info) | (val2 ^ info)) < 0) continue;
        const row = {
            index, slot, info,
            id: info & 0xffff,
            ticks: restore(ts, info, 28),
            val1: restore(val1, info, 29),
            val2: restore(val2, info, 30),
            irq: Boolean(info & 0x80000),
            part: (info >>> 24) & 3
        };
        // EventRecord4 uses two slots with the same context and timestamp.
        const context = (info >>> 16) & 7;
        if (row.part === 1) starts.set(context, row);
        if (row.part === 2) {
            const first = starts.get(context);
            if (row.id === 1 && first?.ticks === row.ticks) {
                first.val3 = row.val1;
                first.val4 = row.val2;
            }
            starts.delete(context);
        }
        rows.push(row);
    }
    return rows;
}

function lookupStrings(rows, segments) {
    const strings = {};
    for (const row of rows) {
        for (const pointer of [row.val1, row.val2, row.val3, row.val4]) {
            if (!pointer || strings[pointer]) continue;
            const segment = segments.find(item => pointer >= item.address && pointer - item.address < item.bytes.length);
            if (!segment) continue;
            const offset = pointer - segment.address;
            const bytes = segment.bytes.subarray(offset, offset + 1024);
            const end = bytes.indexOf(0);
            if (end <= 0) continue;
            const value = bytes.toString('utf8', 0, end);
            if (!/[\u0000-\u001f\ufffd]/.test(value)) strings[pointer] = value;
        }
    }
    return strings;
}

async function snapshot(target) {
    const { socket, count, buffer, status } = target;
    const state = await readWords(socket, status, 9);
    if (state[8] !== signature) throw new Error('Waiting for the firmware to call EventRecorderInitialize()…');
    const next = state[1];
    const words = [];
    // Keep each RPC bounded even if the firmware uses a large ring.
    for (let offset = 0; offset < count; offset += 256) {
        const size = Math.min(count - offset, 256);
        words.push(...await readWords(socket, buffer + offset * 16, size * 4));
    }
    const rows = decode(words, count, next);
    return {
        count, buffer, next, written: state[2], dumped: state[3], frequency: state[5],
        overflows: state[4], lastTicks: state[6], initCount: state[7],
        active: Boolean(state[0] & 0xff), rows, strings: lookupStrings(rows, target.segments)
    };
}

module.exports = { connect, snapshot, decode };
