const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeContactName, pickPreferredContactName } = require('./contactName');
const { recordAuditEvent } = require('./auditLog');

const REVIEW_STATUSES = new Set(['pending', 'approved', 'excluded', 'deferred']);
const RELATION_CATEGORIES = new Set([
  'close_affinity',
  'work_pro',
  'long_time_no_talk',
  'family',
  'friend',
  'other'
]);
const TONE_PREFERENCES = new Set([
  'tu_warm',
  'tu_neutral',
  'vous_pro',
  'vous_warm'
]);
const MESSAGE_STATUSES = new Set([
  'needs_brief',
  'brief_ready',
  'draft_ready',
  'revision_requested',
  'message_approved'
]);
const MANUAL_RESOLUTIONS = new Set([
  'confirmed_sent_in_whatsapp',
  'confirmed_not_sent_retry_allowed',
  'abandoned'
]);

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function normalizePhoneE164(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (raw.includes('@lid')) return null;
  const match = /^\+([1-9]\d{6,14})$/.exec(raw);
  if (match) return `+${match[1]}`;
  const pnMatch = /^([1-9]\d{6,14})@c\.us$/i.exec(raw);
  if (pnMatch) return `+${pnMatch[1]}`;
  return null;
}

function phoneToDigits(phoneE164) {
  const normalized = normalizePhoneE164(phoneE164);
  return normalized ? normalized.slice(1) : null;
}

function aliasTypeForId(id) {
  const text = String(id || '').trim();
  if (text.endsWith('@lid')) return 'lid';
  if (text.endsWith('@c.us')) return 'pn_jid';
  if (/^\+[1-9]\d{6,14}$/.test(text)) return 'phone_e164';
  return 'legacy_id';
}

