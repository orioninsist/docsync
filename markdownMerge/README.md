# markdownMerge

Combine existing `.md` files into upload-ready Markdown parts without rewriting their text. Token counts use OpenAI **tiktoken 0.14.0** (`o200k_base` by default).

## Daily use

```bash
mdmerge output/obsidian.md-help --output merged
```

The `merged/` folder contains the Markdown parts, `manifest.json`, and `validation.txt`. Source files remain unchanged.

## Install once

```bash
uv tool install --python 3.13 'git+https://github.com/orioninsist/docsync.git#subdirectory=markdownMerge'
uv tool update-shell
```

## Update

```bash
uv tool upgrade markdown-merge
```

For more options: `mdmerge --help`.
