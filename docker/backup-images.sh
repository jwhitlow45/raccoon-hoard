#!/bin/sh
# Backs up the database with its image files, and restores them
# (docs/design/m4b-images.md, section 5.10 and Appendix J).
#
# Copied from raccoon-vtt's docker/backup.sh at commit 282963d130ec: its
# lock, the file list read from the dump, the copy from each file's place or
# from the trash through a checked .part file, the completion record written
# last, and the restore. For Hoard's paths, run once or as a restore, without
# the nightly loop, retention, the 2 GiB floor or the log, which milestone 10's
# backup service adds. The dump leaves out the data of sessions, email links
# and rate counts, each backup keeps the IDs of deleted accounts beside its
# dump, and the restore marks itself unfinished before it touches the
# database, so the server refuses to start until finish-restore has deleted
# those accounts again.
#
# docker-compose.server.yml's `backup` and `restore` services run this file,
# mounted read-only, in docker/backup.Dockerfile's image, the postgres
# service's own pinned image, so pg_dump matches the server exactly:
#
#   sh /backup/backup-images.sh once               one backup now
#   sh /backup/backup-images.sh restore <name>     in the `restore` service only (docs/operations.md, Restoring a backup)
#
# Both run as the app's own user, UID 1000, with no capabilities. The server
# keeps every image owner-only, so the backup reads them as that user,
# through a read-only mount, and writes only the backups volume, which its
# image makes that user's. The restore puts each file back as that user, so
# every folder and file it makes on the image volume is the app's.
#
# What makes a backup good is its completion record, `<name>.good`, written
# on the backups volume last of all, only by a run that passed every step.
#
# One run at a time: `once` and `restore` both take one flock on
# /backups/.lock before anything else.
#
# Variables named BACKUP_TEST_* exist for server/backup.itest.ts alone. The
# compose file never sets them, and unset they change nothing.

set -u
set -o pipefail
# A dump holds every account's address and password hash, and an image file is
# a member's picture, so everything this makes is its user's alone.
umask 077

BACKUPS=/backups
STORE="$BACKUPS/images"
LOCK="$BACKUPS/.lock"
# The image volume: read-only for the backup, writable for the restore.
IMAGES=/data/images
RUN_ID_PATTERN='[a-z0-9]\{8\}'
NAME_PATTERN="^hoard-[0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}-[0-9]\{6\}-$RUN_ID_PATTERN\$"
NO_SCHEMA="The database has no Raccoon Hoard schema of this version yet. Start hoard first, then back up."
APP_USER=1000

# An account ID, a lower-case UUID, which alone may be a line of a deleted-accounts list.
UUID='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
# A line of a dump's file list, as list_dump writes it and server/images/paths.ts names the file, so no line can
# name a path outside an image's place. An extended pattern for grep -E, since BusyBox's grep takes no \| in a
# basic one.
LIST_LINE="^campaigns/$UUID/[0-9a-f]{2}/$UUID-(full|phone|small)-v[1-9][0-9]{0,2}\\.webp\$"

say() { printf '%s\n' "$*"; }
complain() { printf '%s\n' "$*" >&2; }

# psql as the owner, with the PG* variables the service sets, SQL on stdin or in -c.
sql() { psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }

size_of() { stat -c %s "$1" 2>/dev/null; }

# The length of a regular file, or a failure for anything else: a missing
# path, a folder, or a size that cannot be read. Two missing files must
# never compare equal as two empty answers.
file_size() {
  [ -f "$1" ] || return 1
  n=$(stat -c %s "$1" 2>/dev/null) || return 1
  case $n in '' | *[!0-9]*) return 1 ;; esac
  printf '%s\n' "$n"
}

# A record's field, `key=value` on its own line.
field() { sed -n "s/^$2=//p" "$1" | head -n 1; }

# The account IDs a deleted-accounts list holds, one a line. No file is no
# IDs. A file it cannot read, or a line that is no ID, fails, since a missed
# ID would bring a deleted account back.
ids_of() {
  [ -e "$1" ] || return 0
  # awk's own words would name the file, so the caller's say what failed.
  awk -v pat="^$UUID\$" '$0 == "" { next } $0 !~ pat { bad = 1; exit } { print } END { exit bad }' "$1" 2>/dev/null
}

