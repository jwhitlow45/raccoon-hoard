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
#   sh /backup/backup-images.sh set-aside          in the `restore` service only (docs/operations.md, Backups)
#
# All three run as the app's own user, UID 1000, with no capabilities. The
# server keeps every image owner-only, so the backup reads them as that
# user, through a read-only mount, and writes only the backups volume,
# which its image makes that user's. The restore and set-aside write the
# image volume as that user, so every folder and file they make there is
# the app's.
#
# What makes a backup good is its completion record, `<name>.good`, written
# on the backups volume last of all, only by a run that passed every step,
# once everything it names is on disk.
#
# Above all, no deleted account may come back. So every write of a list of
# deleted accounts' IDs is checked, each list's length is checked against its
# record before it is read, a list goes only once a newer good backup holds
# its IDs, and a merged list never holds fewer IDs than a list it merged.
# BusyBox's awk, stat and xargs can lose a write to a full disk and still
# exit 0, so what they write reaches its file through sort or cat, which
# fail.
#
# One run at a time: `once`, `restore` and `set-aside` each take one flock
# on /backups/.lock before anything else.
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
# What the restore writes into its mark: `database` once the dump is back with every deleted ID, and `restored` once
# every image file is back too. finish-restore takes `restored`, and `database` only with --images-missing
# (D-261212-12, D-261212-17).
RESTORED=restored
DATABASE_BACK=database
# The restore's list of image files at their place at another length than their copy, which set-aside moves.
OTHER_LENGTH="$IMAGES/restore-other-length"

# An account ID, a lower-case UUID, which alone may be a line of a deleted-accounts list.
UUID='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
# An ID's shape, to tell the start of one, which a write cut short leaves, from any other line.
SHAPE=00000000-0000-0000-0000-000000000000
# A line of a dump's file list, as list_dump writes it and server/images/paths.ts names the file, so no line can
# name a path outside an image's place. An extended pattern for grep -E, since BusyBox's grep takes no \| in a
# basic one.
LIST_LINE="^campaigns/$UUID/[0-9a-f]{2}/$UUID-(full|phone|small)-v[1-9][0-9]{0,2}\\.webp\$"

# Warnings reach the operator even from a step whose stderr is read for the words of a failure.
exec 3>&2

say() { printf '%s\n' "$*"; }
complain() { printf '%s\n' "$*" >&2; }
warn() { printf '%s\n' "$*" >&3; }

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

# Whether a file is a whole WebP file: `RIFF`, the length of what follows
# the first 8 bytes, little-endian, then `WEBP`. Every file the image
# pipeline writes holds its own length so, and a file cut short or grown
# does not, which tells a damaged file from its copy when the two differ in
# length. Read a byte at a time, so the check is the same on a host of
# either byte order.
whole_webp() {
  local n bytes
  n=$(file_size "$1") || return 1
  bytes=$(od -An -tu1 -N12 "$1" 2>/dev/null) || return 1
  # Unquoted, so the shell splits the twelve numbers into $1 to ${12}.
  # shellcheck disable=SC2086
  set -- $bytes
  [ "$#" -eq 12 ] && [ "$1 $2 $3 $4" = "82 73 70 70" ] && [ "$9 ${10} ${11} ${12}" = "87 69 66 80" ] &&
    [ $(($5 + $6 * 256 + $7 * 65536 + $8 * 16777216)) -eq $((n - 8)) ]
}

# Which of a file and its copy cannot be read, or nothing when both can.
# whole_webp() reads a file it cannot open as damaged, and the walk's stat
# needs no read access, so this is asked first: a whole copy at mode 000
# must never be named damaged, which the docs answer by deleting it
# (M4BT-FABLE-08).
unreadable_of() {
  if [ -r "$1" ]; then
    [ -r "$2" ] || echo "the copy cannot be read"
  elif [ -r "$2" ]; then
    echo "the file cannot be read"
  else
    echo "neither can be read"
  fi
}

# Which of a file and its copy is a whole WebP file, or which cannot be
# read, for the operator: how a backup's refusal and set-aside name a pair
# that differ in length.
damage_of() {
  local unread
  unread=$(unreadable_of "$1" "$2")
  if [ -n "$unread" ]; then
    echo "$unread"
    return
  fi
  if whole_webp "$1"; then
    if whole_webp "$2"; then echo "both whole"; else echo "the copy damaged and the file whole"; fi
  elif whole_webp "$2"; then
    echo "the file damaged and the copy whole"
  else
    echo "both damaged"
  fi
}

# A file's whole lines, or nothing and a failure when it cannot be read.
lines_in() { { wc -l < "$1"; } 2>/dev/null | tr -d ' '; }

# A record's field, `key=value` on its own line.
field() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; }

# How the readers of a deleted-accounts list split a line, in awk: an ID; the
# start of one, which a write the disk cut short leaves; or such a start, or
# a whole ID, with an ID glued after it, which a file written before every
# append began with a newline can hold. torn() counts the starts, and id()
# prints the IDs. Any other line is no part of an ID.
SPLIT_LINE='
  function start(s) { return length(s) < 36 && (s substr(shape, length(s) + 1)) ~ id }
  function split_line(l) {
    if (l ~ id) { ids[1] = l; return 1 }
    if (l != "" && start(l)) return -1
    if (length(l) > 36 && length(l) <= 72 && substr(l, length(l) - 35) ~ id) {
      head = substr(l, 1, length(l) - 36)
      if (head ~ id) { ids[1] = head; ids[2] = substr(l, length(l) - 35); return 2 }
      if (start(head)) { ids[1] = substr(l, length(l) - 35); return -2 }
    }
    return 0
  }
'

# The account IDs a deleted-accounts list holds, one a line. No file is no
# IDs. The start of an ID, which the app's next append leaves on a line of
# its own, is left out, and torn_in counts it. A file it cannot read, or a
# line that is no part of an ID, fails, since a missed ID would bring a
# deleted account back.
ids_of() {
  [ -e "$1" ] || return 0
  # awk's own words would name the file, so the caller's say what failed.
  awk -v id="^$UUID\$" -v shape="$SHAPE" "$SPLIT_LINE"'
    $0 == "" { next }
    {
      n = split_line($0)
      if (n == 0) { bad = 1; exit }
      if (n == 1 || n == 2 || n == -2) print ids[1]
      if (n == 2) print ids[2]
    }
    END { exit bad }
  ' "$1" 2>/dev/null
}

