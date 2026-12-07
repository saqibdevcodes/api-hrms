#!/usr/bin/env bash
set -euo pipefail

# Exercise release switching and failures without SSH, npm, or a database.
# Only the temporary copy's HOME and Webuzo node location are redirected.
test_root=$(mktemp -d "${1:-${TMPDIR:-/tmp}}/api-hrms-deploy-test.XXXXXX")
test_root=$(cd "$test_root" && pwd -P)
export test_home="$test_root/home" test_node="$test_root/bin/node"
mkdir -p "$test_home" "$test_root/bin"
export PATH="$test_root/bin:$PATH"
source_text=$(cat scripts/deploy-passenger.sh)
source_text=${source_text//\$HOME/\$test_home}
source_text=${source_text//node_bin=\/usr\/local\/apps\/nodejs22\/bin\/node/node_bin=\$test_node}
printf '%s\n' "$source_text" > "$test_root/deploy.sh"

cat > "$test_node" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == -e ]]; then
  if [[ $# == 4 ]]; then
    grep -Fq "\"commit\":\"$4\"" "$3"
  fi
elif [[ "${3:-}" == deploy && "${TEST_FAILURE:-}" == migration ]]; then
  exit 1
fi
MOCK
cat > "$test_root/bin/npm" <<'MOCK'
#!/usr/bin/env bash
[[ "${TEST_FAILURE:-}" != install ]]
MOCK
cat > "$test_root/bin/curl" <<'MOCK'
#!/usr/bin/env bash
if [[ "${TEST_FAILURE:-}" == health ]]; then
  printf '{"success":true,"data":{"status":"OK","commit":"old-worker"}}'
else
  printf '{"success":true,"data":{"status":"OK","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}'
fi
MOCK
for mock_command in sleep flock; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$test_root/bin/$mock_command"
done
chmod +x "$test_root/bin/"*

counter=0
run_case() {
  local name=$1 previous=$2 failure=$3 migrations=$4
  counter=$((counter + 1))
  local app_path="$test_home/$name"
  local release_id="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-$counter-1"
  local deploy_root="$test_home/.api-hrms-deploy"
  local incoming="$deploy_root/incoming/$release_id"
  mkdir -p "$app_path/uploads" "$incoming" "$test_root/package/dist"
  printf 'preserve-env' > "$app_path/.env"
  printf 'preserve-upload' > "$app_path/uploads/example.txt"
  printf 'preserve-webuzo' > "$app_path/.htaccess"
  printf 'compiled' > "$test_root/package/dist/index.js"
  printf '{"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}' > "$test_root/package/dist/release.json"
  tar -czf "$incoming/release.tar.gz" -C "$test_root/package" dist
  local old_target=''
  if [[ "$previous" == directory ]]; then
    mkdir "$app_path/dist"
    printf 'old' > "$app_path/dist/index.js"
    old_target="$app_path/.dist-legacy-$release_id"
  elif [[ "$previous" == symlink ]]; then
    old_target="$test_home/old-$name"
    mkdir "$old_target"
    printf 'old' > "$old_target/index.js"
    ln -s "$old_target" "$app_path/dist"
  fi

  if TEST_FAILURE="$failure" bash "$test_root/deploy.sh" "$app_path" "$release_id" https://example.com/health "$migrations" > "$test_root/$name.log" 2>&1; then
    [[ -z "$failure" ]] || { cat "$test_root/$name.log"; return 1; }
    [[ $(readlink "$app_path/dist") == "$deploy_root/releases/$release_id/dist" ]]
    [[ -f "$app_path/tmp/restart.txt" ]]
  else
    [[ -n "$failure" ]] || { cat "$test_root/$name.log"; return 1; }
    if [[ "$previous" == none ]]; then
      [[ ! -L "$app_path/dist" && ! -e "$app_path/dist" ]]
    elif [[ "$failure" == install || "$failure" == migration ]]; then
      [[ $(cat "$app_path/dist/index.js") == old ]]
      [[ ! -e "$app_path/tmp/restart.txt" ]]
    else
      [[ $(readlink "$app_path/dist") == "$old_target" ]]
      [[ $(cat "$app_path/dist/index.js") == old ]]
      [[ -f "$app_path/tmp/restart.txt" ]]
    fi
  fi
  [[ $(cat "$app_path/.env") == preserve-env ]]
  [[ $(cat "$app_path/uploads/example.txt") == preserve-upload ]]
  [[ $(cat "$app_path/.htaccess") == preserve-webuzo ]]
  echo "Passed: $name"
}

run_case legacy-success directory '' false
run_case next-success symlink '' false
run_case stale-worker-rollback symlink health false
run_case legacy-rollback directory health false
run_case install-failure directory install false
run_case migration-failure symlink migration true
run_case first-deploy-failure none health false
echo "Deployment simulations passed. Temporary fixtures: $test_root"
