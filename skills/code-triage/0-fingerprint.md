# code-triage · §0 The fingerprint and the short-circuit

Reference for [`code-triage`](SKILL.md) §0. The core holds the step order, its rule and its stop
condition; this file holds the step's full text — the commands, edge cases and the measurements
behind them — moved here verbatim (#524).


This skill was built to run once, be read, and end. It is now **pinged on a loop**: a
long-lived session per repo, re-run whenever it goes idle. A full pass on a ~30-issue
backlog is roughly 35-60 network calls and ~60 local ones. On a re-run 30 minutes later
with no new commits, issues or claims, **about 4 of those ~50 carry new information** —
the gather, the shipped-verification, the grouping and the ordering are pure functions of
inputs that did not move, and re-derive a byte-identical answer.

So the first thing this skill does is decide whether it needs to run at all.

Why: [ADR 536](../../docs/adr/536-code-triage-0-fingerprint-rationale.md).

**The fingerprint — five inputs, three network calls:**

```sh
GITDIR="$(git rev-parse --path-format=absolute --git-common-dir)"
CACHE="$GITDIR/colab-triage.json"
REPO="$(dirname "$GITDIR")"      # the MAIN checkout — see the note on input 4

# The tracked repo, named — never gh's default (#703). A bare `gh repo view` ignores GH_REPO and,
# on a fork with an `upstream` remote and no `gh repo set-default`, reads the UPSTREAM. Same source
# colab pins every gh call to (tracker-github pinnedRepo): the resolved remote's CONFIGURED url.
RMT=$(git config --get colab.remote || { git remote | grep -qx origin && echo origin; } \
  || git config --get remote.pushDefault || { [ "$(git remote | wc -l)" -eq 1 ] && git remote; })
NWO=$(git config --get "remote.$RMT.url" | sed -E 's#/+$##; s#\.git$##' \
  | sed -nE "s#^([a-z][a-z0-9+.-]*://([^@/]+@)?|[^@/]+@)?(github\.com|${GH_HOST:-github.com})(:[0-9]+)?[:/]([^/]+)/([^/]+)\$#\5/\6#p")
[ -n "$NWO" ] || { echo "STOP: no GitHub repo resolves from remote '${RMT:-<none>}' — fix the remote (git config colab.remote <name>); never fall back to gh's default"; exit 1; }

git fetch origin --quiet && git rev-parse origin/<trunk>          # 1. trunk sha

OUT2=$(gh issue list -R "$NWO" --state open --limit 100 --json number,state,title,body,labels \
  -q '"N2 \(length)", (.[]|"I \(.number) \(.state) \([.labels[].name]|sort|join(","))\t\(.title)\t\(.body|@base64)")')
                                                                    # 2. backlog digest — network call now,
                                                                    #    receipt/digest decided below once input 3's TOTAL is in hand
                                                                    # 3. dependency digest
OUT=$(gh api graphql -F owner="${NWO%%/*}" -F name="${NWO##*/}" -f query='
  query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){
    issues(states:OPEN,first:100){ totalCount pageInfo{ hasNextPage }
      nodes{ number blocking(first:1){ totalCount }
        blockedBy(first:20){ totalCount nodes{ number state repository{ nameWithOwner } } } } } } }' \
  -q '"COV \(.data.repository.issues.totalCount) \(.data.repository.issues.nodes|length) \(.data.repository.issues.pageInfo.hasNextPage)",
      (.data.repository.issues.nodes[]|"DEP \(.number):\(.blockedBy.totalCount):\(.blocking.totalCount)"),
      (.data.repository.issues.nodes[]|. as $i|.blockedBy.nodes[]|"BY \($i.number) \(.repository.nameWithOwner)#\(.number) \(.state)")')

COV=$(printf '%s\n' "$OUT" | grep '^COV ')                        # ← the read's own receipt
read -r _ TOTAL FETCHED MORE <<< "$COV"                           # zsh: never `set -- $COV`
if   [ -z "$COV" ]; then echo "REFUSING to digest: dependency read returned nothing → full pass"
elif [ "$TOTAL" != "$FETCHED" ] || [ "$MORE" != false ]; then
     echo "TRUNCATED: $FETCHED of $TOTAL open issues → paginate, full pass (so do inputs 2 and §1)"
else printf '%s\n' "$COV" "$(printf '%s\n' "$OUT" | grep -e '^DEP ' -e '^BY ' | sort)" \
       | shasum -a 256 | cut -c1-16
fi

N2=$(printf '%s\n' "$OUT2" | grep '^N2 ')                         # ← input 2's own receipt
read -r _ N2COUNT <<< "$N2"
if   [ -z "$N2" ]; then echo "REFUSING to digest: backlog read returned nothing → full pass"
elif [ -z "$COV" ] || [ "$N2COUNT" != "$TOTAL" ]; then
     echo "TRUNCATED: $N2COUNT open issues read, $TOTAL reported by input 3 → full pass"
else printf '%s\n' "$(printf '%s\n' "$OUT2" | grep '^I ' | sort)" \
       | shasum -a 256 | cut -c1-16                                # 2. backlog digest
fi

python3 -c 'import json,os,sys                                    # 4. claim digest (local, 0 calls)
h=os.environ.get("COLAB_HOME") or os.path.expanduser("~/.colab")  # the colab home (#663)
r=os.path.realpath(sys.argv[1]); s=json.load(open(os.path.join(h,"state.json")))
print(sorted(k for k,v in s.get("claims",{}).items() if os.path.realpath(v["repo"])==r),
      sorted(n for n,w in s.get("worktrees",{}).items() if os.path.realpath(w["repo"])==r))' "$REPO"

OPEN=$(printf '%s\n' "$OUT2" | grep '^I ' | awk '{print $2}' | sort -u)   # open issue numbers, free — already in hand from input 2
OPENF="$GITDIR/.triage-open.tmp"                                   # same $GITDIR scratch pattern §3's net uses
printf '%s\n' "$OPEN" > "$OPENF"
git for-each-ref 'refs/remotes/origin/**' --format='%(refname) %(objectname)' \
  | awk '{n=$1; sub("refs/remotes/origin/","",n); print n, $2}' \
  | grep -vE '^(HEAD|<trunk>|dependabot/)' > "$GITDIR/.triage-branches.tmp"
MATCHED=""
while read -r NAME SHA; do
  # the WHOLE trailing number run, any of whose numbers open — §3's extraction, itself `code-ship` B1b's, never a fresh one (#815)
  HITS=$(printf '%s' "$NAME" | grep -oE '(-[0-9]+)+$' | tr -- '-' '\n' \
         | grep -E '^[0-9]+$' | sort -u | grep -xFf "$OPENF" | wc -l | tr -d ' ')
  [ "${HITS:-0}" -gt 0 ] || continue     # only branches carrying an OPEN issue number in their trailing run
  AHEAD=0
  [ "$(git rev-list --count "origin/<trunk>..origin/$NAME")" -gt 0 ] && AHEAD=1
  MATCHED="$MATCHED
B $NAME $AHEAD"
done < "$GITDIR/.triage-branches.tmp"
TOTALREFS=$(wc -l < "$GITDIR/.triage-branches.tmp" | tr -d ' ')
MATCHEDCOUNT=$(printf '%s\n' "$MATCHED" | grep -c '^B ')
echo "B5 $TOTALREFS $MATCHEDCOUNT"                                 # ← the read's own receipt — empty match is a legitimate state, not a failed one
printf '%s\n' "$(printf '%s\n' "$MATCHED" | grep '^B ' | sort)" \
  | shasum -a 256 | cut -c1-16                                     # 5. session-branch digest (local, 0 calls)
rm -f "$GITDIR/.triage-branches.tmp" "$OPENF"
```

All five equal to the stored run, **and no pending wake is now met, and trunk is not red
with nobody owning it (both below)** ⇒ **report
`nothing has changed since <ts>`, re-print the stored conclusion (§0.1), and stop.** Three
calls instead of fifty. Input 2 is not an extra cost on a run that *does* proceed — §1
needs that list anyway.
