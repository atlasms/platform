// Integration's Tier-3 settings (EP-33.2's machinery; integration-feeds.md §13.3): declared here,
// beside the code that reads them; only the value is stored.

import { defineSettings } from '@atlas/reference';
import { SettingsAdmin } from '@atlas/settings';

/** One host per line — a name exactly, or `*.` for every subdomain — blank lines allowed. */
const ALLOWLIST_PATTERN =
  '^(?:[ \\t]*(?:(?:\\*\\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)?[ \\t]*(?:\\r?\\n|$))*$';

export const integrationSettings = defineSettings('integration', {
  /**
   * §10 (decided 2026-12-04): the hosts a feed may be fetched from. DEPLOYMENT scope — only an
   * unscoped `config:admin` writes it, so no channel can open the platform's egress for itself.
   * Empty by default: until an operator allows a host, every run fails, by design. Whatever it
   * says, a host that resolves to a private address is refused (egress.ts).
   */
  'feeds.egressAllowlist': {
    type: 'text',
    scope: 'deployment',
    group: 'feeds',
    label: 'Hosts feeds may be fetched from',
    description:
      'One host per line, in lower case: a name exactly (wire.example.com), or every subdomain of one (*.example.com — not the name itself). Empty: no feed is fetched. A host that resolves to a private, loopback or link-local address is refused whatever this says.',
    maxLength: 8000,
    pattern: ALLOWLIST_PATTERN,
  },
});

export const integrationSettingsAdmin = new SettingsAdmin(integrationSettings, {
  service: 'integration',
});
