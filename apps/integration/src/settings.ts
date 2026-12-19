// Integration's Tier-3 settings (EP-33.2's machinery; integration-feeds.md §13.3): declared here,
// beside the code that reads them; only the value is stored.

import { defineSettings } from '@atlas/reference';
import { SettingsAdmin } from '@atlas/settings';
import { RECEIPT_RETENTION_DEFAULT } from './receipt.ts';

/** One host per line — a name exactly, or `*.` for every subdomain — blank lines allowed. */
const ALLOWLIST_PATTERN =
  '^(?:[ \\t]*(?:(?:\\*\\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)?[ \\t]*(?:\\r?\\n|$))*$';

/** A lower-case DNS name with at least one dot — what a CRID's authority is (RFC 4078). */
const AUTHORITY_PATTERN =
  '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$';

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
  /**
   * §13.15 (EP-37.7): how long a delivery receipt is kept. DEPLOYMENT scope: the table is the
   * deployment's, and a partner polling every minute is 1,440 receipts a day. Pruned by every
   * replica at most hourly.
   */
  'feeds.receiptRetention': {
    type: 'duration',
    scope: 'deployment',
    group: 'feeds',
    label: 'Keep delivery receipts for',
    description:
      'How long the record of each pull (and push) of an outbound feed is kept (ISO-8601, e.g. P90D). Older receipts are deleted within the hour.',
    default: RECEIPT_RETENTION_DEFAULT,
  },
  /**
   * §13.16 (EP-37.9): the naming authority in every TV-Anytime CRID (`crid://<authority>/…`).
   * DEPLOYMENT scope and NO default: a partner stores CRIDs, so they must not change once served,
   * and no default is anyone's. A TV-Anytime pull is a 409 until it is set.
   */
  'feeds.tvaAuthority': {
    type: 'text',
    scope: 'deployment',
    group: 'feeds',
    label: 'TV-Anytime naming authority',
    description:
      'The DNS name programme identifiers are minted under (crid://<this>/…), usually the broadcaster’s domain, in lower case. Partners store these identifiers: set it once. A TV-Anytime feed answers nothing until it is set.',
    maxLength: 253,
    pattern: AUTHORITY_PATTERN,
  },
});

export const integrationSettingsAdmin = new SettingsAdmin(integrationSettings, {
  service: 'integration',
});
