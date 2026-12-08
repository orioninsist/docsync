# DocsSync

Download documentation as Markdown, then optionally merge it for ChatGPT. The merger uses **tiktoken 0.14.0**.

## Daily use

Run from the folder where you want the results:

```bash
docsync https://obsidian.md/help/
mdmerge output/obsidian.md-help --output merged
```

- `docsync URL` saves Markdown under `./output/` and progress under `./state/`.
- `mdmerge FOLDER --output merged` packs those Markdown files into upload-ready parts.

## Install once

Requires [uv](https://docs.astral.sh/uv/), Python, Pandoc, a working `docsync-gfm-validator` on PATH, and Playwright Chromium for DocsSync.

```bash
uv tool install --python 3.13 git+https://github.com/orioninsist/docsync.git
uv tool install --python 3.13 'git+https://github.com/orioninsist/docsync.git#subdirectory=markdownMerge'
uv tool update-shell
docsync setup --engine python
```

## Update

```bash
uv tool upgrade docsync
uv tool upgrade markdown-merge
```

See `docsync --help` and `mdmerge --help` for options.
