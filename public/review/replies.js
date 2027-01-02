(() => {
  const state = {
    authenticated: false,
    data: null,
    filter: 'campaign',
    busyIds: new Set(),
    toastTimer: null
  };

  const els = {
    topbarActions: document.getElementById('topbarActions'),
    step4NavLink: document.getElementById('step4NavLink'),
    refreshBtn: document.getElementById('refreshBtn'),
    backupBtn: document.getElementById('backupBtn'),
    unlockView: document.getElementById('unlockView'),
    unlockForm: document.getElementById('unlockForm'),
    unlockCodeInput: document.getElementById('unlockCodeInput'),
    unlockError: document.getElementById('unlockError'),
    appView: document.getElementById('appView'),
    repliesSummary: document.getElementById('repliesSummary'),
    kpiCampaign: document.getElementById('kpiCampaign'),
    kpiTotal: document.getElementById('kpiTotal'),
    kpiAudioLeft: document.getElementById('kpiAudioLeft'),
    filterPills: document.getElementById('filterPills'),
    transcribeAllBtn: document.getElementById('transcribeAllBtn'),
    repliesList: document.getElementById('repliesList'),
    toast: document.getElementById('toast')
  };

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2800);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login') {
      showUnlockView();
      throw new Error(data.error || 'Authentification requise');
    }
    if (!res.ok) throw new Error(data.error || `Erreur HTTP ${res.status}`);
    return data;
  }

  function showUnlockView() {
    state.authenticated = false;
    els.appView.classList.add('hidden');
    els.topbarActions.classList.add('hidden');
    els.unlockView.classList.remove('hidden');
  }

  function showAppView() {
    state.authenticated = true;
    els.unlockView.classList.add('hidden');
    els.appView.classList.remove('hidden');
    els.topbarActions.classList.remove('hidden');
  }

  function fmtParis(unix) {
    if (!unix) return '';
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Europe/Paris',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(unix * 1000));
  }

  function filteredConversations() {
    const list = state.data?.conversations || [];
    if (state.filter === 'campaign') return list.filter(c => c.isCampaignContact);
    if (state.filter === 'audio') return list.filter(c => c.hasAudio);
    return list;
  }

  function render() {
    if (!state.data) return;
    const d = state.data;

    els.step4NavLink.textContent = `4. Réponses (${d.campaignReplyCount})`;
    els.kpiCampaign.textContent = String(d.campaignReplyCount);
    els.kpiTotal.textContent = String(d.totalConversations);
    els.kpiAudioLeft.textContent = String(d.untranscribedIncomingAudio);

    const whisperTxt = d.whisperAvailable
      ? 'Whisper local GPU prêt (100 % privé, à la demande).'
      : 'Whisper local indisponible.';
    els.repliesSummary.textContent = `${d.campaignReplyCount} contact(s) de ta campagne 2027 ont répondu · ${whisperTxt}`;

    const showBatchBtn = d.whisperAvailable && d.untranscribedIncomingAudio > 0;
    els.transcribeAllBtn.classList.toggle('hidden', !showBatchBtn);
    els.transcribeAllBtn.textContent = `Transcrire les ${d.untranscribedIncomingAudio} vocaux restants`;

    const convs = filteredConversations();
    els.repliesList.replaceChildren();

    if (convs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Aucune conversation dans ce filtre.';
      els.repliesList.appendChild(empty);
      return;
    }

    for (const conv of convs) {
      els.repliesList.appendChild(buildConversationCard(conv));
    }
  }

  function buildConversationCard(conv) {
    const card = document.createElement('article');
    card.className = 'contact-card';

    const head = document.createElement('div');
    head.className = 'card-title-row';

    const name = document.createElement('span');
    name.className = 'contact-name';
    name.textContent = conv.displayName;

    const time = document.createElement('span');
    time.className = 'badge badge-neutral';
    time.textContent = `Dernier : ${fmtParis(conv.lastTimestamp)}`;

    head.append(name, time);

    if (conv.isCampaignContact) {
      const campBadge = document.createElement('span');
      campBadge.className = 'badge badge-approved';
      campBadge.textContent = 'Vœux 2027';
      head.appendChild(campBadge);
    }

    if (conv.hasAudio) {
      const audioBadge = document.createElement('span');
      audioBadge.className = 'badge badge-custom';
      audioBadge.textContent = conv.untranscribedCount > 0
        ? `Vocal (${conv.untranscribedCount} à transcrire)`
        : 'Vocal transcrit';
      head.appendChild(audioBadge);
    }

    card.appendChild(head);

    const thread = document.createElement('div');
    thread.className = 'reply-thread';

    for (const msg of conv.messages) {
      const bubble = document.createElement('div');
      bubble.className = `msg-bubble ${msg.fromMe ? 'msg-out' : 'msg-in'}`;

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `${msg.fromMe ? 'Toi' : conv.displayName} · ${fmtParis(msg.timestamp)}`;
      bubble.appendChild(meta);

      if (msg.body) {
        const bodyEl = document.createElement('div');
        bodyEl.className = 'msg-body';
        bodyEl.textContent = msg.body;
        bubble.appendChild(bodyEl);
      }

      if (msg.isAudio) {
        const audioWrap = document.createElement('div');
        audioWrap.className = 'audio-wrap';

        if (msg.audioAvailable) {
          const audio = document.createElement('audio');
          audio.controls = true;
          audio.preload = 'none';
          audio.src = msg.audioUrl;
          audioWrap.appendChild(audio);

          if (msg.transcript) {
            const trBox = document.createElement('div');
            trBox.className = 'transcript-box';
            const trHead = document.createElement('div');
            trHead.className = 'transcript-head';
            trHead.textContent = `Transcription Whisper${msg.transcriptLanguage ? ` (${msg.transcriptLanguage})` : ''} :`;
            const trText = document.createElement('div');
            trText.textContent = msg.transcript;
            trBox.append(trHead, trText);
            audioWrap.appendChild(trBox);
          } else if (state.data.whisperAvailable) {
            const trBtn = document.createElement('button');
            trBtn.type = 'button';
            trBtn.className = 'btn btn-primary btn-sm';
            const busy = state.busyIds.has(msg.id);
            trBtn.disabled = busy;
            trBtn.textContent = busy ? 'Transcription en cours...' : 'Transcrire ce vocal (Whisper local)';
            trBtn.addEventListener('click', () => transcribeOne(msg.id));
            audioWrap.appendChild(trBtn);
          }
        } else {
          const miss = document.createElement('span');
          miss.className = 'muted';
          miss.textContent = 'Vocal non disponible localement.';
          audioWrap.appendChild(miss);
        }

        bubble.appendChild(audioWrap);
      } else if (!msg.body) {
        const mediaNote = document.createElement('span');
        mediaNote.className = 'muted';
        mediaNote.textContent = `[${msg.type}]`;
        bubble.appendChild(mediaNote);
      }

      thread.appendChild(bubble);
    }

    card.appendChild(thread);
    return card;
  }

  async function transcribeOne(messageId) {
    state.busyIds.add(messageId);
    render();
    try {
      const res = await api(`/api/audio/${encodeURIComponent(messageId)}/transcribe`, {
        method: 'POST',
        body: '{}'
      });
      await loadReplies();
      showToast(res.cached ? 'Transcription chargée.' : 'Vocal transcrit et enregistré !');
    } catch (err) {
      showToast(err.message);
    } finally {
      state.busyIds.delete(messageId);
      render();
    }
  }

  async function loadReplies() {
    state.data = await api('/api/replies');
    render();
  }

  els.unlockForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.unlockError.classList.add('hidden');
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ code: els.unlockCodeInput.value })
      });
      els.unlockCodeInput.value = '';
      showAppView();
      await loadReplies();
    } catch (err) {
      els.unlockError.textContent = err.message;
      els.unlockError.classList.remove('hidden');
    }
  });

  els.refreshBtn.addEventListener('click', () => {
    loadReplies().then(() => showToast('Réponses actualisées.')).catch(() => {});
  });

  els.backupBtn.addEventListener('click', async () => {
    els.backupBtn.disabled = true;
    try {
      const res = await api('/api/backup', { method: 'POST', body: '{}' });
      showToast(`Sauvegarde vérifiée (${res.integrity})`);
    } catch (err) {
      showToast(err.message);
    } finally {
      els.backupBtn.disabled = false;
    }
  });

  els.transcribeAllBtn.addEventListener('click', async () => {
    els.transcribeAllBtn.disabled = true;
    els.transcribeAllBtn.textContent = 'Transcription Whisper en cours...';
    try {
      const res = await api('/api/replies/transcribe-recent', { method: 'POST', body: '{}' });
      await loadReplies();
      showToast(`${res.succeeded}/${res.processed} vocaux transcrits !`);
    } catch (err) {
      showToast(err.message);
    } finally {
      els.transcribeAllBtn.disabled = false;
    }
  });

  for (const pill of els.filterPills.querySelectorAll('.pill')) {
    pill.addEventListener('click', () => {
      for (const p of els.filterPills.querySelectorAll('.pill')) p.classList.remove('active');
      pill.classList.add('active');
      state.filter = pill.dataset.filter;
      render();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      loadReplies().catch(() => {});
    }
  });

  (async function init() {
    try {
      const auth = await api('/api/auth/status');
      if (auth.authenticated) {
        showAppView();
        await loadReplies();
      } else {
        showUnlockView();
      }
    } catch (err) {
      showUnlockView();
      els.unlockError.textContent = err.message;
      els.unlockError.classList.remove('hidden');
    }
  })();
})();
