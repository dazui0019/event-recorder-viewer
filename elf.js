'use strict';

const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function findInfoWithNm(executable) {
    try {
        const { stdout } = await run('arm-none-eabi-nm', ['--defined-only', '--extern-only', executable], {
            windowsHide: true,
            timeout: 5000,
            maxBuffer: 8 * 1024 * 1024
        });
        const match = stdout.match(/^([0-9a-fA-F]{1,8})[ \t]+\S[ \t]+EventRecorderInfo[ \t]*$/m);
        if (match) return Number.parseInt(match[1], 16);
    } catch {
        // The toolchain is optional. Fall back to the firmware's own symbol table.
    }
    return undefined;
}

// EventRecorderInfo contains 32-bit target pointers. Use the ELF's virtual
// addresses for both symbol lookup and SCVD string resolution.
function findInfo(elf) {
    const table = elf.readUInt32LE(32);
    const size = elf.readUInt16LE(46);
    const count = elf.readUInt16LE(48);
    if (count && (size < 40 || table + count * size > elf.length)) {
        throw new Error('Invalid ELF section table.');
    }
    const name = Buffer.from('EventRecorderInfo\0');
    for (let i = 0; i < count; i++) {
        const section = table + i * size;
        const type = elf.readUInt32LE(section + 4);
        if (type !== 2 && type !== 11) continue; // SHT_SYMTAB or SHT_DYNSYM
        const start = elf.readUInt32LE(section + 16);
        const end = start + elf.readUInt32LE(section + 20);
        const link = elf.readUInt32LE(section + 24);
        const stride = elf.readUInt32LE(section + 36);
        if (stride < 16 || end > elf.length || link >= count) continue;
        const strings = table + link * size;
        const base = elf.readUInt32LE(strings + 16);
        const length = elf.readUInt32LE(strings + 20);
        if (base + length > elf.length) continue;
        for (let sym = start; sym + stride <= end; sym += stride) {
            if (elf.readUInt16LE(sym + 14) === 0) continue; // SHN_UNDEF
            const offset = elf.readUInt32LE(sym);
            if (offset + name.length <= length && name.compare(elf, base + offset, base + offset + name.length) === 0) {
                return elf.readUInt32LE(sym + 4);
            }
        }
    }
    throw new Error('EventRecorderInfo not found. Use the unstripped ELF built with CMSIS Event Recorder enabled.');
}

function loadSegments(elf) {
    const table = elf.readUInt32LE(28);
    const size = elf.readUInt16LE(42);
    const count = elf.readUInt16LE(44);
    if (size < 32 || table + count * size > elf.length) return [];
    const segments = [];
    for (let i = 0; i < count; i++) {
        const header = table + i * size;
        if (elf.readUInt32LE(header) !== 1) continue; // PT_LOAD
        const offset = elf.readUInt32LE(header + 4);
        const address = elf.readUInt32LE(header + 8);
        const length = elf.readUInt32LE(header + 16);
        if (length && offset + length <= elf.length) {
            segments.push({ address, bytes: elf.subarray(offset, offset + length) });
        }
    }
    return segments;
}

async function readFirmware(executable) {
    const elf = await readFile(executable);
    if (elf.length < 52 || elf.readUInt32BE(0) !== 0x7f454c46 || elf[4] !== 1 || elf[5] !== 1) {
        throw new Error('Select a little-endian ELF32 firmware image in the debug configuration.');
    }
    const address = (await findInfoWithNm(executable)) ?? findInfo(elf);
    return { address, segments: loadSegments(elf) };
}

module.exports = { readFirmware };
