const FORBIDDEN_KEY_RE = /^(?:phone.*|.*phone.*|contactnumber|rawphone|.*jid.*|chatid|senderid|contactname|displayname|fullname|body|messagetext|drafttext|custommessage|text|qr|.*token.*|.*secret.*|.*password.*|.*pass$|authorization|cookie)$/i;
const PHONE_VALUE_RE = /(?:\+[1-9]\d{6,14}|\b\d{8,15}\b)/;
const JID_VALUE_RE = /@(?:c\.us|lid|g\.us|s\.whatsapp\.net|newsletter|broadcast)/i;
const SAFE_HEX_RE = /^[a-f0-9]{16,64}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function sanitizeAuditValue(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (JID_VALUE_RE.test(value)) return '[redacted-jid]';
    if (!SAFE_HEX_RE.test(value) && !ISO_TS_RE.test(value) && PHONE_VALUE_RE.test(value)) {
      return '[redacted-digits]';
    }
    return value.slice(0, 200);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map(item => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEY_RE.test(k)) {
        out[k] = '[redacted]';
      } else {
        out[k] = sanitizeAuditValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value).slice(0, 100);
}

function sanitizeEntityId(entityId) {
  if (entityId === null || entityId === undefined) return null;
  const text = String(entityId);
  if (JID_VALUE_RE.test(text) || (!SAFE_HEX_RE.test(text) && PHONE_VALUE_RE.test(text))) {
    return '[redacted-id]';
  }
  return text.slice(0, 120);
}

function recordAuditEvent(dbPool, {
  category,
  event,
  entityType = null,
  entityId = null,
  actor = 'system',
  metadata = {}
}) {
  const now = new Date().toISOString();
  const safeMeta = JSON.stringify(sanitizeAuditValue(metadata || {}));
  const safeEntityId = sanitizeEntityId(entityId);
  dbPool.querySync(
    `INSERT INTO AuditEvents(createdAt, category, event, entityType, entityId, actor, metadataJson)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [now, String(category), String(event), entityType, safeEntityId, String(actor), safeMeta]
  );
}

function listAuditEvents(dbPool, { limit = 100, category = null } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const query = category
    ? dbPool.querySync(
      `SELECT id, createdAt, category, event, entityType, entityId, actor, metadataJson
         FROM AuditEvents
        WHERE category = $1
        ORDER BY id DESC
        LIMIT $2`,
      [String(category), safeLimit]
    )
    : dbPool.querySync(
      `SELECT id, createdAt, category, event, entityType, entityId, actor, metadataJson
         FROM AuditEvents
        ORDER BY id DESC
        LIMIT $1`,
      [safeLimit]
    );

  return query.rows.map(row => ({
    id: row.id,
    createdAt: row.createdat,
    category: row.category,
    event: row.event,
    entityType: row.entitytype,
    entityId: row.entityid,
    actor: row.actor,
    metadata: JSON.parse(row.metadatajson || '{}')
  }));
}

module.exports = {
  sanitizeAuditValue,
  sanitizeEntityId,
  recordAuditEvent,
  listAuditEvents
};
