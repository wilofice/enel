const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const config = require('./config');

function findWhisperBinary() {
  if (process.env.ENEL_WHISPER_PATH && fs.existsSync(process.env.ENEL_WHISPER_PATH)) {
    return process.env.ENEL_WHISPER_PATH;
  }

  const lookupCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const out = execFileSync(lookupCmd, ['whisper'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const first = String(out || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch (_) {
    // fallback to common local installs
  }

  if (process.platform === 'win32') {
    const userProfile = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    const candidates = [
      path.join(localAppData, 'Programs', 'VideoAI', 'venv', 'Scripts', 'whisper.exe'),
      path.join(userProfile, 'whisper-env', 'Scripts', 'whisper.exe')
    ];
    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
  }

  return null;
}

function hasWhisper() {
  return Boolean(findWhisperBinary());
}

/**
 * Transcribes audio using local Whisper CLI.
 * Returns { text, confidence, language, languageConfidence, model } or null on failure.
 */
async function runWhisperOnce(whisperBin, filePath, { model, language, onProcess }) {
  const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enel-whisper-'));

  return new Promise((resolve) => {
    const cleanup = () => {
      try { fs.rmSync(tempOutDir, { recursive: true, force: true }); } catch (_) {}
    };

    const args = [
      filePath,
      '--model',
      model,
      '--output_format',
      'json',
      '--output_dir',
      tempOutDir
    ];
    if (language && language !== 'auto') {
      args.push('--language', language);
    }

    let detected = null;
    let prob = null;
    const child = execFile(
      whisperBin,
      args,
      {
        timeout: 5 * 60_000,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
      },
      (error, stdout, stderr) => {
        const combined = `${stdout || ''}\n${stderr || ''}`;
        if (error) {
          const isOom = /MemoryError|OutOfMemoryError|CUDA out of memory/i.test(combined || error.message);
          console.error(`Local ASR failed (${model}):`, error.message);
          cleanup();
          return resolve({ ok: false, isOom });
        }
        const langMatch = combined.match(/Detected language:\s+([\w-]+)(?:\s+with probability\s+([0-9.]+))?/i);
        if (langMatch) {
          detected = langMatch[1];
          prob = langMatch[2] ? parseFloat(langMatch[2]) : null;
        }
        const outFile = path.join(tempOutDir, path.basename(filePath, path.extname(filePath)) + '.json');
        fs.readFile(outFile, 'utf8', (err, data) => {
          cleanup();
          if (err) {
            console.error('Failed to read whisper output:', err.message);
            return resolve({ ok: false, isOom: false });
          }
          try {
            const json = JSON.parse(data);
            resolve({
              ok: true,
              value: {
                text: String(json.text || '').trim(),
                confidence: 1,
                language: detected || json.language || (language !== 'auto' ? language : null),
                languageConfidence: prob,
                model
              }
            });
          } catch (e) {
            console.error('Failed to parse whisper JSON:', e.message);
            resolve({ ok: false, isOom: false });
          }
        });
      }
    );
    child.on('error', (err) => {
      console.error('Failed to start whisper:', err.message);
      cleanup();
      resolve({ ok: false, isOom: false });
    });
    if (typeof onProcess === 'function') onProcess(child);
  });
}

async function transcribeLocal(filePath, language = 'auto', onProcess, opts = {}) {
  const whisperBin = findWhisperBinary();
  if (!whisperBin) {
    console.error('Whisper binary missing; cannot transcribe');
    return null;
  }
  if (!filePath || !fs.existsSync(filePath)) {
    console.error('Audio file missing; cannot transcribe');
    return null;
  }

  const preferred = opts.model || process.env.ENEL_WHISPER_MODEL || 'small';
  const fallbacks = preferred === 'medium'
    ? ['medium', 'small', 'base']
    : (preferred === 'small' ? ['small', 'base'] : [preferred]);

  for (const model of fallbacks) {
    const attempt = await runWhisperOnce(whisperBin, filePath, { model, language, onProcess });
    if (attempt.ok) return attempt.value;
    if (!attempt.isOom) break;
  }
  return null;
}

/**
 * Cloud transcription using OpenAI Whisper API (only when asrEngine === 'cloud').
 */
async function transcribeCloud(filePath, language = 'auto') {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error('OPENAI_API_KEY not set for cloud ASR');
    return null;
  }

  const url = 'https://api.openai.com/v1/audio/transcriptions';
  const formData = new FormData();
  formData.append('model', 'whisper-1');
  formData.append('file', fs.createReadStream(filePath));
  if (language && language !== 'auto') formData.append('language', language);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: formData
    });
    if (!res.ok) {
      console.error('Cloud ASR request failed');
      return null;
    }
    const json = await res.json();
    return { text: json.text, confidence: 1, language: null, languageConfidence: null, model: 'whisper-1' };
  } catch (err) {
    console.error('Cloud ASR error:', err.message);
    return null;
  }
}

async function transcribe(filePath, language = 'auto', onProcess, opts = {}) {
  if (config.asrEngine === 'cloud') {
    return transcribeCloud(filePath, language);
  }
  return transcribeLocal(filePath, language, onProcess, opts);
}

module.exports = { transcribe, findWhisperBinary, hasWhisper };
