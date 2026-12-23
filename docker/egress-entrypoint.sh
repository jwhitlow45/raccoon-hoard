#!/bin/sh
# The egress proxy's entrypoint (docs/design/m1-accounts.md, Appendix C).
#
# It checks SMTP_HOST exactly as server/hostName.ts's isHostName() does,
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
# The sign-in provider's hosts join the strict ones (docs/design/sso.md,
# section 6): OIDC_ISSUER's own and those OIDC_HOSTS names, each checked as
# SMTP_HOST is. OIDC_ADDRESS, a private address, gives the issuer's host a
# line in the hosts file squid reads, and lets a tunnel to that name at that
# address past squid's refusal of private ones. server/sso/settings.ts
# checks the three alike, and like it this script leaves the other two
# unread without OIDC_ISSUER.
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

# check_host <name> <refusal>: a lowercase DNS name of two or more labels of
# 1 to 63 letters, digits and hyphens, no hyphen at either end of a label, a
# letter in the last label, and 253 characters at most. The first test
# refuses every other byte, a newline included, so grep below reads one line.
check_host() {
  case $1 in
    *[!a-z0-9.-]*) refuse "$2" ;;
  esac
  [ "${#1}" -le 253 ] || refuse "$2"
  printf '%s\n' "$1" | grep -Eqx '([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?' || refuse "$2"
  case ${1##*.} in
    *[a-z]*) ;;
    *) refuse "$2" ;;
  esac
}

smtp_host=${SMTP_HOST:-}
if [ -n "$smtp_host" ]; then
  check_host "$smtp_host" "SMTP_HOST must be a lowercase DNS name such as smtp.example.com, with no IP address, port, scheme or leading dot."
fi

issuer=${OIDC_ISSUER:-}
oidc_host=
oidc_hosts=
oidc_address=
if [ -n "$issuer" ]; then
  bad_issuer="OIDC_ISSUER must be an https:// address on port 443 such as https://auth.example.com, with a lowercase DNS name and no query or credentials."
  # The characters server/sso/settings.ts takes, so no other byte, a newline included, reaches the host below.
  case $issuer in
    *[!A-Za-z0-9._~%:/+-]*) refuse "$bad_issuer" ;;
    https://*) ;;
    *) refuse "$bad_issuer" ;;
  esac
  oidc_host=${issuer#https://}
  oidc_host=${oidc_host%%/*}
  check_host "$oidc_host" "$bad_issuer"

  bad_hosts="OIDC_HOSTS must be at most 8 lowercase DNS names with commas between them, with no IP address, port or scheme."
  # No file name matches a pattern here, so a `*` in the value stays one and check_host refuses it.
  set -f
  count=0
  for host in $(printf '%s' "${OIDC_HOSTS:-}" | tr ',' ' '); do
    check_host "$host" "$bad_hosts"
    count=$((count + 1))
    [ "$count" -le 8 ] || refuse "$bad_hosts"
    oidc_hosts="$oidc_hosts$host
"
  done
  set +f

  # 10/8, 172.16/12, 192.168/16 and 100.64/10 alone. A public address would have the owner open their firewall for
  # one the image port reaches too.
  oidc_address=${OIDC_ADDRESS:-}
  if [ -n "$oidc_address" ]; then
    bad_address="OIDC_ADDRESS must be the issuer host's private IPv4 address, such as 192.168.1.20."
    case $oidc_address in
      *[!0-9.]*) refuse "$bad_address" ;;
    esac
    part='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
    printf '%s\n' "$oidc_address" | grep -Eqx "$part([.]$part){3}" || refuse "$bad_address"
    printf '%s\n' "$oidc_address" | grep -Eq '^(10|172[.](1[6-9]|2[0-9]|3[01])|192[.]168|100[.](6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))[.]' || refuse "$bad_address"
  fi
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
# Fixed names, and beside them only the provider's, which the owner named and
# check_host passed. With none of them on, the list is empty and matches
# nothing. Each name once, since squid warns of a second.
{
  if [ -n "${TURNSTILE_SITE_KEY:-}" ]; then printf '%s\n' challenges.cloudflare.com; fi
  if [ "$pwned" = 1 ]; then printf '%s\n' api.pwnedpasswords.com; fi
  if [ "$fetch" = 1 ]; then printf '%s\n' cloudflare-dns.com; fi
  if [ -n "$oidc_host" ]; then printf '%s\n%s' "$oidc_host" "$oidc_hosts"; fi
} | awk '!seen[$0]++' > "$dir/strict-hosts"
# The one name and the one address that pass the refusal of private addresses, both empty without OIDC_ADDRESS.
if [ -n "$oidc_address" ]; then printf '%s\n' "$oidc_host"; fi > "$dir/oidc-host"
if [ -n "$oidc_address" ]; then printf '%s\n' "$oidc_address"; fi > "$dir/oidc-address"
# The container's own hosts file, then the provider's line.
{
  cat /etc/hosts
  if [ -n "$oidc_address" ]; then printf '%s %s\n' "$oidc_address" "$oidc_host"; fi
} > "$dir/hosts"
# An empty list matches no client, so the public port refuses everything.
if [ "$fetch" = 1 ]; then printf '%s\n' all; fi > "$dir/public-clients"

# By name, as the image's ENTRYPOINT names it, so the same file runs.
exec entrypoint.sh "$@"
