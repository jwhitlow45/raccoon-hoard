/** The longest DNS name, without the trailing dot. */
const HOST_MAX = 253;
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^(?:${HOST_LABEL}\\.)+${HOST_LABEL}$`);

/**
 * Whether a setting can name a host the egress proxy allows, as SMTP_HOST
 * and the sign-in provider's hosts do: a lowercase DNS name by the host
 * rule of an address (shared/accounts.ts), two or more labels of 1 to 63
 * letters, digits and hyphens, no hyphen at either end of a label, a letter
 * in the last one, and 253 characters at most. So never an IP address,
 * which TLS could not check against a name and squid's name list could not
 * match, never a port or a scheme, and never a leading dot, which squid
 * reads as every subdomain. docker/egress-entrypoint.sh checks the same
 * rule before it writes a name into squid's lists.
 */
export function isHostName(value: string): boolean {
  return value.length <= HOST_MAX && HOST_NAME.test(value) && /[a-z]/.test(value.slice(value.lastIndexOf(".") + 1));
}
