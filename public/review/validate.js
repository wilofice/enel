(() => {
  const RELATION_LABELS = {
    close_affinity: 'Proche / affinité',
    work_pro: 'Travail / pro',
    long_time_no_talk: 'Longtemps sans contact',
    family: 'Famille',
    friend: 'Ami(e)',
    other: 'Autre'
  };

  const TONE_LABELS = {
    tu_warm: 'Tutoiement chaleureux',
    tu_neutral: 'Tutoiement simple',
    vous_pro: 'Vouvoiement pro',
    vous_warm: 'Vouvoiement chaleureux'
  };

  const REVISION_CHIPS = [
    'Plus court',
    'Plus chaleureux',
    'Moins formel',
    'Plus pro',
    'Corriger un détail'
  ];

  const state = {
    authenticated: false,
    allItems: [],
    mediaFiles: [],
    defaultMediaFile: null,
    filter: 'draft_ready',
    openRevisionId: null,
    openBriefIds: new Set(),
    lastExcluded: null,
    toastTimer: null
  };

  const els = {
    topbarActions: document.getElementById('topbarActions'),
    step3NavLink: document.getElementById('step3NavLink'),
    refreshBtn: document.getElementById('refreshBtn'),
    backupBtn: document.getElementById('backupBtn'),
    unlockView: document.getElementById('unlockView'),
    unlockForm: document.getElementById('unlockForm'),
    unlockCodeInput: document.getElementById('unlockCodeInput'),
    unlockError: document.getElementById('unlockError'),
    appView: document.getElementById('appView'),
    summaryHint: document.getElementById('summaryHint'),
    kpiToValidate: document.getElementById('kpiToValidate'),
    kpiValidated: document.getElementById('kpiValidated'),
    kpiRevision: document.getElementById('kpiRevision'),
    kpiTotalDrafted: document.getElementById('kpiTotalDrafted'),
    barValidated: document.getElementById('barValidated'),
    barPending: document.getElementById('barPending'),
    barRevision: document.getElementById('barRevision'),
    mediaGrid: document.getElementById('mediaGrid'),
    readyBanner: document.getElementById('readyBanner'),
    readyBannerTitle: document.getElementById('readyBannerTitle'),
    readyBannerText: document.getElementById('readyBannerText'),
    filterPills: document.getElementById('filterPills'),
    bulkApproveBtn: document.getElementById('bulkApproveBtn'),
    validateList: document.getElementById('validateList'),
    toast: document.getElementById('toast')
  };

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2400);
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

  function draftedItems() {
    return state.allItems.filter(i =>
      Boolean(i.draftMessage) || ['draft_ready', 'revision_requested', 'message_approved'].includes(i.messageStatus)
    );
  }

  function visibleItems() {
    const list = draftedItems();
    if (state.filter === 'all') return list;
    return list.filter(i => i.messageStatus === state.filter);
  }

  function renderMediaPicker() {
    els.mediaGrid.replaceChildren();

    const noneCard = document.createElement('button');
    noneCard.type = 'button';
    noneCard.className = `media-option${!state.defaultMediaFile ? ' selected' : ''}`;
    const noneBox = document.createElement('div');
    noneBox.className = 'media-thumb-none';
    noneBox.textContent = 'Texte seul';
    const noneLbl = document.createElement('span');
    noneLbl.className = 'media-label';
    noneLbl.textContent = 'Sans image (par défaut)';
    noneCard.append(noneBox, noneLbl);
    noneCard.addEventListener('click', () => chooseCampaignMedia(null));
    els.mediaGrid.appendChild(noneCard);

    for (const file of state.mediaFiles) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `media-option${state.defaultMediaFile === file.name ? ' selected' : ''}`;

      const img = document.createElement('img');
      img.className = 'media-thumb';
      img.src = file.url;
      img.alt = file.label;

      const lbl = document.createElement('span');
      lbl.className = 'media-label';
      lbl.textContent = file.label;

      card.append(img, lbl);
      card.addEventListener('click', () => chooseCampaignMedia(file.name));
      els.mediaGrid.appendChild(card);
    }
  }

  function renderKpis() {
    const list = draftedItems();
    const toValidate = list.filter(i => i.messageStatus === 'draft_ready').length;
    const validated = list.filter(i => i.messageStatus === 'message_approved').length;
    const revision = list.filter(i => i.messageStatus === 'revision_requested').length;
    const total = Math.max(1, list.length);

    els.step3NavLink.textContent = `3. Validation (${validated}/${list.length})`;
    els.kpiToValidate.textContent = String(toValidate);
    els.kpiValidated.textContent = String(validated);
    els.kpiRevision.textContent = String(revision);
    els.kpiTotalDrafted.textContent = String(list.length);

    els.barValidated.style.width = `${(validated / total) * 100}%`;
    els.barPending.style.width = `${(toValidate / total) * 100}%`;
    els.barRevision.style.width = `${(revision / total) * 100}%`;

    const withImgCount = list.filter(i => i.attachMedia && state.defaultMediaFile).length;
    els.summaryHint.textContent = `${validated} validé(s) sur ${list.length} prêts · ${withImgCount} avec carte 2027 · Enregistrement immédiat SQLite.`;

    els.bulkApproveBtn.classList.toggle('hidden', toValidate === 0);
    els.bulkApproveBtn.textContent = `Tout valider (${toValidate} restants)`;

    if (list.length > 0 && toValidate === 0 && revision === 0 && validated > 0) {
      els.readyBanner.classList.remove('hidden');
      els.readyBannerTitle.textContent = `${validated} message(s) validé(s) et prêt(s) !`;
      const imgSummary = withImgCount > 0 ? ` (dont ${withImgCount} avec la carte 2027)` : ' (texte seul)';
      els.readyBannerText.textContent = `Tous tes messages rédigés sont validés${imgSummary}. Dis-moi « go envoi » sur Polia dès que tu veux lancer l'envoi en bloc sécurisé.`;
    } else {
      els.readyBanner.classList.add('hidden');
    }

    for (const pill of els.filterPills.querySelectorAll('.pill')) {
      const f = pill.dataset.filter;
      if (f === 'draft_ready') pill.textContent = `À valider (${toValidate})`;
      else if (f === 'message_approved') pill.textContent = `Validés (${validated})`;
      else if (f === 'revision_requested') pill.textContent = `À retoucher (${revision})`;
      else if (f === 'all') pill.textContent = `Tous (${list.length})`;
    }
  }

  function renderList() {
    const list = visibleItems();
    const allDrafted = draftedItems();
    const rankMap = new Map(allDrafted.map((item, idx) => [item.id, idx + 1]));

    els.validateList.replaceChildren();

    if (state.lastExcluded) {
      const undo = document.createElement('div');
      undo.className = 'undo-banner';
      const txt = document.createElement('span');
      txt.textContent = `« ${state.lastExcluded.displayName} » exclu (${state.lastExcluded.reason}).`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost btn-sm';
      btn.textContent = 'Annuler';
      btn.addEventListener('click', () => restoreExcluded(state.lastExcluded));
      undo.append(txt, btn);
      els.validateList.appendChild(undo);
    }

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = state.filter === 'draft_ready'
        ? 'Plus aucun brouillon en attente de validation ! Vérifie l’onglet « Validés ».'
        : 'Aucun message dans ce filtre.';
      els.validateList.appendChild(empty);
      return;
    }

    for (const item of list) {
      els.validateList.appendChild(buildValidationCard(item, rankMap.get(item.id) || 0, allDrafted.length));
    }
  }

  function buildValidationCard(item, rank, total) {
    const card = document.createElement('article');
    card.className = `contact-card validate-card msg-status-${item.messageStatus}`;
    card.dataset.id = String(item.id);

    const head = document.createElement('div');
    head.className = 'card-title-row';

    const pos = document.createElement('span');
    pos.className = 'card-pos';
    pos.textContent = `#${rank} / ${total}`;

    const name = document.createElement('span');
    name.className = 'contact-name';
    name.textContent = item.displayName || `Contact #${item.sourceOrder}`;

    const st = document.createElement('span');
    st.className = `badge badge-msg-${item.messageStatus}`;
    st.textContent = item.messageStatus === 'message_approved'
      ? 'Validé ✓'
      : (item.messageStatus === 'revision_requested' ? 'À retoucher' : 'À valider');

    head.append(pos, name, st);

    if (item.relationCategory && RELATION_LABELS[item.relationCategory]) {
      const rel = document.createElement('span');
      rel.className = 'badge badge-neutral';
      rel.textContent = RELATION_LABELS[item.relationCategory];
      head.appendChild(rel);
    }
    if (item.tonePreference && TONE_LABELS[item.tonePreference]) {
      const tn = document.createElement('span');
      tn.className = 'badge badge-neutral';
      tn.textContent = TONE_LABELS[item.tonePreference];
      head.appendChild(tn);
    }

    card.appendChild(head);

    if (item.personalizationNotes) {
      const briefToggle = document.createElement('button');
      briefToggle.type = 'button';
      briefToggle.className = 'brief-peek-btn';
      const isOpen = state.openBriefIds.has(item.id);
      briefToggle.textContent = isOpen
        ? '▾ Masquer ta consigne'
        : `▸ Ta consigne : ${item.personalizationNotes.slice(0, 85)}${item.personalizationNotes.length > 85 ? '…' : ''}`;
      briefToggle.addEventListener('click', () => {
        if (state.openBriefIds.has(item.id)) state.openBriefIds.delete(item.id);
        else state.openBriefIds.add(item.id);
        renderList();
      });
      card.appendChild(briefToggle);

      if (isOpen) {
        const fullBrief = document.createElement('div');
        fullBrief.className = 'brief-full-box';
        fullBrief.textContent = item.personalizationNotes;
        card.appendChild(fullBrief);
      }
    }

    // WhatsApp-style preview bubble
    const bubble = document.createElement('div');
    bubble.className = 'wa-bubble';

    if (item.attachMedia && state.defaultMediaFile) {
      const previewWrap = document.createElement('div');
      previewWrap.className = 'wa-bubble-media';
      const img = document.createElement('img');
      img.src = `/api/media/${encodeURIComponent(state.defaultMediaFile)}`;
      img.alt = 'Carte Bonne année 2027';
      previewWrap.appendChild(img);
      bubble.appendChild(previewWrap);
    }

    const msgArea = document.createElement('textarea');
    msgArea.className = 'wa-bubble-textarea';
    msgArea.rows = Math.max(4, Math.min(8, Math.ceil(((item.draftMessage || '').length) / 56)));
    msgArea.maxLength = 4000;
    msgArea.value = item.draftMessage || item.customMessage || '';
    bubble.appendChild(msgArea);

    card.appendChild(bubble);

    if (item.messageFeedback) {
      const fb = document.createElement('div');
      fb.className = 'feedback-display';
      fb.textContent = `Retouche demandée : ${item.messageFeedback}`;
      card.appendChild(fb);
    }

    const actions = document.createElement('div');
    actions.className = 'validate-actions';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = `btn btn-approve btn-lg${item.messageStatus === 'message_approved' ? ' selected' : ''}`;
    okBtn.textContent = item.messageStatus === 'message_approved' ? '✓ Validé (enregistrer modif)' : '✓ Valider ce message';
    okBtn.addEventListener('click', () => validateOne(item, msgArea.value));

    const mediaToggle = document.createElement('button');
    mediaToggle.type = 'button';
    const mediaOn = Boolean(item.attachMedia && state.defaultMediaFile);
    mediaToggle.className = `btn btn-sm${mediaOn ? ' btn-primary' : ' btn-ghost'}`;
    mediaToggle.textContent = mediaOn ? 'Image : OUI' : 'Image : NON';
    mediaToggle.disabled = !state.defaultMediaFile;
    mediaToggle.title = state.defaultMediaFile ? 'Activer/désactiver la carte 2027 pour ce contact' : 'Choisis d’abord une carte ci-dessus';
    mediaToggle.addEventListener('click', () => toggleItemMedia(item, !item.attachMedia));

    const revBtn = document.createElement('button');
    revBtn.type = 'button';
    revBtn.className = 'btn btn-defer btn-sm';
    revBtn.textContent = 'Retoucher';
    revBtn.addEventListener('click', () => {
      state.openRevisionId = state.openRevisionId === item.id ? null : item.id;
      renderList();
    });

    const exBtn = document.createElement('button');
    exBtn.type = 'button';
    exBtn.className = 'btn btn-exclude btn-sm';
    exBtn.textContent = 'M’a écrit aujourd’hui';
    exBtn.addEventListener('click', () => excludeToday(item));

    actions.append(okBtn, mediaToggle, revBtn, exBtn);
    card.appendChild(actions);

    if (state.openRevisionId === item.id) {
      const revBox = document.createElement('div');
      revBox.className = 'card-drawer';
      const chips = document.createElement('div');
      chips.className = 'reason-chips';
      for (const label of REVISION_CHIPS) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip';
        chip.textContent = label;
        chip.addEventListener('click', () => requestRevision(item, label));
        chips.appendChild(chip);
      }
      const form = document.createElement('div');
      form.className = 'inline-form';
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 1000;
      input.placeholder = 'Ou précise la retouche voulue...';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-defer btn-sm';
      btn.textContent = 'Demander la retouche';
      btn.addEventListener('click', () => requestRevision(item, input.value.trim() || 'À retravailler'));
      form.append(input, btn);
      revBox.append(chips, form);
      card.appendChild(revBox);
    }

    return card;
  }

  async function chooseCampaignMedia(filename) {
    try {
      await api('/api/campaign/media', {
        method: 'POST',
        body: JSON.stringify({ defaultMediaFile: filename, applyToAllApproved: true })
      });
      await loadAll();
      showToast(filename ? 'Carte 2027 activée pour les messages !' : 'Mode texte seul activé.');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function toggleItemMedia(item, nextVal) {
    try {
      await api(`/api/recipients/${item.id}/attach-media`, {
        method: 'POST',
        body: JSON.stringify({ attachMedia: nextVal })
      });
      item.attachMedia = nextVal;
      renderKpis();
      renderList();
      showToast(nextVal ? 'Carte 2027 activée pour ce contact.' : 'Texte seul pour ce contact.');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function validateOne(item, text) {
    try {
      const res = await api(`/api/recipients/${item.id}/message-decision`, {
        method: 'POST',
        body: JSON.stringify({ action: 'approve', finalMessage: text })
      });
      if (res.item) Object.assign(item, res.item);
      state.openRevisionId = null;
      renderKpis();
      renderList();
      showToast(`✓ Validé pour ${item.displayName || 'ce contact'}`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function requestRevision(item, feedback) {
    try {
      const res = await api(`/api/recipients/${item.id}/message-decision`, {
        method: 'POST',
        body: JSON.stringify({ action: 'request_revision', feedback })
      });
      if (res.item) Object.assign(item, res.item);
      state.openRevisionId = null;
      renderKpis();
      renderList();
      showToast('Retouche enregistrée dans SQLite.');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function excludeToday(item) {
    try {
      const reason = 'M’a déjà écrit aujourd’hui';
      await api(`/api/recipients/${item.id}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'excluded', reason })
      });
      state.lastExcluded = { id: item.id, displayName: item.displayName || `#${item.sourceOrder}`, reason };
      await loadAll();
      showToast('Contact exclu (déjà écrit aujourd’hui).');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function restoreExcluded(entry) {
    try {
      await api(`/api/recipients/${entry.id}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'approved', reason: null })
      });
      state.lastExcluded = null;
      await loadAll();
      showToast(`« ${entry.displayName} » remis dans la liste.`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function loadAll() {
    const [pers, media] = await Promise.all([
      api('/api/personalization'),
      api('/api/media')
    ]);
    state.allItems = pers.items || [];
    state.mediaFiles = media.files || [];
    state.defaultMediaFile = media.defaultMediaFile || null;
    renderMediaPicker();
    renderKpis();
    renderList();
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
      await loadAll();
    } catch (err) {
      els.unlockError.textContent = err.message;
      els.unlockError.classList.remove('hidden');
    }
  });

  els.refreshBtn.addEventListener('click', () => {
    loadAll().then(() => showToast('Synchronisé depuis SQLite.')).catch(() => {});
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

  els.bulkApproveBtn.addEventListener('click', async () => {
    try {
      const res = await api('/api/validate/bulk-approve', { method: 'POST', body: '{}' });
      await loadAll();
      showToast(`${res.approvedCount} message(s) validé(s) !`);
    } catch (err) {
      showToast(err.message);
    }
  });

  for (const pill of els.filterPills.querySelectorAll('.pill')) {
    pill.addEventListener('click', () => {
      for (const p of els.filterPills.querySelectorAll('.pill')) p.classList.remove('active');
      pill.classList.add('active');
      state.filter = pill.dataset.filter;
      renderList();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      loadAll().catch(() => {});
    }
  });

  (async function init() {
    try {
      const auth = await api('/api/auth/status');
      if (auth.authenticated) {
        showAppView();
        await loadAll();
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