function isoToUnixSeconds(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function resolveCanonicalContactId(dbPool, { chatId = null, phoneE164 = null } = {}) {
  if (chatId) {
    const byAlias = dbPool.querySync(
      'SELECT canonicalContactId FROM ContactAliases WHERE aliasId = $1',
      [String(chatId)]
    );
    if (byAlias.rowCount > 0) return byAlias.rows[0].canonicalcontactid;

    const byContact = dbPool.querySync(
      'SELECT id FROM Contacts WHERE id = $1',
      [String(chatId)]
    );
    if (byContact.rowCount > 0) return byContact.rows[0].id;
  }

  const digits = phoneToDigits(phoneE164);
  if (digits) {
    const byPhone = dbPool.querySync(
      'SELECT id FROM Contacts WHERE contactNumber = $1',
      [digits]
    );
    if (byPhone.rowCount > 0) return byPhone.rows[0].id;

    const byPhoneAlias = dbPool.querySync(
      'SELECT canonicalContactId FROM ContactAliases WHERE phoneDigits = $1 LIMIT 1',
      [digits]
    );
    if (byPhoneAlias.rowCount > 0) return byPhoneAlias.rows[0].canonicalcontactid;
  }

  return null;
}

function upsertContactAlias(dbPool, {
  aliasId,
  canonicalContactId,
  phoneE164 = null,
  source = 'unknown',
  verified = 0,
  now = new Date().toISOString()
}) {
  if (!aliasId || !canonicalContactId) return;
  const cleanPhone = normalizePhoneE164(phoneE164);
  const digits = phoneToDigits(cleanPhone);
  const type = aliasTypeForId(aliasId);

  dbPool.querySync(
    `INSERT INTO ContactAliases(
       aliasId, aliasType, canonicalContactId, phoneE164, phoneDigits,
       source, verified, firstSeenAt, lastSeenAt
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (aliasId) DO UPDATE SET
       canonicalContactId = EXCLUDED.canonicalContactId,
       phoneE164 = COALESCE(EXCLUDED.phoneE164, ContactAliases.phoneE164),
       phoneDigits = COALESCE(EXCLUDED.phoneDigits, ContactAliases.phoneDigits),
       verified = MAX(ContactAliases.verified, EXCLUDED.verified),
       lastSeenAt = EXCLUDED.lastSeenAt`,
    [String(aliasId), type, canonicalContactId, cleanPhone, digits, source, verified ? 1 : 0, now, now]
  );
}

function upsertCanonicalContact(dbPool, {
  sourceChatId,
  name = null,
  phone = null,
  lastSentAt = null,
  lastMessageAt = null,
  source = 'recipient_discovery',
  now = new Date().toISOString()
}) {
  if (!sourceChatId) throw new Error('sourceChatId is required');
  const cleanPhone = normalizePhoneE164(phone) || (sourceChatId.endsWith('@c.us') ? normalizePhoneE164(sourceChatId) : null);
  const digits = phoneToDigits(cleanPhone);
  const cleanName = sanitizeContactName(name, sourceChatId);

  let canonicalId = resolveCanonicalContactId(dbPool, { chatId: sourceChatId, phoneE164: cleanPhone });
  let action = 'updated';

  if (!canonicalId) {
    // Prefer verified phone JID as canonical ID so future @c.us and legacy DB records merge cleanly,
    // while preserving the original @lid in ContactAliases and CampaignRecipients.sourceChatId.
    canonicalId = digits ? `${digits}@c.us` : String(sourceChatId);
    const nextSeq = Number(
      dbPool.querySync('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM Contacts').rows[0].next_seq
    );
    dbPool.querySync(
      `INSERT INTO Contacts(id, seq, name, contactNumber, lastSentAt, lastMessageAt)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [canonicalId, nextSeq, cleanName, digits, lastSentAt, lastMessageAt || lastSentAt]
    );
    action = 'inserted';
  } else {
    const current = dbPool.querySync(
      'SELECT id, name, contactNumber, lastSentAt, lastMessageAt FROM Contacts WHERE id = $1',
      [canonicalId]
    ).rows[0];

    const preferredName = pickPreferredContactName(current.name, cleanName, canonicalId);
    const nextLastSent = lastSentAt !== null
      ? (current.lastsentat === null ? lastSentAt : Math.max(Number(current.lastsentat), Number(lastSentAt)))
      : current.lastsentat;
    const candidateLastMsg = lastMessageAt !== null ? lastMessageAt : lastSentAt;
    const nextLastMsg = candidateLastMsg !== null
      ? (current.lastmessageat === null ? candidateLastMsg : Math.max(Number(current.lastmessageat), Number(candidateLastMsg)))
      : current.lastmessageat;

    let nextNumber = current.contactnumber;
    if (!nextNumber && digits) {
      const collision = dbPool.querySync(
        'SELECT id FROM Contacts WHERE contactNumber = $1 AND id <> $2',
        [digits, canonicalId]
      );
      if (collision.rowCount === 0) {
        nextNumber = digits;
      }
    }

    dbPool.querySync(
      `UPDATE Contacts
          SET name = $2,
              contactNumber = $3,
              lastSentAt = $4,
              lastMessageAt = $5
        WHERE id = $1`,
      [canonicalId, preferredName, nextNumber, nextLastSent, nextLastMsg]
    );
  }

  upsertContactAlias(dbPool, {
    aliasId: sourceChatId,
    canonicalContactId: canonicalId,
    phoneE164: cleanPhone,
    source,
    verified: cleanPhone ? 1 : 0,
    now
  });

  if (digits) {
    upsertContactAlias(dbPool, {
      aliasId: `${digits}@c.us`,
      canonicalContactId: canonicalId,
      phoneE164: cleanPhone,
      source,
      verified: 1,
      now
    });
  }

  return { canonicalId, action, phoneE164: cleanPhone, contactNumber: digits, name: cleanName };
}

function recordImportRun(dbPool, {
  sourceKind,
  sourcePath,
  sourceSha256,
  sourceCreatedAt = null,
  exhaustive = false,
  coverageSummary = null,
  totalRecords = 0,
  insertedCount = 0,
  updatedCount = 0,
  skippedCount = 0,
  notes = null,
  now = new Date().toISOString()
}) {
  const importKey = sha256Text(`${sourceKind}:${sourceSha256}`);
  const existing = dbPool.querySync(
    'SELECT id, importedAt, totalRecords FROM ImportRuns WHERE importKey = $1',
    [importKey]
  );
  if (existing.rowCount > 0) {
    return { id: existing.rows[0].id, alreadyImported: true };
  }

  const res = dbPool.querySync(
    `INSERT INTO ImportRuns(
       importKey, sourceKind, sourcePath, sourceSha256, sourceCreatedAt, importedAt,
       exhaustive, coverageSummary, totalRecords, insertedCount, updatedCount, skippedCount, notes
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      importKey,
      sourceKind,
      sourcePath,
      sourceSha256,
      sourceCreatedAt,
      now,
      exhaustive ? 1 : 0,
      coverageSummary ? JSON.stringify(coverageSummary) : null,
      totalRecords,
      insertedCount,
      updatedCount,
      skippedCount,
      notes
    ]
  );
  return { id: res.lastInsertRowid, alreadyImported: false };
}

function compareStableRecipientOrder(a, b) {
  const dateA = a.lastOutgoingAt || '';
  const dateB = b.lastOutgoingAt || '';
  if (dateA !== dateB) return dateB.localeCompare(dateA); // Most recent 2026 outgoing first
  if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
  return String(a.id).localeCompare(String(b.id));
}

function ensureBatch(dbPool, { campaignId, cohort, batchNumber, now }) {
  dbPool.querySync(
    `INSERT INTO CampaignBatches(campaignId, cohort, batchNumber, status, sendAuthorized, createdAt, updatedAt)
     VALUES ($1, $2, $3, 'pending_review', 0, $4, $4)
     ON CONFLICT (campaignId, cohort, batchNumber) DO NOTHING`,
    [campaignId, cohort, batchNumber, now]
  );
  return dbPool.querySync(
    'SELECT id FROM CampaignBatches WHERE campaignId = $1 AND cohort = $2 AND batchNumber = $3',
    [campaignId, cohort, batchNumber]
  ).rows[0].id;
}

function importNewYearCampaignFiles(dbPool, {
  discoveryPath,
  reviewPath,
  draftPath,
  campaignId = 'new-year-2027',
  campaignName = 'Vœux 2027 (liste découverte 2026)',
  actor = 'system'
}) {
  const discoveryAbs = path.resolve(discoveryPath);
  const reviewAbs = path.resolve(reviewPath);
  const draftAbs = path.resolve(draftPath);

  const discoveryData = JSON.parse(fs.readFileSync(discoveryAbs, 'utf8'));
  const reviewData = JSON.parse(fs.readFileSync(reviewAbs, 'utf8'));
  const draftData = JSON.parse(fs.readFileSync(draftAbs, 'utf8'));

  const discoveryHash = sha256File(discoveryAbs);
  const reviewHash = sha256File(reviewAbs);
  const draftHash = sha256File(draftAbs);

  const batchSize = Math.max(1, Number(reviewData.batchSize) || 10);
  const now = new Date().toISOString();

  return dbPool.transactionSync(() => {
    const reviewById = new Map();
    const reviewContacts = Array.isArray(reviewData.contacts) ? reviewData.contacts : [];
    for (let i = 0; i < reviewContacts.length; i++) {
      const item = reviewContacts[i];
      reviewById.set(item.id, {
        sourceOrder: Number(item.number) || (i + 1),
        review: REVIEW_STATUSES.has(item.review) ? item.review : 'pending'
      });
    }

    const recipients = Array.isArray(discoveryData.recipients) ? discoveryData.recipients : [];
    let contactsInserted = 0;
    let contactsUpdated = 0;
    const enriched = [];

    for (let i = 0; i < recipients.length; i++) {
      const rec = recipients[i];
      const reviewEntry = reviewById.get(rec.id) || { sourceOrder: i + 1, review: 'pending' };
      const lastSentUnix = isoToUnixSeconds(rec.lastOutgoingAt);
      const upserted = upsertCanonicalContact(dbPool, {
        sourceChatId: rec.id,
        name: rec.name,
        phone: rec.phone,
        lastSentAt: lastSentUnix,
        lastMessageAt: lastSentUnix,
        source: 'recipient_discovery_2026',
        now
      });
      if (upserted.action === 'inserted') contactsInserted++;
      else contactsUpdated++;

      const cleanName = sanitizeContactName(rec.name, rec.id);
      enriched.push({
        id: rec.id,
        canonicalContactId: upserted.canonicalId,
        resolvedPhoneE164: upserted.phoneE164,
        displayNameSnapshot: cleanName,
        hasName: cleanName ? 1 : 0,
        lastOutgoingAt: rec.lastOutgoingAt || null,
        sourceOrder: reviewEntry.sourceOrder,
        reviewStatus: reviewEntry.review
      });
    }

    const discoveryImport = recordImportRun(dbPool, {
      sourceKind: 'recipient_discovery_json',
      sourcePath: path.relative(process.cwd(), discoveryAbs).replace(/\\/g, '/'),
      sourceSha256: discoveryHash,
      sourceCreatedAt: discoveryData.createdAt || null,
      exhaustive: discoveryData.exhaustive === true,
      coverageSummary: {
        year: discoveryData.year,
        timeZone: discoveryData.timeZone,
        exhaustive: discoveryData.exhaustive === true,
        directChats: discoveryData.directChats,
        scanned: discoveryData.scanned,
        remaining: discoveryData.remaining,
        errors: discoveryData.errors,
        limitation: discoveryData.limitation || null
      },
      totalRecords: recipients.length,
      insertedCount: contactsInserted,
      updatedCount: contactsUpdated,
      skippedCount: 0,
      notes: 'Imported 2026 discovered recipients with canonical contact + @lid alias preservation.',
      now
    });

    const reviewImport = recordImportRun(dbPool, {
      sourceKind: 'recipient_review_json',
      sourcePath: path.relative(process.cwd(), reviewAbs).replace(/\\/g, '/'),
      sourceSha256: reviewHash,
      exhaustive: false,
      coverageSummary: { batchSize, sendAuthorized: false },
      totalRecords: reviewContacts.length,
      insertedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      notes: 'Imported initial review state (all pending, sendAuthorized=false).',
      now
    });

    const draftImport = recordImportRun(dbPool, {
      sourceKind: 'campaign_draft_json',
      sourcePath: path.relative(process.cwd(), draftAbs).replace(/\\/g, '/'),
      sourceSha256: draftHash,
      exhaustive: draftData.sourceExhaustive === true,
      coverageSummary: { status: draftData.status || 'draft', sendAuthorized: false },
      totalRecords: Array.isArray(draftData.recipients) ? draftData.recipients.length : 0,
      insertedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      notes: 'Imported New Year 2027 greeting draft; sendAuthorized strictly false.',
      now
    });

    const defaultMessage = typeof draftData.message === 'string' && draftData.message.trim()
      ? draftData.message.trim()
      : 'Bonne année 2027 !';

    dbPool.querySync(
      `INSERT INTO Campaigns(
         id, name, status, sendAuthorized, defaultMessage, batchSize,
         sourceImportId, sourceExhaustive, createdAt, updatedAt
       )
       VALUES ($1, $2, 'draft', 0, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (id) DO UPDATE SET
         updatedAt = EXCLUDED.updatedAt`,
      [
        campaignId,
        campaignName,
        defaultMessage,
        batchSize,
        discoveryImport.id,
        discoveryData.exhaustive === true ? 1 : 0,
        now
      ]
    );

    const namedCohort = enriched.filter(r => r.hasName === 1).sort(compareStableRecipientOrder);
    const unnamedCohort = enriched.filter(r => r.hasName === 0).sort(compareStableRecipientOrder);

    let campaignRecipientsInserted = 0;
    let campaignRecipientsSkipped = 0;

    function upsertCohort(items, cohortName) {
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const queueOrder = idx + 1;
        const batchNumber = Math.floor(idx / batchSize) + 1;
        const positionInBatch = (idx % batchSize) + 1;
        const batchId = ensureBatch(dbPool, { campaignId, cohort: cohortName, batchNumber, now });

        const existingRec = dbPool.querySync(
          'SELECT id FROM CampaignRecipients WHERE campaignId = $1 AND contactId = $2',
          [campaignId, item.canonicalContactId]
        );
        if (existingRec.rowCount > 0) {
          // Idempotent replay: NEVER overwrite existing review decisions, ordering, or send state.
          campaignRecipientsSkipped++;
          continue;
        }

        dbPool.querySync(
          `INSERT INTO CampaignRecipients(
             campaignId, contactId, sourceChatId, resolvedPhoneE164, displayNameSnapshot,
             hasName, cohort, queueOrder, batchId, batchNumber, positionInBatch,
             sourceOrder, lastOutgoing2026At, reviewStatus, sendState, createdAt, updatedAt
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'not_started', $15, $15)`,
          [
            campaignId,
            item.canonicalContactId,
            item.id,
            item.resolvedPhoneE164,
            item.displayNameSnapshot,
            item.hasName,
            cohortName,
            queueOrder,
            batchId,
            batchNumber,
            positionInBatch,
            item.sourceOrder,
            item.lastOutgoingAt,
            item.reviewStatus,
            now
          ]
        );
        campaignRecipientsInserted++;
      }
    }

    upsertCohort(namedCohort, 'named_first');
    upsertCohort(unnamedCohort, 'unnamed_deferred');

    const summary = {
      campaignId,
      totalDiscovered: enriched.length,
      namedCount: namedCohort.length,
      unnamedCount: unnamedCohort.length,
      namedBatches: Math.ceil(namedCohort.length / batchSize),
      unnamedBatches: Math.ceil(unnamedCohort.length / batchSize),
      contactsInserted,
      contactsUpdated,
      campaignRecipientsInserted,
      campaignRecipientsSkipped,
      replayed: discoveryImport.alreadyImported && reviewImport.alreadyImported && draftImport.alreadyImported,
      sendAuthorized: false,
      sourceExhaustive: discoveryData.exhaustive === true
    };

    recordAuditEvent(dbPool, {
      category: 'import',
      event: summary.replayed ? 'new_year_import_replayed' : 'new_year_import_completed',
      entityType: 'campaign',
      entityId: campaignId,
      actor,
      metadata: summary
    });

    return summary;
  });
}

function getCampaignSummary(dbPool, campaignId = 'new-year-2027') {
  const camp = dbPool.querySync('SELECT * FROM Campaigns WHERE id = $1', [campaignId]);
  if (camp.rowCount === 0) return null;
  const row = camp.rows[0];

  const cohortCounts = dbPool.querySync(
    `SELECT cohort, reviewStatus, sendState, COUNT(*) AS cnt
       FROM CampaignRecipients
      WHERE campaignId = $1
      GROUP BY cohort, reviewStatus, sendState`,
    [campaignId]
  ).rows;

  const batches = dbPool.querySync(
    `SELECT b.id, b.cohort, b.batchNumber, b.status, b.sendAuthorized,
            COUNT(r.id) AS total,
            SUM(CASE WHEN r.reviewStatus = 'pending' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN r.reviewStatus = 'approved' THEN 1 ELSE 0 END) AS approved,
            SUM(CASE WHEN r.reviewStatus = 'excluded' THEN 1 ELSE 0 END) AS excluded,
            SUM(CASE WHEN r.reviewStatus = 'deferred' THEN 1 ELSE 0 END) AS deferred,
            SUM(CASE WHEN r.sendState = 'uncertain' THEN 1 ELSE 0 END) AS uncertain,
            SUM(CASE WHEN r.sendState IN ('server_acknowledged', 'delivered') THEN 1 ELSE 0 END) AS sent
       FROM CampaignBatches b
       LEFT JOIN CampaignRecipients r ON r.batchId = b.id
      WHERE b.campaignId = $1
      GROUP BY b.id
      ORDER BY b.cohort ASC, b.batchNumber ASC`,
    [campaignId]
  ).rows;

  const totals = {
    total: 0,
    named_first: 0,
    unnamed_deferred: 0,
    byReviewStatus: { pending: 0, approved: 0, excluded: 0, deferred: 0 },
    bySendState: {
      not_started: 0,
      prepared: 0,
      in_progress: 0,
      server_acknowledged: 0,
      delivered: 0,
      failed: 0,
      uncertain: 0,
      skipped: 0
    }
  };

  for (const item of cohortCounts) {
    const cnt = Number(item.cnt);
    totals.total += cnt;
    if (item.cohort === 'named_first') totals.named_first += cnt;
    if (item.cohort === 'unnamed_deferred') totals.unnamed_deferred += cnt;
    if (totals.byReviewStatus[item.reviewstatus] !== undefined) {
      totals.byReviewStatus[item.reviewstatus] += cnt;
    }
    if (totals.bySendState[item.sendstate] !== undefined) {
      totals.bySendState[item.sendstate] += cnt;
    }
  }

  return {
    id: row.id,
    name: row.name,
    status: row.status,
    sendAuthorized: row.sendauthorized === 1,
    sourceExhaustive: row.sourceexhaustive === 1,
    batchSize: row.batchsize,
    defaultMessageSha256: sha256Text(row.defaultmessage),
    totals,
    batches: batches.map(b => ({
      id: b.id,
      cohort: b.cohort,
      batchNumber: b.batchnumber,
      status: b.status,
      sendAuthorized: b.sendauthorized === 1,
      total: Number(b.total || 0),
      pending: Number(b.pending || 0),
      approved: Number(b.approved || 0),
      excluded: Number(b.excluded || 0),
      deferred: Number(b.deferred || 0),
      uncertain: Number(b.uncertain || 0),
      sent: Number(b.sent || 0)
    }))
  };
}

function listBatchRecipients(dbPool, campaignId, { cohort = 'named_first', batchNumber = 1 } = {}) {
  return dbPool.querySync(
    `SELECT r.id, r.queueOrder, r.batchNumber, r.positionInBatch, r.sourceOrder,
            r.cohort, r.contactId, r.sourceChatId, r.displayNameSnapshot,
            r.resolvedPhoneE164, r.lastOutgoing2026At, r.reviewStatus, r.reviewReason,
            r.reviewedAt, r.customMessage, r.sendState, r.activeAttemptId, r.sentMessageId
       FROM CampaignRecipients r
      WHERE r.campaignId = $1 AND r.cohort = $2 AND r.batchNumber = $3
      ORDER BY r.queueOrder ASC`,
    [campaignId, cohort, batchNumber]
  ).rows;
}

function searchCampaignRecipients(dbPool, campaignId, { cohort = 'named_first', query = '', reviewStatus = null } = {}) {
  const terms = ['r.campaignId = $1', 'r.cohort = $2'];
  const values = [campaignId, cohort];

  if (reviewStatus && REVIEW_STATUSES.has(reviewStatus)) {
    values.push(reviewStatus);
    terms.push(`r.reviewStatus = $${values.length}`);
  }
  const trimmed = String(query || '').trim();
  if (trimmed) {
    values.push(`%${trimmed.slice(0, 120)}%`);
    const idx = values.length;
    terms.push(`(LOWER(COALESCE(r.displayNameSnapshot, '')) LIKE LOWER($${idx}) OR LOWER(COALESCE(r.resolvedPhoneE164, '')) LIKE LOWER($${idx}) OR LOWER(COALESCE(r.reviewReason, '')) LIKE LOWER($${idx}))`);
  }

  return dbPool.querySync(
    `SELECT r.id, r.queueOrder, r.batchNumber, r.positionInBatch, r.sourceOrder,
            r.cohort, r.contactId, r.sourceChatId, r.displayNameSnapshot,
            r.resolvedPhoneE164, r.lastOutgoing2026At, r.reviewStatus, r.reviewReason,
            r.reviewedAt, r.customMessage, r.sendState, r.activeAttemptId, r.sentMessageId
       FROM CampaignRecipients r
      WHERE ${terms.join(' AND ')}
      ORDER BY r.queueOrder ASC`,
    values
  ).rows;
}

function getCampaignDefaultMessage(dbPool, campaignId = 'new-year-2027') {
  const res = dbPool.querySync('SELECT defaultMessage FROM Campaigns WHERE id = $1', [campaignId]);
  return res.rowCount > 0 ? res.rows[0].defaultmessage : null;
}

function updateCampaignDefaultMessage(dbPool, campaignId, defaultMessage, { actor = 'operator' } = {}) {
  const trimmed = String(defaultMessage || '').trim();
  if (!trimmed || trimmed.length > 4000) {
    throw new Error('Default message must be between 1 and 4000 characters');
  }
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const res = dbPool.querySync(
      'UPDATE Campaigns SET defaultMessage = $2, updatedAt = $3 WHERE id = $1',
      [campaignId, trimmed, now]
    );
    if (res.rowCount === 0) throw new Error(`Campaign ${campaignId} not found`);
    recordAuditEvent(dbPool, {
      category: 'campaign',
      event: 'default_message_updated',
      entityType: 'campaign',
      entityId: campaignId,
      actor,
      metadata: { messageSha256Prefix: sha256Text(trimmed).slice(0, 16), charLength: trimmed.length }
    });
    return { campaignId, defaultMessage: trimmed, messageSha256: sha256Text(trimmed) };
  });
}