# How many lines of a deleted-accounts list hold the start of an ID.
torn_in() {
  [ -e "$1" ] || { echo 0; return 0; }
  awk -v id="^$UUID\$" -v shape="$SHAPE" "$SPLIT_LINE"'
    $0 != "" { k = split_line($0); if (k == -1 || k == -2) n++ }
    END { printf "%d\n", n }
  ' "$1" 2>/dev/null
}

# Every list of deleted accounts on the backups volume, one ID a line: each
# good backup's, which must hold as many IDs as its record counts, and any
# whose backup is no longer good, which the next good backup folds into its
# own before it deletes it. Each list holds the one before it, so together
# they hold what the newest holds, and no two backups started in one second
# can make an older list pass for the newest. A list that is gone, cut short
# or unreadable names its backup on stderr and fails, since it may be the
# only record left of an ID.
every_list() {
  local r d n
  for r in "$BACKUPS"/hoard-*.good; do
    [ -e "$r" ] || continue
    if [ ! -f "${r%.good}.deleted" ]; then
      complain "$(basename "$r" .good)'s list is gone"
      return 1
    fi
  done
  for d in "$BACKUPS"/hoard-*.deleted; do
    [ -e "$d" ] || continue
    if ! ids_of "$d"; then
      complain "$(basename "$d" .deleted)'s list can't be read, or has a line that is no account ID"
      return 1
    fi
    r=${d%.deleted}.good
    if [ -e "$r" ]; then
      n=$(lines_in "$d")
      if [ "$n" != "$(field "$r" accounts)" ]; then
        complain "$(basename "$d" .deleted)'s list holds $n IDs where its record counts $(field "$r" accounts)"
        return 1
      fi
    fi
  done
}

# Every deleted account's ID that any record holds, one a line, unsorted: the
# database's own when it has one, the image volume's file, which the app
# appends to once a deletion commits, and every list on the backups volume.
# A record that fails names itself on stderr, and the whole fails.
all_ids() {
  local recorded
  if ! recorded=$(sql -c "select to_regclass('public.deleted_accounts') is not null" 2>/dev/null); then
    complain "the database did not answer"
    return 1
  fi
  if [ "$recorded" = t ] && ! sql -c "select id from public.deleted_accounts" 2>/dev/null; then
    complain "the database's record can't be read"
    return 1
  fi
  if ! ids_of "$IMAGES/deleted-accounts"; then
    complain "the image volume's deleted-accounts file can't be read, or has a line that is no account ID"
    return 1
  fi
  every_list
}

# all_ids, sorted and once each, into the file named. Prints the words of the
# record that failed, or nothing when the list could not be written whole,
# and fails either way. The file is made first, since a sort that cannot
# open it would end the pipe early and make a record seem to fail. A full
# disk fails the sort only once it has read every record. Each list holds
# the ones before it, so the repeats are dropped before the sort, which
# holds what it reads in memory, and its ceiling is in deletions alone
# (D-261212-18).
gather_ids() {
  ( : > "$1" ) 2>/dev/null || return 1
  { all_ids | awk '!seen[$0]++' | { sort -u > "$1"; } 2>/dev/null; } 2>&1
}

# Whether a merged list of n IDs holds fewer than one of the records it
# merged: the newest backup's list, whose record counts the most, or the
# image volume's file. Fewer means a write lost IDs unseen.
shrank() {
  local r a most=0 filed
  case $1 in '' | *[!0-9]*) return 0 ;; esac
  for r in "$BACKUPS"/hoard-*.good; do
    [ -e "$r" ] || continue
    a=$(field "$r" accounts)
    case $a in '' | *[!0-9]*) return 0 ;; esac
    [ "$a" -gt "$most" ] && most=$a
  done
  [ "$1" -lt "$most" ] && return 0
  filed=$(ids_of "$IMAGES/deleted-accounts" | sort -u | wc -l | tr -d ' ') || return 0
  [ "$1" -lt "$filed" ]
}

# A warning for the lines of the image volume's file that hold the start of an ID, which is left out.
warn_torn() {
  local n
  n=$(torn_in "$IMAGES/deleted-accounts")
  case ${n:-0} in
    0) ;;
    1) warn "$1: left out the start of an ID on 1 line of the image volume's deleted-accounts file, from a write cut short." ;;
    *) warn "$1: left out the start of an ID on $n lines of the image volume's deleted-accounts file, from writes cut short." ;;
  esac
}

# Whether the hoard service answers by name on the database's network: an
# address for `hoard` inside the subnet of this container's own address
# that reaches $PGHOST. A machine of that name elsewhere, which an engine
# that forwards unknown names might find, is not the service
# (M4B6-FABLE-13). A lookup that fails or takes longer than the restore
# service's 1 second reads as stopped, and the look at the connections
# still follows.
hoard_running() {
  local hoard pg
  hoard=$(getent ahostsv4 hoard 2>/dev/null | awk 'NR == 1 { print $1 }')
  [ -n "$hoard" ] || return 1
  pg=$(getent ahostsv4 "$PGHOST" 2>/dev/null | awk 'NR == 1 { print $1 }')
  [ -n "$pg" ] || return 1
  ip -o -4 addr show 2>/dev/null | awk -v pg="$pg" -v hoard="$hoard" '
    function n(a, q) { split(a, q, "."); return ((q[1] * 256 + q[2]) * 256 + q[3]) * 256 + q[4] }
    {
      split($4, c, "/")
      size = 2 ^ (32 - c[2])
      net = int(n(c[1]) / size)
      if (int(n(pg) / size) == net && int(n(hoard) / size) == net) found = 1
    }
    END { exit !found }
  '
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
  [ -e "$LOCK" ] || ( : > "$LOCK" ) 2>/dev/null
}

