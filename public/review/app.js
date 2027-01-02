(() => {
  const EXCLUSION_REASONS = [
    'M’a déjà écrit aujourd’hui',
    'Déjà vu en personne',
    'Pro / client',
    'Plus en contact',
    'Doublon',
    'Pas pertinent'
  ];

  const COUNTRY_PREFIXES = [
    ['+33', 'FR'], ['+32', 'BE'], ['+41', 'CH'], ['+352', 'LU'],
    ['+44', 'UK'], ['+49', 'DE'], ['+34', 'ES'], ['+39', 'IT'],
    ['+31', 'NL'], ['+351', 'PT'], ['+212', 'MA'], ['+213', 'DZ'],
    ['+216', 'TN'], ['+221', 'SN'], ['+225', 'CI'], ['+237', 'CM'],
    ['+229', 'BJ'], ['+228', 'TG'], ['+226', 'BF'], ['+223', 'ML'],
    ['+243', 'CD'], ['+242', 'CG'], ['+241', 'GA'], ['+261', 'MG'],
    ['+971', 'AE'], ['+1', 'US/CA']
  ];

  const state = {
    authenticated: false,
    isLocalhost: false,
    overview: null,
    cohort: 'named_first',
    batchNumber: 1,
    batchData: null,
    items: [],
    filter: 'all',
    searchQuery: '',
    focusedId: null,
    openExcludeId: null,
    openMessageId: null,
    toastTimer: null
  };

  const els = {
    topbarActions: document.getElementById('topbarActions'),
    mobilePairBtn: document.getElementById('mobilePairBtn'),
    qrModal: document.getElementById('qrModal'),
    closeQrModalBtn: document.getElementById('closeQrModalBtn'),
    qrImage: document.getElementById('qrImage'),
    qrLanUrl: document.getElementById('qrLanUrl'),
    qrCodeRow: document.getElementById('qrCodeRow'),
    qrAccessCode: document.getElementById('qrAccessCode'),
    unlockView: document.getElementById('unlockView'),
    unlockForm: document.getElementById('unlockForm'),
    unlockCodeInput: document.getElementById('unlockCodeInput'),
    unlockError: document.getElementById('unlockError'),
    appView: document.getElementById('appView'),
    defaultMsgPanel: document.getElementById('defaultMsgPanel'),
    toggleDefaultMsgBtn: document.getElementById('toggleDefaultMsgBtn'),
    defaultMsgInput: document.getElementById('defaultMsgInput'),
    defaultMsgMeta: document.getElementById('defaultMsgMeta'),
    saveDefaultMsgBtn: document.getElementById('saveDefaultMsgBtn'),
    backupBtn: document.getElementById('backupBtn'),
    tabNamed: document.getElementById('tabNamed'),
    tabUnnamed: document.getElementById('tabUnnamed'),
    kpiReviewed: document.getElementById('kpiReviewed'),
    kpiApproved: document.getElementById('kpiApproved'),
    kpiExcluded: document.getElementById('kpiExcluded'),
    kpiDeferred: document.getElementById('kpiDeferred'),
    kpiPending: document.getElementById('kpiPending'),
    barApproved: document.getElementById('barApproved'),
    barExcluded: document.getElementById('barExcluded'),
    barDeferred: document.getElementById('barDeferred'),
    progressText: document.getElementById('progressText'),
    batchStrip: document.getElementById('batchStrip'),
    completionBanner: document.getElementById('completionBanner'),
    completionTitle: document.getElementById('completionTitle'),
    completionSummary: document.getElementById('completionSummary'),
    nextBatchCta: document.getElementById('nextBatchCta'),
    batchHeading: document.getElementById('batchHeading'),
    batchCountBadge: document.getElementById('batchCountBadge'),
    filterPills: document.getElementById('filterPills'),
    searchInput: document.getElementById('searchInput'),
    clearSearchBtn: document.getElementById('clearSearchBtn'),
    contactList: document.getElementById('contactList'),
    batchFooter: document.getElementById('batchFooter'),
    prevBatchBtn: document.getElementById('prevBatchBtn'),
    nextBatchBtn: document.getElementById('nextBatchBtn'),
    footerInfo: document.getElementById('footerInfo'),
    toast: document.getElementById('toast')
  };

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2600);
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

  function detectCountry(phone) {
    if (!phone) return null;
    for (const [prefix, code] of COUNTRY_PREFIXES) {
      if (phone.startsWith(prefix)) return code;
    }
    return null;
  }

  function formatPhone(phone) {
    if (!phone) return 'Numéro non résolu';
    if (phone.startsWith('+33') && phone.length === 12) {
      return `+33 ${phone.slice(3, 4)} ${phone.slice(4, 6)} ${phone.slice(6, 8)} ${phone.slice(8, 10)} ${phone.slice(10, 12)}`;
    }
    const match = /^(\+\d{1,3})(\d+)$/.exec(phone);
    if (!match) return phone;
    return `${match[1]} ${match[2].replace(/(\d{2,3})(?=\d)/g, '$1 ')}`.trim();
  }

  function formatParisDate(iso) {
    if (!iso) return 'Date inconnue';
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return 'Date inconnue';
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Europe/Paris',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }).format(dt);
  }

  function recencyLabel(iso) {
    if (!iso) return null;
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return null;
    const month = dt.getUTCMonth() + 1;
    if (month === 12) return 'Déc. 2026';
    if (month >= 9) return 'Automne 2026';
    if (month >= 6) return 'Été 2026';
    if (month >= 3) return 'Printemps 2026';
    return 'Début 2026';
  }

  function statusLabel(status) {
    if (status === 'approved') return 'Approuvé';
    if (status === 'excluded') return 'Exclu';
    if (status === 'deferred') return 'Plus tard';
    return 'En attente';
  }

  function extractFirstName(displayName) {
    if (!displayName) return null;
    const first = String(displayName).trim().split(/\s+/)[0];
    return first && first.length >= 2 ? first : null;
  }

  function buildFormalMessage(baseText) {
    return String(baseText || '')
      .replace(/\bJe te souhaite\b/gi, 'Je vous souhaite')
      .replace(/\bje te\b/gi, 'je vous')
      .replace(/\bte souhaite\b/gi, 'vous souhaite');
  }

  function cohortBatches() {
    if (!state.overview) return [];
    return state.overview.campaign.batches.filter(b => b.cohort === state.cohort);
  }

  function cohortTotals() {
    const batches = cohortBatches();
    return batches.reduce((acc, b) => {
      acc.total += b.total;
      acc.pending += b.pending;
      acc.approved += b.approved;
      acc.excluded += b.excluded;
      acc.deferred += b.deferred;
      return acc;
    }, { total: 0, pending: 0, approved: 0, excluded: 0, deferred: 0 });
  }

  function renderOverview() {
    if (!state.overview) return;
    const totals = cohortTotals();
    const reviewed = totals.total - totals.pending;
    const pct = totals.total ? Math.round((reviewed / totals.total) * 100) : 0;

    els.mobilePairBtn.classList.toggle('hidden', !(state.overview.isLocalhost && state.overview.lanEnabled));

    const step2Link = document.getElementById('step2Link');
    if (step2Link) {
      step2Link.textContent = `2. Messages (${state.overview.campaign.totals.byReviewStatus.approved} approuvés)`;
    }

    els.tabNamed.textContent = `${state.overview.campaign.totals.named_first} nommés`;
    els.tabUnnamed.textContent = `${state.overview.campaign.totals.unnamed_deferred} sans nom`;
    els.tabNamed.classList.toggle('active', state.cohort === 'named_first');
    els.tabUnnamed.classList.toggle('active', state.cohort === 'unnamed_deferred');

    els.kpiReviewed.textContent = `${reviewed}/${totals.total}`;
    els.kpiApproved.textContent = String(totals.approved);
    els.kpiExcluded.textContent = String(totals.excluded);
    els.kpiDeferred.textContent = String(totals.deferred);
    els.kpiPending.textContent = String(totals.pending);

    const denom = Math.max(1, totals.total);
    els.barApproved.style.width = `${(totals.approved / denom) * 100}%`;
    els.barExcluded.style.width = `${(totals.excluded / denom) * 100}%`;
    els.barDeferred.style.width = `${(totals.deferred / denom) * 100}%`;

    const label = state.cohort === 'named_first' ? 'contacts nommés' : 'contacts sans nom';
    els.progressText.textContent = `${reviewed} / ${totals.total} ${label} analysés (${pct} %) · Aucun envoi autorisé`;

    els.defaultMsgInput.value = state.overview.campaign.defaultMessage || '';
    els.defaultMsgMeta.textContent = `${(state.overview.campaign.defaultMessage || '').length} caractères`;

    els.batchStrip.replaceChildren();
    for (const batch of cohortBatches()) {
      const doneCount = batch.total - batch.pending;
      const isDone = batch.total > 0 && batch.pending === 0;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'batch-pill';
      if (!state.searchQuery && batch.batchNumber === state.batchNumber) btn.classList.add('active');
      if (isDone) btn.classList.add('done');

      const title = document.createElement('span');
      title.textContent = `Lot ${batch.batchNumber}`;
      const meta = document.createElement('span');
      meta.className = 'batch-meta';
      meta.textContent = isDone ? `${doneCount}/${batch.total} ✓` : `${doneCount}/${batch.total}`;

      btn.append(title, meta);
      btn.addEventListener('click', () => {
        state.searchQuery = '';
        els.searchInput.value = '';
        els.clearSearchBtn.classList.add('hidden');
        loadBatch(batch.batchNumber);
      });
      els.batchStrip.appendChild(btn);
    }

    renderCompletionBanner();
  }

  function renderCompletionBanner() {
    if (state.searchQuery || !state.batchData) {
      els.completionBanner.classList.add('hidden');
      return;
    }
    const batches = cohortBatches();
    const current = batches.find(b => b.batchNumber === state.batchNumber);
    if (!current || current.pending > 0) {
      els.completionBanner.classList.add('hidden');
      return;
    }

    els.completionBanner.classList.remove('hidden');
    els.completionSummary.textContent = `${current.approved} approuvés · ${current.excluded} exclus · ${current.deferred} plus tard — décisions enregistrées dans SQLite.`;

    if (state.batchData.hasNextBatch) {
      els.completionTitle.textContent = `Lot ${current.batchNumber} terminé !`;
      els.nextBatchCta.textContent = `Passer au Lot ${state.batchData.nextBatchNumber} / ${state.batchData.totalBatches} →`;
      els.nextBatchCta.classList.remove('hidden');
    } else {
      const cohortLabel = state.cohort === 'named_first' ? 'des 77 contacts nommés' : 'des 24 contacts sans nom';
      els.completionTitle.textContent = `Analyse complète ${cohortLabel} terminée !`;
      els.nextBatchCta.classList.add('hidden');
    }
  }

  function visibleItems() {
    if (state.searchQuery) return state.items;
    if (state.filter === 'all') return state.items;
    return state.items.filter(item => item.reviewStatus === state.filter);
  }

  function renderContacts() {
    const list = visibleItems();

    if (state.searchQuery) {
      els.batchHeading.textContent = `Recherche : « ${state.searchQuery} »`;
      els.batchCountBadge.textContent = `${list.length} résultat(s)`;
      els.batchFooter.classList.add('hidden');
    } else if (state.batchData) {
      const current = cohortBatches().find(b => b.batchNumber === state.batchNumber);
      const doneCount = current ? current.total - current.pending : 0;
      const totalInBatch = current ? current.total : state.items.length;
      els.batchHeading.textContent = `Lot ${state.batchData.batchNumber} / ${state.batchData.totalBatches}`;
      els.batchCountBadge.textContent = `${doneCount} / ${totalInBatch} analysés`;
      els.batchFooter.classList.remove('hidden');
      els.prevBatchBtn.disabled = !state.batchData.hasPrevBatch;
      els.nextBatchBtn.disabled = !state.batchData.hasNextBatch;
      els.footerInfo.textContent = `Lot ${state.batchData.batchNumber} sur ${state.batchData.totalBatches} · SQLite durable`;
    }

    els.contactList.replaceChildren();
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = state.searchQuery
        ? 'Aucun contact ne correspond à cette recherche dans la cohorte sélectionnée.'
        : 'Aucun contact dans ce filtre pour le lot courant.';
      els.contactList.appendChild(empty);
      return;
    }

    if (!list.some(item => item.id === state.focusedId)) {
      const firstPending = list.find(item => item.reviewStatus === 'pending');
      state.focusedId = firstPending ? firstPending.id : list[0].id;
    }

    for (const item of list) {
      els.contactList.appendChild(buildContactCard(item));
    }
  }

  function buildContactCard(item) {
    const card = document.createElement('article');
    card.className = `contact-card status-${item.reviewStatus}`;
    if (item.id === state.focusedId) card.classList.add('focused');
    card.dataset.id = String(item.id);

    card.addEventListener('click', (e) => {
      if (e.target.closest('button, input, textarea')) return;
      state.focusedId = item.id;
      highlightFocus();
    });

    const main = document.createElement('div');
    main.className = 'card-main';

    const identity = document.createElement('div');
    identity.className = 'card-identity';

    const titleRow = document.createElement('div');
    titleRow.className = 'card-title-row';

    const pos = document.createElement('span');
    pos.className = 'card-pos';
    pos.textContent = state.searchQuery
      ? `Lot ${item.batchNumber} · #${item.positionInBatch}`
      : `#${item.positionInBatch} / 10`;

    const nameEl = document.createElement('span');
    nameEl.className = 'contact-name';
    nameEl.textContent = item.displayName || `Contact sans nom (source #${item.sourceOrder})`;

    const statusBadge = document.createElement('span');
    statusBadge.className = `badge badge-${item.reviewStatus}`;
    statusBadge.textContent = statusLabel(item.reviewStatus);

    titleRow.append(pos, nameEl, statusBadge);

    if (item.customMessage) {
      const customBadge = document.createElement('span');
      customBadge.className = 'badge badge-custom';
      customBadge.textContent = 'Message personnalisé';
      titleRow.appendChild(customBadge);
    }

    const meta = document.createElement('div');
    meta.className = 'contact-meta';

    const phoneSpan = document.createElement('span');
    phoneSpan.className = 'phone-text';
    phoneSpan.textContent = formatPhone(item.phone);
    meta.appendChild(phoneSpan);

    const country = detectCountry(item.phone);
    if (country) {
      const countryBadge = document.createElement('span');
      countryBadge.className = 'badge badge-neutral';
      countryBadge.textContent = country;
      meta.appendChild(countryBadge);
    }

    const dateSpan = document.createElement('span');
    dateSpan.textContent = `Dernier envoi 2026 : ${formatParisDate(item.lastOutgoing2026At)}`;
    meta.appendChild(dateSpan);

    const recency = recencyLabel(item.lastOutgoing2026At);
    if (recency) {
      const recBadge = document.createElement('span');
      recBadge.className = 'badge badge-neutral';
      recBadge.textContent = recency;
      meta.appendChild(recBadge);
    }

    identity.append(titleRow, meta);

    if (item.reviewReason) {
      const reasonDiv = document.createElement('div');
      reasonDiv.className = 'reason-display';
      reasonDiv.textContent = `Motif : ${item.reviewReason}`;
      identity.appendChild(reasonDiv);
    }

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = `btn btn-approve${item.reviewStatus === 'approved' ? ' selected' : ''}`;
    approveBtn.textContent = 'Approuver';
    approveBtn.addEventListener('click', () => decide(item, 'approved', null, true));

    const excludeBtn = document.createElement('button');
    excludeBtn.type = 'button';
    excludeBtn.className = `btn btn-exclude${item.reviewStatus === 'excluded' ? ' selected' : ''}`;
    excludeBtn.textContent = 'Exclure';
    excludeBtn.addEventListener('click', () => {
      state.focusedId = item.id;
      state.openExcludeId = state.openExcludeId === item.id ? null : item.id;
      state.openMessageId = null;
      if (item.reviewStatus !== 'excluded') {
        decide(item, 'excluded', item.reviewReason || null, false);
      } else {
        renderContacts();
      }
    });

    const deferBtn = document.createElement('button');
    deferBtn.type = 'button';
    deferBtn.className = `btn btn-defer${item.reviewStatus === 'deferred' ? ' selected' : ''}`;
    deferBtn.textContent = 'Plus tard';
    deferBtn.addEventListener('click', () => decide(item, 'deferred', item.reviewReason || null, true));

    const msgBtn = document.createElement('button');
    msgBtn.type = 'button';
    msgBtn.className = 'btn btn-ghost btn-sm';
    msgBtn.textContent = item.customMessage ? 'Modifier message' : 'Personnaliser le message';
    msgBtn.addEventListener('click', () => {
      state.focusedId = item.id;
      state.openMessageId = state.openMessageId === item.id ? null : item.id;
      state.openExcludeId = null;
      renderContacts();
    });

    actions.append(approveBtn, excludeBtn, deferBtn, msgBtn);

    if (item.reviewStatus !== 'pending') {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn btn-ghost btn-sm';
      resetBtn.textContent = 'Remettre en attente';
      resetBtn.addEventListener('click', () => decide(item, 'pending', null, false));
      actions.appendChild(resetBtn);
    }

    main.append(identity, actions);
    card.appendChild(main);

    if (state.openExcludeId === item.id) {
      card.appendChild(buildExcludeDrawer(item));
    }

    if (state.openMessageId === item.id) {
      card.appendChild(buildMessageDrawer(item));
    }

    return card;
  }

  function buildExcludeDrawer(item) {
    const drawer = document.createElement('div');
    drawer.className = 'card-drawer';

    const label = document.createElement('span');
    label.className = 'muted';
    label.textContent = 'Motif d’exclusion (optionnel) :';

    const chips = document.createElement('div');
    chips.className = 'reason-chips';
    for (const reason of EXCLUSION_REASONS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip${item.reviewReason === reason ? ' active' : ''}`;
      chip.textContent = reason;
      chip.addEventListener('click', () => {
        state.openExcludeId = null;
        decide(item, 'excluded', reason, true);
      });
      chips.appendChild(chip);
    }

    const form = document.createElement('div');
    form.className = 'inline-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 300;
    input.placeholder = 'Ou saisir un motif libre...';
    input.value = item.reviewReason || '';
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        state.openExcludeId = null;
        decide(item, 'excluded', input.value.trim() || null, true);
      }
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-exclude btn-sm';
    saveBtn.textContent = 'Enregistrer le motif';
    saveBtn.addEventListener('click', () => {
      state.openExcludeId = null;
      decide(item, 'excluded', input.value.trim() || null, true);
    });

    form.append(input, saveBtn);
    drawer.append(label, chips, form);
    return drawer;
  }

  function buildMessageDrawer(item) {
    const drawer = document.createElement('div');
    drawer.className = 'card-drawer';

    const defaultMsg = state.overview?.campaign?.defaultMessage || '';
    const firstName = extractFirstName(item.displayName);

    const presets = document.createElement('div');
    presets.className = 'reason-chips';

    const textarea = document.createElement('textarea');
    textarea.rows = 3;
    textarea.maxLength = 4000;
    textarea.value = item.customMessage || defaultMsg;

    if (firstName) {
      const btnName = document.createElement('button');
      btnName.type = 'button';
      btnName.className = 'chip';
      btnName.textContent = `Ajouter « ${firstName} »`;
      btnName.addEventListener('click', () => {
        textarea.value = `Bonjour ${firstName}, ${defaultMsg.charAt(0).toLowerCase()}${defaultMsg.slice(1)}`;
      });
      presets.appendChild(btnName);
    }

    const btnFormal = document.createElement('button');
    btnFormal.type = 'button';
    btnFormal.className = 'chip';
    btnFormal.textContent = 'Version vouvoiement';
    btnFormal.addEventListener('click', () => {
      const base = firstName ? `Bonjour ${firstName}, ${defaultMsg}` : defaultMsg;
      textarea.value = buildFormalMessage(base);
    });
    presets.appendChild(btnFormal);

    const btnReset = document.createElement('button');
    btnReset.type = 'button';
    btnReset.className = 'chip';
    btnReset.textContent = 'Texte par défaut';
    btnReset.addEventListener('click', async () => {
      try {
        await api(`/api/recipients/${item.id}/message`, {
          method: 'POST',
          body: JSON.stringify({ customMessage: null })
        });
        item.customMessage = null;
        state.openMessageId = null;
        renderContacts();
        showToast('Texte par défaut rétabli.');
      } catch (err) {
        showToast(err.message);
      }
    });
    presets.appendChild(btnReset);

    const actions = document.createElement('div');
    actions.className = 'inline-form';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-primary btn-sm';
    saveBtn.textContent = 'Enregistrer le message';
    saveBtn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/recipients/${item.id}/message`, {
          method: 'POST',
          body: JSON.stringify({ customMessage: textarea.value.trim() || null })
        });
        item.customMessage = res.customMessage;
        state.openMessageId = null;
        renderContacts();
        showToast('Message personnalisé enregistré.');
      } catch (err) {
        showToast(err.message);
      }
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-ghost btn-sm';
    closeBtn.textContent = 'Fermer';
    closeBtn.addEventListener('click', () => {
      state.openMessageId = null;
      renderContacts();
    });

    actions.append(saveBtn, closeBtn);
    drawer.append(presets, textarea, actions);
    return drawer;
  }

  function highlightFocus() {
    for (const card of els.contactList.querySelectorAll('.contact-card')) {
      card.classList.toggle('focused', Number(card.dataset.id) === state.focusedId);
    }
  }

  function advanceFocusAfter(recipientId) {
    const list = visibleItems();
    const idx = list.findIndex(i => i.id === recipientId);
    for (let i = idx + 1; i < list.length; i++) {
      if (list[i].reviewStatus === 'pending') {
        state.focusedId = list[i].id;
        return;
      }
    }
    const anyPending = list.find(i => i.reviewStatus === 'pending');
    if (anyPending) state.focusedId = anyPending.id;
  }

  async function decide(item, decision, reason, autoAdvance) {
    try {
      const payload = { decision };
      if (reason !== undefined) payload.reason = reason;
      const res = await api(`/api/recipients/${item.id}/decision`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });

      if (res.item) {
        Object.assign(item, res.item);
      } else {
        item.reviewStatus = decision;
        item.reviewReason = reason || '';
      }
      if (res.totals && state.overview) state.overview.campaign.totals = res.totals;
      if (res.batches && state.overview) state.overview.campaign.batches = res.batches;

      if (autoAdvance) advanceFocusAfter(item.id);
      renderOverview();
      renderContacts();
      showToast(`${statusLabel(decision)} · enregistré dans SQLite`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function loadOverview() {
    state.overview = await api('/api/overview');
    renderOverview();
  }

  async function loadBatch(batchNumber = null, { scrollTop = true } = {}) {
    const params = new URLSearchParams({ cohort: state.cohort });
    if (batchNumber) params.set('batch', String(batchNumber));
    const data = await api(`/api/batch?${params.toString()}`);
    state.batchData = data;
    state.batchNumber = data.batchNumber;
    state.items = data.items;
    state.openExcludeId = null;
    state.openMessageId = null;
    state.focusedId = null;
    renderOverview();
    renderContacts();
    if (scrollTop) window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function runSearch() {
    const q = els.searchInput.value.trim();
    state.searchQuery = q;
    els.clearSearchBtn.classList.toggle('hidden', !q);
    if (!q) {
      await loadBatch(state.batchNumber, { scrollTop: false });
      return;
    }
    const params = new URLSearchParams({ cohort: state.cohort, q });
    if (state.filter !== 'all') params.set('status', state.filter);
    const data = await api(`/api/search?${params.toString()}`);
    state.items = data.items;
    state.focusedId = null;
    renderOverview();
    renderContacts();
  }

  async function bootAuthenticatedApp() {
    showAppView();
    await loadOverview();
    await loadBatch(null, { scrollTop: false });
  }

  // Mobile pairing modal (PC only)
  els.mobilePairBtn.addEventListener('click', async () => {
    try {
      const data = await api('/api/mobile-pairing');
      if (!data.qrDataUrl) {
        showToast('Réseau Wi-Fi local introuvable.');
        return;
      }
      els.qrImage.src = data.qrDataUrl;
      els.qrLanUrl.textContent = data.lanUrl;
      if (data.accessCode) {
        els.qrAccessCode.textContent = data.accessCode;
        els.qrCodeRow.classList.remove('hidden');
      } else {
        els.qrCodeRow.classList.add('hidden');
      }
      els.qrModal.classList.remove('hidden');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.closeQrModalBtn.addEventListener('click', () => els.qrModal.classList.add('hidden'));
  els.qrModal.addEventListener('click', (e) => {
    if (e.target === els.qrModal) els.qrModal.classList.add('hidden');
  });

  // Mobile unlock form
  els.unlockForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.unlockError.classList.add('hidden');
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ code: els.unlockCodeInput.value })
      });
      els.unlockCodeInput.value = '';
      await bootAuthenticatedApp();
      showToast('Téléphone autorisé · synchronisation active.');
    } catch (err) {
      els.unlockError.textContent = err.message;
      els.unlockError.classList.remove('hidden');
    }
  });

  // App event listeners
  els.toggleDefaultMsgBtn.addEventListener('click', () => {
    els.defaultMsgPanel.classList.toggle('hidden');
  });

  els.saveDefaultMsgBtn.addEventListener('click', async () => {
    try {
      const res = await api('/api/campaign/message', {
        method: 'POST',
        body: JSON.stringify({ defaultMessage: els.defaultMsgInput.value })
      });
      if (state.overview) state.overview.campaign.defaultMessage = res.defaultMessage;
      els.defaultMsgMeta.textContent = `${res.defaultMessage.length} caractères · enregistré`;
      showToast('Message par défaut enregistré dans SQLite.');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.backupBtn.addEventListener('click', async () => {
    els.backupBtn.disabled = true;
    try {
      const res = await api('/api/backup', { method: 'POST', body: '{}' });
      showToast(`Sauvegarde vérifiée (${res.integrity}, SHA-256 ${res.sha256Prefix}…)`);
    } catch (err) {
      showToast(err.message);
    } finally {
      els.backupBtn.disabled = false;
    }
  });

  for (const tab of [els.tabNamed, els.tabUnnamed]) {
    tab.addEventListener('click', async () => {
      const nextCohort = tab.dataset.cohort;
      if (nextCohort === state.cohort) return;
      state.cohort = nextCohort;
      state.searchQuery = '';
      els.searchInput.value = '';
      els.clearSearchBtn.classList.add('hidden');
      await loadBatch(null);
    });
  }

  for (const pill of els.filterPills.querySelectorAll('.pill')) {
    pill.addEventListener('click', () => {
      for (const p of els.filterPills.querySelectorAll('.pill')) p.classList.remove('active');
      pill.classList.add('active');
      state.filter = pill.dataset.filter;
      if (state.searchQuery) runSearch();
      else renderContacts();
    });
  }

  let searchTimer = null;
  els.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 180);
  });

  els.clearSearchBtn.addEventListener('click', () => {
    els.searchInput.value = '';
    runSearch();
  });

  els.prevBatchBtn.addEventListener('click', () => {
    if (state.batchData?.hasPrevBatch) loadBatch(state.batchData.prevBatchNumber);
  });

  els.nextBatchBtn.addEventListener('click', () => {
    if (state.batchData?.hasNextBatch) loadBatch(state.batchData.nextBatchNumber);
  });

  els.nextBatchCta.addEventListener('click', () => {
    if (state.batchData?.hasNextBatch) {
      loadBatch(state.batchData.nextBatchNumber).then(() => {
        showToast(`Lot ${state.batchNumber} chargé.`);
      });
    }
  });

  // Auto-sync when returning to tab on phone or PC
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated && !state.searchQuery) {
      loadOverview().then(() => loadBatch(state.batchNumber, { scrollTop: false })).catch(() => {});
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!state.authenticated || e.target.closest('input, textarea, select')) return;
    const list = visibleItems();
    if (list.length === 0) return;

    const idx = Math.max(0, list.findIndex(i => i.id === state.focusedId));
    const current = list[idx];

    if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'J') {
      e.preventDefault();
      state.focusedId = list[Math.min(list.length - 1, idx + 1)].id;
      highlightFocus();
      const el = els.contactList.querySelector(`[data-id="${state.focusedId}"]`);
      if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'K') {
      e.preventDefault();
      state.focusedId = list[Math.max(0, idx - 1)].id;
      highlightFocus();
      const el = els.contactList.querySelector(`[data-id="${state.focusedId}"]`);
      if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if ((e.key === 'a' || e.key === 'A') && current) {
      e.preventDefault();
      decide(current, 'approved', null, true);
    } else if ((e.key === 'e' || e.key === 'E') && current) {
      e.preventDefault();
      state.openExcludeId = current.id;
      state.openMessageId = null;
      decide(current, 'excluded', current.reviewReason || null, false);
    } else if ((e.key === 'd' || e.key === 'D') && current) {
      e.preventDefault();
      decide(current, 'deferred', current.reviewReason || null, true);
    } else if ((e.key === 'r' || e.key === 'R') && current) {
      e.preventDefault();
      decide(current, 'pending', null, false);
    } else if ((e.key === 'n' || e.key === 'N') && state.batchData?.hasNextBatch) {
      e.preventDefault();
      loadBatch(state.batchData.nextBatchNumber);
    }
  });

  (async function init() {
    try {
      const auth = await api('/api/auth/status');
      state.isLocalhost = Boolean(auth.isLocalhost);
      if (auth.authenticated) {
        await bootAuthenticatedApp();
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
