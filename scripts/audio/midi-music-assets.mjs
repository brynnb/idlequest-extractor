import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const MIDI_DIRECTORY = 'music-midi';
export const MUSIC_BANK = 'eq-awe32.sf2';
export const TRACK_CATALOG = 'tracks.json';
export const MUSIC_BANK_SHA256 = 'f150d962a82fa39fd4e3372cd28cc940bc141af932168bbaeb8545e4c66bc8f6';
export const MIDI_TRACK_NAME = /^[a-z0-9_-]+_\d+\.mid$/;

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const trackCatalogBytes = tracks => `${JSON.stringify(tracks)}\n`;
export const replacedMp3Name = track => `${track.slice(0, -4)}.mp3`;

export function assertTrackCatalog(tracks) {
    if (!Array.isArray(tracks) || !tracks.length || tracks.some((track, index) =>
        typeof track !== 'string' || !MIDI_TRACK_NAME.test(track) || (index > 0 && tracks[index - 1] >= track))) {
        throw new Error('Music track catalog must contain unique MIDI filenames in sorted order.');
    }
}

export function readStagedMusic(outputDir, { optional = false } = {}) {
    const dir = path.join(outputDir, MIDI_DIRECTORY);
    let catalog;
    try {
        catalog = readFileSync(path.join(dir, TRACK_CATALOG), 'utf8');
    } catch (error) {
        if (optional && error.code === 'ENOENT') return null;
        throw error;
    }
    const tracks = JSON.parse(catalog);
    assertTrackCatalog(tracks);
    if (catalog !== trackCatalogBytes(tracks)) throw new Error('Staged music catalog is not canonical.');
    if (sha256(readFileSync(path.join(dir, MUSIC_BANK))) !== MUSIC_BANK_SHA256) {
        throw new Error('Staged music bank does not match the verified EQ+AWE32 SoundFont.');
    }
    for (const track of tracks) {
        const bytes = readFileSync(path.join(dir, track));
        if (bytes.length <= 14 || bytes.toString('ascii', 0, 4) !== 'MThd') {
            throw new Error(`Invalid MIDI asset ${track}.`);
        }
    }
    return tracks;
}

export function assertMatchingMusicCatalog(tracks, expected) {
    assertTrackCatalog(expected);
    if (trackCatalogBytes(tracks) !== trackCatalogBytes(expected)) {
        throw new Error('Staged MIDI tracks differ from the game audio manifest. Regenerate the music assets and audio manifest together.');
    }
}

// Regeneration keeps old renders for existing local checkouts. The next release
// ships only cataloged MIDI payloads and other recorded audio.
export function musicReleaseFilter(tracks = []) {
    const music = new Set(tracks.length ? [...tracks, MUSIC_BANK, TRACK_CATALOG] : []);
    const replaced = new Set(tracks.map(replacedMp3Name));
    return relativePath => {
        if (relativePath.startsWith(`${MIDI_DIRECTORY}/`)) return music.has(relativePath.slice(MIDI_DIRECTORY.length + 1));
        if (relativePath.startsWith('sounds_extracted/')) return !replaced.has(relativePath.slice('sounds_extracted/'.length));
        return true;
    };
}

export function assertMidiManifestEntries(files, tracks) {
    assertTrackCatalog(tracks);
    const catalog = `${MIDI_DIRECTORY}/${TRACK_CATALOG}`;
    if (files?.[catalog]?.sha256 !== sha256(trackCatalogBytes(tracks))) {
        throw new Error(`The published asset manifest is missing the required ${catalog}. Run npm run assets:release.`);
    }
    const bank = `${MIDI_DIRECTORY}/${MUSIC_BANK}`;
    if (files[bank]?.sha256 !== MUSIC_BANK_SHA256) throw new Error(`The published asset manifest is missing the verified ${bank}.`);
    for (const track of tracks) {
        const name = `${MIDI_DIRECTORY}/${track}`;
        if (!(files[name]?.size > 14)) throw new Error(`The published asset manifest is missing MIDI track ${name}.`);
    }
}

export function audioManifestWithMidi(manifest, tracks) {
    assertTrackCatalog(tracks);
    const replacements = new Map(tracks.map(track => [replacedMp3Name(track), track]));
    const keepSfx = names => names.filter(name => !replacements.has(name));
    const zones = Object.fromEntries(Object.entries(manifest.zones).map(([zone, names]) => [zone,
        [...new Set(names.map(name => replacements.get(name) ?? name))],
    ]));
    const combat = Object.fromEntries(Object.entries(manifest.combat)
        .map(([race, names]) => [race, keepSfx(names)]).filter(([, names]) => names.length));
    const metadata = Object.fromEntries(Object.entries(manifest.metadata)
        .map(([name, value]) => [replacements.get(name) ?? name, value]));
    return { ...manifest, global: keepSfx(manifest.global), zones, combat, library: keepSfx(manifest.library), metadata, music: tracks };
}
