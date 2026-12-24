#!/usr/bin/env bash
# Auditoría de SOLO LECTURA: versión que corre, cantidades Chatwoot vs Loopchat y backups disponibles.
# Uso (en el VPS, con un usuario que pueda usar docker; sudo solo hace falta para listar los backups):
#   sudo bash audit-readonly.sh [/opt/loopchat]
#
# No despliega, no reinicia, no escribe en ninguna base (sesiones de PostgreSQL en solo lectura), no toca backups ni
# retención. Imprime versiones, fechas y cantidades por empresa: ni textos, ni teléfonos, ni nombres de contactos.
# Los identificadores que compara quedan en un directorio temporal privado que se borra al terminar.
set -euo pipefail
umask 077
REPO="${1:-/opt/loopchat}"
BACKUPS="${BACKUPS_DIR:-/var/backups/loopchat}"
LC="${LC_PROJECT:-loopchat}"
CW="${CW_PROJECT:-chatwoot}"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

cid() { docker ps -q --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2" | head -1; }
need() { [ -n "$2" ] || { echo "No encuentro el contenedor '$1' en marcha. Proyectos: $(docker ps --format '{{.Label "com.docker.compose.project"}}' | sort -u | tr '\n' ' ')(ajustar LC_PROJECT / CW_PROJECT)"; exit 1; }; }
APP="$(cid "$LC" app)"; WORKER="$(cid "$LC" worker)"; LCDB="$(cid "$LC" db)"; CWDB="$(cid "$CW" postgres)"; RAILS="$(cid "$CW" rails)"
need "$LC/app" "$APP"; need "$LC/db" "$LCDB"; need "$CW/postgres" "$CWDB"
RO="-c default_transaction_read_only=on -c statement_timeout=60000"
lc() { docker exec -e PGOPTIONS="$RO" "$LCDB" psql -X -U loopchat -d loopchat -v ON_ERROR_STOP=1 -At -F '|' -c "$1"; }
cw() { docker exec -e PGOPTIONS="$RO" "$CWDB" psql -X -U postgres -d chatwoot -v ON_ERROR_STOP=1 -At -F '|' -c "$1"; }
# huella del código fuente: igual en la imagen y en un commit solo si los archivos son idénticos
SUM='find src scripts drizzle package.json package-lock.json -type f 2>/dev/null | LC_ALL=C sort | xargs -d "\n" sha256sum | sha256sum | cut -c1-16'

echo "== 1. Versión en ejecución ($(date -u +%FT%TZ)) =="
for pair in "app $APP" "worker $WORKER"; do
  read -r name id <<< "$pair"
  [ -n "$id" ] || { echo "$name: no está en marcha"; continue; }
  docker exec "$id" sh -c "cd /app && $SUM" > "$T/$name.sum"
  echo "$name: imagen creada $(docker inspect -f '{{.Created}}' "$(docker inspect -f '{{.Image}}' "$id")" | cut -c1-19) · contenedor iniciado $(docker inspect -f '{{.State.StartedAt}}' "$id" | cut -c1-19) · huella $(cat "$T/$name.sum")"
done
[ -z "$RAILS" ] || echo "chatwoot: $(docker inspect -f '{{.Config.Image}}' "$RAILS")"
g() { git -c safe.directory="$REPO" -C "$REPO" "$@"; }
if g rev-parse HEAD > /dev/null 2>&1; then
  echo "carpeta $REPO: $(g rev-parse --short HEAD) · rama $(g branch --show-current) · archivos modificados: $(g --no-optional-locks status --porcelain | wc -l)"
  echo "  (la carpeta puede diferir de lo que corre; lo que vale es la comparación de huellas:)"
  found=""
  for c in $(g rev-list --all --date-order -n "${COMMITS:-60}"); do
    rm -rf "$T/src"; mkdir "$T/src"
    g archive "$c" | tar -x -C "$T/src"
    if [ "$(cd "$T/src" && bash -c "$SUM")" = "$(cat "$T/app.sum")" ]; then found="$c"; break; fi
  done
  if [ -n "$found" ]; then echo "app corre código idéntico al del commit: $(g log -1 --format='%h %cs %s' "$found") · ramas que lo contienen: $(g branch -a --contains "$found" --format='%(refname:short)' | tr '\n' ' ')"
  else echo "app NO coincide con ninguno de los últimos ${COMMITS:-60} commits de esa carpeta: hay cambios sin commit o falta traer ramas."; fi
else echo "No hay un repositorio en $REPO: no se puede identificar el commit."; fi

[ ! -s "$T/worker.sum" ] || cmp -s "$T/app.sum" "$T/worker.sum" || echo "ATENCIÓN: app y worker corren código distinto"
echo; echo "== 2. Cantidades: Chatwoot vs Loopchat =="
# primero Loopchat y después Chatwoot: un mensaje que llega en el medio no parece borrado
lc "select a.chatwoot_account_id, t.name from chatwoot_accounts a join tenants t on t.id = a.tenant_id order by 1" > "$T/tenants"
lc "select a.chatwoot_account_id || ':' || m.chatwoot_message_id from messages m join chatwoot_accounts a on a.tenant_id = m.tenant_id where m.chatwoot_message_id is not null" | LC_ALL=C sort -u > "$T/lc.msg"
lc "select a.chatwoot_account_id || ':' || c.chatwoot_conversation_id from conversations c join chatwoot_accounts a on a.tenant_id = c.tenant_id" | LC_ALL=C sort -u > "$T/lc.conv"
lc "select acc, count(*) from (select a.chatwoot_account_id acc, c.contact_id, c.channel_connection_id from conversations c join chatwoot_accounts a on a.tenant_id = c.tenant_id group by 1, 2, 3 having count(*) > 1) x group by 1" > "$T/lc.split"
cw "select account_id || ':' || id from messages" | LC_ALL=C sort -u > "$T/cw.all"
cw "select account_id || ':' || id from messages where not private and message_type <> 2" | LC_ALL=C sort -u > "$T/cw.msg"
cw "select account_id || ':' || id from messages where not private and message_type <> 2 and created_at < now() at time zone 'utc' - interval '10 minutes'" | LC_ALL=C sort -u > "$T/cw.old"
cw "select account_id || ':' || display_id from conversations" | LC_ALL=C sort -u > "$T/cw.conv"
cw "select account_id, min(created_at)::date, count(*) filter (where content_attributes::text ~ 'deleted[^a-z]{1,4}true') from messages where not private and message_type <> 2 group by 1" > "$T/cw.info"
cw "select account_id, count(*) from (select account_id, conversation_id from messages where not private and message_type <> 2 group by 1, 2 having count(*) > 20) x group by 1" > "$T/cw.long"
n() { { grep -c "^$1:" || true; }; }
field() { awk -F'|' -v a="$2" -v f="$3" '$1 == a { v = $f } END { print v == "" ? "0" : v }' "$1"; }
while IFS='|' read -r acc name; do
  echo "- $name (cuenta $acc de Chatwoot), primer mensaje: $(field "$T/cw.info" "$acc" 2)"
  echo "    conversaciones: Chatwoot $(n "$acc" < "$T/cw.conv") · Loopchat $(n "$acc" < "$T/lc.conv") · solo en Loopchat (borradas en Chatwoot) $(LC_ALL=C comm -13 "$T/cw.conv" "$T/lc.conv" | n "$acc") · solo en Chatwoot $(LC_ALL=C comm -23 "$T/cw.conv" "$T/lc.conv" | n "$acc")"
  echo "    mensajes: Chatwoot $(n "$acc" < "$T/cw.msg") · Loopchat $(n "$acc" < "$T/lc.msg") · YA NO ESTÁN en Chatwoot $(LC_ALL=C comm -13 "$T/cw.all" "$T/lc.msg" | n "$acc") · sin registro en Loopchat $(LC_ALL=C comm -23 "$T/cw.old" "$T/lc.msg" | n "$acc") · con texto eliminado a mano $(field "$T/cw.info" "$acc" 3)"
  echo "    chats con más de 20 mensajes: $(field "$T/cw.long" "$acc" 2) · contactos con historial en varias conversaciones: $(field "$T/lc.split" "$acc" 2)"
done < "$T/tenants"

echo; echo "== 3. Backups disponibles =="
lc "select 'último ' || name || ': ' || last_status || ' · corrió ' || last_run_at::timestamp(0) || ' · último correcto ' || coalesce(last_ok_at::timestamp(0)::text, 'nunca') || ' (UTC)' from ops_heartbeats where name like '%backup%' or name like '%restore%' order by name"
summary() { awk -v w="$1" '{ if (!min || $1 < min) min = $1; if ($1 > max) max = $1; n++ } END { if (n) printf "%s: %d copias · más vieja %s · más nueva %s\n", w, n, min, max; else printf "%s: ninguna\n", w }'; }
stamps() { { grep -oE '^loopchat-[0-9]{8}T[0-9]{6}Z\.(tar|tar\.enc)$' || true; } | cut -c10-25; }
if [ -r "$BACKUPS" ] && [ -x "$BACKUPS" ]; then find "$BACKUPS" -maxdepth 1 -type f -printf '%f\n' | stamps | summary "locales ($BACKUPS)"; else echo "locales: sin permiso para leer $BACKUPS (correr con sudo)"; fi
for d in /home/*/pre-*.dump /root/pre-*.dump; do [ ! -f "$d" ] || echo "manual: $d · $(date -u -r "$d" +%F) · $(stat -c %s "$d") bytes"; done
ETC="${ETC_DIR:-/etc/loopchat}"
CONF="$ETC/rclone.conf"
REMOTE="$(sed -nE 's/^RCLONE_REMOTE="?([^"]*)"?$/\1/p' "$ETC/backup.env" 2>/dev/null || true)"
if [ -n "$REMOTE" ] && [ -f "$CONF" ]; then
  # contenedor descartable de la misma imagen, solo para listar nombres
  if docker run --rm -v "$CONF:/run/rclone.conf:ro" "$(docker inspect -f '{{.Image}}' "$APP")" rclone --config /run/rclone.conf lsf --max-depth 1 "$REMOTE" > "$T/r2" 2> /dev/null; then stamps < "$T/r2" | summary "externas"; else echo "externas: no se pudo listar"; fi
else echo "externas: sin configuración legible (correr con sudo) o no configuradas"; fi
systemctl list-timers --all --no-pager 2>/dev/null | grep -i loopchat || echo "temporizador de backup: no encontrado"
echo; echo "Listo. No se modificó nada."
