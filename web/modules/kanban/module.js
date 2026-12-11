// Kanban (2026-12-10) -- Dario's board over everything that needs doing,
// across IDV, his code projects and private matters.
//
// Same rows as the ToDo card in the brief (public.todos); the board only
// adds a status column on top. See supabase/migrations/0022_kanban.sql for
// the columns and for the trigger that keeps `done` and `status` in step,
// so the old ToDo card and the Command Center keep working untouched.
//
// Two ways cards arrive without Dario typing them:
//  - The mail-triage scheduled task writes status 'forslag' (source 'mail',
//    source_ref = Gmail thread id) for threads that need action.
//  - 🤖 on an idea sets claude_status 'requested'; the same task then
//    writes the breakdown as 'forslag' cards with parent_id = the idea.
// Nothing Claude writes counts as a task until Dario presses Godkänn --
// same review-queue principle as the archive module.
//
// Moving cards: drag and drop on desktop; the ⇄ menu on every card works
// everywhere (HTML5 drag events never fire on touch screens).

const COLUMNS = [
  { id: "ide", title: "Idéer", hint: "Lösa tankar. 🤖 bryter ned dem till kort." },
  { id: "forslag", title: "Förslag", hint: "Från Claude. Godkänn eller avvisa." },
  { id: "inkommet", title: "Inkommet", hint: "Godkänt, inte sorterat än." },
  { id: "att_gora", title: "Att göra" },
  { id: "pagar", title: "Pågår" },
  { id: "vantar", title: "Väntar på svar" },
  { id: "klart", title: "Klart" },
];

const LABELS = [
  { id: "idv", title: "IDV" },
  { id: "kod", title: "Kod" },
  { id: "privat", title: "Privat" },
];

const FIELDS = "id, text, done, done_at, status, label, due_date, notes, source, source_ref, parent_id, position, needs_claude, claude_status, claude_note, created_at, updated_at";
const KLART_DAYS = 14;
const FILTER_KEY = "tordash.kanban.filter";
const THEME_KEY = "tordash.kanban.theme";
const TAB_KEY = "tordash.kanban.tab";
// Ljust → Mörkt → Följ systemet, cycled by the small button in the header.
const THEMES = [
  { id: "light", icon: "☀︎", title: "Ljust tema" },
  { id: "dark", icon: "☾", title: "Mörkt tema" },
  { id: "system", icon: "◐", title: "Följer systemets tema" },
];

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function daysUntil(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  const due = new Date(y, m - 1, d);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  return Math.round((due - now) / 86400000);
}

function fmtDue(iso) {
  const n = daysUntil(iso);
  if (n === 0) return "idag";
  if (n === 1) return "imorgon";
  if (n === -1) return "igår";
  if (n < 0) return `${-n} d sen`;
  if (n < 7) return `om ${n} d`;
  const [, m, d] = iso.split("-").map(Number);
  const months = ["jan", "feb", "mars", "april", "maj", "juni", "juli", "aug", "sep", "okt", "nov", "dec"];
  return `${d} ${months[m - 1]}`;
}

function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}

function savePref(key, v) {
  try { localStorage.setItem(key, v); } catch { /* storage may be unavailable */ }
}

// Guards against a superseded mount() writing into a board that is gone.
let current = null;

