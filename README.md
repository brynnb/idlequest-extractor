# IdleQuest Extractor

A converter for original EverQuest client files. It runs locally via CLI and uses a patched archive decoder from [EQ Sage by knervous](https://github.com/knervous/eqsage).

[IdleQuest](https://idlequest.net/), a browser-based recreation of EverQuest with idle-game mechanics, depends on the assets from this extractor, and is made available as part of building the Electron-wrapper that IdleQuest uses for desktop clients.

This repository does not include any files or assets from the EverQuest client. You must provide those files yourself. Physical copies of the original installation disks are available for purchase online through various retailers. This project is not affiliated with, endorsed by, or connected to Daybreak Game Company LLC or any of its subsidiaries. EverQuest is a registered trademark of Daybreak Game Company LLC.

<img width="2946" height="1764" alt="image" src="https://github.com/user-attachments/assets/ff4c19e7-97f1-43a2-a411-87bcda8746de" />


## Setup

Install Node.js 24 or later, then clone this repository and run `npm ci`. Keep your original EverQuest client files in a separate folder. The classic-era client layout should include zone `.s3d` or `.eqg` archives, `sky.s3d`, global character archives, and `gequip*.s3d`.

```sh
npm ci
npm run extract -- --help
npm run extract -- --eq-dir "/path/to/EverQuest" --out-dir ./idlequest_assets/idlequest
```

This selects the Classic, Kunark, and Velious zone catalogs by default. Use `--expansion classic`, `--expansion kunark`, `--expansion velious`, or `--zones qeynos,fieldofbone` to restrict the zone set. The output directory defaults to `idlequest_assets/idlequest` under your working directory. Put it outside the original EQ folder.

### Quick check

Run a single zone before starting a full extraction.

```sh
npm run extract -- --eq-dir "/path/to/EverQuest" --out-dir ./out/smoke \
  --zone fieldofbone --skip-audio --skip-model-archives --skip-item-archives --skip-model-runtime
```

Check for `zones/fieldofbone.babylon.gz`, `zones/fieldofbone.json`, and generated objects under `objects/`.

### Audio

The converter extracts classic sound effects and ambience directly from `snd1.pfs` through `snd9.pfs` using Sage and copies MP3s found at the root of the original client. Install FFmpeg for WAV-to-MP3 conversion.

For XMI music, pass `--soundfont "/path/to/1mgm.sf2"` with the original AWE32 bank. The extractor combines it with `synthusr.sf2` from the original client. You can also pass a previously generated, matching combined bank. Use `--skip-audio` to skip both sounds and music.

The combined SoundFont uses Creative Labs’ Sound Blaster AWE32 bank (`1mgm.sf2`) and EverQuest’s `synthusr.sf2`, which credits Jordi Navarro Subirana. Provide these files locally.

## Output

- `zones/`, `objects/`, `items/`, and `sky/` contain scene geometry and metadata. IdleQuest consumes the Babylon files and their gzip copies.
- `babylon/`, `vat/`, and `basis/` contain character meshes, vertex animation textures, and texture atlases. `models/` contains intermediate GLBs.
- `textures/` and `texture-frames/` contain converted world textures and animated frames.
- `data/objectPaths.json` and `data/asset-kind-manifest.json` describe the extracted assets. `version.txt` uses a local extraction version.
- `sounds_extracted/` and `music-midi/` contain optional audio.

The output is a local extraction from your inputs. IdleQuest-specific artwork, custom zones and navigation data come from the live asset release. A standalone desktop launcher that imports this extraction and downloads missing assets is a separate step. The current official desktop builder reuses local files that match its release manifest by size and SHA-256.

## Tests

Run `npm test` to check the Sage patches for static UVs, native animation precedence and object metadata writes, plus preservation of authored zone lights.

## License

The extractor code is available under the [MIT License](LICENSE). The `sage-core` package declares MIT and is patched during installation. Third-party components and SoundFont inputs are subject to their own terms.
