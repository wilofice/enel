const { pool } = require('./db');

async function setup() {
  const queries = [
    `CREATE TABLE IF NOT EXISTS Contacts (
      id TEXT PRIMARY KEY,
      seq SERIAL UNIQUE,
      name TEXT,
      profile TEXT,
      contactNumber TEXT UNIQUE,
      lastSentAt BIGINT,
      lastMessageAt BIGINT
    )`,
    `CREATE TABLE IF NOT EXISTS Messages (
      id TEXT PRIMARY KEY,
      chatId TEXT REFERENCES Contacts(id),
      fromMe BOOLEAN,
      timestamp BIGINT,
      body TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS Attachments (
      id SERIAL PRIMARY KEY,
      messageId TEXT REFERENCES Messages(id),
      filePath TEXT,
      mimeType TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS Transcripts (
      id SERIAL PRIMARY KEY,
      messageId TEXT REFERENCES Messages(id),
      transcriptText TEXT,
      asrEngine TEXT,
      language TEXT,
      languageConfidence REAL,
      translatedText TEXT,
      translationLanguage TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS AiReplies (
      id SERIAL PRIMARY KEY,
      originalMessageId TEXT REFERENCES Messages(id),
      draftText TEXT,
      status TEXT,
      sentMessageId TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS Outbox (
      id SERIAL PRIMARY KEY,
      chatId TEXT,
      sourceMessageId TEXT REFERENCES Messages(id),
      text TEXT,
      origin TEXT,
      status TEXT,
      priority INTEGER DEFAULT 1,
      attempts INTEGER DEFAULT 0,
      sentMessageId TEXT,
      createdAt TIMESTAMPTZ DEFAULT now()
    )`,
    `CREATE TABLE IF NOT EXISTS JobStatus (
      job TEXT PRIMARY KEY,
      lastStart TIMESTAMPTZ,
      lastEnd TIMESTAMPTZ,
      lastError TEXT,
      retries INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS FollowUps (
      id SERIAL PRIMARY KEY,
      contactId TEXT REFERENCES Contacts(id),
      reason TEXT,
      messageId TEXT,
      createdAt TIMESTAMPTZ DEFAULT now(),
      resolved BOOLEAN DEFAULT false
    )`,
    `CREATE TABLE IF NOT EXISTS VectorMeta (
      messageId TEXT PRIMARY KEY
    )`,
    `CREATE TABLE IF NOT EXISTS FetchMeta (
      last_fetch TIMESTAMPTZ
    )`,
    `CREATE TABLE IF NOT EXISTS AppMeta (
      key TEXT PRIMARY KEY,
      value TEXT
    )`
  ];

  // ensure new columns when upgrading
  queries.push(
    'ALTER TABLE Attachments ADD COLUMN IF NOT EXISTS mimeType TEXT'
  );
  queries.push(
    'ALTER TABLE Contacts ADD COLUMN IF NOT EXISTS profile TEXT'
  );
  queries.push(
    'ALTER TABLE Contacts ADD COLUMN IF NOT EXISTS contactNumber TEXT'
  );
  queries.push(
    'ALTER TABLE Contacts ADD COLUMN IF NOT EXISTS lastSentAt BIGINT'
  );
  queries.push(
    'ALTER TABLE Contacts ADD COLUMN IF NOT EXISTS lastMessageAt BIGINT'
  );
  queries.push(
    'CREATE UNIQUE INDEX IF NOT EXISTS contacts_contactnumber_key ON Contacts(contactNumber) WHERE contactNumber IS NOT NULL'
  );
  queries.push(
    `UPDATE Contacts
        SET contactNumber = NULLIF(REGEXP_REPLACE(contactNumber, '[^0-9]', '', 'g'), '')
      WHERE contactNumber IS NOT NULL
        AND contactNumber NOT LIKE '%@lid'`
  );
  queries.push(
    `UPDATE Contacts
        SET contactNumber = SPLIT_PART(id, '@', 1)
      WHERE (contactNumber IS NULL OR BTRIM(contactNumber) = '')
        AND id LIKE '%@c.us'`
  );
  queries.push(
    `UPDATE Contacts
        SET contactNumber = NULL
      WHERE id LIKE '%@lid'
        AND (contactNumber IS NULL
          OR contactNumber LIKE '%@lid'
          OR contactNumber !~ '^[0-9]{7,}$')`
  );
  queries.push(
    'ALTER TABLE Transcripts ADD COLUMN IF NOT EXISTS language TEXT'
  );
  queries.push(
    'ALTER TABLE Transcripts ADD COLUMN IF NOT EXISTS languageConfidence REAL'
  );
  queries.push(
    'ALTER TABLE Transcripts ADD COLUMN IF NOT EXISTS translatedText TEXT'
  );
  queries.push(
    'ALTER TABLE Transcripts ADD COLUMN IF NOT EXISTS translationLanguage TEXT'
  );
  queries.push(
    'ALTER TABLE Outbox ADD COLUMN IF NOT EXISTS sentMessageId TEXT'
  );
  queries.push('ALTER TABLE Messages ADD COLUMN IF NOT EXISTS senderId TEXT');
  queries.push('ALTER TABLE Messages ADD COLUMN IF NOT EXISTS messageType TEXT');
  queries.push('ALTER TABLE Attachments ADD COLUMN IF NOT EXISTS byteSize BIGINT');
  queries.push("ALTER TABLE Attachments ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'saved'");
  queries.push('CREATE INDEX IF NOT EXISTS attachments_messageid_idx ON Attachments(messageId)');
  queries.push('CREATE INDEX IF NOT EXISTS messages_chat_time_idx ON Messages(chatId, timestamp DESC)');
  queries.push('CREATE INDEX IF NOT EXISTS messages_time_idx ON Messages(timestamp DESC)');

  for (const q of queries) {
    try {
      await pool.query(q);
    } catch (err) {
      console.error('Error executing query:', q, err.message);
      throw err;
    }
  }
  console.log('Database schema ensured');
}

if (require.main === module) {
  setup()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

module.exports = setup;