export default {
  id: "kanban",
  navLabel: "Kanban",

  async getBadgeCount(ctx) {
    const { count, error } = await ctx.supabase
      .from("todos")
      .select("id", { count: "exact", head: true })
      .eq("status", "forslag");
    return error ? 0 : count || 0;
  },

  unmount() {
    current = null;
  },

  async mount(container, ctx) {
    const { supabase, el } = ctx;
    const myRun = {};
    current = myRun;

    let rows = [];
    let filter = readPref(FILTER_KEY, "alla");
    let theme = readPref(THEME_KEY, "system");
    // Phone layout shows one column at a time; this is the one in view.
    let tab = readPref(TAB_KEY, "att_gora");
    let showOldKlart = false;
    let dragId = null;

    const root = el("div", "kb-root");
    const head = el("div", "kb-head");
    head.appendChild(el("h1", "kb-title", "Kanban"));

    const filters = el("div", "kb-filters");
    head.appendChild(filters);

    const tools = el("div", "kb-tools");
    const themeBtn = el("button", "kb-icon-btn kb-theme-btn");
    themeBtn.type = "button";
    // Only shown on phones (CSS); on desktop the form is always open.
    const addToggle = el("button", "kb-icon-btn kb-add-toggle", "＋");
    addToggle.type = "button";
    addToggle.title = "Nytt kort";
    addToggle.setAttribute("aria-label", "Nytt kort");
    addToggle.setAttribute("aria-expanded", "false");
    tools.append(addToggle, themeBtn);
    head.appendChild(tools);

    function applyTheme() {
      root.dataset.kbTheme = theme;
      const t = THEMES.find((x) => x.id === theme) || THEMES[2];
      themeBtn.textContent = t.icon;
      themeBtn.title = `${t.title} – tryck för att byta`;
      themeBtn.setAttribute("aria-label", themeBtn.title);
    }
    themeBtn.addEventListener("click", () => {
      const i = THEMES.findIndex((x) => x.id === theme);
      theme = THEMES[(i + 1) % THEMES.length].id;
      savePref(THEME_KEY, theme);
      applyTheme();
    });
    applyTheme();

    const addForm = el("form", "kb-add");
    const addInput = document.createElement("input");
    addInput.type = "text";
    addInput.className = "text-input kb-add-input";
    addInput.placeholder = "Nytt kort eller idé…";
    addInput.setAttribute("aria-label", "Text för nytt kort");
    const addCol = document.createElement("select");
    addCol.className = "kb-select";
    addCol.setAttribute("aria-label", "Kolumn för nytt kort");
    COLUMNS.filter((c) => c.id !== "forslag" && c.id !== "klart").forEach((c) => {
      addCol.appendChild(new Option(c.title, c.id, c.id === "att_gora", c.id === "att_gora"));
    });
    const addLabel = document.createElement("select");
    addLabel.className = "kb-select";
    addLabel.setAttribute("aria-label", "Etikett för nytt kort");
    addLabel.appendChild(new Option("Ingen etikett", ""));
    LABELS.forEach((l) => addLabel.appendChild(new Option(l.title, l.id)));
    const addBtn = el("button", "btn", "Lägg till");
    addBtn.type = "submit";
    addForm.append(addInput, addCol, addLabel, addBtn);
    head.appendChild(addForm);

    addToggle.addEventListener("click", () => {
      const open = !root.classList.contains("kb-add-open");
      root.classList.toggle("kb-add-open", open);
      addToggle.setAttribute("aria-expanded", String(open));
      addToggle.textContent = open ? "×" : "＋";
      if (open) {
        // New card lands in the column you're looking at, when it can.
        if ([...addCol.options].some((o) => o.value === tab)) addCol.value = tab;
        addInput.focus();
      }
    });

    const status = el("div", "kb-status");
    const tabs = el("div", "kb-tabs");
    tabs.setAttribute("role", "tablist");
    const board = el("div", "kb-board");
    root.append(head, status, tabs, board);
    container.appendChild(root);

    function setStatus(msg) {
      status.textContent = msg || "";
      status.classList.toggle("hidden", !msg);
    }

    function renderFilters() {
      filters.innerHTML = "";
      [{ id: "alla", title: "Alla" }, ...LABELS].forEach((f) => {
        const b = el("button", `kb-chip${filter === f.id ? " active" : ""}${f.id !== "alla" ? ` kb-label-${f.id}` : ""}`, f.title);
        b.type = "button";
        b.setAttribute("aria-pressed", String(filter === f.id));
        b.addEventListener("click", () => {
          filter = f.id;
          savePref(FILTER_KEY, filter);
          renderFilters();
          render();
        });
        filters.appendChild(b);
      });
    }

    async function load() {
      const { data, error } = await supabase.from("todos").select(FIELDS).order("position").order("created_at");
      if (current !== myRun) return;
      if (error) {
        setStatus(`Kunde inte hämta korten: ${error.message}`);
        return;
      }
      setStatus("");
      rows = data || [];
      render();
    }

    async function update(id, patch) {
      const { error } = await supabase.from("todos").update(patch).eq("id", id);
      if (error) setStatus(`Kunde inte spara: ${error.message}`);
      await load();
    }

    async function remove(id) {
      const { error } = await supabase.from("todos").delete().eq("id", id);
      if (error) setStatus(`Kunde inte ta bort: ${error.message}`);
      await load();
    }

    // New position = after the last card in the target column, so a moved
    // card lands at the bottom rather than jumping around.
    function endPosition(statusId) {
      const inCol = rows.filter((r) => r.status === statusId);
      return inCol.length ? Math.max(...inCol.map((r) => r.position || 0)) + 1 : 0;
    }

    function moveTo(row, statusId) {
      if (row.status === statusId) return;
      return update(row.id, { status: statusId, position: endPosition(statusId) });
    }

    function visibleRows(colId) {
      let list = rows.filter((r) => r.status === colId);
      if (filter !== "alla") list = list.filter((r) => r.label === filter);
      if (colId === "klart") {
        list.sort((a, b) => (b.done_at || "").localeCompare(a.done_at || ""));
        if (!showOldKlart) {
          const cutoff = Date.now() - KLART_DAYS * 86400000;
          list = list.filter((r) => !r.done_at || new Date(r.done_at).getTime() >= cutoff);
        }
      } else {
        // Overdue and soon-due first, then the manual order.
        list.sort((a, b) => {
          if (a.due_date && b.due_date) return a.due_date.localeCompare(b.due_date);
          if (a.due_date) return -1;
          if (b.due_date) return 1;
          return (a.position || 0) - (b.position || 0);
        });
      }
      return list;
    }

    function renderCard(row) {
      const card = el("div", `kb-card${row.status === "klart" ? " kb-card-done" : ""}`);
      card.draggable = row.status !== "forslag";
      card.dataset.id = row.id;
      card.addEventListener("dragstart", (e) => {
        dragId = row.id;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(row.id));
        card.classList.add("dragging");
      });
      card.addEventListener("dragend", () => {
        dragId = null;
        card.classList.remove("dragging");
      });

      const meta = el("div", "kb-meta");
      if (row.label) meta.appendChild(el("span", `kb-tag kb-label-${row.label}`, LABELS.find((l) => l.id === row.label)?.title || row.label));
      if (row.source === "mail") meta.appendChild(el("span", "kb-src", "✉ mejl"));
      if (row.source === "claude") meta.appendChild(el("span", "kb-src", "🤖"));
      if (row.due_date && row.status !== "klart") {
        const n = daysUntil(row.due_date);
        meta.appendChild(el("span", `kb-due${n < 0 ? " overdue" : n <= 3 ? " soon" : ""}`, `⏱ ${fmtDue(row.due_date)}`));
      }
      if (meta.childNodes.length) card.appendChild(meta);

      const text = el("button", "kb-text", row.text);
      text.type = "button";
      text.title = "Öppna kortet";
      text.addEventListener("click", () => openEditor(row));
      card.appendChild(text);

      const parent = row.parent_id && rows.find((r) => r.id === row.parent_id);
      if (parent) card.appendChild(el("div", "kb-parent", `↳ från idén: ${parent.text}`));
      if (row.notes) card.appendChild(el("div", "kb-notes", row.notes));

      if (row.claude_status === "requested") {
        card.appendChild(el("div", "kb-claude pending", row.status === "ide" ? "🤖 Bryts ned vid nästa körning…" : "🤖 Väntar på Claude…"));
      } else if (row.claude_status === "done" && row.claude_note) {
        const note = el("div", "kb-claude", `🤖 ${row.claude_note}`);
        const clear = el("button", "kb-link", "Rensa");
        clear.type = "button";
        clear.addEventListener("click", () => update(row.id, { needs_claude: false, claude_status: "none", claude_note: null }));
        note.appendChild(clear);
        card.appendChild(note);
      }

      const actions = el("div", "kb-actions");
      if (row.status === "forslag") {
        const ok = el("button", "btn kb-small", "Godkänn");
        ok.type = "button";
        ok.addEventListener("click", () => update(row.id, { status: "inkommet", position: endPosition("inkommet") }));
        const no = el("button", "kb-link", "Avvisa");
        no.type = "button";
        no.addEventListener("click", () => remove(row.id));
        actions.append(ok, no);
      } else {
        const move = document.createElement("select");
        move.className = "kb-select kb-move";
        move.setAttribute("aria-label", `Flytta "${row.text}"`);
        move.appendChild(new Option("⇄ Flytta", "", true, true));
        COLUMNS.filter((c) => c.id !== "forslag" && c.id !== row.status).forEach((c) => move.appendChild(new Option(c.title, c.id)));
        move.addEventListener("change", () => move.value && moveTo(row, move.value));
        actions.appendChild(move);

        if (row.status !== "klart" && row.claude_status === "none") {
          const bot = el("button", "kb-bot", row.status === "ide" ? "🤖 Bryt ned" : "🤖");
          bot.type = "button";
          bot.title = row.status === "ide" ? "Låt Claude bryta ned idén till förslag på kort" : "Be Claude göra/fortsätta med det här";
          bot.addEventListener("click", () => update(row.id, { needs_claude: true, claude_status: "requested", claude_note: null }));
          actions.appendChild(bot);
        }
      }
      if (row.source === "mail" && row.source_ref) {
        const a = document.createElement("a");
        a.className = "kb-link";
        a.href = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(row.source_ref)}`;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = "Öppna mejlet";
        actions.appendChild(a);
      }
      card.appendChild(actions);
      return card;
    }

    function renderTabs(shown) {
      tabs.innerHTML = "";
      shown.forEach(({ col, count }) => {
        const b = el("button", `kb-tab${col.id === tab ? " active" : ""}${col.id === "forslag" ? " kb-tab-forslag" : ""}`);
        b.type = "button";
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(col.id === tab));
        b.append(el("span", "kb-tab-title", col.title), el("span", "kb-tab-count", String(count)));
        b.addEventListener("click", () => {
          tab = col.id;
          savePref(TAB_KEY, tab);
          render();
        });
        tabs.appendChild(b);
      });
      tabs.querySelector(".kb-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    function render() {
      board.innerHTML = "";
      const shown = COLUMNS.map((col) => ({ col, list: visibleRows(col.id) }))
        // Förslag only takes room when Claude has actually proposed something.
        .filter(({ col, list }) => col.id !== "forslag" || list.length);
      if (!shown.some(({ col }) => col.id === tab)) tab = "att_gora";
      renderTabs(shown.map(({ col, list }) => ({ col, count: list.length })));

      shown.forEach(({ col, list }) => {
        const colEl = el("section", `kb-col kb-col-${col.id}${col.id === tab ? " active" : ""}`);
        const h = el("div", "kb-col-head");
        h.appendChild(el("h2", "kb-col-title", col.title));
        h.appendChild(el("span", "kb-count", String(list.length)));
        colEl.appendChild(h);
        if (col.hint) colEl.appendChild(el("div", "kb-hint", col.hint));

        const body = el("div", "kb-col-body");
        if (col.id !== "forslag") {
          colEl.addEventListener("dragover", (e) => {
            if (dragId == null) return;
            e.preventDefault();
            colEl.classList.add("drop");
          });
          colEl.addEventListener("dragleave", (e) => {
            if (!colEl.contains(e.relatedTarget)) colEl.classList.remove("drop");
          });
          colEl.addEventListener("drop", (e) => {
            e.preventDefault();
            colEl.classList.remove("drop");
            const row = rows.find((r) => String(r.id) === e.dataTransfer.getData("text/plain"));
            if (row) moveTo(row, col.id);
          });
        }

        if (!list.length) body.appendChild(el("div", "kb-empty", "Tomt"));
        list.forEach((row) => body.appendChild(renderCard(row)));
        colEl.appendChild(body);

        if (col.id === "klart") {
          const older = rows.filter((r) => r.status === "klart" && (filter === "alla" || r.label === filter)).length - list.length;
          if (older > 0 || showOldKlart) {
            const t = el("button", "kb-link kb-older", showOldKlart ? "Dölj äldre" : `Visa äldre (${older})`);
            t.type = "button";
            t.addEventListener("click", () => { showOldKlart = !showOldKlart; render(); });
            colEl.appendChild(t);
          }
        }
        board.appendChild(colEl);
      });
    }

    function openEditor(row) {
      const dlg = document.createElement("dialog");
      dlg.className = "kb-dialog";
      const form = el("form", "kb-edit");
      form.method = "dialog";

      const field = (labelText, input) => {
        const l = el("label", "kb-field");
        l.appendChild(el("span", "kb-field-label", labelText));
        l.appendChild(input);
        form.appendChild(l);
        return input;
      };

      const text = field("Text", document.createElement("textarea"));
      text.className = "text-input";
      text.rows = 2;
      text.value = row.text;

      const st = field("Kolumn", document.createElement("select"));
      st.className = "kb-select";
      COLUMNS.filter((c) => c.id !== "forslag" || row.status === "forslag")
        .forEach((c) => st.appendChild(new Option(c.title, c.id, false, c.id === row.status)));

      const lb = field("Etikett", document.createElement("select"));
      lb.className = "kb-select";
      lb.appendChild(new Option("Ingen", "", false, !row.label));
      LABELS.forEach((l) => lb.appendChild(new Option(l.title, l.id, false, l.id === row.label)));

      const due = field("Klart senast", document.createElement("input"));
      due.type = "date";
      due.className = "text-input";
      due.value = row.due_date || "";
      due.min = row.due_date && row.due_date < todayIso() ? row.due_date : todayIso();

      const notes = field("Anteckning", document.createElement("textarea"));
      notes.className = "text-input";
      notes.rows = 3;
      notes.value = row.notes || "";

      const bar = el("div", "kb-edit-bar");
      const del = el("button", "kb-link kb-danger", "Ta bort kortet");
      del.type = "button";
      del.addEventListener("click", async () => {
        // Native confirm() is avoided across the dashboard; a second click is the confirmation.
        if (del.dataset.armed) { dlg.close(); await remove(row.id); return; }
        del.dataset.armed = "1";
        del.textContent = "Klicka igen för att ta bort";
      });
      const cancel = el("button", "kb-link", "Avbryt");
      cancel.type = "button";
      cancel.addEventListener("click", () => dlg.close());
      const save = el("button", "btn", "Spara");
      save.type = "submit";
      bar.append(del, cancel, save);
      form.appendChild(bar);

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const t = text.value.trim();
        if (!t) return;
        const patch = { text: t, label: lb.value || null, due_date: due.value || null, notes: notes.value.trim() || null };
        if (st.value !== row.status) Object.assign(patch, { status: st.value, position: endPosition(st.value) });
        dlg.close();
        await update(row.id, patch);
      });

      dlg.appendChild(form);
      dlg.addEventListener("close", () => dlg.remove());
      root.appendChild(dlg);
      dlg.showModal();
      text.focus();
    }

    addForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = addInput.value.trim();
      if (!text) return;
      addBtn.disabled = true;
      const statusId = addCol.value;
      const { error } = await supabase.from("todos").insert({
        text,
        status: statusId,
        label: addLabel.value || null,
        position: endPosition(statusId),
      });
      addBtn.disabled = false;
      if (error) { setStatus(`Kunde inte lägga till: ${error.message}`); return; }
      addInput.value = "";
      await load();
    });

    renderFilters();
    await load();
  },
};
