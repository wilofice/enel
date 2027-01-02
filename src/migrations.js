const crypto = require('crypto');

const SQLITE_MIGRATIONS = [
  {
    version: 1,
    name: '001_baseline_enel_schema',
    statements: [
      `CREATE TABLE IF NOT EXISTS Contacts (
        id TEXT PRIMARY KEY,
        seq INTEGER UNIQUE,
        name TEXT,
        profile TEXT,
        contactNumber TEXT,
        lastSentAt INTEGER,
        lastMessageAt INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS Messages (
        id TEXT PRIMARY KEY,
        chatId TEXT REFERENCES Contacts(id),
        fromMe INTEGER,
        timestamp INTEGER,
        body TEXT,
        senderId TEXT,
        messageType TEXT,
        quotedMessageId TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS Attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        messageId TEXT REFERENCES Messages(id),
        filePath TEXT,
        mimeType TEXT,
        byteSize INTEGER,
        status TEXT DEFAULT 'saved'
      )`,
      `CREATE TABLE IF NOT EXISTS Transcripts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        messageId TEXT REFERENCES Messages(id),
        transcriptText TEXT,
        asrEngine TEXT,
        language TEXT,
        languageConfidence REAL,
        translatedText TEXT,
        translationLanguage TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS AiReplies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        originalMessageId TEXT REFERENCES Messages(id),
        draftText TEXT,
        status TEXT,
        sentMessageId TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS Outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chatId TEXT,
        sourceMessageId TEXT REFERENCES Messages(id),
        text TEXT,
        origin TEXT,
        status TEXT,
        priority INTEGER DEFAULT 1,
        attempts INTEGER DEFAULT 0,
        sentMessageId TEXT,
        createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS JobStatus (
        job TEXT PRIMARY KEY,
        lastStart TEXT,
        lastEnd TEXT,
        lastError TEXT,
        retries INTEGER DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS FollowUps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contactId TEXT REFERENCES Contacts(id),
        reason TEXT,
        messageId TEXT,
        createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        resolved INTEGER DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS VectorMeta (
        messageId TEXT PRIMARY KEY
      )`,
      `CREATE TABLE IF NOT EXISTS FetchMeta (
        last_fetch TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS AppMeta (
        key TEXT PRIMARY KEY,
        value TEXT
      )`,
      // Normalize contact numbers BEFORE creating the partial unique index
      `UPDATE Contacts
          SET contactNumber = digits_only(contactNumber)
        WHERE contactNumber IS NOT NULL
          AND contactNumber NOT LIKE '%@lid'`,
      `UPDATE Contacts
          SET contactNumber = substr(id, 1, instr(id, '@') - 1)
        WHERE (contactNumber IS NULL OR trim(contactNumber) = '')
          AND id LIKE '%@c.us'`,
      `UPDATE Contacts
          SET contactNumber = NULL
        WHERE id LIKE '%@lid'
          AND (contactNumber IS NULL
            OR contactNumber LIKE '%@lid'
            OR is_valid_phone_digits(contactNumber) = 0)`,
      // Clear duplicate contactNumber values before enforcing uniqueness (keep lowest rowid)
      `UPDATE Contacts
          SET contactNumber = NULL
        WHERE contactNumber IS NOT NULL
          AND rowid NOT IN (
            SELECT MIN(rowid)
              FROM Contacts
             WHERE contactNumber IS NOT NULL
             GROUP BY contactNumber
          )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS contacts_contactnumber_key
         ON Contacts(contactNumber) WHERE contactNumber IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS attachments_messageid_idx ON Attachments(messageId)`,
      `CREATE INDEX IF NOT EXISTS messages_chat_time_idx ON Messages(chatId, timestamp DESC)`,
      `CREATE INDEX IF NOT EXISTS messages_time_idx ON Messages(timestamp DESC)`
    ]
  },
  {
    version: 2,
    name: '002_durable_campaigns_attempts_aliases_audit',
    statements: [
      `CREATE TABLE IF NOT EXISTS ContactAliases (
        aliasId TEXT PRIMARY KEY,
        aliasType TEXT NOT NULL CHECK (aliasType IN ('lid', 'pn_jid', 'phone_e164', 'legacy_id')),
        canonicalContactId TEXT NOT NULL REFERENCES Contacts(id),
        phoneE164 TEXT,
        phoneDigits TEXT,
        source TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
        firstSeenAt TEXT NOT NULL,
        lastSeenAt TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS contact_aliases_canonical_idx
         ON ContactAliases(canonicalContactId)`,
      `CREATE INDEX IF NOT EXISTS contact_aliases_phone_digits_idx
         ON ContactAliases(phoneDigits) WHERE phoneDigits IS NOT NULL`,

      `CREATE TABLE IF NOT EXISTS ImportRuns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        importKey TEXT NOT NULL UNIQUE,
        sourceKind TEXT NOT NULL,
        sourcePath TEXT NOT NULL,
        sourceSha256 TEXT NOT NULL,
        sourceCreatedAt TEXT,
        importedAt TEXT NOT NULL,
        exhaustive INTEGER NOT NULL DEFAULT 0 CHECK (exhaustive IN (0, 1)),
        coverageSummary TEXT,
        totalRecords INTEGER NOT NULL DEFAULT 0,
        insertedCount INTEGER NOT NULL DEFAULT 0,
        updatedCount INTEGER NOT NULL DEFAULT 0,
        skippedCount INTEGER NOT NULL DEFAULT 0,
        notes TEXT
      )`,

      `CREATE TABLE IF NOT EXISTS Campaigns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft'
          CHECK (status IN ('draft', 'reviewing', 'paused', 'authorized', 'sending', 'completed', 'cancelled')),
        sendAuthorized INTEGER NOT NULL DEFAULT 0 CHECK (sendAuthorized IN (0, 1)),
        authorizedAt TEXT,
        authorizedBy TEXT,
        defaultMessage TEXT NOT NULL,
        batchSize INTEGER NOT NULL DEFAULT 10 CHECK (batchSize >= 1),
        sourceImportId INTEGER REFERENCES ImportRuns(id),
        sourceExhaustive INTEGER NOT NULL DEFAULT 0 CHECK (sourceExhaustive IN (0, 1)),
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      )`,

      `CREATE TABLE IF NOT EXISTS CampaignBatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaignId TEXT NOT NULL REFERENCES Campaigns(id),
        cohort TEXT NOT NULL CHECK (cohort IN ('named_first', 'unnamed_deferred', 'manual')),
        batchNumber INTEGER NOT NULL CHECK (batchNumber >= 1),
        status TEXT NOT NULL DEFAULT 'pending_review'
          CHECK (status IN ('pending_review', 'reviewed', 'send_authorized', 'in_progress', 'paused', 'completed', 'cancelled')),
        sendAuthorized INTEGER NOT NULL DEFAULT 0 CHECK (sendAuthorized IN (0, 1)),
        authorizedAt TEXT,
        authorizedBy TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        UNIQUE(campaignId, cohort, batchNumber)
      )`,

      `CREATE TABLE IF NOT EXISTS CampaignRecipients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaignId TEXT NOT NULL REFERENCES Campaigns(id),
        contactId TEXT NOT NULL REFERENCES Contacts(id),
        sourceChatId TEXT NOT NULL,
        resolvedPhoneE164 TEXT,
        displayNameSnapshot TEXT,
        hasName INTEGER NOT NULL DEFAULT 0 CHECK (hasName IN (0, 1)),
        cohort TEXT NOT NULL CHECK (cohort IN ('named_first', 'unnamed_deferred', 'manual')),
        queueOrder INTEGER NOT NULL CHECK (queueOrder >= 1),
        batchId INTEGER REFERENCES CampaignBatches(id),
        batchNumber INTEGER NOT NULL CHECK (batchNumber >= 1),
        positionInBatch INTEGER NOT NULL CHECK (positionInBatch >= 1),
        sourceOrder INTEGER NOT NULL CHECK (sourceOrder >= 1),
        lastOutgoing2026At TEXT,
        reviewStatus TEXT NOT NULL DEFAULT 'pending'
          CHECK (reviewStatus IN ('pending', 'approved', 'excluded', 'deferred')),
        reviewReason TEXT,
        reviewedAt TEXT,
        reviewedBy TEXT,
        customMessage TEXT,
        sendState TEXT NOT NULL DEFAULT 'not_started'
          CHECK (sendState IN ('not_started', 'prepared', 'in_progress', 'server_acknowledged', 'delivered', 'failed', 'uncertain', 'skipped')),
        activeAttemptId INTEGER,
        lastAttemptAt TEXT,
        sentMessageId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        UNIQUE(campaignId, contactId),
        UNIQUE(campaignId, cohort, queueOrder)
      )`,
      `CREATE INDEX IF NOT EXISTS campaign_recipients_batch_idx
         ON CampaignRecipients(campaignId, cohort, batchNumber, positionInBatch)`,
      `CREATE INDEX IF NOT EXISTS campaign_recipients_review_idx
         ON CampaignRecipients(campaignId, cohort, reviewStatus, queueOrder)`,
      `CREATE INDEX IF NOT EXISTS campaign_recipients_send_idx
         ON CampaignRecipients(campaignId, sendState, queueOrder)`,

      `CREATE TABLE IF NOT EXISTS SendAttempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotencyKey TEXT NOT NULL UNIQUE,
        campaignId TEXT REFERENCES Campaigns(id),
        campaignRecipientId INTEGER REFERENCES CampaignRecipients(id),
        outboxId INTEGER REFERENCES Outbox(id),
        contactId TEXT NOT NULL REFERENCES Contacts(id),
        targetJid TEXT NOT NULL,
        attemptNumber INTEGER NOT NULL DEFAULT 1 CHECK (attemptNumber >= 1),
        messageSha256 TEXT NOT NULL,
        messageText TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('prepared', 'in_progress', 'server_acknowledged', 'delivered', 'failed', 'uncertain', 'cancelled')),
        whatsappMessageId TEXT,
        ackCode INTEGER,
        errorCode TEXT,
        errorMessage TEXT,
        requiresManualVerification INTEGER NOT NULL DEFAULT 0 CHECK (requiresManualVerification IN (0, 1)),
        manualResolution TEXT
          CHECK (manualResolution IS NULL OR manualResolution IN ('confirmed_sent_in_whatsapp', 'confirmed_not_sent_retry_allowed', 'abandoned')),
        manualResolvedAt TEXT,
        manualResolvedBy TEXT,
        manualResolutionNotes TEXT,
        processPid INTEGER,
        startedAt TEXT,
        updatedAt TEXT NOT NULL,
        completedAt TEXT
      )`,
      // Database-enforced anti-duplicate lock: at most ONE non-terminal or uncertain attempt per campaign recipient
      `CREATE UNIQUE INDEX IF NOT EXISTS send_attempts_one_blocking_per_recipient
         ON SendAttempts(campaignRecipientId)
         WHERE campaignRecipientId IS NOT NULL
           AND status IN ('prepared', 'in_progress', 'server_acknowledged', 'delivered', 'uncertain')`,
      `CREATE UNIQUE INDEX IF NOT EXISTS send_attempts_whatsapp_msg_id_idx
         ON SendAttempts(whatsappMessageId)
         WHERE whatsappMessageId IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS send_attempts_status_idx
         ON SendAttempts(status, updatedAt)`,

      `CREATE TABLE IF NOT EXISTS CampaignReplyLinks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaignId TEXT NOT NULL REFERENCES Campaigns(id),
        campaignRecipientId INTEGER NOT NULL REFERENCES CampaignRecipients(id),
        attemptId INTEGER REFERENCES SendAttempts(id),
        incomingMessageId TEXT NOT NULL REFERENCES Messages(id),
        linkType TEXT NOT NULL CHECK (linkType IN ('explicit_quote', 'post_send_window')),
        quotedMessageId TEXT,
        secondsAfterSend INTEGER,
        detectedAt TEXT NOT NULL,
        draftReplyText TEXT,
        draftStatus TEXT NOT NULL DEFAULT 'none'
          CHECK (draftStatus IN ('none', 'draft', 'approved_manual', 'sent_manual', 'dismissed')),
        UNIQUE(campaignId, incomingMessageId)
      )`,
      `CREATE INDEX IF NOT EXISTS campaign_reply_links_recipient_idx
         ON CampaignReplyLinks(campaignId, campaignRecipientId)`,

      `CREATE TABLE IF NOT EXISTS AuditEvents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        createdAt TEXT NOT NULL,
        category TEXT NOT NULL,
        event TEXT NOT NULL,
        entityType TEXT,
        entityId TEXT,
        actor TEXT NOT NULL DEFAULT 'system',
        metadataJson TEXT NOT NULL DEFAULT '{}'
      )`,
      `CREATE INDEX IF NOT EXISTS audit_events_category_idx
         ON AuditEvents(category, createdAt DESC)`
    ]
  },
  {
    version: 3,
    name: '003_message_personalization_workflow',
    statements: [
      `ALTER TABLE CampaignRecipients ADD COLUMN relationCategory TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN tonePreference TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN personalizationNotes TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN draftMessage TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN draftUpdatedAt TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN draftAuthor TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN messageStatus TEXT NOT NULL DEFAULT 'needs_brief'`,
      `ALTER TABLE CampaignRecipients ADD COLUMN messageFeedback TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN messageApprovedAt TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN messageApprovedBy TEXT`,
      `CREATE INDEX IF NOT EXISTS campaign_recipients_msg_status_idx
         ON CampaignRecipients(campaignId, reviewStatus, messageStatus, queueOrder)`
    ]
  },
  {
    version: 4,
    name: '004_campaign_media_attachment',
    statements: [
      `ALTER TABLE Campaigns ADD COLUMN defaultMediaFile TEXT`,
      `ALTER TABLE CampaignRecipients ADD COLUMN attachMedia INTEGER NOT NULL DEFAULT 0`
    ]
  }
];

