"""CI tiering (.github/scripts/ci_gate.py and its wiring in .github/workflows/ci.yml): a PR into develop may skip
e2e-push when only the frontend changed; a release PR into main, every push and every manual run must run and pass every
gate."""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / ".github" / "scripts" / "ci_gate.py"
_spec = importlib.util.spec_from_file_location("ci_gate", SCRIPT)
ci_gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ci_gate)
JOBS = yaml.safe_load((ROOT / ".github" / "workflows" / "ci.yml").read_text())["jobs"]


def _needs(**results):
    return {job.replace("_", "-"): {"result": r, "outputs": {}} for job, r in results.items()}


PUSH_SKIPPED = _needs(changes="success", lint="success", e2e_push="skipped")


@pytest.mark.parametrize("base", ["develop", "feat/x"])
def test_a_develop_pull_request_passes_with_e2e_push_skipped(base):
    assert ci_gate.failures(PUSH_SKIPPED, "pull_request", base) == {}


@pytest.mark.parametrize("event,base", [("pull_request", "main"), ("push", ""), ("workflow_dispatch", "")])
def test_a_release_pull_request_a_push_or_a_manual_run_fails_on_a_skipped_job(event, base):
    assert ci_gate.failures(PUSH_SKIPPED, event, base) == {"e2e-push": "skipped"}


@pytest.mark.parametrize("base", ["develop", "main"])
@pytest.mark.parametrize("result", ["failure", "cancelled"])
def test_a_failed_or_cancelled_job_always_fails(base, result):
    assert ci_gate.failures(_needs(changes="success", e2e=result), "pull_request", base) == {"e2e": result}


def test_the_path_filter_may_never_be_skipped():
    assert ci_gate.failures(_needs(changes="skipped"), "pull_request", "develop") == {"changes": "skipped"}


@pytest.mark.parametrize("base,code", [("develop", 0), ("main", 1)])
def test_the_script_exit_code_follows_the_tier(base, code):
    env = {"RESULTS": json.dumps(PUSH_SKIPPED), "EVENT": "pull_request", "BASE_REF": base}
    assert subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True).returncode == code


def test_the_gate_needs_every_job_but_publish():
    assert sorted(JOBS["ci-success"]["needs"]) == sorted(job for job in JOBS if job not in ("ci-success", "publish"))


def test_the_gate_always_runs_and_reports_a_release_specific_name():
    gate = JOBS["ci-success"]
    assert gate["if"] == "always()"
    assert gate["name"] == "${{ github.event.pull_request.base.ref == 'main' && 'release-gate' || 'ci-success' }}"


def test_only_e2e_push_is_conditional_and_it_always_runs_on_releases_pushes_and_manual_runs():
    conditional = {job for job, j in JOBS.items() if "if" in j and job not in ("ci-success", "publish")}
    assert conditional == {"e2e-push"}
    for clause in ("needs.changes.outputs.server != 'false'", "github.event_name == 'push'",
                   "github.event_name == 'workflow_dispatch'", "github.event.pull_request.base.ref == 'main'"):
        assert clause in JOBS["e2e-push"]["if"]
    # every clause is a top-level alternative: any one of them alone forces the job to run
    assert [c.strip() for c in JOBS["e2e-push"]["if"].split("||")] == [
        "needs.changes.outputs.server != 'false'", "github.event_name == 'push'",
        "github.event_name == 'workflow_dispatch'", "github.event.pull_request.base.ref == 'main'"]


def test_the_sharded_playwright_jobs_cover_every_shard_and_spec():
    assert JOBS["e2e"]["strategy"]["matrix"]["shard"] == [1, 2, 3]
    assert any("--shard=${{ matrix.shard }}/3" in str(step.get("run", "")) for step in JOBS["e2e"]["steps"])
    specs = JOBS["e2e-container"]["strategy"]["matrix"]["spec"]
    assert sorted(specs) == ["guest-preview", "live-collaboration", "user-stl-processing"]
    assert all((ROOT / "app" / "e2e" / "tests" / f"{spec}.spec.ts").exists() for spec in specs)


def _server_flag(*paths):
    """Run the `changes` job's own counting line (taken from ci.yml) on these paths: True = e2e-push must run."""
    line = next(ln.strip() for ln in JOBS["changes"]["steps"][1]["run"].splitlines() if ln.strip().startswith("other="))
    out = subprocess.run(["bash", "-c", f'set -euo pipefail; files="$1"; {line}; echo "$other"', "_", "\n".join(paths)],
                         capture_output=True, text=True, check=True).stdout.strip()
    return out != "0"


@pytest.mark.parametrize("path", ["app/src/App.tsx", "app/e2e/tests/smoke.spec.ts", "docs/x.md", "README.md",
                                  "app/public/favicon.svg"])
def test_frontend_docs_and_markdown_paths_may_skip_e2e_push(path):
    assert not _server_flag(path)
    assert not _server_flag(path, "docs/y.md")


@pytest.mark.parametrize("path", ["server/src/services/themis.service.ts", "shared/src/types.ts", "infra/nginx.conf",
                                  "package-lock.json", ".github/workflows/ci.yml", "generator/generate_bin.py",
                                  "app/public/libraries/manifest.json", "app/public/libraries/bins_standard/index.json",
                                  "app/public/libraries/bins_standard/README.md"])
def test_anything_else_runs_e2e_push(path):
    assert _server_flag(path)
    assert _server_flag("app/src/App.tsx", path)