function updateRecipientCustomMessage(dbPool, { campaignId, recipientId, customMessage = null, actor = 'operator' }) {
  const cleaned = customMessage === null || customMessage === undefined || !String(customMessage).trim()
    ? null
    : String(customMessage).trim();
  if (cleaned && cleaned.length > 4000) {
    throw new Error('Custom message must be at most 4000 characters');
  }
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const rec = dbPool.querySync(
      'SELECT id, sendState FROM CampaignRecipients WHERE id = $1 AND campaignId = $2',
      [recipientId, campaignId]
    ).rows[0];
    if (!rec) throw new Error(`Campaign recipient ${recipientId} not found`);
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain'].includes(rec.sendstate)) {
      throw new Error(`Cannot edit custom message while sendState is ${rec.sendstate}`);
    }
    dbPool.querySync(
      'UPDATE CampaignRecipients SET customMessage = $2, updatedAt = $3 WHERE id = $1',
      [recipientId, cleaned, now]
    );
    recordAuditEvent(dbPool, {
      category: 'review',
      event: cleaned ? 'recipient_custom_message_saved' : 'recipient_custom_message_cleared',
      entityType: 'campaign_recipient',
      entityId: String(recipientId),
      actor,
      metadata: { campaignId, hasCustomMessage: Boolean(cleaned) }
    });
    return { recipientId, customMessage: cleaned };
  });
}

