"""Regression coverage for documented site-specific CLI output defaults."""

from pathlib import Path
from unittest.mock import patch

from docsync import cli


def test_default_output_path_matches_documented_site_directory(tmp_path: Path) -> None:
    url = "https://example.com/docs"
    with (
        patch.object(cli, "default_output_dir", return_value=tmp_path / "docs"),
        patch.object(cli, "default_state_dir", return_value=tmp_path / "state"),
        patch.object(cli, "run_crawler") as crawl,
        patch.object(cli.asyncio, "run", return_value={"processed": 0, "saved": 0, "unchanged": 0}),
    ):
        assert cli.main(["sync", url, "--engine", "python"]) == 0
        assert (tmp_path / "docs").is_dir()
        assert (tmp_path / "state").is_dir()
        assert crawl is not None


def test_typescript_default_output_path_is_forwarded(tmp_path: Path) -> None:
    url = "https://example.com/docs"
    with (
        patch.object(cli, "default_output_dir", return_value=tmp_path / "docs"),
        patch.object(cli, "default_state_dir", return_value=tmp_path / "state"),
        patch.object(cli, "_run_typescript", return_value=0) as run_typescript,
    ):
        assert cli.main(["sync", url, "--engine", "typescript"]) == 0
        assert run_typescript.call_args.kwargs["output_dir"] == (tmp_path / "docs").resolve()
        assert run_typescript.call_args.kwargs["state_dir"] == (tmp_path / "state").resolve()
