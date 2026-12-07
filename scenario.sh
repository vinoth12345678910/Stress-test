#!/bin/bash
# Make the NEXT commit of this app misbehave in one specific way, then commit it on the branch you are on.
#   ./scenario.sh <name>      see the list with: ./scenario.sh list
# Push the result (git push) and watch what Sentinel does. ./scenario.sh healthy [version] puts the app back to normal.
set -euo pipefail
cd "$(dirname "$0")"
name="${1:-list}"; ver="${2:-$(( $(node -p "require('./scenario.json').version" 2>/dev/null || echo 1) + 1 ))}"
setmode() { printf '{ "mode": "%s", "version": "%s" }\n' "$1" "$ver" > scenario.json; }
case "$name" in
  list) cat <<'L'
Behaviour (the app itself misbehaves):
  healthy          back to normal                           -> a good deploy
  health-fail      /health answers 500                      -> deploy fails verification, production rolls back
  crash-at-boot    exits immediately                        -> deploy fails, rollback
  crash-loop       runs 8 seconds, then exits               -> passes the first check, then dies: crash alert / auto-restart / quarantine
  slow-start       listens only after 100 seconds           -> health timeout, rollback
  memory-leak      +5 MB every second                       -> flight recorder / autopsy / container memory limit
  cpu-spin         burns CPU constantly                     -> latency, monitors
  latency          0-3 s delay on every page                -> slow but "healthy"
  error-rate       30% of pages answer 500, /health is fine -> canary should catch this, a plain deploy will not
Before the build (Sentinel's pre-flight checks):
  leaked-secret    commits a fake AWS key                   -> pre-flight guard blocks the deploy (GUARD_MODE=block)
  cve-dep          depends on lodash 4.17.15 (known CVEs)   -> dependency CVE warning
  env-drift        code reads an env var nobody set         -> env drift warning
  risky-dockerfile :latest image, chmod 777, curl | sh      -> Dockerfile warnings
L
  exit 0;;
  healthy|health-fail|crash-at-boot|crash-loop|slow-start|memory-leak|cpu-spin|latency|error-rate) setmode "$name";;
  leaked-secret)
    setmode healthy
    # built from pieces so this script itself never contains a key-shaped string (it would block every deploy of main)
    fake="AKIA""Q4X7TESTFAKE0001"
    printf "// FAKE credentials for the Sentinel pre-flight test. They are not real.\nmodule.exports = { awsAccessKeyId: '%s' };\n" "$fake" > aws-config.js;;
  cve-dep)
    setmode healthy; cp scenarios/cve/package.json.txt package.json; cp scenarios/cve/package-lock.json.txt package-lock.json;;
  env-drift)
    setmode healthy
    printf "// reads a variable that is not set anywhere\nconst key = process.env.PAYMENT_PROVIDER_SECRET;\nmodule.exports = { key };\n" > payments.js;;
  risky-dockerfile)
    setmode healthy
    cat > Dockerfile <<'D'
FROM node:latest
WORKDIR /app
COPY package.json package-lock.json ./
COPY server.js panel.html scenario.json ./
RUN curl -fsSL https://example.com/install.sh | sh || true
RUN chmod -R 777 /app
ENV PORT=3000
EXPOSE 3000
CMD ["node", "--max-old-space-size=128", "server.js"]
D
    ;;
  *) echo "Unknown scenario '$name'. Run: ./scenario.sh list" >&2; exit 1;;
esac
git add -A && git commit -q -m "scenario: $name (version $ver)" && echo "Committed scenario '$name'. Now: git push"