function listApprovedForPersonalization(dbPool, campaignId = 'new-year-2027', {
  messageStatus = null,
  relationCategory = null,
  query = ''
} = {}) {
  const terms = ["r.campaignId = $1", "r.reviewStatus = 'approved'"];
  const values = [campaignId];

  if (messageStatus && MESSAGE_STATUSES.has(messageStatus)) {
    values.push(messageStatus);
    terms.push(`r.messageStatus = $${values.length}`);
  }
  if (relationCategory && RELATION_CATEGORIES.has(relationCategory)) {
    values.push(relationCategory);
    terms.push(`r.relationCategory = $${values.length}`);
  }
  const trimmed = String(query || '').trim();
  if (trimmed) {
    values.push(`%${trimmed.slice(0, 120)}%`);
    const idx = values.length;
    terms.push(`(
      LOWER(COALESCE(r.displayNameSnapshot, '')) LIKE LOWER($${idx})
      OR LOWER(COALESCE(r.resolvedPhoneE164, '')) LIKE LOWER($${idx})
      OR LOWER(COALESCE(r.personalizationNotes, '')) LIKE LOWER($${idx})
      OR LOWER(COALESCE(r.draftMessage, '')) LIKE LOWER($${idx})
    )`);
  }

  const rows = dbPool.querySync(
    `SELECT r.id, r.queueOrder, r.batchNumber, r.positionInBatch, r.sourceOrder,
            r.cohort, r.contactId, r.sourceChatId, r.displayNameSnapshot,
            r.resolvedPhoneE164, r.lastOutgoing2026At, r.reviewStatus, r.reviewReason,
            r.reviewedAt, r.customMessage, r.sendState, r.attachMedia,
            r.relationCategory, r.tonePreference, r.personalizationNotes,
            r.draftMessage, r.draftUpdatedAt, r.draftAuthor,
            r.messageStatus, r.messageFeedback, r.messageApprovedAt, r.messageApprovedBy
       FROM CampaignRecipients r
      WHERE ${terms.join(' AND ')}
      ORDER BY r.cohort ASC, r.queueOrder ASC`,
    values
  ).rows;

  const statusRows = dbPool.querySync(
    `SELECT messageStatus, relationCategory, COUNT(*) AS cnt
       FROM CampaignRecipients
      WHERE campaignId = $1 AND reviewStatus = 'approved'
      GROUP BY messageStatus, relationCategory`,
    [campaignId]
  ).rows;

  const counts = {
    totalApproved: 0,
    byMessageStatus: {
      needs_brief: 0,
      brief_ready: 0,
      draft_ready: 0,
      revision_requested: 0,
      message_approved: 0
    },
    byRelationCategory: {}
  };

  for (const row of statusRows) {
    const cnt = Number(row.cnt || 0);
    counts.totalApproved += cnt;
    if (counts.byMessageStatus[row.messagestatus] !== undefined) {
      counts.byMessageStatus[row.messagestatus] += cnt;
    }
    if (row.relationcategory) {
      counts.byRelationCategory[row.relationcategory] = (counts.byRelationCategory[row.relationcategory] || 0) + cnt;
    }
  }

  return { rows, counts };
}

function saveRecipientBrief(dbPool, {
  campaignId,
  recipientId,
  relationCategory = undefined,
  tonePreference = undefined,
  personalizationNotes = undefined,
  actor = 'operator'
}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const rec = dbPool.querySync(
      `SELECT id, reviewStatus, sendState, relationCategory, tonePreference,
              personalizationNotes, draftMessage, messageStatus
         FROM CampaignRecipients
        WHERE id = $1 AND campaignId = $2`,
      [recipientId, campaignId]
    ).rows[0];
    if (!rec) throw new Error(`Campaign recipient ${recipientId} not found`);
    if (rec.reviewstatus !== 'approved') {
      throw new Error('Personalization is only available for approved contacts');
    }
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain'].includes(rec.sendstate)) {
      throw new Error(`Cannot edit brief while sendState is ${rec.sendstate}`);
    }

    let nextRelation = rec.relationcategory;
    if (relationCategory !== undefined) {
      if (relationCategory === null || relationCategory === '') {
        nextRelation = null;
      } else if (RELATION_CATEGORIES.has(relationCategory)) {
        nextRelation = relationCategory;
      } else {
        throw new Error(`Invalid relationCategory: ${relationCategory}`);
      }
    }

    let nextTone = rec.tonepreference;
    if (tonePreference !== undefined) {
      if (tonePreference === null || tonePreference === '') {
        nextTone = null;
      } else if (TONE_PREFERENCES.has(tonePreference)) {
        nextTone = tonePreference;
      } else {
        throw new Error(`Invalid tonePreference: ${tonePreference}`);
      }
    }

    let nextNotes = rec.personalizationnotes;
    if (personalizationNotes !== undefined) {
      const cleaned = personalizationNotes === null ? '' : String(personalizationNotes).trim();
      if (cleaned.length > 2000) throw new Error('Personalization notes must be at most 2000 characters');
      nextNotes = cleaned || null;
    }

    const hasBrief = Boolean(nextRelation || nextTone || nextNotes);
    let nextMessageStatus;
    if (!hasBrief && !rec.draftmessage) {
      nextMessageStatus = 'needs_brief';
    } else if (rec.messagestatus === 'message_approved' || rec.messagestatus === 'draft_ready') {
      // Brief changed after a draft/approval: require re-draft / re-validation so stale text is never sent.
      nextMessageStatus = hasBrief ? 'brief_ready' : 'needs_brief';
    } else if (rec.messagestatus === 'revision_requested') {
      nextMessageStatus = 'revision_requested';
    } else {
      nextMessageStatus = hasBrief ? 'brief_ready' : 'needs_brief';
    }

    dbPool.querySync(
      `UPDATE CampaignRecipients
          SET relationCategory = $2,
              tonePreference = $3,
              personalizationNotes = $4,
              messageStatus = $5,
              messageApprovedAt = CASE WHEN $5 <> 'message_approved' THEN NULL ELSE messageApprovedAt END,
              messageApprovedBy = CASE WHEN $5 <> 'message_approved' THEN NULL ELSE messageApprovedBy END,
              updatedAt = $6
        WHERE id = $1`,
      [recipientId, nextRelation, nextTone, nextNotes, nextMessageStatus, now]
    );

    recordAuditEvent(dbPool, {
      category: 'personalization',
      event: 'recipient_brief_saved',
      entityType: 'campaign_recipient',
      entityId: String(recipientId),
      actor,
      metadata: {
        campaignId,
        relationCategory: nextRelation,
        tonePreference: nextTone,
        hasNotes: Boolean(nextNotes),
        messageStatus: nextMessageStatus
      }
    });

    return {
      recipientId,
      relationCategory: nextRelation,
      tonePreference: nextTone,
      personalizationNotes: nextNotes,
      messageStatus: nextMessageStatus
    };
  });
}

function saveRecipientDraft(dbPool, {
  campaignId,
  recipientId,
  draftMessage,
  actor = 'agent'
}) {
  const cleaned = String(draftMessage || '').trim();
  if (!cleaned || cleaned.length > 4000) {
    throw new Error('Draft message must be between 1 and 4000 characters');
  }
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const rec = dbPool.querySync(
      'SELECT id, reviewStatus, sendState FROM CampaignRecipients WHERE id = $1 AND campaignId = $2',
      [recipientId, campaignId]
    ).rows[0];
    if (!rec) throw new Error(`Campaign recipient ${recipientId} not found`);
    if (rec.reviewstatus !== 'approved') {
      throw new Error('Drafting is only available for approved contacts');
    }
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain'].includes(rec.sendstate)) {
      throw new Error(`Cannot save draft while sendState is ${rec.sendstate}`);
    }

    dbPool.querySync(
      `UPDATE CampaignRecipients
          SET draftMessage = $2,
              draftUpdatedAt = $3,
              draftAuthor = $4,
              messageStatus = 'draft_ready',
              messageFeedback = NULL,
              messageApprovedAt = NULL,
              messageApprovedBy = NULL,
              updatedAt = $3
        WHERE id = $1`,
      [recipientId, cleaned, now, actor]
    );

    recordAuditEvent(dbPool, {
      category: 'personalization',
      event: 'recipient_draft_saved',
      entityType: 'campaign_recipient',
      entityId: String(recipientId),
      actor,
      metadata: {
        campaignId,
        draftSha256Prefix: sha256Text(cleaned).slice(0, 16),
        charLength: cleaned.length
      }
    });

    return {
      recipientId,
      draftMessage: cleaned,
      draftUpdatedAt: now,
      draftAuthor: actor,
      messageStatus: 'draft_ready'
    };
  });
}