# 0 with the lock held, 1 when another run holds it, and 2 when it can't be
# made or read, as on a volume that is not the app user's. BusyBox flock
# takes the lock on a read-only descriptor, so the restore takes it through
# its read-only mount.
take_lock() {
  # A failed redirection on exec would end the whole script, so look first.
  [ -f "$LOCK" ] && [ -r "$LOCK" ] || return 2
  exec 9<"$LOCK"
  flock -n 9 || return 1
}

release_lock() {
  flock -u 9 2>/dev/null
  exec 9<&-
}

UNUSABLE_LOCK="The backups volume's lock can't be made or read. The volume and everything on it must be the app user's, UID 1000."

# What the dump names and what is where -------------------------------------

# The files the dump's image rows name, one per line as
# `campaigns/<campaign>/<first two characters of the ID>/<ID>-<size>-v<pipeline>.webp`,
# the path server/images/paths.ts builds (storedImagePaths): the full file, the
# phone file when the row says so, and the small file of every image from
# pipeline 2 on (docs/design/m4b-covers.md, section 11). COPY's text format
# writes a boolean as t or f. A row that does not parse, or a dump without
# the data of `assets`, fails the whole list, since a list that leaves a file
# out is not a backup. An empty table still has its data, so a server with no
# images backs up.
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

# `<size> <path>` for each file find names in the folder, into the file
# named. find and stat exit 1 for a file the mover renames during the walk,
# which is no failure, since the plan reads it where it went, so their words
# decide: any other error fails, as does a list that could not be written.
# Sets PLAN_OUTCOME and PLAN_ERROR when it fails.
sizes_of() {
  local out=$1 folder=$2
  shift 2
  if ! ( : > "$out.err" ) 2>/dev/null ||
    ! { ( cd "$folder" && find "$@" | xargs -r stat -c '%s %n' ) 2>> "$out.err" || true; } | cat 2>/dev/null > "$out"; then
    PLAN_OUTCOME=failed
    PLAN_ERROR="the working lists could not be written to the backups volume"
    return 1
  fi
  if grep -qv 'No such file or directory$' "$out.err"; then
    PLAN_OUTCOME=partial
    PLAN_ERROR="the image volume could not be read whole: $(grep -v 'No such file or directory$' "$out.err" | head -n 1 | sed 's/.*: //')"
    return 1
  fi
}

