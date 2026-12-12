#!/bin/sh
# The egress proxy's entrypoint (docs/design/m1-accounts.md, Appendix C).
#
# It checks SMTP_HOST exactly as server/config.ts's isSmtpHost() does,
# writes the strict port's host lists that docker/squid.conf reads, then
# runs the image's own entrypoint with the command compose passes. So the
# relay's name is set once, in .env, and a value that could add a line to
# squid's list (a newline) or widen one (a leading dot) stops the proxy from
# starting instead. The other strict hosts are fixed names this script
# writes itself, each only when the setting that needs it is on:
# challenges.cloudflare.com with TURNSTILE_SITE_KEY, api.pwnedpasswords.com
# with PWNED_PASSWORDS=1, and cloudflare-dns.com, where the app looks up
# image hosts, with IMAGE_FETCH=1, its default. Each of the two is refused
# unless 0 or 1, as server/config.ts refuses it. IMAGE_FETCH also writes the
# public port's client list: `all` while it is 1, since only the app's
# network reaches that port, and nothing while it is 0, so the port refuses
# every request (docs/design/m4b-images.md, section 5.5).
#
# POSIX sh, since the image's /bin/sh is dash.
#
# HOARD_EGRESS_DIR moves the lists, for the tests in server/egress.test.ts.
# Compose never sets it, and squid.conf reads /run/hoard-egress.
set -eu

# Byte-wise ranges in every pattern below, whatever the image's locale.
LC_ALL=C
export LC_ALL

dir=${HOARD_EGRESS_DIR:-/run/hoard-egress}

refuse() {
  printf 'egress: %s\n' "$1" >&2
  exit 2
}

# A lowercase DNS name of two or more labels of 1 to 63 letters, digits and
# hyphens, no hyphen at either end of a label, a letter in the last label,
# and 253 characters at most. The first test refuses every other byte, a
# newline included, so grep below reads one line.
smtp_host=${SMTP_HOST:-}
if [ -n "$smtp_host" ]; then
  bad_host="SMTP_HOST must be a lowercase DNS name such as smtp.example.com, with no IP address, port, scheme or leading dot."
  case $smtp_host in
    *[!a-z0-9.-]*) refuse "$bad_host" ;;
  esac
  [ "${#smtp_host}" -le 253 ] || refuse "$bad_host"
  printf '%s\n' "$smtp_host" | grep -Eqx '([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?' || refuse "$bad_host"
  case ${smtp_host##*.} in
    *[a-z]*) ;;
    *) refuse "$bad_host" ;;
  esac
fi

pwned=${PWNED_PASSWORDS:-0}
case $pwned in
  0 | 1) ;;
  *) refuse "PWNED_PASSWORDS must be 0 or 1." ;;
esac

fetch=${IMAGE_FETCH:-1}
case $fetch in
  0 | 1) ;;
  *) refuse "IMAGE_FETCH must be 0 or 1." ;;
esac

# Without squid's arguments the image's entrypoint would start squid as a
# daemon, and the container would exit at once.
[ "$#" -gt 0 ] || refuse "compose passes squid's arguments as the service's command."

umask 022
mkdir -p "$dir"
# Without SMTP the list is empty, and an empty list matches nothing.
if [ -n "$smtp_host" ]; then printf '%s\n' "$smtp_host"; fi > "$dir/smtp-host"
# Fixed names, never a value from the environment, so no setting can add
# a host. With none of them on, the list is empty and matches nothing.
{
  if [ -n "${TURNSTILE_SITE_KEY:-}" ]; then printf '%s\n' challenges.cloudflare.com; fi
  if [ "$pwned" = 1 ]; then printf '%s\n' api.pwnedpasswords.com; fi
  if [ "$fetch" = 1 ]; then printf '%s\n' cloudflare-dns.com; fi
} > "$dir/strict-hosts"
# An empty list matches no client, so the public port refuses everything.
if [ "$fetch" = 1 ]; then printf '%s\n' all; fi > "$dir/public-clients"

# By name, as the image's ENTRYPOINT names it, so the same file runs.
exec entrypoint.sh "$@"