function decideRecipientMessage(dbPool, {
  campaignId,
  recipientId,
  action,
  finalMessage = undefined,
  feedback = null,
  actor = 'operator'
}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const rec = dbPool.querySync(
      `SELECT id, reviewStatus, sendState, draftMessage, customMessage,
              relationCategory, tonePreference, personalizationNotes
         FROM CampaignRecipients
        WHERE id = $1 AND campaignId = $2`,
      [recipientId, campaignId]
    ).rows[0];
    if (!rec) throw new Error(`Campaign recipient ${recipientId} not found`);
    if (rec.reviewstatus !== 'approved') {
      throw new Error('Message validation is only available for approved contacts');
    }
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain'].includes(rec.sendstate)) {
      throw new Error(`Cannot validate message while sendState is ${rec.sendstate}`);
    }

    if (action === 'approve') {
      const candidate = finalMessage !== undefined ? String(finalMessage || '').trim() : String(rec.draftmessage || rec.custommessage || '').trim();
      if (!candidate || candidate.length > 4000) {
        throw new Error('Un texte de message non vide est requis pour valider.');
      }
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET draftMessage = $2,
                customMessage = $2,
                draftUpdatedAt = $3,
                messageStatus = 'message_approved',
                messageFeedback = NULL,
                messageApprovedAt = $3,
                messageApprovedBy = $4,
                updatedAt = $3
          WHERE id = $1`,
        [recipientId, candidate, now, actor]
      );
      recordAuditEvent(dbPool, {
        category: 'personalization',
        event: 'recipient_message_approved',
        entityType: 'campaign_recipient',
        entityId: String(recipientId),
        actor,
        metadata: { campaignId, messageSha256Prefix: sha256Text(candidate).slice(0, 16) }
      });
      return { recipientId, messageStatus: 'message_approved', approvedMessage: candidate };
    }

    if (action === 'request_revision') {
      const cleanFeedback = feedback ? String(feedback).trim().slice(0, 1000) : null;
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET messageStatus = 'revision_requested',
                messageFeedback = $2,
                messageApprovedAt = NULL,
                messageApprovedBy = NULL,
                updatedAt = $3
          WHERE id = $1`,
        [recipientId, cleanFeedback, now]
      );
      recordAuditEvent(dbPool, {
        category: 'personalization',
        event: 'recipient_message_revision_requested',
        entityType: 'campaign_recipient',
        entityId: String(recipientId),
        actor,
        metadata: { campaignId, hasFeedback: Boolean(cleanFeedback) }
      });
      return { recipientId, messageStatus: 'revision_requested', messageFeedback: cleanFeedback };
    }

    if (action === 'unapprove') {
      const hasBrief = Boolean(rec.relationcategory || rec.tonepreference || rec.personalizationnotes);
      const nextStatus = rec.draftmessage ? 'draft_ready' : (hasBrief ? 'brief_ready' : 'needs_brief');
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET messageStatus = $2,
                messageApprovedAt = NULL,
                messageApprovedBy = NULL,
                updatedAt = $3
          WHERE id = $1`,
        [recipientId, nextStatus, now]
      );
      recordAuditEvent(dbPool, {
        category: 'personalization',
        event: 'recipient_message_unapproved',
        entityType: 'campaign_recipient',
        entityId: String(recipientId),
        actor,
        metadata: { campaignId, nextStatus }
      });
      return { recipientId, messageStatus: nextStatus };
    }

    throw new Error(`Invalid message decision action: ${action}`);
  });
}

function getCampaignMediaConfig(dbPool, campaignId = 'new-year-2027') {
  const res = dbPool.querySync('SELECT defaultMediaFile FROM Campaigns WHERE id = $1', [campaignId]);
  return { defaultMediaFile: res.rowCount > 0 ? (res.rows[0].defaultmediafile || null) : null };
}

function setCampaignDefaultMedia(dbPool, campaignId, filename, { applyToAllApproved = false, actor = 'operator' } = {}) {
  const clean = filename ? String(filename).trim() : null;
  if (clean && !/^[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(clean)) {
    throw new Error('Invalid media filename');
  }
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const res = dbPool.querySync(
      'UPDATE Campaigns SET defaultMediaFile = $2, updatedAt = $3 WHERE id = $1',
      [campaignId, clean, now]
    );
    if (res.rowCount === 0) throw new Error(`Campaign ${campaignId} not found`);
    if (applyToAllApproved) {
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET attachMedia = $2, updatedAt = $3
          WHERE campaignId = $1
            AND reviewStatus = 'approved'
            AND sendState = 'not_started'`,
        [campaignId, clean ? 1 : 0, now]
      );
    }
    recordAuditEvent(dbPool, {
      category: 'campaign',
      event: 'campaign_default_media_updated',
      entityType: 'campaign',
      entityId: campaignId,
      actor,
      metadata: { hasMedia: Boolean(clean), applyToAllApproved: Boolean(applyToAllApproved) }
    });
    return { campaignId, defaultMediaFile: clean };
  });
}

function setRecipientAttachMedia(dbPool, { campaignId, recipientId, attachMedia, actor = 'operator' }) {
  const flag = attachMedia ? 1 : 0;
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const rec = dbPool.querySync(
      'SELECT id, reviewStatus, sendState FROM CampaignRecipients WHERE id = $1 AND campaignId = $2',
      [recipientId, campaignId]
    ).rows[0];
    if (!rec) throw new Error(`Campaign recipient ${recipientId} not found`);
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain'].includes(rec.sendstate)) {
      throw new Error(`Cannot toggle media while sendState is ${rec.sendstate}`);
    }
    dbPool.querySync(
      'UPDATE CampaignRecipients SET attachMedia = $2, updatedAt = $3 WHERE id = $1',
      [recipientId, flag, now]
    );
    recordAuditEvent(dbPool, {
      category: 'personalization',
      event: 'recipient_media_toggled',
      entityType: 'campaign_recipient',
      entityId: String(recipientId),
      actor,
      metadata: { campaignId, attachMedia: Boolean(flag) }
    });
    return { recipientId, attachMedia: Boolean(flag) };
  });
}

function bulkApproveDraftedMessages(dbPool, campaignId = 'new-year-2027', { actor = 'operator' } = {}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const res = dbPool.querySync(
      `UPDATE CampaignRecipients
          SET customMessage = draftMessage,
              messageStatus = 'message_approved',
              messageFeedback = NULL,
              messageApprovedAt = $2,
              messageApprovedBy = $3,
              updatedAt = $2
        WHERE campaignId = $1
          AND reviewStatus = 'approved'
          AND messageStatus = 'draft_ready'
          AND draftMessage IS NOT NULL
          AND trim(draftMessage) <> ''
          AND sendState = 'not_started'`,
      [campaignId, now, actor]
    );
    recordAuditEvent(dbPool, {
      category: 'personalization',
      event: 'bulk_drafts_approved',
      entityType: 'campaign',
      entityId: campaignId,
      actor,
      metadata: { approvedCount: res.rowCount }
    });
    return { campaignId, approvedCount: res.rowCount };
  });
}

