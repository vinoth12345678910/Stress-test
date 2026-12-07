# stress-app
A small app that can misbehave on purpose, to stress Sentinel. Run `./scenario.sh list` for every scenario and what Sentinel should do.
- `main` is healthy. Each `scenario/<name>` branch is `main` plus that one problem.
- Preview test: push a `scenario/*` branch. Production test: merge it into `main` and push.
- `node load.js <url> --seconds 60 --concurrency 100` hammers a deployed URL while you deploy, canary or roll back.
- `/health` `/metrics` `/env-names` (names only) `/burn?ms=500` `POST /leak` `POST /crash` help you poke it by hand.
