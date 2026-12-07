# stress-app
Open the deployed app in a browser: every failure is a button on the control panel. No branches to merge.
- Runtime failures (memory, OOM, CPU, hang, crash, health, errors, latency, logs, disk): buttons.
- Failures that survive a restart (crash loop, dies at boot, slow start, health fails for good): buttons. A new deploy or a rollback ends them.
- Bad commits (leaked secret, vulnerable dependency, missing env var, risky Dockerfile): buttons that commit to GitHub. They need two env vars in Sentinel: `GITHUB_TOKEN` (fine-grained token, Contents read+write on this repo only) and `STRESS_REPO` (`owner/name`). Optional `STRESS_BRANCH` (default `main`). "Fix all of it" restores from `scenarios/clean/` (keep those copies equal to the real Dockerfile/package files).
- `node load.js <url> --path /ping --seconds 60 --concurrency 50` hammers it while you test.
- The `scenario/*` branches and `scenario.sh` still work but are no longer needed.