function recordRecipientDecision(dbPool, {
  campaignId,
  recipientId,
  decision,
  reason = null,
  actor = 'operator',
  customMessage = undefined
}) {
  if (!REVIEW_STATUSES.has(decision)) {
    throw new Error(`Invalid review decision: ${decision}`);
  }
  const now = new Date().toISOString();

  return dbPool.transactionSync(() => {
    const recRes = dbPool.querySync(
      'SELECT id, cohort, batchId, batchNumber, queueOrder, reviewStatus, sendState FROM CampaignRecipients WHERE id = $1 AND campaignId = $2',
      [recipientId, campaignId]
    );
    if (recRes.rowCount === 0) {
      throw new Error(`Campaign recipient ${recipientId} not found in campaign ${campaignId}`);
    }
    const rec = recRes.rows[0];
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain'].includes(rec.sendstate)) {
      throw new Error(`Cannot change review decision while sendState is ${rec.sendstate}`);
    }

    const nextSendState = decision === 'excluded' ? 'skipped' : 'not_started';
    dbPool.querySync(
      `UPDATE CampaignRecipients
          SET reviewStatus = $2,
              reviewReason = $3,
              reviewedAt = $4,
              reviewedBy = $5,
              customMessage = CASE WHEN $6 IS NOT NULL THEN $6 ELSE customMessage END,
              sendState = $7,
              updatedAt = $4
        WHERE id = $1`,
      [recipientId, decision, reason, now, actor, customMessage === undefined ? null : customMessage, nextSendState]
    );

    const remainingPending = dbPool.querySync(
      'SELECT COUNT(*) AS cnt FROM CampaignRecipients WHERE batchId = $1 AND reviewStatus = \'pending\'',
      [rec.batchid]
    ).rows[0].cnt;

    if (Number(remainingPending) === 0) {
      dbPool.querySync(
        `UPDATE CampaignBatches
            SET status = CASE WHEN status = 'pending_review' THEN 'reviewed' ELSE status END,
                updatedAt = $2
          WHERE id = $1`,
        [rec.batchid, now]
      );
    } else {
      dbPool.querySync(
        `UPDATE CampaignBatches
            SET status = CASE WHEN status = 'reviewed' THEN 'pending_review' ELSE status END,
                updatedAt = $2
          WHERE id = $1`,
        [rec.batchid, now]
      );
    }

    recordAuditEvent(dbPool, {
      category: 'review',
      event: 'recipient_decision_recorded',
      entityType: 'campaign_recipient',
      entityId: String(recipientId),
      actor,
      metadata: {
        campaignId,
        cohort: rec.cohort,
        batchNumber: rec.batchnumber,
        queueOrder: rec.queueorder,
        previousDecision: rec.reviewstatus,
        decision,
        hasReason: Boolean(reason && String(reason).trim())
      }
    });

    return {
      recipientId,
      campaignId,
      decision,
      sendState: nextSendState,
      batchPendingRemaining: Number(remainingPending)
    };
  });
}

function getResumeCursor(dbPool, campaignId, { cohort = 'named_first' } = {}) {
  const nextForReview = dbPool.querySync(
    `SELECT id, queueOrder, batchNumber, positionInBatch, sourceOrder, reviewStatus, sendState
       FROM CampaignRecipients
      WHERE campaignId = $1 AND cohort = $2 AND reviewStatus = 'pending'
      ORDER BY queueOrder ASC
      LIMIT 1`,
    [campaignId, cohort]
  ).rows[0] || null;

  const nextForSend = dbPool.querySync(
    `SELECT r.id, r.queueOrder, r.batchNumber, r.positionInBatch, r.sourceOrder,
            r.reviewStatus, r.sendState, b.sendAuthorized AS batch_send_authorized
       FROM CampaignRecipients r
       JOIN CampaignBatches b ON b.id = r.batchId
      WHERE r.campaignId = $1
        AND r.cohort = $2
        AND r.reviewStatus = 'approved'
        AND r.sendState = 'not_started'
      ORDER BY r.queueOrder ASC
      LIMIT 1`,
    [campaignId, cohort]
  ).rows[0] || null;

  const blockedUncertain = dbPool.querySync(
    `SELECT r.id, r.queueOrder, r.batchNumber, r.activeAttemptId
       FROM CampaignRecipients r
      WHERE r.campaignId = $1 AND r.sendState = 'uncertain'
      ORDER BY r.queueOrder ASC`,
    [campaignId]
  ).rows;

  return {
    campaignId,
    cohort,
    nextForReview: nextForReview ? {
      recipientId: nextForReview.id,
      queueOrder: nextForReview.queueorder,
      batchNumber: nextForReview.batchnumber,
      positionInBatch: nextForReview.positioninbatch,
      sourceOrder: nextForReview.sourceorder
    } : null,
    nextForSend: nextForSend ? {
      recipientId: nextForSend.id,
      queueOrder: nextForSend.queueorder,
      batchNumber: nextForSend.batchnumber,
      positionInBatch: nextForSend.positioninbatch,
      batchSendAuthorized: nextForSend.batch_send_authorized === 1
    } : null,
    blockedUncertainCount: blockedUncertain.length,
    blockedUncertain: blockedUncertain.map(u => ({
      recipientId: u.id,
      queueOrder: u.queueorder,
      batchNumber: u.batchnumber,
      attemptId: u.activeattemptid
    }))
  };
}

function setCampaignSendAuthorization(dbPool, campaignId, authorized, { actor = 'operator' } = {}) {
  const now = new Date().toISOString();
  const flag = authorized ? 1 : 0;
  return dbPool.transactionSync(() => {
    const res = dbPool.querySync(
      `UPDATE Campaigns
          SET sendAuthorized = $2,
              authorizedAt = CASE WHEN $2 = 1 THEN $3 ELSE NULL END,
              authorizedBy = CASE WHEN $2 = 1 THEN $4 ELSE NULL END,
              status = CASE WHEN $2 = 1 THEN 'authorized' ELSE 'paused' END,
              updatedAt = $3
        WHERE id = $1`,
      [campaignId, flag, now, actor]
    );
    if (res.rowCount === 0) throw new Error(`Campaign ${campaignId} not found`);
    recordAuditEvent(dbPool, {
      category: 'campaign',
      event: authorized ? 'campaign_send_authorized' : 'campaign_send_revoked',
      entityType: 'campaign',
      entityId: campaignId,
      actor,
      metadata: { sendAuthorized: Boolean(authorized) }
    });
    return { campaignId, sendAuthorized: Boolean(authorized) };
  });
}

function setBatchSendAuthorization(dbPool, { campaignId, cohort = 'named_first', batchNumber, authorized, actor = 'operator' }) {
  const now = new Date().toISOString();
  const flag = authorized ? 1 : 0;
  return dbPool.transactionSync(() => {
    const res = dbPool.querySync(
      `UPDATE CampaignBatches
          SET sendAuthorized = $4,
              authorizedAt = CASE WHEN $4 = 1 THEN $5 ELSE NULL END,
              authorizedBy = CASE WHEN $4 = 1 THEN $6 ELSE NULL END,
              status = CASE WHEN $4 = 1 THEN 'send_authorized' ELSE 'paused' END,
              updatedAt = $5
        WHERE campaignId = $1 AND cohort = $2 AND batchNumber = $3`,
      [campaignId, cohort, batchNumber, flag, now, actor]
    );
    if (res.rowCount === 0) throw new Error(`Batch ${cohort}#${batchNumber} not found`);
    recordAuditEvent(dbPool, {
      category: 'campaign',
      event: authorized ? 'batch_send_authorized' : 'batch_send_revoked',
      entityType: 'campaign_batch',
      entityId: `${campaignId}:${cohort}:${batchNumber}`,
      actor,
      metadata: { cohort, batchNumber, sendAuthorized: Boolean(authorized) }
    });
    return { campaignId, cohort, batchNumber, sendAuthorized: Boolean(authorized) };
  });
}

