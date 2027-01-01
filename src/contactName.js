const JID_SUFFIX_RE = /@(?:c\.us|s\.whatsapp\.net|g\.us|broadcast|newsletter)$/i;
const PURE_PHONE_RE = /^\+?[0-9]{7,}$/;

function sanitizeContactName(rawName, contactId = null) {
  if (rawName === null || rawName === undefined) return null;

  const name = String(rawName).replace(/\s+/g, ' ').trim();
  if (!name || name === '@') return null;
  if (JID_SUFFIX_RE.test(name)) return null;
  if (PURE_PHONE_RE.test(name)) return null;
  if (/^[+0-9().\-\s]{7,}$/.test(name) && name.replace(/[^0-9]/g, '').length >= 7) return null;

  if (contactId) {
    const normalizedId = String(contactId).trim().toLowerCase();
    const normalizedName = name.toLowerCase();
    if (normalizedName === normalizedId) return null;
    const idPrefix = normalizedId.split('@')[0];
    if (idPrefix && normalizedName === idPrefix) return null;
  }

  return name;
}

function pickPreferredContactName(currentRaw, incomingRaw, contactId = null) {
  const incoming = sanitizeContactName(incomingRaw, contactId);
  if (!incoming) return currentRaw || null;
  if (!currentRaw || !String(currentRaw).trim() || String(currentRaw).trim() === '@') {
    return incoming;
  }
  const current = String(currentRaw).trim();
  if (JID_SUFFIX_RE.test(current)) return incoming;
  const currentDigits = current.replace(/\D/g, '');
  const incomingDigits = incoming.replace(/\D/g, '');
  if (/^[0-9]{7,}$/.test(currentDigits) && !/^[0-9]{7,}$/.test(incomingDigits)) {
    return incoming;
  }
  if (incoming.includes(' ') && !current.includes(' ') && incoming.length >= current.length + 2) {
    return incoming;
  }
  if (incoming.length >= current.length + 4) {
    return incoming;
  }
  return current;
}

// Keep existing names unless the incoming value is clearly more descriptive (PostgreSQL).
const SQL_NAME_PREFERENCE = `
CASE
  WHEN EXCLUDED.name IS NULL THEN Contacts.name
  WHEN Contacts.name IS NULL OR BTRIM(Contacts.name) = '' OR Contacts.name = '@' THEN EXCLUDED.name
  WHEN Contacts.name ~* '@(c[.]us|s[.]whatsapp[.]net|g[.]us|broadcast|newsletter)$' THEN EXCLUDED.name
  WHEN REGEXP_REPLACE(COALESCE(Contacts.name, ''), '[^0-9]', '', 'g') ~ '^[0-9]{7,}$'
    AND REGEXP_REPLACE(EXCLUDED.name, '[^0-9]', '', 'g') !~ '^[0-9]{7,}$' THEN EXCLUDED.name
  WHEN POSITION(' ' IN EXCLUDED.name) > 0
    AND POSITION(' ' IN COALESCE(Contacts.name, '')) = 0
    AND CHAR_LENGTH(EXCLUDED.name) >= CHAR_LENGTH(COALESCE(Contacts.name, '')) + 2 THEN EXCLUDED.name
  WHEN CHAR_LENGTH(EXCLUDED.name) >= CHAR_LENGTH(COALESCE(Contacts.name, '')) + 4 THEN EXCLUDED.name
  ELSE Contacts.name
END
`.trim();

// Equivalent SQLite-compatible expression using helpers registered in src/db.js.
const SQL_NAME_PREFERENCE_SQLITE = `
CASE
  WHEN excluded.name IS NULL THEN Contacts.name
  WHEN Contacts.name IS NULL OR trim(Contacts.name) = '' OR Contacts.name = '@' THEN excluded.name
  WHEN is_jid_like_name(Contacts.name) = 1 THEN excluded.name
  WHEN is_valid_phone_digits(digits_only(Contacts.name)) = 1
    AND is_valid_phone_digits(digits_only(excluded.name)) = 0 THEN excluded.name
  WHEN instr(excluded.name, ' ') > 0
    AND instr(COALESCE(Contacts.name, ''), ' ') = 0
    AND length(excluded.name) >= length(COALESCE(Contacts.name, '')) + 2 THEN excluded.name
  WHEN length(excluded.name) >= length(COALESCE(Contacts.name, '')) + 4 THEN excluded.name
  ELSE Contacts.name
END
`.trim();

module.exports = {
  sanitizeContactName,
  pickPreferredContactName,
  SQL_NAME_PREFERENCE,
  SQL_NAME_PREFERENCE_SQLITE
};