# Every good backup's deleted-accounts list, one ID a line, or the name of
# the first good backup whose list is missing or cannot be read whole, on
# stderr, and a failure. Each list holds the one before it, so all of them
# hold what the newest holds, and no two backups started in one second can
# make an older list pass for the newest.
good_lists() {
  for r in "$BACKUPS"/hoard-*.good; do
    [ -e "$r" ] || continue
    if [ ! -f "${r%.good}.deleted" ] || ! ids_of "${r%.good}.deleted"; then
      basename "$r" .good >&2
      return 1
    fi
  done
  return 0
}

# Pauses once at a named point for the test, which kills or resumes the run.
PAUSED=""
test_pause() {
  [ "${BACKUP_TEST_PAUSE:-}" = "$1" ] && [ -z "$PAUSED" ] || return 0
  PAUSED=$1
  : > "/tmp/.test-paused-$1"
  while [ ! -e /tmp/.test-resume ]; do sleep 0.1; done
  rm -f /tmp/.test-resume "/tmp/.test-paused-$1"
}

# The lock ----------------------------------------------------------------

# Made by the backup, readable by its user alone, as the restore runs as that user too.
ensure_lock() {
  [ -e "$LOCK" ] || : > "$LOCK"
}

# BusyBox flock takes the lock on a read-only descriptor, so the restore takes it through its read-only mount.
take_lock() {
  # A failed redirection on exec would end the whole script, so look first.
  [ -r "$LOCK" ] || return 1
  exec 9<"$LOCK"
  flock -n 9
}

release_lock() {
  flock -u 9 2>/dev/null
  exec 9<&-
}

# What the dump names and what is where -------------------------------------

