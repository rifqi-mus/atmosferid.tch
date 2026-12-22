(() => {
  'use strict';

  const STORAGE_KEY = 'atmosferid_portal_state_v2';
  const SpeechRecognitionAPI = window.SpeechRecognition || window.webkitSpeechRecognition || null;

  const DEFAULT_SESSION = () => ({
    id: crypto.randomUUID ? crypto.randomUUID() : 'sess-' + Date.now(),
    nama_pic: '',
    kontak_pic: '',
    nama_bisnis: '',
    industri: '',
    tujuan_website: '',
    fitur_utama: [],
    gaya_visual: '',
    warna_dominan: '#2563eb',
    status_syarat: false,
    status_generate: 'draft',
    demo_url: '#/demo',
    created_at: new Date().toISOString()
  });

  const DEFAULT_MESSAGES = () => ([
    {
      id: 'msg-init-1',
      sender: 'ai',
      input_mode: 'text',
      message: 'Halo! Saya AI Project Consultant atmosferid (Simulasi). Ketuk tombol Mic di bawah untuk bercerita tentang website yang Anda butuhkan, atau ketik langsung. Setelah informasi lengkap, tombol Generate akan aktif.',
      created_at: new Date().toISOString()
    }
  ]);

  let state = loadState();
  let isOffline = !window.db;
  let activeRecognition = null;
  let activeMicTarget = null;
  let revisionMode = false;
  let currentRevTarget = null;
  let isGenerating = false;

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          session: { ...DEFAULT_SESSION(), ...(parsed.session || {}) },
          messages: Array.isArray(parsed.messages) && parsed.messages.length ? parsed.messages : DEFAULT_MESSAGES(),
          revisions: Array.isArray(parsed.revisions) ? parsed.revisions : []
        };
      }
    } catch {
      // Abaikan error localStorage korup
    }
    return {
      session: DEFAULT_SESSION(),
      messages: DEFAULT_MESSAGES(),
      revisions: []
    };
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Abaikan jika quota penuh
    }
  }

  // ===== Util DOM & UI =====
  const $ = (id) => document.getElementById(id);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function toast(pesan, jenis = 'info') {
    const container = $('toast-container');
    if (!container) return;
    const map = {
      success: 'alert-success',
      error: 'alert-error',
      warning: 'alert-warning',
      info: 'alert-info'
    };
    const item = el('div', `alert ${map[jenis] || 'alert-info'} shadow-md text-sm py-2.5 px-3 max-w-xs`, pesan);
    container.appendChild(item);
    setTimeout(() => item.remove(), 3500);
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function updateModeBadge() {
    const badge = $('mode-badge');
    if (!badge) return;
    badge.replaceChildren();
    if (isOffline) {
      badge.className = 'badge badge-warning badge-sm gap-1';
      const icon = el('i');
      icon.setAttribute('data-lucide', 'wifi-off');
      icon.className = 'w-3 h-3';
      badge.append(icon, document.createTextNode('Mode offline'));
    } else {
      badge.className = 'badge badge-success badge-sm gap-1';
      const icon = el('i');
      icon.setAttribute('data-lucide', 'cloud');
      icon.className = 'w-3 h-3';
      badge.append(icon, document.createTextNode('Supabase aktif'));
    }
    refreshIcons();
  }

  // ===== Helper Supabase (dengan AbortSignal & fallback offline) =====
  async function jalankan(query) {
    const { data, error } = await query.abortSignal(AbortSignal.timeout(8000));
    if (error) throw error;
    return data;
  }

  async function syncSessionToDb() {
    if (!window.db) return false;
    try {
      const payload = {
        id: state.session.id,
        nama_pic: state.session.nama_pic || '-',
        kontak_pic: state.session.kontak_pic || '-',
        nama_bisnis: state.session.nama_bisnis || '-',
        industri: state.session.industri || '-',
        tujuan_website: state.session.tujuan_website || '-',
        fitur_utama: state.session.fitur_utama || [],
        gaya_visual: `${state.session.gaya_visual || '-'} (${state.session.warna_dominan || '#2563eb'})`,
        status_syarat: Boolean(state.session.status_syarat),
        status_generate: state.session.status_generate || 'draft',
        demo_url: state.session.demo_url || '#/demo'
      };
      await jalankan(window.db.from('client_sessions').upsert(payload).select());
      isOffline = false;
      updateModeBadge();
      return true;
    } catch (e) {
      console.warn('Supabase sync session gagal, lanjut mode offline:', e);
      isOffline = true;
      updateModeBadge();
      return false;
    }
  }

  async function syncMessageToDb(msg) {
    if (!window.db) return false;
    try {
      await jalankan(window.db.from('chat_messages').insert({
        session_id: state.session.id,
        sender: msg.sender,
        input_mode: msg.input_mode,
        message: msg.message
      }).select());
      return true;
    } catch (e) {
      console.warn('Supabase insert message gagal:', e);
      return false;
    }
  }

  async function syncRevisionToDb(rev) {
    if (!window.db) return false;
    try {
      await jalankan(window.db.from('revision_requests').insert({
        session_id: state.session.id,
        target_selector: rev.target_selector,
        target_label: rev.target_label,
        instruction: rev.instruction,
        status: rev.status || 'pending'
      }).select());
      return true;
    } catch (e) {
      console.warn('Supabase insert revision gagal:', e);
      return false;
    }
  }

  // ===== Validasi 5 Syarat Wajib (Berjalan di Belakang Layar) =====
  function evaluateRequirements() {
    const s = state.session;
    const checks = [
      { key: 'identitas', label: 'Identitas Bisnis & Industri', done: Boolean(s.nama_bisnis.trim() && s.industri.trim()) },
      { key: 'tujuan', label: 'Tujuan Utama Website', done: Boolean(s.tujuan_website.trim()) },
      { key: 'fitur', label: 'Fitur Interaktif Utama', done: Array.isArray(s.fitur_utama) && s.fitur_utama.length > 0 },
      { key: 'gaya', label: 'Gaya Visual & Warna', done: Boolean(s.gaya_visual.trim()) },
      { key: 'pic', label: 'Kontak PIC (Nama & WA/Email)', done: Boolean(s.nama_pic.trim() && s.kontak_pic.trim()) }
    ];
    const score = checks.filter((c) => c.done).length;
    const missing = checks.filter((c) => !c.done).map((c) => c.label);
    const allComplete = score === 5;
    s.status_syarat = allComplete;
    return { checks, score, missing, allComplete };
  }

  function renderChecklist() {
    const { checks, score, missing, allComplete } = evaluateRequirements();
    $('checklist-score').textContent = `${score} / 5`;
    $('checklist-progress').value = score;

    const list = $('checklist-items');
    list.replaceChildren();
    for (const item of checks) {
      list.appendChild(el('li', '', `${item.done ? '[OK]' : '[--]'} ${item.label}`));
    }

    const hint = $('hidden-gate-hint');
    const btnGen = $('btn-generate-demo');
    if (allComplete) {
      hint.textContent = 'Semua syarat lengkap! Tekan Generate untuk memproses demo.';
      hint.className = 'text-success font-medium';
      btnGen.disabled = isGenerating;
    } else {
      hint.textContent = `Menunggu ${missing.length} info wajib lagi sebelum generate.`;
      hint.className = 'opacity-65';
      btnGen.disabled = true;
    }
    $('gate-warning').textContent = missing.join(', ');
    refreshIcons();
  }

  // ===== Ekstraksi Otomatis & Balasan AI Consultant (Simulasi) =====
  function extractFromText(text) {
    const lower = text.toLowerCase();
    const s = state.session;

    if (!s.nama_bisnis) {
      const m = text.match(/(?:untuk|brand|usaha|bisnis|toko|nama)\s+([A-Z][A-Za-z0-9\s]{2,30})/);
      if (m && m[1]) s.nama_bisnis = m[1].trim().replace(/[.,!?]+$/, '');
    }

    if (!s.tujuan_website) {
      if (lower.includes('toko online') || lower.includes('katalog')) {
        s.tujuan_website = 'Katalog produk & pemesanan online';
      } else if (lower.includes('reservasi') || lower.includes('booking')) {
        s.tujuan_website = 'Reservasi & booking online';
      } else if (lower.includes('company profile') || lower.includes('profil')) {
        s.tujuan_website = 'Company profile & portofolio';
      } else if (lower.includes('landing page') || lower.includes('kampanye')) {
        s.tujuan_website = 'Landing page kampanye promosi';
      }
    }

    if (!s.industri) {
      if (lower.includes('kopi') || lower.includes('kafe') || lower.includes('kuliner') || lower.includes('resto')) {
        s.industri = 'Kuliner & Kafe';
      } else if (lower.includes('klinik') || lower.includes('sehat') || lower.includes('apotek')) {
        s.industri = 'Kesehatan & Klinik';
      } else if (lower.includes('fashion') || lower.includes('baju') || lower.includes('toko')) {
        s.industri = 'Retail & Fashion';
      } else if (lower.includes('jasa') || lower.includes('agency') || lower.includes('studio')) {
        s.industri = 'Jasa & Agensi';
      }
    }

    if (!s.fitur_utama || s.fitur_utama.length === 0) {
      const detected = [];
      if (lower.includes('filter')) detected.push('Filter kategori');
      if (lower.includes('reservasi') || lower.includes('booking')) detected.push('Form booking online');
      if (lower.includes('keranjang') || lower.includes('cart')) detected.push('Keranjang belanja simulasi');
      if (lower.includes('wa') || lower.includes('whatsapp') || lower.includes('kontak')) detected.push('Tombol kontak cepat');
      if (detected.length) s.fitur_utama = detected.slice(0, 3);
    }

    if (!s.gaya_visual) {
      if (lower.includes('minimalis')) s.gaya_visual = 'Minimalis modern';
      else if (lower.includes('elegan')) s.gaya_visual = 'Elegan profesional';
      else if (lower.includes('ceria') || lower.includes('hangat')) s.gaya_visual = 'Ceria & hangat';
      else if (lower.includes('futuristik') || lower.includes('teknologi')) s.gaya_visual = 'Teknologi futuristik';
    }

    const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const phoneMatch = text.match(/08[0-9\-]{8,14}/);
    if (!s.kontak_pic && (emailMatch || phoneMatch)) {
      s.kontak_pic = emailMatch ? emailMatch[0] : phoneMatch[0];
    }
    if (!s.nama_pic) {
      const picMatch = text.match(/(?:saya|nama saya|pic)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/i);
      if (picMatch && picMatch[1]) s.nama_pic = picMatch[1].trim();
    }
  }

  function buildAiReply() {
    const { missing } = evaluateRequirements();
    if (missing.length === 0) {
      return 'Mantap! Semua informasi wajib sudah lengkap. Silakan tekan tombol hijau "Generate Website Demo" di bawah agar AI Agent mulai memproses website demo Anda.';
    }
    const nextAsk = missing.slice(0, 2);
    return `Oke, saya catat (Simulasi). Sebelum saya generate website demonya, boleh sebutkan: ${nextAsk.join(' dan ')}?`;
  }

  function renderMessages() {
    const box = $('chat-messages');
    box.replaceChildren();
    for (const m of state.messages) {
      const isClient = m.sender === 'client';
      const wrap = el('div', `chat ${isClient ? 'chat-end' : 'chat-start'}`);
      const header = el('div', 'chat-header text-xs opacity-60 mb-0.5 flex items-center gap-1');
      header.textContent = isClient ? 'Anda' : 'atmosferid AI (Simulasi)';
      if (isClient && m.input_mode === 'voice') {
        header.appendChild(el('span', 'badge badge-xs badge-info ml-1', 'Voice'));
      }
      const bubble = el('div', `chat-bubble text-sm whitespace-pre-wrap break-words max-w-[85%] ${isClient ? 'chat-bubble-primary' : 'bg-base-200 text-base-content'}`, m.message);
      wrap.append(header, bubble);
      box.appendChild(wrap);
    }
    refreshIcons();
  }

  async function addChatMessage(sender, message, inputMode = 'text') {
    const msg = {
      id: crypto.randomUUID ? crypto.randomUUID() : 'msg-' + Date.now() + Math.random(),
      sender,
      input_mode: inputMode,
      message,
      created_at: new Date().toISOString()
    };
    state.messages.push(msg);
    saveState();
    renderMessages();
    await syncMessageToDb(msg);
  }

  // ===== Pipeline AI Agent (Simulasi dengan Log Langsung & Auto-Redirect ke Demo) =====
  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function appendAgentLog(prefix, message) {
    const output = $('agent-log-output');
    const line = el('div', 'leading-relaxed');
    const time = new Date().toLocaleTimeString('id-ID', { hour12: false });
    line.textContent = `[${time}] ${prefix} ${message}`;
    output.appendChild(line);
    output.scrollTop = output.scrollHeight;
  }

  async function runAgentPipeline() {
    if (isGenerating) return;
    const { allComplete, missing } = evaluateRequirements();
    if (!allComplete) {
      toast(`Lengkapi dulu: ${missing[0]}`, 'warning');
      return;
    }

    isGenerating = true;
    const btnGen = $('btn-generate-demo');
    btnGen.disabled = true;

    const panel = $('agent-log-panel');
    const output = $('agent-log-output');
    const statusBadge = $('agent-log-status');
    const linkWrap = $('agent-demo-link-wrap');

    panel.classList.remove('hidden');
    linkWrap.classList.add('hidden');
    output.replaceChildren();
    statusBadge.className = 'badge badge-info badge-sm';
    statusBadge.textContent = 'Memproses...';

    const s = state.session;
    s.status_generate = 'processing';
    saveState();

    const steps = [
      { tag: '[1/6 arsitektur]', msg: `Menyusun blueprint MVP untuk "${s.nama_bisnis}" (${s.industri})...` },
      { tag: '[2/6 database]', msg: `Menyiapkan skema tabel Supabase & fallback localStorage...` },
      { tag: '[3/6 frontend]', msg: `Membangun tampilan "${s.gaya_visual}" dengan warna dominan ${s.warna_dominan}...` },
      { tag: '[4/6 backend]', msg: `Menghubungkan fitur: ${(s.fitur_utama || []).join(', ')} + Widget Revisi Online...` },
      { tag: '[5/6 debug]', msg: `Memvalidasi struktur komponen & aksesibilitas mobile-first...` },
      { tag: '[6/6 deploy]', msg: `Website demo siap! Tautan aktif: #/demo` }
    ];

    let remoteDemoUrl = null;
    if (window.FUNCTIONS_BASE_URL) {
      appendAgentLog('[edge]', `Menghubungi Supabase Edge Function: ${window.FUNCTIONS_BASE_URL}/generate`);
      try {
        const res = await fetch(`${window.FUNCTIONS_BASE_URL}/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session: s,
            revision_queue: state.revisions
          }),
          signal: AbortSignal.timeout(25000)
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.logs)) {
            for (const line of data.logs) appendAgentLog('', line);
          }
          if (data.demo_url) {
            remoteDemoUrl = data.demo_url;
            s.demo_url = data.demo_url;
          }
        } else {
          appendAgentLog('[fallback]', `Edge Function mengembalikan HTTP ${res.status}. Lanjut ke mode simulasi lokal.`);
        }
      } catch (e) {
        console.warn('Edge function /generate belum terjangkau:', e);
        appendAgentLog('[fallback]', 'Edge Function /generate belum terjangkau. Lanjut ke mode simulasi lokal.');
      }
    }

    if (!remoteDemoUrl) {
      for (const step of steps) {
        appendAgentLog(step.tag, step.msg);
        await wait(350);
      }
    }

    s.status_generate = 'ready';
    saveState();
    await syncSessionToDb();

    const demoLink = $('agent-demo-link');
    if (remoteDemoUrl) {
      demoLink.href = remoteDemoUrl;
      demoLink.target = '_blank';
      demoLink.rel = 'noopener noreferrer';
      demoLink.textContent = 'Buka Website Demo (GitHub Pages)';
    } else {
      demoLink.href = '#/demo';
      demoLink.removeAttribute('target');
    }

    statusBadge.className = 'badge badge-success badge-sm';
    statusBadge.textContent = 'Selesai';
    linkWrap.classList.remove('hidden');
    isGenerating = false;
    renderChecklist();
    toast(
      remoteDemoUrl
        ? 'Website demo berhasil di-commit ke GitHub Pages! Tautan siap dibuka.'
        : 'Website demo siap diuji (Mode simulasi lokal)!',
      'success'
    );

    await wait(900);
    if (!remoteDemoUrl) {
      location.hash = '#/demo';
    }
  }

  // ===== Web Speech API (Mic id-ID, Default Input) =====
  function setupMicHint() {
    const hint = $('mic-support-hint');
    if (!SpeechRecognitionAPI) {
      hint.textContent = 'Browser tidak mendukung Web Speech API — gunakan input ketik di bawah.';
      $('btn-mic-chat').disabled = true;
      $('btn-mic-revision').disabled = true;
    }
  }

  function toggleMic(targetInputId, buttonId, statusId) {
    if (!SpeechRecognitionAPI) {
      toast('Browser Anda tidak mendukung input suara. Silakan ketik manual.', 'warning');
      return;
    }
    if (activeRecognition && activeMicTarget === buttonId) {
      activeRecognition.stop();
      return;
    }
    if (activeRecognition) activeRecognition.stop();

    const rec = new SpeechRecognitionAPI();
    rec.lang = 'id-ID';
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    const btn = $(buttonId);
    const status = statusId ? $(statusId) : null;
    activeRecognition = rec;
    activeMicTarget = buttonId;

    rec.onstart = () => {
      btn.classList.add('mic-recording');
      if (status) status.classList.remove('hidden');
    };

    rec.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      const input = $(targetInputId);
      if (transcript && input) {
        input.value = input.value ? `${input.value.trim()} ${transcript}` : transcript;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        toast('Suara berhasil diubah menjadi teks.', 'success');
      }
    };

    rec.onerror = (event) => {
      const msg = event.error === 'not-allowed'
        ? 'Izin mikrofon ditolak. Aktifkan izin mic di browser.'
        : 'Gagal menangkap suara. Silakan coba lagi atau ketik manual.';
      toast(msg, 'warning');
    };

    rec.onend = () => {
      btn.classList.remove('mic-recording');
      if (status) status.classList.add('hidden');
      activeRecognition = null;
      activeMicTarget = null;
    };

    try {
      rec.start();
    } catch {
      btn.classList.remove('mic-recording');
      if (status) status.classList.add('hidden');
    }
  }

  // ===== Render Website Demo (#/demo) =====
  function renderDemo() {
    const s = state.session;
    const canvas = $('demo-canvas');
    canvas.replaceChildren();

    const color = s.warna_dominan || '#2563eb';
    const business = s.nama_bisnis || 'Contoh Brand Anda';
    const industry = s.industri || 'Usaha & Layanan';
    const purpose = s.tujuan_website || 'Katalog produk dan layanan interaktif';
    const style = s.gaya_visual || 'Minimalis modern';
    const features = s.fitur_utama && s.fitur_utama.length
      ? s.fitur_utama
      : ['Filter kategori', 'Form reservasi simulasi', 'Info kontak cepat'];

    const header = el('header', 'px-5 py-4 border-b border-base-200 flex items-center justify-between gap-3 bg-base-100');
    header.id = 'demo-header';
    header.setAttribute('data-revisable', 'true');
    header.setAttribute('data-label', 'Header Website');

    const brand = el('div', 'flex items-center gap-2 font-bold text-base sm:text-lg');
    const dot = el('span', 'w-3 h-3 rounded-full shrink-0');
    dot.style.backgroundColor = color;
    brand.append(dot, el('span', '', business));

    const navRight = el('div', 'flex items-center gap-2');
    navRight.appendChild(el('span', 'badge badge-ghost badge-sm hidden sm:inline-flex', industry));
    const ctaTop = el('button', 'btn btn-sm text-white border-0', 'Hubungi Kami (Simulasi)');
    ctaTop.type = 'button';
    ctaTop.id = 'demo-cta-top';
    ctaTop.style.backgroundColor = color;
    ctaTop.setAttribute('data-revisable', 'true');
    ctaTop.setAttribute('data-label', 'Tombol Kontak Header');
    ctaTop.addEventListener('click', (e) => {
      if (revisionMode) return;
      e.stopPropagation();
      toast('Simulasi: membuka WhatsApp/Email PIC ' + (s.nama_pic || 'klien'), 'info');
    });
    navRight.appendChild(ctaTop);
    header.append(brand, navRight);

    const hero = el('section', 'px-5 py-10 sm:py-14 text-center space-y-4');
    hero.id = 'demo-hero';
    hero.setAttribute('data-revisable', 'true');
    hero.setAttribute('data-label', 'Hero Section');
    hero.style.background = `linear-gradient(135deg, ${color}18 0%, transparent 70%)`;

    hero.appendChild(el('span', 'badge badge-outline badge-sm', `Gaya: ${style} · Data contoh`));
    hero.appendChild(el('h2', 'text-2xl sm:text-4xl font-extrabold tracking-tight max-w-2xl mx-auto', business));
    hero.appendChild(el('p', 'text-sm sm:text-base opacity-80 max-w-xl mx-auto', purpose));

    const heroActions = el('div', 'flex flex-wrap justify-center gap-2 pt-2');
    const btnMain = el('button', 'btn text-white border-0 gap-2 min-h-[44px]', 'Mulai Jelajahi (Simulasi)');
    btnMain.type = 'button';
    btnMain.id = 'demo-hero-cta';
    btnMain.style.backgroundColor = color;
    btnMain.setAttribute('data-revisable', 'true');
    btnMain.setAttribute('data-label', 'Tombol Utama Hero');
    btnMain.addEventListener('click', (e) => {
      if (revisionMode) return;
      e.stopPropagation();
      toast('Simulasi interaksi utama demo berjalan.', 'success');
    });
    heroActions.appendChild(btnMain);
    hero.appendChild(heroActions);

    const featSection = el('section', 'px-5 py-8 space-y-4 border-t border-base-200');
    featSection.id = 'demo-features';
    featSection.setAttribute('data-revisable', 'true');
    featSection.setAttribute('data-label', 'Bagian Fitur Utama');

    featSection.appendChild(el('h3', 'text-lg sm:text-xl font-bold text-center', 'Fitur Interaktif Pilihan'));
    const grid = el('div', 'grid grid-cols-1 md:grid-cols-3 gap-3');
    features.forEach((f, idx) => {
      const card = el('article', 'card bg-base-100 card-border shadow-sm');
      card.id = `demo-feature-card-${idx + 1}`;
      card.setAttribute('data-revisable', 'true');
      card.setAttribute('data-label', `Kartu Fitur ${idx + 1}`);
      const body = el('div', 'card-body p-4 gap-2');
      body.appendChild(el('span', 'badge badge-sm badge-soft badge-primary', `Fitur ${idx + 1}`));
      body.appendChild(el('h4', 'font-bold text-base', f));
      body.appendChild(el('p', 'text-xs opacity-75', `Simulasi tampilan interaktif "${f}" untuk bisnis ${business}.`));
      const testBtn = el('button', 'btn btn-xs btn-outline mt-1 w-fit', 'Coba Fitur (Simulasi)');
      testBtn.type = 'button';
      testBtn.addEventListener('click', (e) => {
        if (revisionMode) return;
        e.stopPropagation();
        toast(`Simulasi fitur "${f}" aktif.`, 'info');
      });
      body.appendChild(testBtn);
      card.appendChild(body);
      grid.appendChild(card);
    });
    featSection.appendChild(grid);

    const footer = el('footer', 'px-5 py-6 bg-base-200/70 border-t border-base-300 text-center text-xs opacity-80 space-y-1');
    footer.id = 'demo-footer';
    footer.setAttribute('data-revisable', 'true');
    footer.setAttribute('data-label', 'Footer Website');
    footer.appendChild(el('div', 'font-semibold', `${business} — ${industry}`));
    footer.appendChild(el('div', '', `PIC: ${s.nama_pic || 'Contoh PIC'} · Kontak: ${s.kontak_pic || '0800-0000-0001'}`));
    footer.appendChild(el('div', 'opacity-70', 'Dibuat dengan Portal AI Builder Generator atmosferid · Data contoh'));

    canvas.append(header, hero, featSection, footer);

    $('demo-status-label').textContent = s.status_generate === 'ready'
      ? `Demo siap untuk ${business}`
      : 'Pratinjau sementara';
    refreshIcons();
  }

  // ===== Widget Mode Revisi Online =====
  function setRevisionMode(active) {
    revisionMode = active;
    document.body.classList.toggle('revision-mode-active', active);
    $('revision-banner').classList.toggle('hidden', !active);
    const btn = $('btn-toggle-revision');
    btn.classList.toggle('is-active', active);
    btn.querySelector('span').textContent = active ? 'Keluar Revisi' : 'Revisi';
    updateBatchBadges();
  }

  function buildSelector(node) {
    if (node.id) return `#${node.id}`;
    return node.tagName.toLowerCase();
  }

  function openRevisionModal(target) {
    const label = target.getAttribute('data-label') || target.tagName;
    const selector = buildSelector(target);
    const snippet = (target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    currentRevTarget = { target_selector: selector, target_label: label };

    $('rev-target-label').textContent = label;
    $('rev-target-selector').textContent = selector;
    $('rev-target-snippet').textContent = snippet || '(tanpa teks)';
    $('rev-instruction').value = '';
    $('rev-error').classList.add('hidden');
    $('btn-save-batch').disabled = true;
    $('btn-submit-revision').disabled = true;

    const modal = $('revision-modal');
    if (typeof modal.showModal === 'function') modal.showModal();
  }

  async function saveRevision(andGoToList) {
    const instruction = $('rev-instruction').value.trim();
    if (!currentRevTarget) return;
    if (!instruction) {
      $('rev-error').textContent = 'Instruksi / penjelasan revisi wajib diisi.';
      $('rev-error').classList.remove('hidden');
      return;
    }

    const rev = {
      id: crypto.randomUUID ? crypto.randomUUID() : 'rev-' + Date.now(),
      session_id: state.session.id,
      target_selector: currentRevTarget.target_selector,
      target_label: currentRevTarget.target_label,
      instruction,
      status: 'pending',
      created_at: new Date().toISOString()
    };

    state.revisions.unshift(rev);
    saveState();
    await syncRevisionToDb(rev);
    updateBatchBadges();
    renderRevisionsAndPayload();

    $('revision-modal').close();
    toast(andGoToList ? 'Revisi dikirim ke antrean AI Agent (Simulasi).' : 'Titik revisi ditambahkan ke batch.', 'success');

    if (andGoToList) {
      setRevisionMode(false);
      location.hash = '#/revisi';
    }
  }

  function updateBatchBadges() {
    const count = state.revisions.length;
    $('batch-count-badge').textContent = `${count} titik`;
    const navBadge = $('nav-rev-badge');
    if (count > 0) {
      navBadge.textContent = String(count);
      navBadge.classList.remove('hidden');
    } else {
      navBadge.classList.add('hidden');
    }
  }

  // ===== Render Antrean Revisi & Payload JSON (#/revisi) =====
  function renderRevisionsAndPayload() {
    const list = $('revision-list');
    list.replaceChildren();

    if (!state.revisions.length) {
      const empty = el('div', 'text-center py-8 text-sm opacity-65 space-y-2');
      empty.appendChild(el('p', '', 'Belum ada revisi yang dikirim.'));
      empty.appendChild(el('p', 'text-xs', 'Buka halaman Demo, tekan tombol mengambang Revisi, lalu klik bagian website yang ingin diubah.'));
      list.appendChild(empty);
    } else {
      for (const r of state.revisions) {
        const item = el('div', 'border border-base-300 rounded-xl p-3 space-y-1.5 bg-base-100');
        const top = el('div', 'flex items-center justify-between gap-2');
        top.appendChild(el('div', 'font-semibold text-sm', r.target_label));
        const stColor = r.status === 'resolved' ? 'badge-success' : r.status === 'in_progress' ? 'badge-info' : 'badge-warning';
        top.appendChild(el('span', `badge badge-xs ${stColor}`, r.status));
        item.appendChild(top);
        item.appendChild(el('code', 'text-xs opacity-65 block', r.target_selector));
        item.appendChild(el('p', 'text-sm whitespace-pre-wrap break-words', r.instruction));
        list.appendChild(item);
      }
    }

    const payloadObj = {
      session: {
        id: state.session.id,
        nama_bisnis: state.session.nama_bisnis,
        industri: state.session.industri,
        tujuan_website: state.session.tujuan_website,
        fitur_utama: state.session.fitur_utama,
        gaya_visual: `${state.session.gaya_visual} (${state.session.warna_dominan})`,
        nama_pic: state.session.nama_pic,
        kontak_pic: state.session.kontak_pic,
        status_syarat: state.session.status_syarat,
        status_generate: state.session.status_generate
      },
      revision_queue: state.revisions.map((r) => ({
        target_selector: r.target_selector,
        target_label: r.target_label,
        instruction: r.instruction,
        status: r.status
      })),
      pipeline: ['arsitektur', 'database', 'frontend', 'backend', 'debug', 'deploy']
    };
    $('payload-preview').textContent = JSON.stringify(payloadObj, null, 2);
    updateBatchBadges();
    refreshIcons();
  }

  // ===== Routing Hash =====
  function handleRoute() {
    const raw = location.hash || '#/grabbing';
    const route = raw.replace(/^#\/?/, '') || 'grabbing';
    const views = ['grabbing', 'demo', 'revisi'];
    const active = views.includes(route) ? route : 'grabbing';

    for (const v of views) {
      $(`view-${v}`).classList.toggle('hidden', v !== active);
    }

    document.querySelectorAll('[data-nav]').forEach((link) => {
      const targetNav = link.getAttribute('data-nav');
      const isMatch = targetNav === active || (active === 'demo' && targetNav === 'revisi');
      link.classList.toggle('btn-active', isMatch && link.classList.contains('btn'));
      link.classList.toggle('dock-active', isMatch && !link.classList.contains('btn'));
    });

    $('btn-toggle-revision').classList.toggle('hidden', active !== 'demo');
    if (active !== 'demo' && revisionMode) setRevisionMode(false);

    if (active === 'demo') renderDemo();
    if (active === 'revisi') renderRevisionsAndPayload();
    refreshIcons();
  }

  // ===== Event Listeners =====
  function bindEvents() {
    window.addEventListener('hashchange', handleRoute);

    $('btn-mic-chat').addEventListener('click', () => {
      toggleMic('chat-input', 'btn-mic-chat', 'voice-status');
    });

    $('chat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('chat-input');
      const text = input.value.trim();
      const err = $('chat-error');
      if (!text) {
        err.textContent = 'Pesan tidak boleh kosong.';
        err.classList.remove('hidden');
        return;
      }
      err.classList.add('hidden');
      const usedVoice = Boolean(activeMicTarget === 'btn-mic-chat');
      input.value = '';

      await addChatMessage('client', text, usedVoice ? 'voice' : 'text');

      let aiReply = null;
      if (window.FUNCTIONS_BASE_URL) {
        try {
          const res = await fetch(`${window.FUNCTIONS_BASE_URL}/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              session_id: state.session.id,
              message: text,
              input_mode: usedVoice ? 'voice' : 'text',
              current_session: state.session
            }),
            signal: AbortSignal.timeout(12000)
          });
          if (res.ok) {
            const data = await res.json();
            if (data.extracted_session && typeof data.extracted_session === 'object') {
              const ex = data.extracted_session;
              for (const k of ['nama_bisnis', 'industri', 'tujuan_website', 'gaya_visual', 'warna_dominan', 'nama_pic', 'kontak_pic']) {
                if (ex[k] && String(ex[k]).trim()) state.session[k] = String(ex[k]).trim();
              }
              if (Array.isArray(ex.fitur_utama) && ex.fitur_utama.length > 0) {
                state.session.fitur_utama = ex.fitur_utama.slice(0, 3);
              }
            }
            if (data.reply) aiReply = String(data.reply);
          }
        } catch (errChat) {
          console.warn('Edge function /chat belum terjangkau, fallback lokal:', errChat);
        }
      }

      if (!aiReply) {
        extractFromText(text);
        aiReply = buildAiReply();
      }

      saveState();
      renderChecklist();
      await addChatMessage('ai', aiReply, 'text');
    });

    $('btn-fill-example').addEventListener('click', async () => {
      state.session = {
        ...state.session,
        nama_bisnis: 'Kopi Senja Nusantara',
        industri: 'Kuliner & Kafe',
        tujuan_website: 'Katalog menu dan reservasi meja online',
        fitur_utama: ['Filter kategori menu', 'Form reservasi meja', 'Info lokasi & jam buka'],
        gaya_visual: 'Ceria & hangat',
        warna_dominan: '#b45309',
        nama_pic: 'Contoh Budi Santoso',
        kontak_pic: '0800-0000-0001',
        status_syarat: true
      };
      saveState();
      await addChatMessage('client', 'Saya mau buat website katalog dan reservasi untuk Kopi Senja Nusantara, gaya ceria & hangat. Nama saya Budi, WA 0800-0000-0001.', 'voice');
      renderChecklist();
      await addChatMessage('ai', buildAiReply(), 'text');
      toast('Data contoh siap! Tekan Generate Website Demo.', 'success');
    });

    $('btn-reset-session').addEventListener('click', () => {
      state = {
        session: DEFAULT_SESSION(),
        messages: DEFAULT_MESSAGES(),
        revisions: []
      };
      saveState();
      $('agent-log-panel').classList.add('hidden');
      renderMessages();
      renderChecklist();
      renderRevisionsAndPayload();
      toast('Chat baru dimulai.', 'info');
    });

    $('btn-generate-demo').addEventListener('click', runAgentPipeline);

    // Widget Revisi Online
    $('btn-toggle-revision').addEventListener('click', () => setRevisionMode(!revisionMode));
    $('btn-finish-revision').addEventListener('click', () => {
      setRevisionMode(false);
      location.hash = '#/revisi';
    });

    $('demo-canvas').addEventListener('click', (e) => {
      if (!revisionMode) return;
      const target = e.target.closest('[data-revisable="true"]');
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      openRevisionModal(target);
    });

    $('rev-instruction').addEventListener('input', () => {
      const hasText = Boolean($('rev-instruction').value.trim());
      $('btn-save-batch').disabled = !hasText;
      $('btn-submit-revision').disabled = !hasText;
      if (hasText) $('rev-error').classList.add('hidden');
    });

    $('btn-mic-revision').addEventListener('click', () => {
      toggleMic('rev-instruction', 'btn-mic-revision', null);
    });

    $('btn-cancel-revision').addEventListener('click', () => $('revision-modal').close());
    $('btn-save-batch').addEventListener('click', () => saveRevision(false));
    $('revision-form').addEventListener('submit', (e) => {
      e.preventDefault();
      saveRevision(true);
    });

    $('btn-send-batch-ai').addEventListener('click', () => {
      if (!state.revisions.length) {
        toast('Belum ada revisi di antrean.', 'warning');
        return;
      }
      state.revisions = state.revisions.map((r) => ({ ...r, status: 'in_progress' }));
      saveState();
      renderRevisionsAndPayload();
      toast('Simulasi: Batch revisi dikirim ke antrean AI Agent.', 'success');
    });

    $('btn-copy-payload').addEventListener('click', async () => {
      const text = $('payload-preview').textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        toast('Payload JSON disalin.', 'success');
      } catch {
        toast('Gagal menyalin otomatis. Silakan salin manual.', 'warning');
      }
    });
  }

  // ===== Init =====
  function init() {
    updateModeBadge();
    setupMicHint();
    renderMessages();
    renderChecklist();
    renderRevisionsAndPayload();
    bindEvents();
    handleRoute();
    refreshIcons();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
