# Groups `ps -eo rss=,args=` lines (RSS in KiB) by what CI runs, one "group MiB count" line each.
# First match wins: Chromium lives under ms-playwright/, and next build's workers are jest-worker children.
# Next retitles its processes (`next-build (v16…)`), and anything else of 100 MiB or more shows as other:<command>.
{
  rss = $1; $1 = ""
  if ($0 ~ /headless_shell|chrome-linux|chromium/) g = "chromium"
  else if ($0 ~ /dist\/server\.js|next-server/) g = "next-server"
  else if ($0 ~ /workerProcessEntry/) g = "pw-worker"
  else if ($0 ~ /playwright/) g = "pw-runner"
  else if ($0 ~ /next-build|next\/dist|next build/) g = "next-build"
  else if ($0 ~ /jest-worker|processChild/) g = "jest-worker"
  else if ($0 ~ /jest/) g = "jest"
  else if ($0 ~ /typescript\/bin\/tsc|\/\.bin\/tsc/) g = "tsc"
  else if ($0 ~ /eslint/) g = "eslint"
  else if ($0 ~ /postgres/) g = "postgres"
  else if (rss >= 102400) { g = $2; sub(/.*\//, "", g); g = "other:" g }
  else next
  kib[g] += rss; n[g]++
}
END { for (g in kib) printf "%s %d %d\n", g, kib[g] / 1024, n[g] }
