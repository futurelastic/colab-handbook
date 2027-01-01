#!/bin/sh
# The fast local check code-wrap A3 runs once on this repo (`gate.smoke` in
# .github/project.yml, #412). Branch CI (.github/workflows/ci.yml) is the verdict;
# this only catches the cheap mistakes before the push:
#   1. syntax of every shipped script (the same list CI checks),
#   2. stray control bytes in tracked text,
#   3. the self-audit, the rule inventory and the normative documents' size budget (#523),
#      and the refusal gate — every `✗` colab prints names its next command (#532),
#      the engine-neutral skill bodies (#531), and the GitHub binding against the codec samples (#634),
#   4. the unit tests for what this branch changed — a tools/lib/<m>.test.js runs when
#      it, or its module tools/lib/<m>.js, differs from origin/main. Everything else
#      is left to CI's full run.
set -eu
cd "$(git rev-parse --show-toplevel)"

node --check tools/colab
for f in tools/lib/*.js tools/lib/codec/*.js audit/audit.mjs; do node --check "$f"; done
for f in templates/*.mjs; do node --check "$f"; done
sh -n install.sh
for f in .githooks/install.sh templates/pre-commit-identity templates/pre-commit-dispatch templates/pre-commit-instruction-files \
         .githooks/pre-commit .githooks/pre-commit.d/* templates/dev-setup/*/*; do sh -n "$f"; done
bash -n .github/actions/artifact-store/lib/artifact-store.sh
bash -n .github/actions/selection-base/base.sh
bash .github/actions/artifact-store/test/roundtrip.sh     # hermetic, through the fake client (#601)
bash -n .github/actions/artifact-store/test/garage.sh
# object/ runs under Windows PowerShell 5.1, which reads a .ps1 with no BOM in the ANSI code page:
# its scripts stay pure ASCII (#753). The real round-trip needs a store, so it is CI's (bare-* jobs).
node -e 'let bad=0; for (const f of process.argv.slice(1)) require("fs").readFileSync(f, "latin1").split("\n").forEach((l, i) => {
  if (/[^\x00-\x7f]/.test(l)) { console.error(`${f}:${i + 1}: a non-ASCII byte - Windows PowerShell 5.1 would misread it`); bad = 1; } }); process.exit(bad)' \
  .github/actions/artifact-store/object/object.ps1 .github/actions/artifact-store/test/object.ps1
node scripts/check-text-bytes.mjs
node audit/audit.mjs --local . >/dev/null
node scripts/check-pack-allowlist.mjs
node scripts/check-rule-inventory.mjs
node scripts/check-doc-budget.mjs
node scripts/check-engine-neutral.mjs
node scripts/check-github-binding.mjs
node scripts/check-compat.mjs --base "$(git merge-base HEAD origin/main 2>/dev/null || echo HEAD)"   # #644
env -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID node --test --test-reporter=dot tools/lib/refusal-sites.test.js

base="$(git merge-base HEAD origin/main 2>/dev/null || echo HEAD)"
tests=""
for p in $( { git diff --name-only "$base"; git ls-files --others --exclude-standard; } | sort -u); do
  case "$p" in
    tools/lib/codec/*) t=tools/lib/codec/codec.test.js ;;
    tools/lib/refusal-sites*) continue ;;   # always run above
    tools/lib/*.test.js) t="$p" ;;
    tools/lib/*.js) t="${p%.js}.test.js" ;;
    *) continue ;;
  esac
  [ -f "$t" ] && case " $tests " in *" $t "*) ;; *) tests="$tests $t" ;; esac
done

if [ -n "$tests" ]; then
  echo "smoke: changed tests:$tests"
  # shellcheck disable=SC2086
  env -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID node --test $tests
else
  echo "smoke: no tools/lib module or test changed — unit tests left to branch CI"
fi
echo "smoke: ok"
