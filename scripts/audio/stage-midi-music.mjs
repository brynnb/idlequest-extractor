import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createXmiConverter, convertXmiToMidiBuffers } from './xmi-converter.mjs';
import {
    assertTrackCatalog, MIDI_DIRECTORY, MIDI_TRACK_NAME,
    MUSIC_BANK, MUSIC_BANK_SHA256, readStagedMusic, sha256, TRACK_CATALOG, trackCatalogBytes,
} from './midi-music-assets.mjs';

const expectedAweBlob = '00862e96feffc6d2d94abf611e0b7bf3fccaf89f';
const sampleHeaderSize = 46;
const romFlag = 0x8000;

function readChunks(bytes) {
    const chunks = new Map();
    for (let offset = 0; offset < bytes.length;) {
        if (offset + 8 > bytes.length) throw new Error('Truncated SoundFont header');
        const kind = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const end = offset + 8 + size;
        if (end + (size % 2) > bytes.length) throw new Error('Truncated SoundFont chunk: ' + kind);
        chunks.set(kind === 'LIST' ? bytes.toString('ascii', offset + 8, offset + 12) : kind,
            bytes.subarray(offset + 8 + (kind === 'LIST' ? 4 : 0), end));
        offset = end + size % 2;
    }
    return chunks;
}

function readBank(bytes) {
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8 ||
        bytes.toString('ascii', 8, 12) !== 'sfbk') throw new Error('Invalid SoundFont');
    const sections = readChunks(bytes.subarray(12));
    return new Map([...sections].map(([name, data]) => [name, readChunks(data)]));
}

function chunk(name, data) {
    const header = Buffer.alloc(8);
    header.write(name, 'ascii');
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function sampleHeaders(bank) {
    const bytes = bank.get('pdta').get('shdr');
    if (bytes.length % sampleHeaderSize !== 0) throw new Error('Invalid SoundFont sample table');
    return Array.from({ length: bytes.length / sampleHeaderSize - 1 }, (_, index) =>
        bytes.subarray(index * sampleHeaderSize, (index + 1) * sampleHeaderSize));
}

function combineSoundFonts(eqInput, aweInput) {
    const blobHash = createHash('sha1').update('blob ' + aweInput.length + '\0').update(aweInput).digest('hex');
    if (blobHash !== expectedAweBlob) throw new Error('Unexpected AWE32 SoundFont source');
    const eq = readBank(eqInput);
    const awe = readBank(aweInput);
    const eqSamples = eq.get('sdta').get('smpl');
    const aweSamples = awe.get('sdta').get('smpl');
    const romHeaders = sampleHeaders(eq).filter(row => row.readUInt16LE(44) & romFlag);
    const aweHeaders = sampleHeaders(awe);
    if (romHeaders.length !== 153 || aweHeaders.length !== romHeaders.length) {
        throw new Error('Expected the original 153 EQ AWE32 sample references');
    }
    const bias = romHeaders[0].readUInt32LE(20) - aweHeaders[0].readUInt32LE(20);
    const appendOffset = eqSamples.length / 2 - bias;
    for (const [index, row] of romHeaders.entries()) {
        const sample = aweHeaders[index];
        // EQ uses the same ROM table with an address bias and a shorter steel drum sample end.
        const steelDrum = row.toString('ascii', 0, 20).toLowerCase().startsWith('*steeldrum');
        const equalPositions = [20, 24, 28, 32].every(offset => {
            const reference = row.readUInt32LE(offset) - bias;
            return steelDrum && offset === 24 ? reference <= sample.readUInt32LE(offset) :
                reference === sample.readUInt32LE(offset);
        });
        const sampleType = row.readUInt16LE(44) & ~romFlag;
        if (!equalPositions || !row.subarray(36, 44).equals(sample.subarray(36, 44)) ||
            sampleType !== sample.readUInt16LE(44)) throw new Error('Mismatched AWE32 sample ' + index);
        for (const offset of [20, 24, 28, 32]) row.writeUInt32LE(row.readUInt32LE(offset) + appendOffset, offset);
        row.writeUInt16LE(sampleType, 44);
    }
    eq.get('sdta').set('smpl', Buffer.concat([eqSamples, aweSamples]));
    const info = eq.get('INFO');
    info.delete('irom');
    info.delete('iver');
    // Account for the trailing pad in the name chunk length, as required by FluidSynth.
    info.set('INAM', Buffer.from('EverQuest synthusr + AWE32 PCM\0\0'));
    const sections = [...eq].map(([name, entries]) =>
        chunk('LIST', Buffer.concat([Buffer.from(name), ...[...entries].map(([kind, data]) => chunk(kind, data))])));
    const bank = chunk('RIFF', Buffer.concat([Buffer.from('sfbk'), ...sections]));
    if (sha256(bank) !== MUSIC_BANK_SHA256) {
        throw new Error('Generated SoundFont differs from the verified EQ+AWE32 bank');
    }
    return bank;
}

export async function stageMidiMusic(clientDirectory, outputRoot, soundFontFile) {
    const output = path.join(outputRoot, MIDI_DIRECTORY);
    const source = soundFontFile ?? path.join(output, MUSIC_BANK);
    let input;
    try {
        input = readFileSync(source);
    } catch (error) {
        if (error.code !== 'ENOENT' || soundFontFile) throw error;
        throw new Error('Music staging requires --soundfont pointing to the AWE32 1mgm.sf2 or verified combined EQ+AWE32 bank.');
    }
    const bank = sha256(input) === MUSIC_BANK_SHA256
        ? input
        : combineSoundFonts(readFileSync(path.join(clientDirectory, 'synthusr.sf2')), input);
    const converter = await createXmiConverter();
    const tracks = new Map();
    for (const file of readdirSync(clientDirectory).sort()) {
        if (!file.toLowerCase().endsWith('.xmi')) continue;
        const stem = path.parse(file).name.toLowerCase();
        if (!/^[a-z0-9_-]+$/.test(stem)) throw new Error('Unexpected XMI basename: ' + file);
        for (const { name, data } of convertXmiToMidiBuffers(converter, readFileSync(path.join(clientDirectory, file)), stem)) {
            if (tracks.has(name) || !MIDI_TRACK_NAME.test(name)) throw new Error('Unexpected MIDI filename: ' + name);
            tracks.set(name, data);
        }
    }
    const catalog = [...tracks.keys()].sort();
    assertTrackCatalog(catalog);
    mkdirSync(output, { recursive: true });
    for (const [name, bytes] of tracks) writeFileSync(path.join(output, name), bytes);
    writeFileSync(path.join(output, MUSIC_BANK), bank);
    writeFileSync(path.join(output, TRACK_CATALOG), trackCatalogBytes(catalog));
    console.log(`[Music] Staged ${catalog.length} MIDI tracks and the ${bank.length}-byte EQ+AWE32 SoundFont.`);
    return catalog;
}