# The files the dump's image rows name, one per line as
# `campaigns/<campaign>/<first two characters of the ID>/<ID>-<size>-v<pipeline>.webp`,
# the path server/images/paths.ts builds (storedImagePaths): the full file, the
# phone file when the row says so, and the small file of every image from
# pipeline 2 on (docs/design/m4b-covers.md, section 11). COPY's text format
# writes a boolean as t or f. A row that does not parse, or a dump with no
# image rows at all, fails the whole list, since a list that leaves a file out
# is not a backup.
list_dump() {
  pg_restore --data-only --table=assets --file=- "$1" | awk -v uuid="^$UUID\$" '
    /^COPY public\.assets \(/ {
      cols = $0
      sub(/^COPY public\.assets \(/, "", cols)
      sub(/\) FROM stdin;$/, "", cols)
      n = split(cols, names, ", ")
      for (i = 1; i <= n; i++) col[names[i]] = i
      if (!("campaign_id" in col) || !("id" in col) || !("pipeline" in col) || !("phone" in col)) { bad = 1; exit 1 }
      inside = 1
      seen = 1
      next
    }
    inside && $0 == "\\." { inside = 0; next }
    inside {
      split($0, f, "\t")
      campaign = f[col["campaign_id"]]
      id = f[col["id"]]
      pipeline = f[col["pipeline"]]
      phone = f[col["phone"]]
      if (campaign !~ uuid || id !~ uuid || pipeline !~ /^[1-9][0-9]?[0-9]?$/ || (phone != "t" && phone != "f")) { bad = 1; exit 1 }
      base = "campaigns/" campaign "/" substr(id, 1, 2) "/" id
      print base "-full-v" pipeline ".webp"
      if (phone == "t") print base "-phone-v" pipeline ".webp"
      if (pipeline + 0 >= 2) print base "-small-v" pipeline ".webp"
    }
    END { if (bad || !seen) exit 1 }
  ' | sort -u
}

# Sizes of what is on the image volume, in its trash, and in the copy, then
# one line per listed file:
#   ok <path> <size>              copied at the source's length
#   kept <path>                   its source is gone, and its copy is in place
#   copy <path> <size> <source>   missing from the copy, or at another length
#   missing <path>                gone everywhere
# The trash holds a file at `trash/<UTC day>/` and then the same path, so a
# listed file is found under any day.
plan() {
  dir=$(mktemp -d)
  ( cd "$IMAGES" && find campaigns -mindepth 3 -maxdepth 3 -type f -name '*.webp' | xargs -r stat -c '%s %n' ) > "$dir/live" 2>/dev/null
  if [ -d "$IMAGES/trash" ]; then
    ( cd "$IMAGES/trash" && find . -mindepth 5 -maxdepth 5 -type f -name '*.webp' | grep -E '^\./[0-9]{4}-[0-9]{2}-[0-9]{2}/campaigns/' | xargs -r stat -c '%s %n' ) > "$dir/trash" 2>/dev/null
  else
    : > "$dir/trash"
  fi
  ( cd "$STORE" && find . -type f ! -name '*.part' | xargs -r stat -c '%s %n' ) > "$dir/copy" 2>/dev/null
  awk -v LIVE="$dir/live" -v TRASH="$dir/trash" -v COPY="$dir/copy" -v SRC="$IMAGES" '
    FILENAME == LIVE { live[$2] = $1; next }
    FILENAME == TRASH { p = $2; sub(/^\.\/[^\/]+\//, "", p); if (!(p in trash)) { trash[p] = $1; where[p] = substr($2, 3) } next }
    FILENAME == COPY { p = $2; sub(/^\.\//, "", p); copy[p] = $1; next }
    {
      line = $0
      if (line in live) { size = live[line]; src = SRC "/" line }
      else if (line in trash) { size = trash[line]; src = SRC "/trash/" where[line] }
      else { print ((line in copy) ? "kept " : "missing ") line; next }
      if ((line in copy) && copy[line] == size) print "ok " line " " size
      else print "copy " line " " size " " src
    }
  ' "$dir/live" "$dir/trash" "$dir/copy" "$1"
  status=$?
  rm -rf "$dir"
  return $status
}

# One backup ---------------------------------------------------------------

# Set as the run goes, for its last line.
OUTCOME=failed
ERROR=""
DUMP_BYTES=""
COPIED=0

run_backup() {
  RUN_ID=$(tr -dc 'a-z0-9' </dev/urandom | head -c 8)
  # One run a second at most, so names sort by the time each run started,
  # and "oldest first" and the restore's lists never meet a tie.
  while :; do
    START=$(date -u +%s)
    STAMP=$(date -u -d "@$START" +%Y-%m-%d-%H%M%S)
    ls "$BACKUPS"/hoard-"$STAMP"-* > /dev/null 2>&1 || break
    sleep 1
  done
  NAME="hoard-$STAMP-$RUN_ID"
  OUTCOME=failed
  ERROR=""
  DUMP_BYTES=""
  COPIED=0

  # 1. The schema first: a database the app has not brought up to this
  # milestone has no record of deleted accounts, so the run stops here,
  # before anything is written.
  if ! exists=$(sql -c "select to_regclass('public.deleted_accounts') is not null"); then
    complain "backup $NAME: failed: the database did not answer"
    return 1
  fi
  if [ "$exists" != t ]; then
    complain "$NO_SCHEMA"
    return 1
  fi
  # What an interrupted run left: its .part files, and a dump, a list or a
  # deleted-accounts list without a completion record, which is no backup.
  mkdir -p "$STORE"
  rm -f "$BACKUPS"/*.part
  find "$STORE" -type f -name '*.part' -exec rm -f {} + 2>/dev/null
  for f in "$BACKUPS"/hoard-*.dump "$BACKUPS"/hoard-*.files "$BACKUPS"/hoard-*.deleted; do
    [ -e "$f" ] && [ ! -e "${f%.*}.good" ] && rm -f "$f"
  done
  for f in "$BACKUPS"/hoard-*.good; do [ -e "$f" ] && [ ! -e "${f%.good}.dump" ] && rm -f "$f" "${f%.good}.files" "${f%.good}.deleted"; done

  backup_steps
  case $OUTCOME in
    good) say "backup $NAME: good, $DUMP_BYTES byte dump, $COPIED image files copied" ;;
    *) complain "backup $NAME: $OUTCOME: $ERROR" ;;
  esac
  [ "$OUTCOME" = good ]
}

backup_steps() {
  part="$BACKUPS/$NAME.dump.part"
  list="$BACKUPS/$NAME.files"
  deleted="$BACKUPS/$NAME.deleted"

  # 2. The dump, writing straight to its file so the archive stays
  # seekable. It leaves out restore_pending, so restoring it never drops a
  # restore's mark, and the rows of sessions, email links and rate counts,
  # which a restore must never bring back. Then the whole archive is read
  # back, every table's data and not only the catalog, which
  # pg_restore --list alone would read.
  case ${BACKUP_TEST_DUMP:-} in
    fail) sh -c 'printf PGDMP > "$1"; exit 3' sh "$part" ;;
    *)
      pg_dump --format=custom --exclude-table=public.restore_pending \
        --exclude-table-data=public.auth_sessions --exclude-table-data=public.email_tokens \
        --exclude-table-data=public.rate_events --file="$part"
      ;;
  esac
  status=$?
  if [ "$status" -ne 0 ]; then
    rm -f "$part"
    ERROR="pg_dump failed with status $status"
    return
  fi
  if ! pg_restore --file=/dev/null "$part"; then
    rm -f "$part"
    ERROR="the dump did not read back whole"
    return
  fi
  DUMP_BYTES=$(size_of "$part")

  # 3. What the dump names, written beside it before the rename, so a dump
  # under its final name always has its list.
  if ! list_dump "$part" > "$list.part"; then
    rm -f "$part" "$list.part"
    ERROR="the dump's image rows could not be listed"
    return
  fi
  mv "$list.part" "$list"
  mv "$part" "$BACKUPS/$NAME.dump"
  count=$(wc -l < "$list" | tr -d ' ')
  test_pause listed

  # 4. The copy, each file from its place or, deleted since the dump, from
  # the trash, through a .part checked by length, so a file under its final
  # name is always whole.
  steps=$(mktemp)
  if ! plan "$list" > "$steps"; then
    rm -f "$steps"
    OUTCOME=partial
    ERROR="the image volume could not be read"
    return
  fi
  test_pause planned
  failed=0
  while read -r what path size src; do
    [ "$what" = copy ] || continue
    dest="$STORE/$path"
    mkdir -p "${dest%/*}"
    # Deleted since the plan was made: it waits in the trash.
    if [ ! -e "$src" ]; then
      for t in "$IMAGES"/trash/*/"$path"; do [ -e "$t" ] && src=$t && break; done
    fi
    if cp "$src" "$dest.part" 2>/dev/null && [ "$(size_of "$dest.part")" = "$size" ]; then
      mv "$dest.part" "$dest"
      COPIED=$((COPIED + 1))
    else
      rm -f "$dest.part"
      failed=$((failed + 1))
    fi
  done < "$steps"
  rm -f "$steps"

  # 5. The check, from a fresh look: every listed file in the copy at its
  # source's length, or in the copy under its final name once its source
  # left the trash.
  if ! short=$(plan "$list" | awk '$1 == "copy" || $1 == "missing" { n++ } END { printf "%.0f\n", n }'); then
    OUTCOME=partial
    ERROR="the image volume could not be read"
    return
  fi
  if [ "$short" -ne 0 ]; then
    OUTCOME=partial
    ERROR="$short of $count listed image files are not in the copy"
    [ "$failed" -gt 0 ] && ERROR="$ERROR ($failed could not be read or copied whole)"
    return
  fi

  # 6. The deleted accounts' IDs: the database's record, the image volume's
  # file, which the app appends to once a deletion commits, and the earlier
  # backups' lists, so the lists only grow and the newest holds every one.
  ids=$(mktemp)
  if ! { sql -c "select id from public.deleted_accounts" && ids_of "$IMAGES/deleted-accounts" && good_lists 2>/dev/null; } > "$ids"; then
    rm -f "$ids"
    ERROR="the deleted accounts' IDs could not be read whole"
    return
  fi
  sort -u "$ids" > "$deleted.part"
  rm -f "$ids"
  accounts=$(wc -l < "$deleted.part" | tr -d ' ')
  test_pause deleted
  mv "$deleted.part" "$deleted"

  # 7. The completion record, last of all.
  {
    printf 'run=%s\n' "$RUN_ID"
    printf 'started=%s\n' "$START"
    printf 'dump=%s.dump\n' "$NAME"
    printf 'bytes=%s\n' "$DUMP_BYTES"
    printf 'files=%s.files\n' "$NAME"
    printf 'count=%s\n' "$count"
    printf 'copied=%s\n' "$COPIED"
    printf 'deleted=%s.deleted\n' "$NAME"
    printf 'accounts=%s\n' "$accounts"
    printf 'finished=%s\n' "$(date -u +%s)"
  } > "$BACKUPS/$NAME.good.part" && mv "$BACKUPS/$NAME.good.part" "$BACKUPS/$NAME.good"
  if [ ! -e "$BACKUPS/$NAME.good" ]; then
    ERROR="the completion record could not be written"
    return
  fi
  OUTCOME=good
}

# Restore ------------------------------------------------------------------

FINISH="docker compose -f docker-compose.server.yml run --rm hoard node server/admin.ts finish-restore"

restore() {
  name=${1:-}
  name=${name##*/}
  name=${name%.dump}
  name=${name%.good}
  # A brand new volume first mounted here, where this image has no
  # /data/images, belongs to root, and nothing could be put back in it. The
  # app's image makes it the app's.
  if [ "$(stat -c %u "$IMAGES" 2>/dev/null)" != "$APP_USER" ]; then
    complain "The image volume is not the app's yet. Start the stack once with docker compose -f docker-compose.server.yml up -d, then stop hoard and restore."
    return 2
  fi
  if [ ! -e "$LOCK" ]; then
    complain "There are no backups yet: no backup has run on this volume."
    return 2
  fi
  if ! printf '%s\n' "$name" | grep -q "$NAME_PATTERN"; then
    complain "Name the backup to restore, for example: hoard-2026-12-14-040000-abcd1234"
    list_good >&2
    return 2
  fi
  if ! take_lock; then
    complain "A backup or a restore is running. Wait for it to finish, then restore."
    return 1
  fi
  restore_locked "$name"
  status=$?
  release_lock
  return $status
}

list_good() {
  found=0
  for r in "$BACKUPS"/hoard-*.good; do
    [ -e "$r" ] || continue
    [ $found -eq 0 ] && say "Good backups, oldest first:"
    found=1
    say "  $(basename "$r" .good)"
  done
  [ $found -eq 0 ] && say "There are no good backups."
  return 0
}

# How many listed files the restore could not put in place: neither a
# whole copy on the backups volume nor a file already at its place, which
# the restore never overwrites.
unrestorable() {
  bad=0
  while IFS= read -r path; do
    if ! printf '%s\n' "$path" | grep -Eq "$LIST_LINE"; then
      bad=$((bad + 1))
    elif ! file_size "$STORE/$path" > /dev/null && ! file_size "$IMAGES/$path" > /dev/null; then
      bad=$((bad + 1))
    fi
  done < "$1"
  printf '%s\n' "$bad"
}

restore_locked() {
  name=$1
  dump="$BACKUPS/$name.dump"
  files="$BACKUPS/$name.files"

  # 1. A good backup, whole: its record, its dump and its file list, and
  # every file it lists at hand, before anything changes. Its
  # deleted-accounts list is read with every other in step 2.
  if [ ! -f "$BACKUPS/$name.good" ] || [ ! -f "$dump" ] || [ ! -r "$files" ]; then
    complain "$name is not a good backup: it has no completion record, or its dump or file list is gone. Nothing was restored."
    list_good >&2
    return 2
  fi
  listed=$(wc -l < "$files" | tr -d ' ')
  lost=$(unrestorable "$files")
  if [ "$lost" -ne 0 ]; then
    complain "$lost of the $listed image files $name lists are missing from the backups volume, so it cannot be restored whole. Nothing was restored. Choose another backup."
    list_good >&2
    return 1
  fi

  # 2. Every account deleted since: the newest list on the backups volume,
  # whichever backup is chosen, since the lists only grow, read as every
  # good backup's list, the image volume's file and the current database's
  # own record when it has one.
  ids=$(mktemp)
  if ! unread=$(good_lists 2>&1 > "$ids"); then
    complain "$unread's list of deleted accounts can't be read whole, and every backup's list is read, whichever is chosen, since the newest holds each deletion before it. Nothing was restored."
    rm -f "$ids"
    return 1
  fi
  if ! ids_of "$IMAGES/deleted-accounts" >> "$ids"; then
    complain "The image volume's deleted-accounts file can't be read whole. It holds one account ID a line. Nothing was restored."
    rm -f "$ids"
    return 1
  fi
  if ! recorded=$(sql -c "select to_regclass('public.deleted_accounts') is not null"); then
    complain "The database did not answer. Nothing was restored."
    rm -f "$ids"
    return 1
  fi
  if [ "$recorded" = t ] && ! sql -c "select id from public.deleted_accounts" >> "$ids"; then
    complain "The database's record of deleted accounts could not be read. Nothing was restored."
    rm -f "$ids"
    return 1
  fi
  all=$(mktemp)
  sort -u "$ids" > "$all"
  rm -f "$ids"
  accounts=$(wc -l < "$all" | tr -d ' ')

  # The app would go on serving and writing over the restored rows, so
  # nothing may be connected. pg_isready's brief connections are the reason
  # for the second look.
  for try in 1 2 3; do
    others=$(sql -c "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'") || {
      complain "The database did not answer. Nothing was restored."
      rm -f "$all"
      return 1
    }
    [ "$others" = 0 ] && break
    [ "$try" = 3 ] && {
      complain "Something is still connected to the database. Stop hoard first, with docker compose -f docker-compose.server.yml stop hoard, then restore again. Nothing was restored."
      rm -f "$all"
      return 1
    }
    sleep 1
  done

  # 3. The restore is marked unfinished before the database changes: the
  # file first, then the row, committed on its own, so a restore stopped at
  # any later point leaves the server refusing to start. The image volume's
  # list of deleted accounts takes every ID found, so finish-restore, which
  # reads it, deletes each again even if this run stops before step 4 writes
  # them into the restored database.
  if ! : > "$IMAGES/restore-pending"; then
    complain "The image volume could not be written. Nothing was restored."
    rm -f "$all"
    return 1
  fi
  if ! cp "$all" "$IMAGES/deleted-accounts.part" || ! mv "$IMAGES/deleted-accounts.part" "$IMAGES/deleted-accounts"; then
    rm -f "$IMAGES/deleted-accounts.part"
    complain "The image volume's deleted-accounts file could not be written. Nothing in the database was restored, and the server will not start until this restore or finish-restore runs whole."
    rm -f "$all"
    return 1
  fi
  if ! printf '%s\n' \
    "create table if not exists public.restore_pending (one boolean primary key default true check (one), started_at timestamptz not null default now());" \
    "insert into public.restore_pending default values on conflict do nothing;" | sql; then
    complain "The database could not be marked as mid-restore. Nothing in the database was restored, and the server will not start until this restore or finish-restore runs whole."
    rm -f "$all"
    return 1
  fi
  test_pause marked

  # 4. The dump, in one transaction, with no owners or grants of its own:
  # the schema's run in finish-restore grants the app's role, which a lost
  # database may not hold yet. The mark survives, since the dump leaves its
  # table out. Then every ID goes back into the restored record.
  say "Restoring the database from $name..."
  if ! pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error --dbname="$PGDATABASE" "$dump"; then
    complain "The database restore failed, and was rolled back. The server will not start until a restore runs whole, or finish-restore runs."
    rm -f "$all"
    return 1
  fi
  # Each line was checked as a UUID, so each quoted value holds nothing else. On stdin, so no list is too long for an
  # argument.
  if [ -s "$all" ] && ! awk -v q="'" 'BEGIN { print "insert into public.deleted_accounts (id) values" }
      { printf "%s(%s%s%s)", (NR > 1 ? ",\n" : ""), q, $0, q }
      END { print "\non conflict (id) do nothing;" }' "$all" | sql; then
    complain "The database is restored, but its record of deleted accounts could not be written. Run this restore again."
    rm -f "$all"
    return 1
  fi
  rm -f "$all"
  test_pause restored

  # 5. Each listed file at its row's place, never in the trash and never
  # over a file already there, through a .restoring file checked by length.
  say "Putting the image files back..."
  copied=0
  failed=0
  while IFS= read -r path; do
    dest="$IMAGES/$path"
    [ -e "$dest" ] && continue
    rm -f "$dest.restoring"
    mkdir -p "${dest%/*}"
    want=$(file_size "$STORE/$path") || want=""
    if [ -n "$want" ] && cp "$STORE/$path" "$dest.restoring" && [ "$(file_size "$dest.restoring")" = "$want" ]; then
      mv "$dest.restoring" "$dest"
      copied=$((copied + 1))
    else
      rm -f "$dest.restoring"
      failed=$((failed + 1))
    fi
  done < "$files"
  # Each listed file must now be a regular file at its place, at its copy's
  # length where the backups volume holds one.
  missing=0
  while IFS= read -r path; do
    have=$(file_size "$IMAGES/$path") || {
      missing=$((missing + 1))
      continue
    }
    want=$(file_size "$STORE/$path") || continue
    [ "$have" = "$want" ] || missing=$((missing + 1))
  done < "$files"
  if [ "$missing" -ne 0 ]; then
    complain "The database is restored, but $missing of its image files are not on the image volume ($failed failed to copy). Run this restore again."
    return 1
  fi
  say "Restored $name, with $copied image files put back and $accounts deleted accounts to delete again."
  say "The server will not start until you finish the restore. With hoard stopped, run:"
  say "  $FINISH"
  return 0
}

case ${1:-} in
  once)
    ensure_lock
    if ! take_lock; then
      say "A backup or a restore is running."
      exit 1
    fi
    run_backup
    status=$?
    release_lock
    exit $status
    ;;
  restore)
    restore "${2:-}"
    exit $?
    ;;
  *)
    complain "Usage: backup-images.sh once | restore <backup name>"
    exit 2
    ;;
esac