# Sizes of what is on the image volume, in its trash, and in the copy, then
# one line per file the list names, into the file named:
#   ok <path> <size>                         copied at the source's length
#   kept <path>                              its source is gone, and its copy is in place
#   copy <path> <size> <source>              missing from the copy
#   differs <path> <size> <source> <copied>  in the copy at another length than its source
#   missing <path>                           gone everywhere
# A copy under its final name was checked at its source's length, and an
# image's files never change, so a source at another length is damaged, or
# its copy is: never copied over the copy, which may be the only good one.
# The trash holds a file at `trash/<UTC day>/` and then the same path, so a
# listed file is found under any day. Its working lists sit in the run's
# folder on the backups volume, so no number of image files outgrows the
# container's /tmp (D-261212-14).
plan() {
  sizes_of "$WORK/live" "$IMAGES" campaigns -mindepth 3 -maxdepth 3 -type f -name '*.webp' || return 1
  if [ -d "$IMAGES/trash" ]; then
    sizes_of "$WORK/trash" "$IMAGES/trash" . -mindepth 5 -maxdepth 5 -type f \
      -path './[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]/campaigns/*' -name '*.webp' || return 1
  elif ! ( : > "$WORK/trash" ) 2>/dev/null; then
    PLAN_OUTCOME=failed
    PLAN_ERROR="the working lists could not be written to the backups volume"
    return 1
  fi
  sizes_of "$WORK/copy" "$STORE" . -type f ! -name '*.part' || return 1
  if ! awk -v LIVE="$WORK/live" -v TRASH="$WORK/trash" -v COPY="$WORK/copy" -v SRC="$IMAGES" '
    FILENAME == LIVE { live[$2] = $1; next }
    FILENAME == TRASH { p = $2; sub(/^\.\/[^\/]+\//, "", p); if (!(p in trash)) { trash[p] = $1; where[p] = substr($2, 3) } next }
    FILENAME == COPY { p = $2; sub(/^\.\//, "", p); copy[p] = $1; next }
    {
      line = $0
      if (line in live) { size = live[line]; src = SRC "/" line }
      else if (line in trash) { size = trash[line]; src = SRC "/trash/" where[line] }
      else { print ((line in copy) ? "kept " : "missing ") line; next }
      if (!(line in copy)) print "copy " line " " size " " src
      else if (copy[line] == size) print "ok " line " " size
      else print "differs " line " " size " " src " " copy[line]
    }
  ' "$WORK/live" "$WORK/trash" "$WORK/copy" "$1" | cat 2>/dev/null > "$2"; then
    PLAN_OUTCOME=failed
    PLAN_ERROR="the working lists could not be written to the backups volume"
    return 1
  fi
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
  # What an interrupted run left: its working lists and .part files, and a
  # dump or file list without a completion record, which is no backup. A
  # list of deleted accounts stays until step 8, once this run's own holds
  # its IDs.
  rm -rf "$BACKUPS"/.work.*
  rm -f "$BACKUPS"/*.part
  if ! mkdir -p "$STORE" 2>/dev/null || ! WORK=$(mktemp -d "$BACKUPS/.work.XXXXXX" 2>/dev/null); then
    complain "backup $NAME: failed: the backups volume could not be written"
    return 1
  fi
  find "$STORE" -type f -name '*.part' -exec rm -f {} + 2>/dev/null
  for f in "$BACKUPS"/hoard-*.dump "$BACKUPS"/hoard-*.files; do
    [ -e "$f" ] && [ ! -e "${f%.*}.good" ] && rm -f "$f"
  done

  backup_steps
  rm -rf "$WORK"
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
  # restore's mark, the rows of sessions, email links, trips to the sign-in
  # provider with the proofs they gave, and rate counts, which a restore
  # must never bring back, and large objects, which the
  # app never makes and any role that reaches the database can
  # (D-261218-17). It names no column's compression method, so it restores
  # onto a Postgres 17 built with or without lz4, and the schema's run in
  # finish-restore sets the method again (docs/design/m4-audiences.md, the
  # As built of milestone 4c's commit 3's review fixes). Then the whole
  # archive is read back, every table's data and not only the catalog,
  # which pg_restore --list alone would read. The
  # test's `cut` stands for a dump the disk cut short after pg_dump
  # answered.
  case ${BACKUP_TEST_DUMP:-} in
    fail) sh -c 'printf PGDMP > "$1"; exit 3' sh "$part" ;;
    *)
      pg_dump --format=custom --exclude-table=public.restore_pending --no-large-objects --no-toast-compression \
        --exclude-table-data=public.auth_sessions --exclude-table-data=public.email_tokens \
        --exclude-table-data=public.sso_flows --exclude-table-data=public.sso_proofs \
        --exclude-table-data=public.rate_events --file="$part"
      ;;
  esac
  status=$?
  [ "$status" -eq 0 ] && [ "${BACKUP_TEST_DUMP:-}" = cut ] && truncate -s "$(($(size_of "$part") / 2))" "$part"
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
  if ! mv "$list.part" "$list" || ! mv "$part" "$BACKUPS/$NAME.dump"; then
    ERROR="the dump or its file list could not be renamed"
    return
  fi
  count=$(lines_in "$list")
  test_pause listed

  # 4. The copy, each file from its place or, deleted since the dump, from
  # the trash, through a .part checked by length. Every .part is on disk
  # before any takes its final name, so no power cut leaves a copy cut short
  # under a final name, which every later backup would trust. A file already
  # in the copy is never copied again.
  if ! plan "$list" "$WORK/steps"; then
    OUTCOME=$PLAN_OUTCOME
    ERROR=$PLAN_ERROR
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
    if ! cp "$src" "$dest.part" 2>/dev/null || [ "$(size_of "$dest.part")" != "$size" ]; then
      rm -f "$dest.part"
      failed=$((failed + 1))
    fi
  done < "$WORK/steps"
  sync
  while read -r what path size src; do
    [ "$what" = copy ] && [ -e "$STORE/$path.part" ] || continue
    if mv "$STORE/$path.part" "$STORE/$path"; then
      COPIED=$((COPIED + 1))
    else
      rm -f "$STORE/$path.part"
      failed=$((failed + 1))
    fi
  done < "$WORK/steps"

  # 5. The check, from a fresh look: every listed file in the copy at its
  # source's length, or in the copy under its final name once its source
  # left the trash.
  if ! plan "$list" "$WORK/check"; then
    OUTCOME=$PLAN_OUTCOME
    ERROR=$PLAN_ERROR
    return
  fi
  differs=$(awk '$1 == "differs" { n++ } END { printf "%d\n", n }' "$WORK/check")
  if [ "$differs" != 0 ]; then
    # Each of the first 10 with which of the two is a whole WebP file, which says what setting aside will do.
    awk '$1 == "differs" && n++ < 10 { print $2, $4 }' "$WORK/check" | while read -r path src; do
      complain "backup $NAME: at another length than its copy, $(damage_of "$src" "$STORE/$path"): ${src#"$IMAGES"/}"
    done
    ERROR="$differs listed image files are at another length than their copy, which an image's files never are, so each copy was kept. Set them aside, then back up again (docs/operations.md, Backups)."
    return
  fi
  short=$(awk '$1 == "copy" || $1 == "missing" { n++ } END { printf "%d\n", n }' "$WORK/check")
  if [ "$short" != 0 ]; then
    OUTCOME=partial
    ERROR="$short of $count listed image files are not in the copy"
    [ "$failed" -gt 0 ] && ERROR="$ERROR ($failed could not be read or copied whole)"
    return
  fi
  test_pause checked

  # 6. The deleted accounts' IDs: the database's record, the image volume's
  # file and every earlier list, so the lists only grow and the newest
  # holds every one.
  if ! why=$(gather_ids "$deleted.part"); then
    if [ -n "$why" ]; then
      ERROR="the deleted accounts' IDs could not be read whole: $why"
    else
      ERROR="the list of deleted accounts' IDs could not be written"
    fi
    return
  fi
  warn_torn "backup $NAME"
  accounts=$(lines_in "$deleted.part")
  if shrank "$accounts"; then
    ERROR="the list of deleted accounts' IDs came out shorter than a list it merged, so it was not written whole"
    return
  fi
  test_pause deleted
  if ! mv "$deleted.part" "$deleted"; then
    ERROR="the list of deleted accounts' IDs could not be renamed"
    return
  fi

  # 7. The completion record, last of all, once the dump and both lists are
  # whole under their final names, and on disk, so no crash leaves a record
  # naming files that are not.
  if [ ! -s "$BACKUPS/$NAME.dump" ] || [ "$(lines_in "$list")" != "$count" ] || [ "$(lines_in "$deleted")" != "$accounts" ]; then
    ERROR="the dump or one of its lists was gone or changed before the completion record"
    return
  fi
  sync
  record="run=$RUN_ID
started=$START
dump=$NAME.dump
bytes=$DUMP_BYTES
files=$NAME.files
count=$count
copied=$COPIED
deleted=$NAME.deleted
accounts=$accounts
finished=$(date -u +%s)"
  if ! printf '%s\n' "$record" > "$BACKUPS/$NAME.good.part" || ! mv "$BACKUPS/$NAME.good.part" "$BACKUPS/$NAME.good"; then
    ERROR="the completion record could not be written"
    return
  fi
  sync
  OUTCOME=good

  # 8. What earlier runs left, now that this backup's list holds every ID
  # theirs did: a list whose backup is no longer good, and a backup whose
  # dump is gone, its record first, so its list is never left alone with it.
  for f in "$BACKUPS"/hoard-*.deleted; do
    [ -e "$f" ] && [ ! -e "${f%.deleted}.good" ] && rm -f "$f"
  done
  for f in "$BACKUPS"/hoard-*.good; do
    [ -e "$f" ] && [ ! -e "${f%.good}.dump" ] && rm -f "$f" "${f%.good}.files" "${f%.good}.deleted"
  done
  return 0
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
  take_lock
  case $? in
    0) ;;
    1)
      complain "A backup or a restore is running. Wait for it to finish, then restore."
      return 1
      ;;
    *)
      complain "$UNUSABLE_LOCK Nothing was restored."
      return 1
      ;;
  esac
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

# How many listed files the restore could not put in place: a line that
# names no image's place, or a file with neither a whole copy on the backups
# volume nor a file already at its place, which the restore never
# overwrites.
unrestorable() {
  local bad path
  bad=$(grep -Evc "$LIST_LINE" "$1")
  # grep -c fails with 1 when it counts nothing.
  [ $? -le 1 ] || bad=1
  if [ "$bad" -ne 0 ]; then
    printf '%s\n' "$bad"
    return
  fi
  while IFS= read -r path; do
    file_size "$STORE/$path" > /dev/null || file_size "$IMAGES/$path" > /dev/null || bad=$((bad + 1))
  done < "$1"
  printf '%s\n' "$bad"
}

restore_locked() {
  name=$1
  dump="$BACKUPS/$name.dump"
  files="$BACKUPS/$name.files"
  record="$BACKUPS/$name.good"

  # 1. A good backup, whole: its record, its dump and its file list, the
  # list as long as its record counts and the files the dump's own rows
  # name, and every file it lists at hand, before anything changes. Its
  # deleted-accounts list is read with every other in step 2.
  if [ ! -f "$record" ] || [ ! -f "$dump" ] || [ ! -r "$files" ]; then
    complain "$name is not a good backup: it has no completion record, or its dump or file list is gone. Nothing was restored."
    list_good >&2
    return 2
  fi
  listed=$(lines_in "$files")
  if [ "$listed" != "$(field "$record" count)" ] || ! list_dump "$dump" 2>/dev/null | cmp -s - "$files"; then
    complain "$name's file list does not match its completion record or its dump, so it cannot be restored whole. Nothing was restored. Choose another backup."
    list_good >&2
    return 1
  fi
  lost=$(unrestorable "$files")
  if [ "$lost" -ne 0 ]; then
    complain "$lost of the $listed image files $name lists are missing from the backups volume, so it cannot be restored whole. Nothing was restored. Choose another backup."
    list_good >&2
    return 1
  fi

  # 2. Every account deleted since: the newest list on the backups volume,
  # whichever backup is chosen, since the lists only grow, read as every
  # list there, the image volume's file and the current database's own
  # record when it has one. Merged in the container's /tmp, which the
  # restore's 16 MiB hold to about 450,000 IDs (docs/operations.md).
  if ! all=$(mktemp 2>/dev/null); then
    complain "The restore's /tmp can't be written. Nothing was restored."
    return 1
  fi
  if ! why=$(gather_ids "$all"); then
    if [ -n "$why" ]; then
      complain "The deleted accounts' IDs can't be read whole: $why. Every list on the backups volume is read, whichever backup is chosen, since the newest holds each deletion before it. Nothing was restored."
    else
      complain "The deleted accounts' IDs did not fit in the restore's /tmp, which holds about 450,000. Nothing was restored."
    fi
    return 1
  fi
  warn_torn "restore $name"
  accounts=$(lines_in "$all")
  if shrank "$accounts"; then
    complain "The merged list of deleted accounts' IDs came out shorter than a list it merged, so it was not written whole. Nothing was restored."
    return 1
  fi

  # The app would go on serving and writing over the restored rows, so it
  # must be stopped and nothing may be connected. The server reads its marks
  # only at its start and its pool lets idle connections go, so a running
  # server can pass the second check between two of its own (D-261212-13).
  # pg_isready's brief connections are the reason for that check's second
  # look.
  if hoard_running; then
    complain "The hoard service is still running. Stop it first, with docker compose -f docker-compose.server.yml stop hoard, then restore again. Nothing was restored."
    return 1
  fi
  for try in 1 2 3; do
    others=$(sql -c "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'") || {
      complain "The database did not answer. Nothing was restored."
      return 1
    }
    [ "$others" = 0 ] && break
    [ "$try" = 3 ] && {
      complain "Something is still connected to the database. Stop hoard first, with docker compose -f docker-compose.server.yml stop hoard, then restore again. Nothing was restored."
      return 1
    }
    sleep 1
  done

  test_pause merged

  # 3. The restore is marked unfinished before the database changes: the
  # file first, then the row, committed on its own, so a restore stopped at
  # any later point leaves the server refusing to start. The image volume's
  # list of deleted accounts takes the merged list, merged again with the
  # file as it is now, so an admin command's append since step 2 stays
  # (M4B6-OPUS-12). It is on disk before the dump goes in, so a run again
  # reads every ID even if this one stops before step 4 writes them into the
  # restored database.
  if ! ( : > "$IMAGES/restore-pending" ) 2>/dev/null; then
    complain "The image volume could not be written. Nothing was restored."
    return 1
  fi
  part="$IMAGES/deleted-accounts.part"
  if ! { { cat "$all" && ids_of "$IMAGES/deleted-accounts"; } | sort -u > "$part" && merged=$(lines_in "$part") &&
    [ "$merged" -ge "$accounts" ] && mv "$part" "$IMAGES/deleted-accounts" && sync; } 2>/dev/null; then
    rm -f "$part"
    complain "The image volume's deleted-accounts file could not be written. Nothing in the database was restored, and the server will not start until a restore runs whole. Run this restore again."
    return 1
  fi
  accounts=$merged
  if ! printf '%s\n' \
    "set client_min_messages = warning;" \
    "create table if not exists public.restore_pending (one boolean primary key default true check (one), started_at timestamptz not null default now());" \
    "insert into public.restore_pending default values on conflict do nothing;" | sql; then
    complain "The database could not be marked as mid-restore. Nothing in the database was restored, and the server will not start until a restore runs whole. Run this restore again."
    return 1
  fi
  test_pause marked

  # 4. The dump, in one transaction, with no owners or grants of its own:
  # the schema's run in finish-restore grants the app's role, which a lost
  # database may not hold yet. A backup is taken before each update, so the
  # database may hold what a newer build added, such as a table whose key
  # points at `pages`, or a policy or trigger that calls one of the dump's
  # functions, past which pg_restore --clean, dropping only what the dump
  # lists, cannot drop (D-261218-9). So the public schema is dropped and
  # made again as Postgres makes it, the mark's table moved out of its way
  # and back, and every large object unlinked, since those belong to no
  # schema and one the database holds would collide with the dump's, as a
  # dump made before backups left them out may hold (D-261218-17). Then the
  # dump's script goes in, written with --single-transaction, so it holds
  # no COMMIT of its own but the one it ends with once it is whole: without
  # that, pg_restore wraps large objects in a BEGIN and COMMIT that would
  # commit everything before them. Its BEGIN, inside this one, warns, which
  # the error level silences until the script sets its own. psql stops at
  # the first error, so nothing commits unless all of it ran. Then every ID
  # goes back into the restored record, and the mark says the database is
  # back. A dump that fails here leaves no way out but fixing its cause and
  # running the restore again, since a database that was not restored must
  # never serve (D-261212-17). The dump names no compression method, so the
  # session writes every value with lz4 where this server has it, as the
  # schema compresses bodies, Yjs states and secrets, which keeps the first
  # write that hides a name after a restore within its bound
  # (docs/design/m4-audiences.md, Appendix A).
  say "Restoring the database from $name..."
  # First the large objects, a thousand a transaction until a batch finds
  # fewer, since each unlink holds a lock to its transaction's end, and the
  # tens of thousands a role that can only connect makes in a second
  # overflow the lock table in one (D-261218-18). The app never makes one,
  # so these go though the restore may fail later. The unlink in the
  # transaction below takes any made since. The count is read once, and the
  # batches stop at one for each thousand it found and two more, so a role
  # that still makes them as fast as they go, connected after the check
  # above, cannot keep the restore here for good (M4BT-OPUS-08). A batch
  # that unlinks fewer than a thousand has unlinked every one left, so it
  # ends the loop, and only a role that made more than a thousand after the
  # count reaches the bound (FU1-OPUS-02).
  if ! held=$(sql -c "select count(*) from pg_catalog.pg_largeobject_metadata"); then
    complain "The database's large objects, which the app never makes, could not be counted before the restore. Nothing else in the database was restored, and the server will not start until a restore runs whole. Fix what the lines above name, then run this restore again."
    return 1
  fi
  test_pause counted
  batches=$((held / 1000 + 2))
  while :; do
    if [ "$batches" -eq 0 ]; then
      complain "Something kept making large objects, which the app never makes, while the restore deleted them. Nothing else in the database was restored, and the server will not start until a restore runs whole. Stop whatever is connected to the database, then run this restore again."
      return 1
    fi
    batches=$((batches - 1))
    if ! unlinked=$(sql -c "select count(pg_catalog.lo_unlink(oid)) from (select oid from pg_catalog.pg_largeobject_metadata limit 1000) u"); then
      complain "The database's large objects, which the app never makes, could not be deleted before the restore. Nothing else in the database was restored, and the server will not start until a restore runs whole. Fix what the lines above name, then run this restore again."
      return 1
    fi
    [ "${unlinked:-0}" -ge 1000 ] || break
  done
  if ! {
    printf '%s\n' \
      "set client_min_messages = error;" \
      "select pg_catalog.set_config('default_toast_compression', 'lz4', false) from pg_catalog.pg_settings where name = 'default_toast_compression' and 'lz4' = any(enumvals);" \
      "begin;" \
      "create schema hoard_restore_mark;" \
      "alter table public.restore_pending set schema hoard_restore_mark;" \
      "drop schema public cascade;" \
      "select pg_catalog.lo_unlink(oid) from pg_catalog.pg_largeobject_metadata;" \
      "create schema public authorization pg_database_owner;" \
      "comment on schema public is 'standard public schema';" \
      "grant usage on schema public to public;" \
      "alter table hoard_restore_mark.restore_pending set schema public;" \
      "drop schema hoard_restore_mark;"
    test_pause emptied
    pg_restore --single-transaction --exit-on-error --no-owner --no-privileges --file=- "$dump"
  } | sql > /dev/null; then
    complain "The database restore failed, and was rolled back. The server will not start until a restore runs whole. Fix what the lines above name, then run this restore again, or restore another backup."
    return 1
  fi
  test_pause dumped
  # ids_of checks each line as a UUID, so each quoted value holds nothing else. On stdin, so no list is too long for an
  # argument.
  if ! ids_of "$IMAGES/deleted-accounts" | awk -v q="'" '
      NR == 1 { print "insert into public.deleted_accounts (id) values" }
      { printf "%s(%s%s%s)", (NR > 1 ? ",\n" : ""), q, $0, q }
      END { if (NR > 0) print "\non conflict (id) do nothing;" }' | sql; then
    complain "The database is restored, but its record of deleted accounts could not be written. Run this restore again."
    return 1
  fi
  if ! mark_stage "$DATABASE_BACK"; then
    complain "The database is restored, but the restore could not record that on the image volume. Run this restore again."
    return 1
  fi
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
    if [ -n "$want" ] && cp "$STORE/$path" "$dest.restoring" && [ "$(file_size "$dest.restoring")" = "$want" ] && mv "$dest.restoring" "$dest"; then
      copied=$((copied + 1))
    else
      rm -f "$dest.restoring"
      failed=$((failed + 1))
    fi
  done < "$files"
  # Each listed file must now be a regular file at its place, at its copy's
  # length where the backups volume holds one. The first 10 that are not
  # are named with what is wrong, since a file already in place is never
  # written over and an operator must find it (M4B6-FABLE-12). Every file
  # at another length is listed on the image volume, since set-aside moves
  # them all and the next backup refuses while one stays (M4B6-OPUS-14).
  missing=0
  other=0
  named=""
  listed_whole=1
  rm -f "$OTHER_LENGTH.part"
  while IFS= read -r path; do
    if have=$(file_size "$IMAGES/$path"); then
      want=$(file_size "$STORE/$path") || continue
      [ "$have" = "$want" ] && continue
      other=$((other + 1))
      what="at another length than its copy"
      # A subshell, since BusyBox's sh may end the script on a failed redirection.
      ( printf '%s\n' "$path" >> "$OTHER_LENGTH.part" ) 2>/dev/null || listed_whole=0
    else
      missing=$((missing + 1))
      what=missing
    fi
    [ $((missing + other)) -le 10 ] && named="$named
  $what: $path"
  done < "$files"
  if [ "$other" -eq 0 ]; then
    rm -f "$OTHER_LENGTH"
  elif [ "$listed_whole" -eq 1 ] && mv "$OTHER_LENGTH.part" "$OTHER_LENGTH" 2>/dev/null; then
    listed="All $other files at another length are listed in ${OTHER_LENGTH##*/} on the image volume."
  else
    # An older list would name other files than these, and set-aside finds every file itself.
    rm -f "$OTHER_LENGTH.part" "$OTHER_LENGTH"
    listed="The list of the files at another length could not be written to the image volume."
  fi
  if [ $((missing + other)) -ne 0 ]; then
    complain "The database is restored, but $((missing + other)) of its image files are not in place: $missing missing ($failed failed to copy) and $other at another length than their copy, which the restore never writes over. The first of them:$named"
    if [ "$other" -ne 0 ]; then
      complain "$listed Set them aside, which puts a whole copy in place of each damaged file, then run this restore again."
    else
      complain "Run this restore again."
    fi
    complain "If files fail each time, finish-restore --images-missing finishes the restore without them (docs/operations.md, Restoring a backup)."
    return 1
  fi
  test_pause copied

  # 6. The restore's end, written into its mark once every check has
  # passed and every file it put back is on disk: finish-restore refuses a
  # restore that did not get here (D-261212-12).
  sync
  if ! mark_stage "$RESTORED"; then
    complain "The database and its image files are restored, but the restore could not record its end on the image volume. Run this restore again."
    return 1
  fi
  say "Restored $name, with $copied image files put back and $accounts deleted accounts to delete again."
  say "The server will not start until you finish the restore. With hoard stopped, run:"
  say "  $FINISH"
  return 0
}

# Writes the restore's stage into its mark through a .part file, the mark
# never gone between, and on disk before it answers.
mark_stage() {
  { printf '%s\n' "$1" > "$IMAGES/restore-pending.part" && mv "$IMAGES/restore-pending.part" "$IMAGES/restore-pending" && sync; } 2>/dev/null && return 0
  rm -f "$IMAGES/restore-pending.part"
  return 1
}

# Set aside ----------------------------------------------------------------

# Settles each image file on the image volume that is at another length
# than its copy on the backups volume, at its place or in the trash. An
# image's files never change, so one of the two is damaged, and the WebP
# header of each says which: a file whose header does not hold its own
# length was cut short or grown. When the copy is whole and the file is
# not, the file moves into a folder of this run's own under set-aside/ on
# the image volume, keeping its path, and the copy takes its place. A file
# in the trash goes aside alone, since nothing is put back into the trash.
# Any other pair stays as it is, named with which side failed, since a copy
# a power cut or a failing disk damaged would otherwise replace the only
# whole file (M4BT-FABLE-01). Nothing is deleted. Run in the restore
# service, which writes the image volume and reads the backups volume,
# while holding the backups' lock, so no backup reads a file half moved
# (M4B6-FABLE-15, M4B6-OPUS-14).
set_aside() {
  if [ "$(stat -c %u "$IMAGES" 2>/dev/null)" != "$APP_USER" ]; then
    complain "The image volume is not the app's, so nothing was set aside."
    return 2
  fi
  if [ ! -e "$LOCK" ]; then
    complain "There are no backups yet, so there is no copy to compare with. Nothing was set aside."
    return 2
  fi
  take_lock
  case $? in
    0) ;;
    1)
      complain "A backup or a restore is running. Wait for it to finish, then set aside again."
      return 1
      ;;
    *)
      complain "$UNUSABLE_LOCK Nothing was set aside."
      return 1
      ;;
  esac
  set_aside_locked
  status=$?
  release_lock
  return $status
}