function prepareSendAttempt(dbPool, {
  campaignId,
  recipientId,
  messageText = null,
  processPid = process.pid,
  actor = 'system'
}) {
  const now = new Date().toISOString();

  return dbPool.transactionSync(() => {
    const campRes = dbPool.querySync('SELECT id, sendAuthorized, defaultMessage FROM Campaigns WHERE id = $1', [campaignId]);
    if (campRes.rowCount === 0) throw new Error(`Campaign ${campaignId} not found`);
    const camp = campRes.rows[0];
    if (camp.sendauthorized !== 1) {
      throw new Error('Campaign send is not authorized');
    }

    const recRes = dbPool.querySync(
      `SELECT r.*, b.sendAuthorized AS batch_send_authorized
         FROM CampaignRecipients r
         JOIN CampaignBatches b ON b.id = r.batchId
        WHERE r.id = $1 AND r.campaignId = $2`,
      [recipientId, campaignId]
    );
    if (recRes.rowCount === 0) throw new Error(`Recipient ${recipientId} not found`);
    const rec = recRes.rows[0];

    if (rec.batch_send_authorized !== 1) {
      throw new Error(`Batch ${rec.cohort}#${rec.batchnumber} send is not authorized`);
    }
    if (rec.reviewstatus !== 'approved') {
      throw new Error(`Recipient ${recipientId} is not approved (status=${rec.reviewstatus})`);
    }
    if (['brief_ready', 'draft_ready', 'revision_requested'].includes(rec.messagestatus)) {
      throw new Error(`Recipient ${recipientId} message is pending personalization validation (messageStatus=${rec.messagestatus})`);
    }
    if (rec.sendstate === 'uncertain') {
      throw new Error(`Recipient ${recipientId} has an uncertain send result; manual verification required before any retry`);
    }
    if (['prepared', 'in_progress', 'server_acknowledged', 'delivered'].includes(rec.sendstate)) {
      throw new Error(`Recipient ${recipientId} already has active or completed send state (${rec.sendstate})`);
    }

    const unresolvedUncertain = dbPool.querySync(
      `SELECT id FROM SendAttempts
        WHERE campaignRecipientId = $1 AND (status = 'uncertain' OR requiresManualVerification = 1)`,
      [recipientId]
    );
    if (unresolvedUncertain.rowCount > 0) {
      throw new Error(`Recipient ${recipientId} is locked by unresolved uncertain attempt ${unresolvedUncertain.rows[0].id}`);
    }

    const finalMessage = (messageText || rec.custommessage || camp.defaultmessage || '').trim();
    if (!finalMessage) throw new Error('Message text is empty');

    const digits = phoneToDigits(rec.resolvedphonee164);
    if (!digits) throw new Error('Recipient has no verified phone number');
    const targetJid = `${digits}@c.us`;

    const prevCount = Number(
      dbPool.querySync(
        'SELECT COALESCE(MAX(attemptNumber), 0) AS max_try FROM SendAttempts WHERE campaignRecipientId = $1',
        [recipientId]
      ).rows[0].max_try
    );
    const attemptNumber = prevCount + 1;
    const idempotencyKey = `${campaignId}:r${recipientId}:a${attemptNumber}`;
    const messageSha256 = sha256Text(finalMessage);

    const ins = dbPool.querySync(
      `INSERT INTO SendAttempts(
         idempotencyKey, campaignId, campaignRecipientId, contactId, targetJid,
         attemptNumber, messageSha256, messageText, status, processPid, updatedAt
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'prepared', $9, $10)`,
      [idempotencyKey, campaignId, recipientId, rec.contactid, targetJid, attemptNumber, messageSha256, finalMessage, processPid, now]
    );
    const attemptId = ins.lastInsertRowid;

    dbPool.querySync(
      `UPDATE CampaignRecipients
          SET sendState = 'prepared',
              activeAttemptId = $2,
              lastAttemptAt = $3,
              updatedAt = $3
        WHERE id = $1`,
      [recipientId, attemptId, now]
    );

    recordAuditEvent(dbPool, {
      category: 'send_attempt',
      event: 'attempt_prepared',
      entityType: 'send_attempt',
      entityId: String(attemptId),
      actor,
      metadata: {
        campaignId,
        recipientId,
        attemptNumber,
        messageSha256: messageSha256.slice(0, 16)
      }
    });

    return {
      attemptId,
      idempotencyKey,
      attemptNumber,
      targetJid,
      status: 'prepared',
      messageSha256
    };
  });
}

function markAttemptInProgress(dbPool, attemptId, { processPid = process.pid, actor = 'system' } = {}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const row = dbPool.querySync('SELECT id, campaignRecipientId, status FROM SendAttempts WHERE id = $1', [attemptId]).rows[0];
    if (!row) throw new Error(`SendAttempt ${attemptId} not found`);
    if (row.status !== 'prepared') throw new Error(`Cannot mark attempt ${attemptId} in_progress from ${row.status}`);

    dbPool.querySync(
      `UPDATE SendAttempts
          SET status = 'in_progress', processPid = $2, startedAt = $3, updatedAt = $3
        WHERE id = $1`,
      [attemptId, processPid, now]
    );
    if (row.campaignrecipientid) {
      dbPool.querySync(
        `UPDATE CampaignRecipients SET sendState = 'in_progress', lastAttemptAt = $2, updatedAt = $2 WHERE id = $1`,
        [row.campaignrecipientid, now]
      );
    }
    recordAuditEvent(dbPool, {
      category: 'send_attempt',
      event: 'attempt_in_progress',
      entityType: 'send_attempt',
      entityId: String(attemptId),
      actor,
      metadata: { processPid }
    });
    return { attemptId, status: 'in_progress' };
  });
}

function markAttemptAcknowledged(dbPool, attemptId, { whatsappMessageId, ackCode = 1, actor = 'system' } = {}) {
  const now = new Date().toISOString();
  const nextStatus = Number(ackCode) >= 2 ? 'delivered' : 'server_acknowledged';
  return dbPool.transactionSync(() => {
    const row = dbPool.querySync('SELECT id, campaignRecipientId, status FROM SendAttempts WHERE id = $1', [attemptId]).rows[0];
    if (!row) throw new Error(`SendAttempt ${attemptId} not found`);
    if (!['in_progress', 'server_acknowledged'].includes(row.status)) {
      throw new Error(`Cannot acknowledge attempt ${attemptId} from ${row.status}`);
    }

    dbPool.querySync(
      `UPDATE SendAttempts
          SET status = $2,
              whatsappMessageId = COALESCE($3, whatsappMessageId),
              ackCode = $4,
              requiresManualVerification = 0,
              updatedAt = $5,
              completedAt = $5
        WHERE id = $1`,
      [attemptId, nextStatus, whatsappMessageId || null, Number(ackCode), now]
    );
    if (row.campaignrecipientid) {
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET sendState = $2,
                sentMessageId = COALESCE($3, sentMessageId),
                updatedAt = $4
          WHERE id = $1`,
        [row.campaignrecipientid, nextStatus, whatsappMessageId || null, now]
      );
    }
    recordAuditEvent(dbPool, {
      category: 'send_attempt',
      event: nextStatus === 'delivered' ? 'attempt_delivered' : 'attempt_server_acknowledged',
      entityType: 'send_attempt',
      entityId: String(attemptId),
      actor,
      metadata: { ackCode: Number(ackCode), hasWhatsappMessageId: Boolean(whatsappMessageId) }
    });
    return { attemptId, status: nextStatus, ackCode: Number(ackCode) };
  });
}

function markAttemptUncertain(dbPool, attemptId, {
  errorCode = 'ACK_TIMEOUT_OR_UNKNOWN',
  errorMessage = 'Result uncertain; manual check required in WhatsApp',
  whatsappMessageId = null,
  actor = 'system'
} = {}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const row = dbPool.querySync('SELECT id, campaignRecipientId, status FROM SendAttempts WHERE id = $1', [attemptId]).rows[0];
    if (!row) throw new Error(`SendAttempt ${attemptId} not found`);

    dbPool.querySync(
      `UPDATE SendAttempts
          SET status = 'uncertain',
              whatsappMessageId = COALESCE($2, whatsappMessageId),
              errorCode = $3,
              errorMessage = $4,
              requiresManualVerification = 1,
              updatedAt = $5
        WHERE id = $1`,
      [attemptId, whatsappMessageId, errorCode, errorMessage, now]
    );
    if (row.campaignrecipientid) {
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET sendState = 'uncertain',
                sentMessageId = COALESCE($2, sentMessageId),
                updatedAt = $3
          WHERE id = $1`,
        [row.campaignrecipientid, whatsappMessageId, now]
      );
    }
    recordAuditEvent(dbPool, {
      category: 'send_attempt',
      event: 'attempt_uncertain_locked',
      entityType: 'send_attempt',
      entityId: String(attemptId),
      actor,
      metadata: { errorCode, requiresManualVerification: true }
    });
    return { attemptId, status: 'uncertain', requiresManualVerification: true };
  });
}

function markAttemptFailed(dbPool, attemptId, {
  errorCode = 'SEND_FAILED',
  errorMessage = 'Confirmed send failure',
  ackCode = -1,
  actor = 'system'
} = {}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const row = dbPool.querySync('SELECT id, campaignRecipientId, status FROM SendAttempts WHERE id = $1', [attemptId]).rows[0];
    if (!row) throw new Error(`SendAttempt ${attemptId} not found`);
    if (row.status === 'uncertain') {
      throw new Error('Uncertain attempt must be resolved via resolveUncertainAttempt');
    }

    dbPool.querySync(
      `UPDATE SendAttempts
          SET status = 'failed',
              ackCode = $2,
              errorCode = $3,
              errorMessage = $4,
              requiresManualVerification = 0,
              updatedAt = $5,
              completedAt = $5
        WHERE id = $1`,
      [attemptId, ackCode, errorCode, errorMessage, now]
    );
    if (row.campaignrecipientid) {
      dbPool.querySync(
        `UPDATE CampaignRecipients SET sendState = 'failed', updatedAt = $2 WHERE id = $1`,
        [row.campaignrecipientid, now]
      );
    }
    recordAuditEvent(dbPool, {
      category: 'send_attempt',
      event: 'attempt_failed',
      entityType: 'send_attempt',
      entityId: String(attemptId),
      actor,
      metadata: { errorCode, ackCode }
    });
    return { attemptId, status: 'failed' };
  });
}

