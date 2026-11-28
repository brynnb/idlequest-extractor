import path from 'node:path';
import XMICore from '../audio_tools/xmi_to_midi.js';

export function createXmiConverter() {
    return XMICore({
        locateFile: file => path.resolve('scripts/audio_tools', file),
        print: () => {},
        printErr: () => {},
    });
}

function* xmiEventChunks(bytes, start = 0, end = bytes.length) {
    while (start + 8 <= end) {
        const tag = bytes.toString('ascii', start, start + 4);
        const data = start + 8;
        const length = bytes.readUInt32BE(start + 4);
        const next = data + length;
        if (next > end) throw new Error(`Truncated XMI chunk ${tag}`);
        if (tag === 'EVNT') yield bytes.subarray(data, next);
        if ((tag === 'FORM' || tag === 'CAT ') && length >= 4) {
            yield* xmiEventChunks(bytes, data + 4, next);
        }
        start = next + (length % 2);
    }
}

// XMIDI uses summed delay bytes and adds a duration to note-on events.
// Standard MIDI uses variable-length delta times and separate note-off events.
function pitchBendGroups(bytes, xmi) {
    const groups = new Map();
    let cursor = 0;
    let tick = 0;
    let runningStatus = 0;
    const read = () => {
        if (cursor >= bytes.length) throw new Error('Truncated music event');
        return bytes[cursor++];
    };
    const readVlq = () => {
        let value = 0;
        for (let i = 0; i < 4; i++) {
            const byte = read();
            value = value * 128 + (byte & 127);
            if (!(byte & 128)) return value;
        }
        throw new Error('Invalid variable-length music event value');
    };

    while (cursor < bytes.length) {
        if (xmi) {
            while (bytes[cursor] < 128) tick += read();
        } else {
            tick += readVlq();
        }
        const status = xmi || bytes[cursor] >= 128 ? read() : runningStatus;
        if (status === 0xff || status === 0xf0 || status === 0xf7) {
            const endOfTrack = status === 0xff && read() === 0x2f;
            const length = readVlq();
            cursor += length;
            if (cursor > bytes.length) throw new Error('Truncated music event payload');
            if (endOfTrack) break;
            continue;
        }
        const kind = status >> 4;
        if (kind < 8 || kind > 14) throw new Error(`Invalid music event status ${status}`);
        runningStatus = status;
        const offset = cursor;
        const low = read();
        const high = kind === 12 || kind === 13 ? 0 : read();
        if (xmi && kind === 9) readVlq();
        if (kind !== 14) continue;

        // The existing converter scales XMIDI event ticks by three.
        const key = (xmi ? tick * 3 : tick) * 16 + (status & 15);
        const group = groups.get(key) ?? [];
        group.push({ value: low + (high << 7), offset });
        groups.set(key, group);
    }
    return groups;
}

function restorePitchBendOrder(eventChunk, midi) {
    const originals = pitchBendGroups(eventChunk, true);
    if (![...originals.values()].some(group => group.length > 1)) return false;
    // The WASM decoder emits one ordinary MIDI track per XMI sequence.
    const trackStart = 8 + midi.readUInt32BE(4);
    const tracks = midi.readUInt16BE(10);
    if (tracks !== 1 || midi.toString('ascii', trackStart, trackStart + 4) !== 'MTrk'
        || trackStart + 8 + midi.readUInt32BE(trackStart + 4) !== midi.length) {
        throw new Error('Unexpected XMI converter MIDI track layout');
    }
    const track = midi.subarray(trackStart + 8);
    const converted = pitchBendGroups(track, false);
    const values = group => group.map(event => event.value);
    let changed = false;
    for (const [key, group] of originals) {
        if (group.length < 2) continue;
        const target = converted.get(key);
        const originalValues = values(group);
        const targetValues = values(target ?? []);
        if (originalValues.join(',') === targetValues.join(',')) continue;
        if (originalValues.toSorted().join(',') !== targetValues.toSorted().join(',')) {
            throw new Error(`XMI converter changed pitch-bend values at MIDI tick ${Math.floor(key / 16)}, channel ${key % 16 + 1}`);
        }
        // Wheel updates on one channel at the same tick are order-dependent.
        // Keep the decoder's event offsets and restore the source value order.
        for (const [index, { value }] of group.entries()) {
            const { offset } = target[index];
            track[offset] = value & 127;
            track[offset + 1] = value >> 7;
        }
        changed = true;
    }
    return changed;
}

export function convertXmiToMidiBuffers(converter, bytes, baseName) {
    const nameSize = Buffer.byteLength(baseName, 'utf8') + 1;
    const namePtr = converter._malloc(nameSize);
    const bufferPtr = converter._malloc(bytes.length);
    converter.stringToUTF8(baseName, namePtr, nameSize);
    converter.HEAPU8.set(bytes, bufferPtr);

    const originalLog = console.log;
    try {
        console.log = () => {};
        converter._xmi_to_midi(namePtr, bufferPtr, bytes.length);
    } finally {
        console.log = originalLog;
        converter._free(namePtr);
        converter._free(bufferPtr);
    }

    const prefix = `${baseName}_`;
    const results = converter.FS.readdir('./')
        .filter(name => name.startsWith(prefix) && name.endsWith('.mid'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(name => {
            const data = Buffer.from(converter.FS.readFile(name));
            converter.FS.unlink(name);
            return { name, data };
        });
    if (!results.length) return results;

    const sequences = [...xmiEventChunks(bytes)];
    return results.map(({ name, data }) => {
        const index = Number(name.slice(prefix.length, -4));
        const sequence = sequences[index];
        if (!sequence) throw new Error(`Missing XMI source sequence for ${name}`);
        try {
            return { name, data, pitchBendOrderChanged: restorePitchBendOrder(sequence, data) };
        } catch (error) {
            throw new Error(`${name}: ${error.message}`, { cause: error });
        }
    });
}
