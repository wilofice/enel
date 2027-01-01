(() => {
  const PAGE_SIZE = 10;

  const RELATIONS = [
    ['close_affinity', 'Proche / affinité'],
    ['work_pro', 'Travail / pro'],
    ['long_time_no_talk', 'Longtemps sans contact'],
    ['family', 'Famille'],
    ['friend', 'Ami(e)'],
    ['other', 'Autre']
  ];

  const TONES = [
    ['tu_warm', 'Tutoiement chaleureux'],
    ['tu_neutral', 'Tutoiement simple'],
    ['vous_pro', 'Vouvoiement pro'],
    ['vous_warm', 'Vouvoiement chaleureux']
  ];

  const NOTE_HELPERS = [
    'Reprendre contact en douceur',
    'Remercier pour 2026',
    'Proposer de se voir ou s’appeler',
    'Rester court et sobre',
    'Ton très chaleureux'
  ];

  const REVISION_CHIPS = [
    'Plus court',
    'Plus chaleureux',
    'Moins formel',
    'Plus pro',
    'Moins générique'
  ];

  const MESSAGE_STATUS_LABELS = {
    needs_brief: 'À briefer',
    brief_ready: 'Brief prêt',
    draft_ready: 'Brouillon à valider',
    revision_requested: 'À retravailler',
    message_approved: 'Message validé ✓'
  };

  const state = {
    authenticated: false,
    allItems: [],
    counts: null,
    statusFilter: 'all',
    searchQuery: '',
    pageMode: 'paged', // 'paged' or 'all'
    pageNumber: 1,
    openDraftIds: new Set(),
    openRevisionId: null,
    openExcludeId: null,
    lastExcluded: null,
    saveTimers: new Map(),
    toastTimer: null
  };

  const els = {
    topbarActions: document.getElementById('topbarActions'),
    step2NavLink: document.getElementById('step2NavLink'),
    refreshBtn: document.getElementById('refreshBtn'),
    backupBtn: document.getElementById('backupBtn'),
    unlockView: document.getElementById('unlockView'),
    unlockForm: document.getElementById('unlockForm'),
    unlockCodeInput: document.getElementById('unlockCodeInput'),
    unlockError: document.getElementById('unlockError'),
    appView: document.getElementById('appView'),
    workflowHint: document.getElementById('workflowHint'),
    kpiTotal: document.getElementById('kpiTotal'),
    kpiNeedsBrief: document.getElementById('kpiNeedsBrief'),
    kpiBriefReady: document.getElementById('kpiBriefReady'),
    kpiDraftReady: document.getElementById('kpiDraftReady'),
    kpiApproved: document.getElementById('kpiApproved'),
    barValidated: document.getElementById('barValidated'),
    barDraft: document.getElementById('barDraft'),
    barBrief: document.getElementById('barBrief'),
    barRevision: document.getElementById('barRevision'),
    progressCaption: document.getElementById('progressCaption'),
    pageStrip: document.getElementById('pageStrip'),
    agentBannerTitle: document.getElementById('agentBannerTitle'),
    agentBannerText: document.getElementById('agentBannerText'),
    listHeading: document.getElementById('listHeading'),
    listCountBadge: document.getElementById('listCountBadge'),
    statusFilterPills: document.getElementById('statusFilterPills'),
    searchInput: document.getElementById('searchInput'),
    clearSearchBtn: document.getElementById('clearSearchBtn'),
    contactList: document.getElementById('contactList'),
    pagerFooter: document.getElementById('pagerFooter'),
    prevPageBtn: document.getElementById('prevPageBtn'),
    nextPageBtn: document.getElementById('nextPageBtn'),
    pagerInfo: document.getElementById('pagerInfo'),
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

  function isLongTimeAgo(iso) {
    if (!iso) return false;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return false;
    // Older than ~4 months before Jan 1, 2027 (before Sept 2026)
    return ms < Date.parse('2026-09-01T00:00:00.000Z');
  }

  function filteredItems() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.allItems.filter(item => {
      if (state.statusFilter !== 'all' && item.messageStatus !== state.statusFilter) return false;
      if (!q) return true;
      const hay = [
        item.displayName || '',
        item.phone || '',
        item.personalizationNotes || '',
        item.draftMessage || ''
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  function totalPages(list) {
    return Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  }

  function renderHeaderAndKpis() {
    if (!state.counts) return;
    const c = state.counts;
    const st = c.byMessageStatus;
    const total = Math.max(1, c.totalApproved);

    els.step2NavLink.textContent = `2. Messages (${c.totalApproved})`;
    els.kpiTotal.textContent = String(c.totalApproved);
    els.kpiNeedsBrief.textContent = String(st.needs_brief);
    els.kpiBriefReady.textContent = String(st.brief_ready);
    els.kpiDraftReady.textContent = String(st.draft_ready + st.revision_requested);
    els.kpiApproved.textContent = String(st.message_approved);

    els.barValidated.style.width = `${(st.message_approved / total) * 100}%`;
    els.barDraft.style.width = `${(st.draft_ready / total) * 100}%`;
    els.barBrief.style.width = `${(st.brief_ready / total) * 100}%`;
    els.barRevision.style.width = `${(st.revision_requested / total) * 100}%`;

    const briefedCount = c.totalApproved - st.needs_brief;
    els.workflowHint.textContent = `${briefedCount} / ${c.totalApproved} contacts briefés · ${st.message_approved} / ${c.totalApproved} messages validés · Envoi verrouillé tant que non autorisé.`;
    els.progressCaption.textContent = `Chaque modification est enregistrée immédiatement dans SQLite · Aucun message générique ne sera envoyé sans ta validation.`;

    if (st.draft_ready > 0) {
      els.agentBannerTitle.textContent = `${st.draft_ready} brouillon(s) prêt(s) à relire et valider !`;
      els.agentBannerText.textContent = 'Relis chaque message personnalisé ci-dessous : clique sur « Valider ce message » ou sur « À retravailler » pour demander un ajustement.';
    } else if (st.brief_ready > 0 || st.revision_requested > 0) {
      const ready = st.brief_ready + st.revision_requested;
      els.agentBannerTitle.textContent = `${ready} consigne(s) prête(s) pour rédaction`;
      els.agentBannerText.textContent = 'Tu peux continuer à ajouter des consignes ou me dire sur Polia « rédige les messages » dès maintenant : je rédigerai les brouillons ici pour validation 1 à 1.';
    } else if (st.message_approved === c.totalApproved && c.totalApproved > 0) {
      els.agentBannerTitle.textContent = 'Tous tes messages personnalisés sont validés !';
      els.agentBannerText.textContent = 'Tu pourras me donner ton feu vert explicite sur Polia quand tu voudras lancer la suite.';
    } else {
      els.agentBannerTitle.textContent = 'Renseigne le contexte de chaque contact approuvé';
      els.agentBannerText.textContent = 'Choisis la relation, le ton et ajoute une note courte (compatible dictée vocale sur téléphone). Tout s’enregistre automatiquement.';
    }
  }

  function renderPager(list) {
    const pages = totalPages(list);
    if (state.pageNumber > pages) state.pageNumber = pages;

    els.pageStrip.replaceChildren();

    for (let p = 1; p <= pages; p++) {
      const slice = list.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE);
      const done = slice.filter(i => i.messageStatus !== 'needs_brief').length;
      const validated = slice.filter(i => i.messageStatus === 'message_approved').length;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'batch-pill';
      if (state.pageMode === 'paged' && state.pageNumber === p) btn.classList.add('active');
      if (slice.length > 0 && validated === slice.length) btn.classList.add('done');

      const lbl = document.createElement('span');
      lbl.textContent = `Lot ${p}`;
      const meta = document.createElement('span');
      meta.className = 'batch-meta';
      meta.textContent = validated === slice.length && slice.length > 0
        ? `${validated}/${slice.length} ✓`
        : `${done}/${slice.length}`;

      btn.append(lbl, meta);
      btn.addEventListener('click', () => {
        state.pageMode = 'paged';
        state.pageNumber = p;
        renderAll();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
      els.pageStrip.appendChild(btn);
    }

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `batch-pill${state.pageMode === 'all' ? ' active' : ''}`;
    allBtn.textContent = `Voir tout (${list.length})`;
    allBtn.addEventListener('click', () => {
      state.pageMode = 'all';
      renderAll();
    });
    els.pageStrip.appendChild(allBtn);

    if (state.pageMode === 'paged' && pages > 1) {
      els.pagerFooter.classList.remove('hidden');
      els.prevPageBtn.disabled = state.pageNumber <= 1;
      els.nextPageBtn.disabled = state.pageNumber >= pages;
      els.pagerInfo.textContent = `Lot ${state.pageNumber} sur ${pages} (${list.length} contacts approuvés)`;
    } else {
      els.pagerFooter.classList.add('hidden');
    }
  }

  function renderContacts(list) {
    const pages = totalPages(list);
    const slice = state.pageMode === 'paged'
      ? list.slice((state.pageNumber - 1) * PAGE_SIZE, state.pageNumber * PAGE_SIZE)
      : list;

    els.listHeading.textContent = state.pageMode === 'paged'
      ? `Lot ${state.pageNumber} / ${pages} des contacts approuvés`
      : `Tous les contacts approuvés`;
    els.listCountBadge.textContent = `${slice.length} affichés / ${list.length}`;

    els.contactList.replaceChildren();

    if (state.lastExcluded) {
      const undoBanner = document.createElement('div');
      undoBanner.className = 'undo-banner';
      const txt = document.createElement('span');
      txt.textContent = `« ${state.lastExcluded.displayName} » retiré de l’envoi (${state.lastExcluded.reason}).`;
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'btn btn-ghost btn-sm';
      undoBtn.textContent = 'Annuler (remettre dans les approuvés)';
      undoBtn.addEventListener('click', () => restoreExcluded(state.lastExcluded));
      undoBanner.append(txt, undoBtn);
      els.contactList.appendChild(undoBanner);
    }

    if (slice.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Aucun contact approuvé dans ce filtre.';
      els.contactList.appendChild(empty);
      return;
    }

    const globalIndexMap = new Map(state.allItems.map((item, idx) => [item.id, idx + 1]));
    for (const item of slice) {
      els.contactList.appendChild(buildCard(item, globalIndexMap.get(item.id) || 0));
    }
  }

  function buildCard(item, approvedRank) {
    const card = document.createElement('article');
    card.className = `contact-card msg-status-${item.messageStatus}`;
    card.dataset.id = String(item.id);

    const header = document.createElement('div');
    header.className = 'card-title-row';

    const rankBadge = document.createElement('span');
    rankBadge.className = 'card-pos';
    rankBadge.textContent = `#${approvedRank} / ${state.allItems.length}`;

    const nameEl = document.createElement('span');
    nameEl.className = 'contact-name';
    nameEl.textContent = item.displayName || `Contact sans nom (source #${item.sourceOrder})`;

    const stBadge = document.createElement('span');
    stBadge.className = `badge badge-msg-${item.messageStatus}`;
    stBadge.textContent = MESSAGE_STATUS_LABELS[item.messageStatus] || item.messageStatus;

    header.append(rankBadge, nameEl, stBadge);

    if (isLongTimeAgo(item.lastOutgoing2026At)) {
      const longBadge = document.createElement('span');
      longBadge.className = 'badge badge-deferred';
      longBadge.textContent = 'Longtemps (> 4 mois)';
      header.appendChild(longBadge);
    }

    const meta = document.createElement('div');
    meta.className = 'contact-meta';

    const phoneSpan = document.createElement('span');
    phoneSpan.className = 'phone-text';
    phoneSpan.textContent = formatPhone(item.phone);

    const dateSpan = document.createElement('span');
    dateSpan.textContent = `Dernier envoi 2026 : ${formatParisDate(item.lastOutgoing2026At)}`;

    meta.append(phoneSpan, dateSpan);

    const quickExcludeBar = document.createElement('div');
    quickExcludeBar.className = 'step2-exclude-row';

    const contactedTodayBtn = document.createElement('button');
    contactedTodayBtn.type = 'button';
    contactedTodayBtn.className = 'btn btn-exclude btn-sm';
    contactedTodayBtn.textContent = 'Exclure · M’a déjà écrit aujourd’hui';
    contactedTodayBtn.addEventListener('click', () => {
      excludeFromStep2(item, 'M’a déjà écrit aujourd’hui');
    });

    const otherExcludeBtn = document.createElement('button');
    otherExcludeBtn.type = 'button';
    otherExcludeBtn.className = 'btn btn-ghost btn-sm';
    otherExcludeBtn.textContent = 'Exclure (autre motif)';
    otherExcludeBtn.addEventListener('click', () => {
      state.openExcludeId = state.openExcludeId === item.id ? null : item.id;
      renderAll();
    });

    quickExcludeBar.append(contactedTodayBtn, otherExcludeBtn);
    card.append(header, meta, quickExcludeBar);

    if (state.openExcludeId === item.id) {
      const exDrawer = document.createElement('div');
      exDrawer.className = 'card-drawer';
      const exForm = document.createElement('div');
      exForm.className = 'inline-form';
      const exInput = document.createElement('input');
      exInput.type = 'text';
      exInput.maxLength = 300;
      exInput.placeholder = 'Motif d’exclusion (ex : vu en personne, déjà appelé...)';
      const exConfirm = document.createElement('button');
      exConfirm.type = 'button';
      exConfirm.className = 'btn btn-exclude btn-sm';
      exConfirm.textContent = 'Confirmer l’exclusion';
      exConfirm.addEventListener('click', () => {
        state.openExcludeId = null;
        excludeFromStep2(item, exInput.value.trim() || 'Exclu à l’étape 2');
      });
      exForm.append(exInput, exConfirm);
      exDrawer.appendChild(exForm);
      card.appendChild(exDrawer);
    }

    // 1. Relation chips
    const relBlock = document.createElement('div');
    relBlock.className = 'brief-block';
    const relLabel = document.createElement('div');
    relLabel.className = 'brief-label';
    relLabel.textContent = '1. Type de relation';
    const relChips = document.createElement('div');
    relChips.className = 'reason-chips';

    for (const [key, label] of RELATIONS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip${item.relationCategory === key ? ' chip-selected' : ''}`;
      chip.textContent = label;
      chip.addEventListener('click', () => {
        const nextVal = item.relationCategory === key ? null : key;
        saveBrief(item, { relationCategory: nextVal }, 'Relation enregistrée');
      });
      relChips.appendChild(chip);
    }
    relBlock.append(relLabel, relChips);

    // 2. Tone chips
    const toneBlock = document.createElement('div');
    toneBlock.className = 'brief-block';
    const toneLabel = document.createElement('div');
    toneLabel.className = 'brief-label';
    toneLabel.textContent = '2. Ton souhaité';
    const toneChips = document.createElement('div');
    toneChips.className = 'reason-chips';

    for (const [key, label] of TONES) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip${item.tonePreference === key ? ' chip-selected' : ''}`;
      chip.textContent = label;
      chip.addEventListener('click', () => {
        const nextVal = item.tonePreference === key ? null : key;
        saveBrief(item, { tonePreference: nextVal }, 'Ton enregistré');
      });
      toneChips.appendChild(chip);
    }
    toneBlock.append(toneLabel, toneChips);

    // 3. Specific element / free context notes
    const notesBlock = document.createElement('div');
    notesBlock.className = 'brief-block';
    const notesHead = document.createElement('div');
    notesHead.className = 'brief-head';
    const notesLabel = document.createElement('span');
    notesLabel.className = 'brief-label';
    notesLabel.textContent = '3. Élément particulier à prendre en compte';
    const saveStateSpan = document.createElement('span');
    saveStateSpan.className = 'save-indicator muted';
    saveStateSpan.textContent = item.personalizationNotes ? 'Enregistré' : '';
    notesHead.append(notesLabel, saveStateSpan);

    const textarea = document.createElement('textarea');
    textarea.className = 'notes-input';
    textarea.rows = 2;
    textarea.maxLength = 2000;
    textarea.placeholder = 'Ex : on bosse ensemble sur X, ton pro mais sympa / pas écrit depuis 6 mois, reprendre en douceur...';
    textarea.value = item.personalizationNotes || '';

    const scheduleNotesSave = () => {
      saveStateSpan.textContent = 'Enregistrement...';
      clearTimeout(state.saveTimers.get(item.id));
      state.saveTimers.set(item.id, setTimeout(() => {
        saveBrief(item, { personalizationNotes: textarea.value }, 'Consigne enregistrée', { silentRender: true })
          .then(() => { saveStateSpan.textContent = 'Enregistré ✓'; })
          .catch(() => { saveStateSpan.textContent = 'Erreur'; });
      }, 900));
    };

    textarea.addEventListener('input', scheduleNotesSave);
    textarea.addEventListener('blur', () => {
      if ((item.personalizationNotes || '') !== textarea.value.trim()) {
        clearTimeout(state.saveTimers.get(item.id));
        saveBrief(item, { personalizationNotes: textarea.value }, 'Consigne enregistrée', { silentRender: true })
          .then(() => { saveStateSpan.textContent = 'Enregistré ✓'; })
          .catch(() => { saveStateSpan.textContent = 'Erreur'; });
      }
    });

    const helpersRow = document.createElement('div');
    helpersRow.className = 'reason-chips';
    for (const helperText of NOTE_HELPERS) {
      const hBtn = document.createElement('button');
      hBtn.type = 'button';
      hBtn.className = 'chip chip-subtle';
      hBtn.textContent = `+ ${helperText}`;
      hBtn.addEventListener('click', () => {
        const current = textarea.value.trim();
        textarea.value = current ? `${current}. ${helperText}` : helperText;
        clearTimeout(state.saveTimers.get(item.id));
        saveBrief(item, { personalizationNotes: textarea.value }, 'Consigne enregistrée', { silentRender: true })
          .then(() => { saveStateSpan.textContent = 'Enregistré ✓'; });
      });
      helpersRow.appendChild(hBtn);
    }

    const notesActions = document.createElement('div');
    notesActions.className = 'brief-actions';
    const saveNoteBtn = document.createElement('button');
    saveNoteBtn.type = 'button';
    saveNoteBtn.className = 'btn btn-primary btn-sm';
    saveNoteBtn.textContent = 'Enregistrer la consigne';
    saveNoteBtn.addEventListener('click', () => {
      clearTimeout(state.saveTimers.get(item.id));
      saveBrief(item, { personalizationNotes: textarea.value }, 'Consigne enregistrée dans SQLite');
    });

    const toggleDraftBtn = document.createElement('button');
    toggleDraftBtn.type = 'button';
    toggleDraftBtn.className = 'btn btn-ghost btn-sm';
    const hasDraft = Boolean(item.draftMessage);
    const showDraft = hasDraft || state.openDraftIds.has(item.id);
    toggleDraftBtn.textContent = hasDraft ? 'Brouillon ci-dessous' : 'Écrire un message moi-même';
    if (hasDraft) toggleDraftBtn.disabled = true;
    toggleDraftBtn.addEventListener('click', () => {
      state.openDraftIds.add(item.id);
      renderAll();
    });

    notesActions.append(saveNoteBtn, toggleDraftBtn);
    notesBlock.append(notesHead, textarea, helpersRow, notesActions);

    card.append(relBlock, toneBlock, notesBlock);

    // 4. Draft & 1-by-1 Validation section
    if (showDraft) {
      card.appendChild(buildDraftValidationBlock(item));
    }

    return card;
  }

  function buildDraftValidationBlock(item) {
    const box = document.createElement('div');
    box.className = `draft-box draft-${item.messageStatus}`;

    const head = document.createElement('div');
    head.className = 'brief-head';
    const title = document.createElement('span');
    title.className = 'brief-label';
    title.textContent = item.messageStatus === 'message_approved'
      ? '4. Message personnalisé validé (prêt pour envoi ultérieur)'
      : '4. Message personnalisé proposé — revalidation 1 par 1';
    const author = document.createElement('span');
    author.className = 'muted';
    author.textContent = item.draftAuthor === 'agent' ? 'Rédigé par l’agent' : (item.draftAuthor ? 'Modifié par toi' : '');
    head.append(title, author);

    const draftInput = document.createElement('textarea');
    draftInput.className = 'draft-textarea';
    draftInput.rows = 3;
    draftInput.maxLength = 4000;
    draftInput.placeholder = 'Rédige ou ajuste le message personnalisé ici...';
    draftInput.value = item.draftMessage || item.customMessage || '';

    box.append(head, draftInput);

    if (item.messageFeedback) {
      const fb = document.createElement('div');
      fb.className = 'feedback-display';
      fb.textContent = `Demande de retouche : ${item.messageFeedback}`;
      box.appendChild(fb);
    }

    const actions = document.createElement('div');
    actions.className = 'draft-actions';

    const approveMsgBtn = document.createElement('button');
    approveMsgBtn.type = 'button';
    approveMsgBtn.className = `btn btn-approve${item.messageStatus === 'message_approved' ? ' selected' : ''}`;
    approveMsgBtn.textContent = item.messageStatus === 'message_approved' ? 'Validé ✓ (re-enregistrer)' : 'Valider ce message';
    approveMsgBtn.addEventListener('click', () => {
      messageDecision(item, { action: 'approve', finalMessage: draftInput.value }, 'Message validé et enregistré');
    });

    const reviseBtn = document.createElement('button');
    reviseBtn.type = 'button';
    reviseBtn.className = `btn btn-defer${item.messageStatus === 'revision_requested' ? ' selected' : ''}`;
    reviseBtn.textContent = 'À retravailler';
    reviseBtn.addEventListener('click', () => {
      state.openRevisionId = state.openRevisionId === item.id ? null : item.id;
      renderAll();
    });

    actions.append(approveMsgBtn, reviseBtn);

    if (item.messageStatus === 'message_approved') {
      const unapproveBtn = document.createElement('button');
      unapproveBtn.type = 'button';
      unapproveBtn.className = 'btn btn-ghost btn-sm';
      unapproveBtn.textContent = 'Retirer la validation';
      unapproveBtn.addEventListener('click', () => {
        messageDecision(item, { action: 'unapprove' }, 'Validation retirée');
      });
      actions.appendChild(unapproveBtn);
    }

    box.appendChild(actions);

    if (state.openRevisionId === item.id) {
      const revBox = document.createElement('div');
      revBox.className = 'card-drawer';

      const chips = document.createElement('div');
      chips.className = 'reason-chips';
      for (const chipText of REVISION_CHIPS) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'chip';
        chip.textContent = chipText;
        chip.addEventListener('click', () => {
          state.openRevisionId = null;
          messageDecision(item, { action: 'request_revision', feedback: chipText }, 'Retouche demandée');
        });
        chips.appendChild(chip);
      }

      const form = document.createElement('div');
      form.className = 'inline-form';
      const fbInput = document.createElement('input');
      fbInput.type = 'text';
      fbInput.maxLength = 1000;
      fbInput.placeholder = 'Précise ce que tu veux changer...';
      fbInput.value = item.messageFeedback || '';

      const sendFbBtn = document.createElement('button');
      sendFbBtn.type = 'button';
      sendFbBtn.className = 'btn btn-defer btn-sm';
      sendFbBtn.textContent = 'Envoyer la retouche';
      sendFbBtn.addEventListener('click', () => {
        state.openRevisionId = null;
        messageDecision(item, { action: 'request_revision', feedback: fbInput.value.trim() || null }, 'Retouche enregistrée');
      });

      form.append(fbInput, sendFbBtn);
      revBox.append(chips, form);
      box.appendChild(revBox);
    }

    return box;
  }

  async function excludeFromStep2(item, reason) {
    try {
      clearTimeout(state.saveTimers.get(item.id));
      await api(`/api/recipients/${item.id}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'excluded', reason })
      });
      state.lastExcluded = {
        id: item.id,
        displayName: item.displayName || `Contact #${item.sourceOrder}`,
        reason
      };
      state.openExcludeId = null;
      await loadPersonalization();
      showToast(`Exclu (${reason}) · enregistré dans SQLite`);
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
      await loadPersonalization();
      showToast(`« ${entry.displayName} » remis dans les contacts approuvés.`);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function saveBrief(item, patch, toastText, { silentRender = false } = {}) {
    try {
      const res = await api(`/api/recipients/${item.id}/brief`, {
        method: 'POST',
        body: JSON.stringify(patch)
      });
      if (res.item) Object.assign(item, res.item);
      if (res.counts) state.counts = res.counts;
      if (silentRender) {
        renderHeaderAndKpis();
        const badge = els.contactList.querySelector(`[data-id="${item.id}"] .badge[class*="badge-msg-"]`);
        if (badge && res.item) {
          badge.className = `badge badge-msg-${res.item.messageStatus}`;
          badge.textContent = MESSAGE_STATUS_LABELS[res.item.messageStatus] || res.item.messageStatus;
        }
      } else {
        renderAll();
      }
      if (toastText) showToast(toastText);
    } catch (err) {
      showToast(err.message);
      throw err;
    }
  }

  async function messageDecision(item, payload, toastText) {
    try {
      const res = await api(`/api/recipients/${item.id}/message-decision`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      if (res.item) Object.assign(item, res.item);
      if (res.counts) state.counts = res.counts;
      renderAll();
      showToast(toastText);
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderAll() {
    renderHeaderAndKpis();
    const list = filteredItems();
    renderPager(list);
    renderContacts(list);
  }

  async function loadPersonalization() {
    const data = await api('/api/personalization');
    state.allItems = data.items || [];
    state.counts = data.counts || null;
    renderAll();
  }

  // Event listeners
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
      await loadPersonalization();
      showToast('Appareil autorisé.');
    } catch (err) {
      els.unlockError.textContent = err.message;
      els.unlockError.classList.remove('hidden');
    }
  });

  els.refreshBtn.addEventListener('click', () => {
    loadPersonalization().then(() => showToast('Synchronisé depuis SQLite.')).catch(() => {});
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

  for (const pill of els.statusFilterPills.querySelectorAll('.pill')) {
    pill.addEventListener('click', () => {
      for (const p of els.statusFilterPills.querySelectorAll('.pill')) p.classList.remove('active');
      pill.classList.add('active');
      state.statusFilter = pill.dataset.status;
      state.pageNumber = 1;
      renderAll();
    });
  }

  els.searchInput.addEventListener('input', () => {
    state.searchQuery = els.searchInput.value;
    els.clearSearchBtn.classList.toggle('hidden', !state.searchQuery.trim());
    state.pageNumber = 1;
    renderAll();
  });

  els.clearSearchBtn.addEventListener('click', () => {
    els.searchInput.value = '';
    state.searchQuery = '';
    els.clearSearchBtn.classList.add('hidden');
    state.pageNumber = 1;
    renderAll();
  });

  els.prevPageBtn.addEventListener('click', () => {
    if (state.pageNumber > 1) {
      state.pageNumber--;
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  els.nextPageBtn.addEventListener('click', () => {
    const pages = totalPages(filteredItems());
    if (state.pageNumber < pages) {
      state.pageNumber++;
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      loadPersonalization().catch(() => {});
    }
  });

  (async function init() {
    try {
      const auth = await api('/api/auth/status');
      if (auth.authenticated) {
        showAppView();
        await loadPersonalization();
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