set_aside_locked() {
  local work err found walked why unread kind path want dest copy shown to linked aside="" moved=0 failed=0 kept=0 kept_place=0
  # A run killed before its end left its working folder, which no other run can be using while this one holds the lock.
  rm -rf "$IMAGES"/set-aside/.work.*
  if ! mkdir -p "$IMAGES/set-aside" 2>/dev/null || ! work=$(mktemp -d "$IMAGES/set-aside/.work.XXXXXX" 2>/dev/null); then
    rmdir "$IMAGES/set-aside" 2>/dev/null
    complain "The image volume could not be written. Nothing was set aside."
    return 1
  fi
  # Its working files sit on the image volume, which holds every image already, so no number of them outgrows the
  # restore service's small /tmp.
  err="$work/errors"
  found="$work/found"
  test_pause walking
  # Every copy's length held in awk's memory, then each file at its place
  # and in the trash read against it, so no list of every file is written.
  # find and stat exit 1 for a file the mover renames during the walk, and
  # the copy's folder is missing until a backup copies a file, so their
  # words decide, as in sizes_of.
  {
    ( cd "$STORE" && find campaigns -mindepth 3 -maxdepth 3 -type f -name '*.webp' | xargs -r stat -c 'c %s %n' ) || true
    ( cd "$IMAGES" && find campaigns -mindepth 3 -maxdepth 3 -type f -name '*.webp' | xargs -r stat -c 'p %s %n' ) || true
    if [ -d "$IMAGES/trash" ]; then
      ( cd "$IMAGES/trash" && find . -mindepth 5 -maxdepth 5 -type f \
        -path './[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]/campaigns/*' -name '*.webp' | xargs -r stat -c 't %s %n' ) || true
    fi
  } 2> "$err" | LIST_LINE="$LIST_LINE" awk '
    $1 == "c" { copy[$3] = $2; next }
    $1 == "p" && ($3 in copy) && copy[$3] != $2 && $3 ~ ENVIRON["LIST_LINE"] { print "place " $3 " " copy[$3]; next }
    $1 == "t" {
      p = $3
      sub(/^\.\/[^\/]+\//, "", p)
      if ((p in copy) && copy[p] != $2 && p ~ ENVIRON["LIST_LINE"]) print "trash " substr($3, 3) " " copy[p]
    }
  ' | cat 2>/dev/null > "$found"
  walked=$?
  # A list that could not be written whole stops the walk's commands with SIGPIPE, whose words would only mislead, so
  # it is said first. The error text is read with no pipeline, since one whose reader stops at the first line ends its
  # writer early, and pipefail would read a large text as none (M4BT-FABLE-02).
  why=""
  if [ "$walked" -ne 0 ]; then
    why="The image files could not be compared with their copies, since the list of those at another length could not be written whole to the image volume."
  elif grep -qv 'No such file or directory$' "$err" 2>/dev/null; then
    why="The image volume or the backups volume could not be read whole: $(grep -v 'No such file or directory$' "$err" | head -n 1 | sed 's/.*: //')."
  fi
  if [ -n "$why" ]; then
    rm -rf "$work"
    rmdir "$IMAGES/set-aside" 2>/dev/null
    complain "$why Nothing was set aside."
    return 1
  fi
  if [ ! -s "$found" ]; then
    rm -rf "$work"
    rmdir "$IMAGES/set-aside" 2>/dev/null
    rm -f "$OTHER_LENGTH"
    say "No image file is at another length than its copy. Nothing was set aside."
    return 0
  fi
  while read -r kind path want; do
    case $kind in
      place)
        dest="$IMAGES/$path"
        copy="$STORE/$path"
        shown=$path
        ;;
      trash)
        # A path in the trash begins with its day, which its copy's does not.
        dest="$IMAGES/trash/$path"
        copy="$STORE/${path#*/}"
        shown="trash/$path"
        ;;
      *) continue ;;
    esac
    # A side it cannot read is no judgment of either, so the pair counts as failed, for a run after its owner or mode
    # is fixed.
    unread=$(unreadable_of "$dest" "$copy")
    if [ -n "$unread" ]; then
      failed=$((failed + 1))
      complain "  $shown and its copy stay as they are: $unread. Make each the app user's, UID 1000, readable by it, then set aside again."
      continue
    fi
    if ! whole_webp "$copy" || whole_webp "$dest"; then
      kept=$((kept + 1))
      [ "$kind" = place ] && kept_place=$((kept_place + 1))
      complain "  $shown and its copy stay as they are: $(damage_of "$dest" "$copy")"
      continue
    fi
    # The run's folder is made for its first file to go aside, and goes again at the end if none did.
    [ -n "$aside" ] || aside=$(mktemp -d "$IMAGES/set-aside/$(date -u +%Y-%m-%d-%H%M%S).XXXXXX" 2>/dev/null) || aside=""
    if [ "$kind" = trash ]; then
      to="$aside/trash/$path"
      if [ -n "$aside" ] && mkdir -p "${to%/*}" 2>/dev/null && mv "$dest" "$to" 2>/dev/null; then
        moved=$((moved + 1))
        [ "$moved" -eq 1 ] && say "Setting aside into ${aside#"$IMAGES"/} on the image volume:"
        say "  $shown"
      else
        failed=$((failed + 1))
        complain "  $shown could not be set aside"
      fi
      continue
    fi
    # The copy is checked again as it lands beside the file, then the file
    # is linked aside and the copy renamed over it, so its place is never
    # empty, and a run stopped at any point leaves the file there or the
    # copy, with the file aside (M4BTAIL-ASTRA-01).
    to="$aside/$path"
    linked=0
    rm -f "$dest.restoring"
    if [ -n "$aside" ] && cp "$copy" "$dest.restoring" 2>/dev/null && [ "$(file_size "$dest.restoring")" = "$want" ] && whole_webp "$dest.restoring" &&
      mkdir -p "${to%/*}" 2>/dev/null && ln "$dest" "$to" 2>/dev/null && linked=1 && test_pause linked && mv -f "$dest.restoring" "$dest" 2>/dev/null; then
      moved=$((moved + 1))
      [ "$moved" -eq 1 ] && say "Setting aside into ${aside#"$IMAGES"/} on the image volume:"
      say "  $shown, its copy put in its place"
    else
      rm -f "$dest.restoring"
      [ "$linked" -eq 1 ] && rm -f "$to"
      failed=$((failed + 1))
      complain "  $shown could not be set aside, or its copy put in its place"
    fi
  done < "$found"
  rm -rf "$work"
  # The folders made for a file that did not move, and the run's own when none did. rmdir removes only an empty one.
  [ -n "$aside" ] && find "$aside" -depth -type d -exec rmdir {} \; 2>/dev/null
  rmdir "$IMAGES/set-aside" 2>/dev/null
  # Each copy put in place on disk before the operator reads that it is, and before the restore's list goes.
  sync
  if [ "$failed" -ne 0 ] || [ "$kept" -ne 0 ]; then
    why="Set aside $moved image files at another length than their copy."
    [ "$failed" -ne 0 ] && why="$why $failed could not be: set aside again."
    [ "$kept" -ne 0 ] && why="$why $kept stay as they are with their copies, as named above (docs/operations.md, Backups)."
    # A file in the trash is in no new dump once its image's row is gone, so only one at its place keeps a backup from
    # being good (M4BT-OPUS-07).
    [ "$kept_place" -ne 0 ] && why="$why No backup is good while one at its place stays."
    complain "$why"
    return 1
  fi
  # Every file the restore listed is at its copy's length now.
  rm -f "$OTHER_LENGTH"
  say "Set aside $moved image files at another length than their copy."
  return 0
}

case ${1:-} in
  once)
    ensure_lock
    take_lock
    case $? in
      0) ;;
      1)
        say "A backup or a restore is running."
        exit 1
        ;;
      *)
        complain "$UNUSABLE_LOCK No backup ran."
        exit 1
        ;;
    esac
    run_backup
    status=$?
    release_lock
    exit $status
    ;;
  restore)
    restore "${2:-}"
    exit $?
    ;;
  set-aside)
    set_aside
    exit $?
    ;;
  *)
    complain "Usage: backup-images.sh once | restore <backup name> | set-aside"
    exit 2
    ;;
esac
