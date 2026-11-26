#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
base=/web--backup/img2
web=/opt/1panel/apps/openresty/openresty/www/sites/chatimg2.cn/index
stage=$1
checksum=$2
[[ "$stage" =~ ^/web--backup/img2/\.deploy/[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$ ]] || exit 2
[[ "$checksum" =~ ^[a-f0-9]{64}$ ]] || exit 2
exec 9>"$base/.deploy.lock"
flock -n 9 || { echo 'Another deployment is running'; exit 1; }
cd "$base"
# A legacy panel export may write comment lines as `; comment`. Docker Compose
# treats those as malformed dotenv assignments. Preserve the original first.
if grep -q '^;' "$base/.env" 2>/dev/null; then
    env_backup="$base/.env.before-compose-$(basename "$stage")"
    cp -p "$base/.env" "$env_backup"
    sed -i 's/^;/#/' "$base/.env"
    echo "Normalized legacy dotenv comment lines; backup: $env_backup"
fi
# Compose errors can echo dotenv secrets; retain diagnostics privately on the server.
if ! docker compose -f compose.yml config --quiet >"$stage/compose-check.log" 2>&1; then
    echo "Compose configuration invalid. No application changes made. Private diagnostic: $stage/compose-check.log"
    exit 1
fi
printf '%s  %s\n' "$checksum" "$stage/release.tar.gz" | sha256sum -c -
tar -xzf "$stage/release.tar.gz" -C "$stage"
test -s "$stage/chatimg2-0.0.1-SNAPSHOT.jar"
test -s "$stage/frontend/index.html"
old_image=$(docker inspect chatimg2-api --format '{{.Image}}')
backup_tag="chatimg2-backend:rollback-$(basename "$stage")"
docker image tag "$old_image" "$backup_tag"
cp -p chatimg2-0.0.1-SNAPSHOT.jar "$stage/previous.jar"
tar -czf "$stage/previous-frontend.tar.gz" -C "$web" .
# Keep backups until an operator explicitly removes them.
previous_web="${web}.previous-$(basename "$stage")"
web_changed=0
changed=0
rollback() {
    result=$?
    trap - ERR INT TERM
    echo 'Deployment failed; restoring application artifacts. Database migrations are NOT reversed.'
    if [[ "$changed" == 1 ]]; then
        cp -p "$stage/previous.jar" chatimg2-0.0.1-SNAPSHOT.jar
        if [[ "$web_changed" == 1 && -d "$previous_web" ]]; then
            mv "$web" "${web}.failed-$(basename "$stage")"
            mv "$previous_web" "$web"
        fi
        printf 'services:\n  app:\n    image: %s\n' "$backup_tag" > "$stage/rollback.yml"
        docker compose -f compose.yml -f "$stage/rollback.yml" up -d --no-deps --no-build app || echo 'ROLLBACK FAILED: manual intervention required'
    fi
    exit "${result:-1}"
}
trap rollback ERR INT TERM
changed=1
cp "$stage/chatimg2-0.0.1-SNAPSHOT.jar" chatimg2-0.0.1-SNAPSHOT.jar
docker compose -f compose.yml build app
docker compose -f compose.yml up -d --no-deps --no-build app
healthy=0
for attempt in $(seq 1 60); do
    running=$(docker inspect chatimg2-api --format '{{.State.Running}}')
    if [[ "$running" == true ]]; then
        code=$(curl --max-time 3 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8082/api/auth/me || true)
        if [[ "$code" == 200 || "$code" == 401 || "$code" == 403 ]]; then healthy=1; break; fi
    fi
    sleep 2
done
[[ "$healthy" == 1 ]] || { echo 'Backend health check failed'; false; }
# Prepare adjacent directory so the directory renames stay on the same filesystem.
next="${web}.deploy-$(basename "$stage")"
mkdir "$next"
cp -a "$stage/frontend/." "$next/"
# Retain hashed assets for clients with a previously cached index.html.
if [[ -d "$web/assets" ]]; then mkdir -p "$next/assets"; cp -an "$web/assets/." "$next/assets/"; fi
chmod -R a+rX "$next"
# Keep previous web directory adjacent (same filesystem) for reliable rollback.
mv "$web" "$previous_web"
if ! mv "$next" "$web"; then
    mv "$previous_web" "$web"
    false
fi
# Record location for rollback without moving data across filesystems.
web_changed=1
# Check the actual origin vhost, without depending on external DNS/CDN.
curl --fail --max-time 10 --resolve chatimg2.cn:443:127.0.0.1 https://chatimg2.cn/ -o "$stage/live-index.html"
cmp "$stage/frontend/index.html" "$stage/live-index.html"
trap - ERR INT TERM
echo "SUCCESS. Backup image: $backup_tag; artifacts: $stage"
