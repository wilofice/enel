const config = require('./config');
const { findWhisperBinary } = require('./asr');

function checkWhisper() {
  const bin = findWhisperBinary();
  if (bin) {
    console.log('Whisper binary found:', bin);
    return true;
  }
  console.warn('Whisper binary not found in PATH');
  return false;
}

function checkDatabaseUrl() {
  if (config.dbDriver === 'sqlite') {
    console.log('SQLite database configured:', config.sqlitePath);
    return true;
  }
  if (config.databaseUrl) {
    console.log('DATABASE_URL configured');
    return true;
  }
  console.warn('DATABASE_URL not set');
  return false;
}

function runChecks() {
  const whisperOk = checkWhisper();
  const dbOk = checkDatabaseUrl();
  if (!whisperOk || !dbOk) process.exitCode = 1;
}

if (require.main === module) {
  runChecks();
}

module.exports = { runChecks };