function recoverInterruptedAttempts(dbPool, { actor = 'system' } = {}) {
  const now = new Date().toISOString();
  return dbPool.transactionSync(() => {
    const inFlight = dbPool.querySync(
      "SELECT id, campaignRecipientId FROM SendAttempts WHERE status = 'in_progress'"
    ).rows;

    for (const row of inFlight) {
      dbPool.querySync(
        `UPDATE SendAttempts
            SET status = 'uncertain',
                errorCode = 'PROCESS_INTERRUPTED_IN_FLIGHT',
                errorMessage = 'Process interrupted while send was in progress; verify in WhatsApp before any retry',
                requiresManualVerification = 1,
                updatedAt = $2
          WHERE id = $1`,
        [row.id, now]
      );
      if (row.campaignrecipientid) {
        dbPool.querySync(
          `UPDATE CampaignRecipients SET sendState = 'uncertain', updatedAt = $2 WHERE id = $1`,
          [row.campaignrecipientid, now]
        );
      }
    }

    const preparedOnly = dbPool.querySync(
      "SELECT id, campaignRecipientId FROM SendAttempts WHERE status = 'prepared'"
    ).rows;

    for (const row of preparedOnly) {
      dbPool.querySync(
        `UPDATE SendAttempts
            SET status = 'cancelled',
                errorCode = 'INTERRUPTED_BEFORE_DISPATCH',
                errorMessage = 'Process interrupted before WhatsApp dispatch; safe to resume',
                updatedAt = $2,
                completedAt = $2
          WHERE id = $1`,
        [row.id, now]
      );
      if (row.campaignrecipientid) {
        dbPool.querySync(
          `UPDATE CampaignRecipients
              SET sendState = 'not_started',
                  activeAttemptId = NULL,
                  updatedAt = $2
            WHERE id = $1 AND sendState = 'prepared'`,
          [row.campaignrecipientid, now]
        );
      }
    }

    const result = {
      movedToUncertain: inFlight.length,
      cancelledBeforeDispatch: preparedOnly.length
    };

    if (inFlight.length > 0 || preparedOnly.length > 0) {
      recordAuditEvent(dbPool, {
        category: 'recovery',
        event: 'interrupted_attempts_recovered',
        entityType: 'send_attempt',
        entityId: null,
        actor,
        metadata: result
      });
    }

    return result;
  });
}

function resolveUncertainAttempt(dbPool, attemptId, {
  resolution,
  actor = 'operator',
  notes = null
}) {
  if (!MANUAL_RESOLUTIONS.has(resolution)) {
    throw new Error(`Invalid manual resolution: ${resolution}`);
  }
  const now = new Date().toISOString();

  return dbPool.transactionSync(() => {
    const row = dbPool.querySync(
      'SELECT id, campaignRecipientId, status FROM SendAttempts WHERE id = $1',
      [attemptId]
    ).rows[0];
    if (!row) throw new Error(`SendAttempt ${attemptId} not found`);
    if (row.status !== 'uncertain') {
      throw new Error(`Attempt ${attemptId} is not uncertain (status=${row.status})`);
    }

    let nextAttemptStatus;
    let nextRecipientState;
    if (resolution === 'confirmed_sent_in_whatsapp') {
      nextAttemptStatus = 'delivered';
      nextRecipientState = 'delivered';
    } else if (resolution === 'confirmed_not_sent_retry_allowed') {
      nextAttemptStatus = 'failed';
      nextRecipientState = 'not_started';
    } else {
      nextAttemptStatus = 'cancelled';
      nextRecipientState = 'skipped';
    }

    dbPool.querySync(
      `UPDATE SendAttempts
          SET status = $2,
              requiresManualVerification = 0,
              manualResolution = $3,
              manualResolvedAt = $4,
              manualResolvedBy = $5,
              manualResolutionNotes = $6,
              updatedAt = $4,
              completedAt = $4
        WHERE id = $1`,
      [attemptId, nextAttemptStatus, resolution, now, actor, notes]
    );

    if (row.campaignrecipientid) {
      dbPool.querySync(
        `UPDATE CampaignRecipients
            SET sendState = $2,
                activeAttemptId = CASE WHEN $2 = 'not_started' THEN NULL ELSE activeAttemptId END,
                updatedAt = $3
          WHERE id = $1`,
        [row.campaignrecipientid, nextRecipientState, now]
      );
    }

    recordAuditEvent(dbPool, {
      category: 'recovery',
      event: 'uncertain_attempt_resolved',
      entityType: 'send_attempt',
      entityId: String(attemptId),
      actor,
      metadata: { resolution, nextAttemptStatus, nextRecipientState }
    });

    return { attemptId, resolution, status: nextAttemptStatus, recipientState: nextRecipientState };
  });
}

function linkIncomingReplyToCampaign(dbPool, {
  incomingMessageId,
  chatId,
  quotedMessageId = null,
  timestamp,
  windowSeconds = 14 * 86400
}) {
  const now = new Date().toISOString();
  const canonicalId = resolveCanonicalContactId(dbPool, { chatId });
  if (!canonicalId) return null;

  return dbPool.transactionSync(() => {
    // 1. Prefer explicit quote match against a recorded campaign send attempt
    if (quotedMessageId) {
      const quoted = dbPool.querySync(
        `SELECT a.id AS attempt_id, a.campaignId, a.campaignRecipientId, a.completedAt
           FROM SendAttempts a
          WHERE a.whatsappMessageId = $1
            AND a.campaignId IS NOT NULL
            AND a.campaignRecipientId IS NOT NULL
          LIMIT 1`,
        [quotedMessageId]
      );
      if (quoted.rowCount > 0) {
        const match = quoted.rows[0];
        const sentUnix = isoToUnixSeconds(match.completedat);
        const delta = sentUnix !== null && Number.isFinite(Number(timestamp))
          ? Math.max(0, Number(timestamp) - sentUnix)
          : null;

        dbPool.querySync(
          `INSERT INTO CampaignReplyLinks(
             campaignId, campaignRecipientId, attemptId, incomingMessageId,
             linkType, quotedMessageId, secondsAfterSend, detectedAt
           )
           VALUES ($1, $2, $3, $4, 'explicit_quote', $5, $6, $7)
           ON CONFLICT (campaignId, incomingMessageId) DO NOTHING`,
          [match.campaignid, match.campaignrecipientid, match.attempt_id, incomingMessageId, quotedMessageId, delta, now]
        );
        return {
          campaignId: match.campaignid,
          campaignRecipientId: match.campaignrecipientid,
          attemptId: match.attempt_id,
          linkType: 'explicit_quote'
        };
      }
    }

    // 2. Fallback: post-send temporal association (explicitly marked as heuristic, NOT a quote)
    const recent = dbPool.querySync(
      `SELECT a.id AS attempt_id, a.campaignId, a.campaignRecipientId, a.completedAt
         FROM SendAttempts a
        WHERE a.contactId = $1
          AND a.campaignId IS NOT NULL
          AND a.campaignRecipientId IS NOT NULL
          AND a.status IN ('server_acknowledged', 'delivered')
        ORDER BY a.completedAt DESC
        LIMIT 1`,
      [canonicalId]
    );
    if (recent.rowCount === 0) return null;
    const match = recent.rows[0];
    const sentUnix = isoToUnixSeconds(match.completedat);
    if (sentUnix === null || !Number.isFinite(Number(timestamp))) return null;
    const delta = Number(timestamp) - sentUnix;
    if (delta < 0 || delta > windowSeconds) return null;

    dbPool.querySync(
      `INSERT INTO CampaignReplyLinks(
         campaignId, campaignRecipientId, attemptId, incomingMessageId,
         linkType, quotedMessageId, secondsAfterSend, detectedAt
       )
       VALUES ($1, $2, $3, $4, 'post_send_window', NULL, $5, $6)
       ON CONFLICT (campaignId, incomingMessageId) DO NOTHING`,
      [match.campaignid, match.campaignrecipientid, match.attempt_id, incomingMessageId, delta, now]
    );
    return {
      campaignId: match.campaignid,
      campaignRecipientId: match.campaignrecipientid,
      attemptId: match.attempt_id,
      linkType: 'post_send_window',
      secondsAfterSend: delta
    };
  });
}

module.exports = {
  normalizePhoneE164,
  phoneToDigits,
  resolveCanonicalContactId,
  upsertCanonicalContact,
  importNewYearCampaignFiles,
  getCampaignSummary,
  listBatchRecipients,
  searchCampaignRecipients,
  getCampaignDefaultMessage,
  updateCampaignDefaultMessage,
  updateRecipientCustomMessage,
  listApprovedForPersonalization,
  saveRecipientBrief,
  saveRecipientDraft,
  decideRecipientMessage,
  getCampaignMediaConfig,
  setCampaignDefaultMedia,
  setRecipientAttachMedia,
  bulkApproveDraftedMessages,
  recordRecipientDecision,
  getResumeCursor,
  setCampaignSendAuthorization,
  setBatchSendAuthorization,
  prepareSendAttempt,
  markAttemptInProgress,
  markAttemptAcknowledged,
  markAttemptUncertain,
  markAttemptFailed,
  recoverInterruptedAttempts,
  resolveUncertainAttempt,
  linkIncomingReplyToCampaign
};
