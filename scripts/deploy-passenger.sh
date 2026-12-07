#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Invoked over SSH as the Webuzo application owner, never root.
[[ $# == 4 ]] || { echo 'Usage: deploy-passenger.sh APP_PATH RELEASE_ID HEALTH_URL RUN_MIGRATIONS' >&2; exit 1; }
app_path=$(realpath -e -- "$1")
release_id=$2
health_url=$3
run_migrations=$4
[[ "$app_path" == "$HOME/"* && "$app_path" != "$HOME" ]] || { echo 'Application must be inside the SSH user home' >&2; exit 1; }
[[ "$release_id" =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]] || exit 1
[[ "$health_url" =~ ^https://[a-zA-Z0-9.-]+/health$ ]] || exit 1
[[ "$run_migrations" == true || "$run_migrations" == false ]] || exit 1
[[ -f "$app_path/.env" ]] || { echo 'Create the production .env in the Webuzo application directory first' >&2; exit 1; }

export PATH="/usr/local/apps/nodejs22/bin:$PATH"
export NODE_ENV=production
unset NODE_OPTIONS NODE_PATH VERCEL
node_bin=/usr/local/apps/nodejs22/bin/node
[[ -x "$node_bin" ]] || { echo 'Webuzo Node.js 22 is missing' >&2; exit 1; }
"$node_bin" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major !== 22 || minor < 12) { console.error("Prisma 7 requires Node.js 22.12 or newer in the 22.x series"); process.exit(1); }'
for command in npm tar curl flock; do command -v "$command" >/dev/null || { echo "Missing command: $command" >&2; exit 1; }; done

deploy_root="$HOME/.api-hrms-deploy"
mkdir -p "$deploy_root/releases" "$app_path/tmp"
exec 9>"$deploy_root/deploy.lock"
flock -w 30 9 || { echo 'Another deployment is running' >&2; exit 1; }

# Check Passenger restart permissions before installing or activating a release.
restart_file="$app_path/tmp/restart.txt"
[[ -w "$app_path/tmp" && -x "$app_path/tmp" ]] || {
  echo "Passenger restart directory must be writable and searchable by $(id -un): $app_path/tmp" >&2
  exit 1
}
if [[ -e "$restart_file" || -L "$restart_file" ]]; then
  [[ -f "$restart_file" && -w "$restart_file" ]] || {
    echo "Passenger restart.txt must be a regular file writable by $(id -un): $restart_file" >&2
    exit 1
  }
fi

release="$deploy_root/releases/$release_id"
mkdir "$release"
tar -xzf "$deploy_root/incoming/$release_id/release.tar.gz" -C "$release" --no-same-owner
[[ -f "$release/dist/index.js" && -f "$release/dist/release.json" ]] || { echo 'Release is missing compiled startup file or revision' >&2; exit 1; }
expected_commit=${release_id%%-*}
"$node_bin" -e 'if (require(process.argv[1]).commit !== process.argv[2]) process.exit(1)' "$release/dist/release.json" "$expected_commit"

# Dotenv and filesystem operations keep using the stable Webuzo application root.
ln -s "$app_path/.env" "$release/.env"
mkdir -p "$app_path/uploads"
ln -s "$app_path/uploads" "$release/uploads"
cd "$release"
# Keep the CLI available for generation and optional migrations. Only explicitly
# reviewed commands run; npm lifecycle scripts are disabled on the VPS.
npm ci --include=dev --ignore-scripts --no-audit --no-fund
"$node_bin" node_modules/prisma/build/index.js generate
if [[ "$run_migrations" == true ]]; then
  "$node_bin" node_modules/prisma/build/index.js migrate deploy
fi

previous_dist=''
if [[ -L "$app_path/dist" ]]; then
  previous_dist=$(readlink -f -- "$app_path/dist")
elif [[ -e "$app_path/dist" ]]; then
  [[ -d "$app_path/dist" ]] || { echo 'Existing dist is not a directory' >&2; exit 1; }
  # Keep legacy output beside the old node_modules so rollback still resolves it.
  previous_dist="$app_path/.dist-legacy-$release_id"
fi
activated=false
rollback() {
  local status=${1:-$?}
  trap - ERR INT TERM
  if [[ "$activated" == true ]]; then
    if [[ -n "$previous_dist" ]]; then
      ln -s "$previous_dist" "$app_path/.dist-rollback-$release_id"
      mv -Tf -- "$app_path/.dist-rollback-$release_id" "$app_path/dist"
      if touch "$restart_file"; then
        echo 'Restored the previous dist and requested a Passenger restart.' >&2
      else
        echo 'Restored the previous dist, but Passenger restart failed. Check tmp/restart.txt permissions.' >&2
      fi
    else
      # First deployment has no previous application to restore.
      unlink "$app_path/dist"
      touch "$restart_file" || echo 'Passenger restart failed. Check tmp/restart.txt permissions.' >&2
      echo 'First deployment failed; no previous dist was available.' >&2
    fi
  fi
  echo 'Deployment failed. Any applied database migrations have NOT been reversed.' >&2
  exit "$status"
}
trap rollback ERR
trap 'rollback 130' INT
trap 'rollback 143' TERM

# Node resolves dist/index.js to its real path, so each release uses its own
# node_modules. The Webuzo startup file stays dist/index.js.
ln -s "$release/dist" "$app_path/.dist-next-$release_id"
if [[ -d "$app_path/dist" && ! -L "$app_path/dist" ]]; then
  mv -- "$app_path/dist" "$previous_dist"
  activated=true
fi
mv -Tf -- "$app_path/.dist-next-$release_id" "$app_path/dist"
activated=true
touch "$restart_file"

# Compare the served commit, so an old Passenger worker cannot pass the check.
healthy=false
for attempt in {1..30}; do
  if curl --fail --silent --show-error --connect-timeout 5 --max-time 10 \
      -H 'Cache-Control: no-cache' "$health_url?deploy=$release_id" > "$release/health-response.json" \
      && "$node_bin" -e 'const fs=require("fs"); const r=JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if(r.success!==true || r.data?.status!=="OK" || r.data?.commit!==process.argv[2]) process.exit(1)' "$release/health-response.json" "$expected_commit"; then
    healthy=true
    break
  fi
  sleep 2
done
[[ "$healthy" == true ]] || { echo 'New release did not become healthy' >&2; false; }
trap - ERR INT TERM
printf '%s\n' "$release_id" > "$deploy_root/last-successful-release"
echo "Deployed $expected_commit successfully through Passenger."