function migrationChecksum(migration) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ version: migration.version, name: migration.name, statements: migration.statements }))
    .digest('hex');
}

function ensureMigrationsTableSqlite(dbPool) {
  dbPool.execSync(`
    CREATE TABLE IF NOT EXISTS SchemaMigrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      appliedAt TEXT NOT NULL
    )
  `);
}

function runSqliteMigrations(dbPool) {
  ensureMigrationsTableSqlite(dbPool);
  const existing = dbPool.querySync('SELECT version, name, checksum, appliedAt FROM SchemaMigrations ORDER BY version ASC');
  const byVersion = new Map(existing.rows.map(row => [Number(row.version), row]));
  const appliedNow = [];

  for (const migration of SQLITE_MIGRATIONS) {
    const checksum = migrationChecksum(migration);
    const prev = byVersion.get(migration.version);
    if (prev) {
      if (prev.checksum !== checksum) {
        throw new Error(`Migration checksum mismatch for version ${migration.version} (${migration.name})`);
      }
      continue;
    }

    dbPool.transactionSync(() => {
      for (const stmt of migration.statements) {
        dbPool.execSync(stmt);
      }
      const now = new Date().toISOString();
      dbPool.querySync(
        'INSERT INTO SchemaMigrations(version, name, checksum, appliedAt) VALUES ($1, $2, $3, $4)',
        [migration.version, migration.name, checksum, now]
      );
      const hasAudit = dbPool.querySync(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='AuditEvents'"
      );
      if (hasAudit.rowCount > 0) {
        dbPool.querySync(
          `INSERT INTO AuditEvents(createdAt, category, event, entityType, entityId, actor, metadataJson)
           VALUES ($1, 'migration', 'migration_applied', 'schema', $2, 'system', $3)`,
          [now, String(migration.version), JSON.stringify({ name: migration.name, checksum: checksum.slice(0, 16) })]
        );
      }
    });
    appliedNow.push(migration.version);
  }

  const latest = SQLITE_MIGRATIONS[SQLITE_MIGRATIONS.length - 1].version;
  return {
    driver: 'sqlite',
    latestVersion: latest,
    appliedNow
  };
}

module.exports = {
  SQLITE_MIGRATIONS,
  migrationChecksum,
  runSqliteMigrations
};
