#!/usr/bin/env bash
# Streams memory by process group into the CI step log every ${1:-5}s, and each group's peak when stopped.
# The step log is the one channel a reclaimed runner keeps: later steps, `if: always()` ones included,
# and artefact uploads are skipped. In a step (`|| true`: under bash -e a failing kill in the trap fails the step):
#   bash scripts/ci-mem.sh & S=$!; trap 'kill $S 2>/dev/null || true; wait $S 2>/dev/null || true' EXIT
here=$(dirname "$0")
interval=${1:-5}
declare -A peak
peak_used=0
report() {
  kill "$!" 2>/dev/null
  (( peak_used )) || peak_used="?"
  local out="used=${peak_used}M"
  for g in $(printf '%s\n' "${!peak[@]}" | sort); do out+=" $g=${peak[$g]}M"; done
  echo "[mem-peak] $out"
  exit 0
}
trap report TERM INT

echo "[mem] runner: $(nproc) cpus, $(free -m | awk '/^Mem:/{print $2}')M RAM, node heap limit $(node -p 'Math.round(v8.getHeapStatistics().heap_size_limit / 1048576)' || echo '?')M"

while :; do
  read -r used avail < <(free -m | awk '/^Mem:/{print $3, $7}')
  (( used > peak_used )) && peak_used=$used
  groups=""
  while read -r g mb n; do
    groups+=" $g=${mb}M"
    (( n > 1 )) && groups+="/$n"
    (( mb > ${peak[$g]:-0} )) && peak[$g]=$mb
  done < <(ps -eo rss=,args= | awk -f "$here/ci-mem.awk" | sort)
  echo "[mem] $(date -u +%H:%M:%S) used=${used}M avail=${avail}M load=$(cut -d' ' -f1 /proc/loadavg) |$groups"
  # In the background so TERM lands now, not after the sleep.
  sleep "$interval" & wait $!
done
