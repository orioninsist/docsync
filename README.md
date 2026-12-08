# DocsSync

DocsSync downloads website documentation and saves it as GitHub-Flavored Markdown (`.md`). It uses Crawlee and Playwright to browse pages and Pandoc with a Goldmark validator to produce Markdown.

## Install once

Requires [uv](https://docs.astral.sh/uv/), Python, Pandoc, the `docsync-gfm-validator` executable on `PATH`, and Chromium for Playwright.

Install DocsSync globally so `docsync` works from any terminal directory:

```bash
uv tool install --python 3.13 git+https://github.com/orioninsist/docsync.git
uv tool update-shell
```

Restart your terminal if `docsync` is not found. Prepare the Python browser once:

```bash
docsync setup --engine python
```

## Daily use

Go to the directory where you want the results, then run:

```bash
cd ~/Documents
docsync https://obsidian.md/help/
```

DocsSync automatically creates site-specific folders under the **current terminal directory** (`$PWD`):

```text
$PWD/
├── output/
│   └── obsidian.md-help/    # Markdown files
└── state/
    └── obsidian.md-help/    # Crawl progress and change tracking
```

Run the same command again to sync documentation. Keep the `state/` folder so interrupted crawls can resume and unchanged content can be recognized. Old files in previously configured directories are not automatically moved.

## Useful commands

```bash
docsync --help
docsync https://obsidian.md/help/ --max-requests 20
docsync https://obsidian.md/help/ --restart
docsync https://obsidian.md/help/ --output-dir "$PWD/my-docs" --state-dir "$PWD/my-state"
uv tool upgrade docsync
```

The default engine is **Python** and the default language is **English**. For the optional TypeScript engine, use `--engine typescript`; it requires the repository's TypeScript project and Node.js dependencies. The `--source phaser` option instead reads the official Phaser source repository.

**Using the global install?** Run `docsync URL`, not `uv run docsync URL`. `git pull` and `uv sync` are only for a local source checkout.
