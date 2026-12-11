// Möten (2026-12-11) -- record a meeting on the iPhone (Röstmemon), upload
// the file here, get a verbatim transcript, a summary with decisions and who
// does what, and a draft protocol in IDV's format.
//
// How it works, and why this way:
//  - The recording is cut into ~3-minute pieces IN THE BROWSER
//    (audio-split.js). Each piece goes through the meeting-ai edge function
//    to Whisper on Cloudflare Workers AI and is then dropped. The audio is
//    never stored anywhere -- only the text lands in public.meetings.
//  - Every finished piece is saved straight away (meetings.parts), so if the
//    phone locks or the network drops, choosing the same file again resumes
//    where it stopped instead of transcribing (and spending quota on) the
//    same minutes twice.
//  - Long transcripts are first condensed part by part ("notes"), then one
//    final call writes summary + protocol. Keeps every call well inside the
//    model's context and the edge function's time limit.
//  - Cost: Workers AI free allocation (10 000 neurons/day, shared with the
//    Ukraina page). Whisper is ~46 neurons per audio minute, so a 2 h meeting
//    is ~5 500 + ~1 500 for the texts. On the Workers Free plan a used-up
//    allocation fails instead of billing; the upload then resumes tomorrow.

import { splitM4a, splitMp3, splitDecoded, toWav16k, m4aDuration } from "./audio-split.js";

const PIECE_SECONDS = 180;
const NEURONS_PER_MIN = 46;
const NEURONS_TEXT = 1500;
const DAILY_FREE = 10000;
const NOTES_CHARS = 12000;

const KINDS = [
  { id: "idv_styrelse", label: "IDV styrelsemöte" },
  { id: "ovrigt", label: "Annat möte" },
];
const STATUS = { transkriberar: "Transkriberar", sammanfattar: "Sammanfattar", klar: "Klar", fel: "Avbrutet" };

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const clock = (s) => {
  if (s == null) return "";
  const t = Math.round(s);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

function toBase64(bytes) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes]));
  });
}

function download(name, text, type = "text/plain") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

const fileKind = (file) => {
  const n = file.name.toLowerCase();
  if (/\.(m4a|mp4|aac|m4b)$/.test(n) || /mp4|m4a|aac/.test(file.type)) return "m4a";
  if (/\.mp3$/.test(n) || file.type === "audio/mpeg") return "mp3";
  return "other";
};

function safeName(s) {
  return (s || "mote").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().replace(/\s+/g, " ") || "mote";
}

let current = null;

export default {
  id: "meetings",
  navLabel: "Möten",

  unmount() { current = null; },

  async mount(container, ctx) {
    const { supabase, el } = ctx;
    const run = {};
    current = run;
    const alive = () => current === run;

    const root = el("div", "mt-root");
    container.appendChild(root);

    async function invoke(body) {
      const { data, error } = await supabase.functions.invoke("meeting-ai", { body });
      if (error) {
        let msg = error.message;
        try { const j = await error.context?.json(); if (j?.error) msg = j.error; } catch { /* keep default */ }
        throw new Error(msg);
      }
      if (data?.error) throw new Error(data.error);
      return data;
    }

    // ---------- list + new ----------
    async function showList() {
      root.innerHTML = "";
      const head = el("div", "mt-head");
      head.appendChild(el("h1", "mt-title", "Möten"));
      root.appendChild(head);
      root.appendChild(buildNewForm());

      const listWrap = el("section", "mt-card");
      listWrap.appendChild(el("h2", "mt-h2", "Tidigare möten"));
      const list = el("div", "mt-list");
      list.appendChild(el("div", "mt-empty", "Laddar…"));
      listWrap.appendChild(list);
      root.appendChild(listWrap);

      const { data, error } = await supabase
        .from("meetings")
        .select("id, title, meeting_date, kind, status, duration_sec, pieces_total, parts, created_at")
        .order("meeting_date", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false });
      if (!alive()) return;
      list.innerHTML = "";
      if (error) { list.appendChild(el("div", "mt-error", `Kunde inte hämta möten: ${error.message}`)); return; }
      if (!data.length) { list.appendChild(el("div", "mt-empty", "Inga möten än.")); return; }
      data.forEach((m) => {
        const row = el("button", "mt-row");
        row.type = "button";
        const left = el("div", "mt-row-main");
        left.appendChild(el("div", "mt-row-title", m.title));
        const done = Array.isArray(m.parts) ? m.parts.length : 0;
        left.appendChild(el("div", "mt-row-meta", [m.meeting_date, KINDS.find((k) => k.id === m.kind)?.label, m.duration_sec ? clock(m.duration_sec) : ""].filter(Boolean).join(" · ")));
        row.appendChild(left);
        const badge = el("span", `mt-badge mt-st-${m.status}`, m.status === "transkriberar" && m.pieces_total ? `${STATUS[m.status]} ${done}/${m.pieces_total}` : STATUS[m.status]);
        row.appendChild(badge);
        row.addEventListener("click", () => showMeeting(m.id));
        list.appendChild(row);
      });
    }

    function field(form, label, input, hint) {
      const l = el("label", "mt-field");
      l.appendChild(el("span", "mt-label", label));
      l.appendChild(input);
      if (hint) l.appendChild(el("span", "mt-hint", hint));
      form.appendChild(l);
      return input;
    }
    const input = (type, value = "", placeholder = "") => Object.assign(document.createElement("input"), { type, value, placeholder, className: "mt-input" });

    function buildNewForm() {
      const card = el("section", "mt-card");
      card.appendChild(el("h2", "mt-h2", "Nytt möte"));
      card.appendChild(el("p", "mt-lead", "Spela in med Röstmemon på iPhone (inställning Komprimerad) och ladda upp filen här. Ljudet sparas inte, bara texten."));

      const form = el("form", "mt-form");
      const file = field(form, "Inspelning", Object.assign(document.createElement("input"), { type: "file", accept: "audio/*,.m4a,.mp3,.wav,.aac", className: "mt-input" }));
      const info = el("div", "mt-info hidden");
      form.appendChild(info);

      const kind = field(form, "Typ av möte", document.createElement("select"));
      kind.className = "mt-input";
      KINDS.forEach((k) => kind.appendChild(new Option(k.label, k.id)));
      const title = field(form, "Rubrik", input("text", "Styrelsemöte"));
      const date = field(form, "Datum", input("date", todayIso()));
      const place = field(form, "Plats", input("text", "", "t.ex. Lejondals slott"));
      const participants = field(form, "Närvarande", input("text", "", "Namn, kommaseparerade"), "Whisper hör inte vem som talar. Namnen hjälper protokollet.");
      const agenda = field(form, "Dagordning (valfritt)", Object.assign(document.createElement("textarea"), { rows: 4, className: "mt-input", placeholder: "Klistra in dagordningen så följer protokollet dess punkter" }));
      kind.addEventListener("change", () => { if (kind.value === "ovrigt" && title.value === "Styrelsemöte") title.value = ""; });

      const consent = el("label", "mt-check");
      const cb = Object.assign(document.createElement("input"), { type: "checkbox" });
      consent.append(cb, el("span", "", "Deltagarna vet att mötet spelas in"));
      form.appendChild(consent);

      const go = el("button", "btn mt-go", "Transkribera");
      go.type = "submit";
      form.appendChild(go);
      card.appendChild(form);

      let duration = null;
      file.addEventListener("change", async () => {
        duration = null;
        const f = file.files[0];
        info.classList.toggle("hidden", !f);
        if (!f) return;
        info.textContent = "Läser filen…";
        try {
          if (fileKind(f) === "m4a") duration = m4aDuration(await f.arrayBuffer());
        } catch { duration = null; }
        const mb = (f.size / 1048576).toFixed(1);
        if (duration) {
          const min = Math.ceil(duration / 60);
          const neurons = min * NEURONS_PER_MIN + NEURONS_TEXT;
          info.textContent = `${clock(duration)} · ${mb} MB · cirka ${neurons.toLocaleString("sv-SE")} av dagens ${DAILY_FREE.toLocaleString("sv-SE")} gratis neuroner`;
          info.classList.toggle("mt-warn", neurons > DAILY_FREE * 0.6);
          if (neurons > DAILY_FREE * 0.6) info.textContent += ". Långt möte: tar dagens gratiskvot slut fortsätter du i morgon, utan kostnad.";
        } else {
          info.textContent = `${mb} MB. ${fileKind(f) === "other" ? "Inte m4a: hela filen avkodas i telefonen, så långa inspelningar kan bli för tunga. Använd helst Röstmemon." : ""}`;
          info.classList.remove("mt-warn");
        }
      });

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const f = file.files[0];
        if (!f) { info.classList.remove("hidden"); info.textContent = "Välj en inspelning först."; return; }
        if (!cb.checked) { info.classList.remove("hidden"); info.textContent = "Bekräfta att deltagarna vet om inspelningen."; return; }
        go.disabled = true;
        const { data, error } = await supabase.from("meetings").insert({
          title: title.value.trim() || "Möte",
          meeting_date: date.value || null,
          kind: kind.value,
          place: place.value.trim() || null,
          participants: participants.value.trim() || null,
          agenda: agenda.value.trim() || null,
          file_name: f.name,
          duration_sec: duration ? Math.round(duration) : null,
        }).select("id").single();
        go.disabled = false;
        if (error) { info.textContent = `Kunde inte skapa mötet: ${error.message}`; return; }
        await showMeeting(data.id, f);
      });
      return card;
    }

    // ---------- processing ----------
    async function loadMeeting(id) {
      const { data, error } = await supabase.from("meetings").select("*").eq("id", id).single();
      if (error) throw error;
      return data;
    }

    async function pieces(file) {
      const buf = await file.arrayBuffer();
      const k = fileKind(file);
      if (k === "m4a") {
        try { return [...splitM4a(buf, PIECE_SECONDS)]; } catch (e) {
          // ALAC ("Okomprimerad" in Röstmemon) or odd files: decode instead.
          console.warn("m4a-delning misslyckades, avkodar i stället:", e);
        }
      }
      if (k === "mp3") return [...splitMp3(buf)];
      const out = [];
      for await (const p of splitDecoded(buf, 120)) out.push(p);
      return out;
    }

    async function transcribePiece(p) {
      try {
        return (await invoke({ action: "transcribe", audio: await toBase64(p.bytes) })).text;
      } catch (first) {
        if (/kvot|quota|limit|neuron|allocation/i.test(first.message)) throw first;
        // Fallback: decode the piece here and send plain 16 kHz WAV.
        if (p.mime !== "audio/wav") {
          try {
            const wav = await toWav16k(p.bytes);
            return (await invoke({ action: "transcribe", audio: await toBase64(wav) })).text;
          } catch { /* fall through to one plain retry */ }
        }
        await new Promise((r) => setTimeout(r, 3000));
        return (await invoke({ action: "transcribe", audio: await toBase64(p.bytes) })).text;
      }
    }

    function splitText(text, max) {
      const out = [];
      let rest = text;
      while (rest.length > max) {
        let cut = rest.lastIndexOf(". ", max);
        if (cut < max * 0.6) cut = rest.lastIndexOf(" ", max);
        if (cut < 0) cut = max;
        out.push(rest.slice(0, cut + 1).trim());
        rest = rest.slice(cut + 1);
      }
      if (rest.trim()) out.push(rest.trim());
      return out;
    }

    async function summarize(m, progress) {
      await supabase.from("meetings").update({ status: "sammanfattar", error: null, updated_at: new Date().toISOString() }).eq("id", m.id);
      let source = m.transcript || "";
      if (source.length > NOTES_CHARS * 1.2) {
        const parts = splitText(source, NOTES_CHARS);
        const notes = [];
        for (let i = 0; i < parts.length; i++) {
          progress(`Gör anteckningar, del ${i + 1} av ${parts.length}…`);
          notes.push(`DEL ${i + 1}:\n${(await invoke({ action: "notes", text: parts[i], part: i + 1, total: parts.length })).notes}`);
          if (!alive()) return;
        }
        source = notes.join("\n\n");
      }
      progress(m.kind === "idv_styrelse" ? "Skriver sammanfattning och protokollutkast…" : "Skriver sammanfattning och anteckningar…");
      const r = await invoke({
        action: "finalize",
        source,
        meta: { title: m.title, date: m.meeting_date, kind: m.kind, place: m.place, participants: m.participants, agenda: m.agenda },
      });
      await supabase.from("meetings").update({
        status: "klar",
        summary: { sammanfattning: r.sammanfattning, beslut: r.beslut, atgarder: r.atgarder },
        protocol: r.protokoll,
        updated_at: new Date().toISOString(),
      }).eq("id", m.id);
    }

    async function process(id, file, ui) {
      let lock = null;
      try { lock = await navigator.wakeLock?.request("screen"); } catch { /* not supported */ }
      try {
        let m = await loadMeeting(id);
        if (file) {
          ui.status("Delar upp inspelningen…");
          const list = await pieces(file);
          const parts = Array.isArray(m.parts) ? [...m.parts] : [];
          const done = new Set(parts.map((p) => p.i));
          await supabase.from("meetings").update({ pieces_total: list.length, status: "transkriberar", error: null }).eq("id", id);
          for (const p of list) {
            if (!alive()) return;
            if (done.has(p.index)) continue;
            ui.status(`Transkriberar del ${p.index + 1} av ${list.length}${p.start != null ? ` (${clock(p.start)}–${clock(p.end)})` : ""}…`);
            ui.progress(parts.length / list.length);
            const text = await transcribePiece(p);
            parts.push({ i: p.index, start: p.start, end: p.end, text });
            parts.sort((a, b) => a.i - b.i);
            const { error } = await supabase.from("meetings").update({ parts, updated_at: new Date().toISOString() }).eq("id", id);
            if (error) throw error;
          }
          ui.progress(1);
          const transcript = parts.map((p) => `${p.start != null ? `[${clock(p.start)}] ` : ""}${p.text}`).join("\n\n");
          await supabase.from("meetings").update({ transcript }).eq("id", id);
          m = await loadMeeting(id);
        }
        if (!alive()) return;
        await summarize(m, ui.status);
      } catch (e) {
        await supabase.from("meetings").update({ status: "fel", error: e.message || String(e) }).eq("id", id);
      } finally {
        try { await lock?.release(); } catch { /* ignore */ }
      }
      if (alive()) await showMeeting(id);
    }

    // ---------- meeting view ----------
    async function showMeeting(id, file = null) {
      root.innerHTML = "";
      const back = el("button", "mt-back", "‹ Alla möten");
      back.type = "button";
      back.addEventListener("click", showList);
      root.appendChild(back);

      let m;
      try { m = await loadMeeting(id); } catch (e) { root.appendChild(el("div", "mt-error", `Kunde inte hämta mötet: ${e.message}`)); return; }
      if (!alive()) return;

      const head = el("div", "mt-head");
      head.appendChild(el("h1", "mt-title", m.title));
      head.appendChild(el("span", `mt-badge mt-st-${m.status}`, STATUS[m.status]));
      root.appendChild(head);
      root.appendChild(el("div", "mt-row-meta mt-sub", [m.meeting_date, KINDS.find((k) => k.id === m.kind)?.label, m.place, m.duration_sec ? clock(m.duration_sec) : ""].filter(Boolean).join(" · ")));

      if (file) {
        const box = el("section", "mt-card mt-progress-card");
        const st = el("div", "mt-status", "Startar…");
        const bar = el("div", "mt-bar");
        const fill = el("div", "mt-bar-fill");
        bar.appendChild(fill);
        box.append(st, bar, el("p", "mt-hint", "Håll sidan öppen och skärmen tänd tills det är klart. Avbryts det fortsätter du genom att välja samma fil igen."));
        root.appendChild(box);
        process(id, file, { status: (t) => { st.textContent = t; }, progress: (f) => { fill.style.width = `${Math.round(f * 100)}%`; } });
        return;
      }

      const partsDone = Array.isArray(m.parts) ? m.parts.length : 0;
      if (m.status === "fel" || (m.status === "transkriberar" && partsDone < (m.pieces_total || Infinity))) {
        const box = el("section", "mt-card mt-resume");
        if (m.error) box.appendChild(el("div", "mt-error", m.error));
        box.appendChild(el("p", "", m.pieces_total ? `${partsDone} av ${m.pieces_total} delar är klara. Välj samma fil (${m.file_name || "inspelningen"}) för att fortsätta.` : "Välj inspelningen för att fortsätta."));
        const f = Object.assign(document.createElement("input"), { type: "file", accept: "audio/*,.m4a,.mp3,.wav,.aac", className: "mt-input" });
        f.addEventListener("change", () => f.files[0] && showMeeting(id, f.files[0]));
        box.appendChild(f);
        if (m.transcript && m.status === "fel") {
          const again = el("button", "btn", "Gör om sammanfattningen");
          again.type = "button";
          again.addEventListener("click", () => runSummary(m));
          box.appendChild(again);
        }
        root.appendChild(box);
      }
      if (m.status === "sammanfattar") root.appendChild(el("div", "mt-info", "Sammanfattningen skrevs men blev inte klar. Tryck Gör om sammanfattningen nedan."));

      const tabs = el("div", "mt-tabs");
      const body = el("div", "mt-tabbody");
      const views = [
        { id: "sum", label: "Sammanfattning", render: () => renderSummary(m) },
        { id: "prot", label: m.kind === "idv_styrelse" ? "Protokoll" : "Anteckningar", render: () => renderProtocol(m) },
        { id: "txt", label: "Transkribering", render: () => renderTranscript(m) },
      ];
      const select = (v) => {
        tabs.querySelectorAll(".mt-tab").forEach((b) => b.classList.toggle("active", b.dataset.id === v.id));
        body.innerHTML = "";
        body.appendChild(v.render());
      };
      views.forEach((v) => {
        const b = el("button", "mt-tab", v.label);
        b.type = "button";
        b.dataset.id = v.id;
        b.addEventListener("click", () => select(v));
        tabs.appendChild(b);
      });
      root.append(tabs, body);
      select(views[0]);

      const foot = el("div", "mt-foot");
      if (m.transcript) {
        const again = el("button", "mt-link", "Gör om sammanfattningen");
        again.type = "button";
        again.addEventListener("click", () => runSummary(m));
        foot.appendChild(again);
      }
      const del = el("button", "mt-link mt-danger", "Ta bort mötet");
      del.type = "button";
      del.addEventListener("click", async () => {
        if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "Klicka igen för att ta bort allt om mötet"; return; }
        await supabase.from("meetings").delete().eq("id", id);
        showList();
      });
      foot.appendChild(del);
      root.appendChild(foot);
    }

    async function runSummary(m) {
      root.innerHTML = "";
      const box = el("section", "mt-card mt-progress-card");
      const st = el("div", "mt-status", "Startar…");
      box.appendChild(st);
      root.appendChild(box);
      let lock = null;
      try { lock = await navigator.wakeLock?.request("screen"); } catch { /* ignore */ }
      try { await summarize(m, (t) => { st.textContent = t; }); } catch (e) {
        await supabase.from("meetings").update({ status: "fel", error: e.message }).eq("id", m.id);
      } finally { try { await lock?.release(); } catch { /* ignore */ } }
      if (alive()) showMeeting(m.id);
    }

    function copyBtn(text, label = "Kopiera") {
      const b = el("button", "mt-link", label);
      b.type = "button";
      b.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(text()); b.textContent = "Kopierat"; } catch { b.textContent = "Gick inte att kopiera"; }
        setTimeout(() => { b.textContent = label; }, 1500);
      });
      return b;
    }

    function renderSummary(m) {
      const wrap = el("div", "mt-card");
      const s = m.summary;
      if (!s) { wrap.appendChild(el("div", "mt-empty", m.status === "klar" ? "Ingen sammanfattning." : "Sammanfattningen kommer när transkriberingen är klar.")); return wrap; }
      wrap.appendChild(el("p", "mt-text", s.sammanfattning || ""));
      wrap.appendChild(el("h3", "mt-h3", "Beslut"));
      if (s.beslut?.length) {
        const ul = el("ul", "mt-ul");
        s.beslut.forEach((b) => ul.appendChild(el("li", "", b)));
        wrap.appendChild(ul);
      } else wrap.appendChild(el("div", "mt-empty", "Inga tydliga beslut i inspelningen."));
      wrap.appendChild(el("h3", "mt-h3", "Vem gör vad"));
      if (s.atgarder?.length) {
        const ul = el("ul", "mt-ul mt-actions");
        s.atgarder.forEach((a) => {
          const li = el("li", "");
          li.appendChild(el("span", "mt-act-what", a.vad));
          li.appendChild(el("span", "mt-act-meta", `${a.vem}${a.nar && a.nar !== "Ej angivet" ? ` · ${a.nar}` : ""}`));
          ul.appendChild(li);
        });
        wrap.appendChild(ul);
      } else wrap.appendChild(el("div", "mt-empty", "Inga åtgärder nämndes."));
      wrap.appendChild(el("p", "mt-hint", "Automatiskt framtaget. Kontrollera mot transkriberingen innan du skickar något vidare."));
      const text = () => [
        `${m.title} ${m.meeting_date || ""}`.trim(), "", s.sammanfattning, "", "Beslut:", ...(s.beslut || []).map((b) => `- ${b}`),
        "", "Vem gör vad:", ...(s.atgarder || []).map((a) => `- ${a.vad} (${a.vem}${a.nar && a.nar !== "Ej angivet" ? `, ${a.nar}` : ""})`),
      ].join("\n");
      const bar = el("div", "mt-actions-bar");
      bar.appendChild(copyBtn(text));
      wrap.appendChild(bar);
      return wrap;
    }

    function renderProtocol(m) {
      const wrap = el("div", "mt-card");
      if (!m.protocol) { wrap.appendChild(el("div", "mt-empty", "Protokollutkastet kommer när transkriberingen är klar.")); return wrap; }
      const ta = Object.assign(document.createElement("textarea"), { className: "mt-input mt-protocol", value: m.protocol, rows: 24 });
      wrap.appendChild(ta);
      wrap.appendChild(el("p", "mt-hint", "Utkast. Justera här, spara, kopiera eller ladda ner."));
      const bar = el("div", "mt-actions-bar");
      const save = el("button", "btn mt-small", "Spara");
      save.type = "button";
      save.addEventListener("click", async () => {
        const { error } = await supabase.from("meetings").update({ protocol: ta.value, updated_at: new Date().toISOString() }).eq("id", m.id);
        m.protocol = ta.value;
        save.textContent = error ? "Kunde inte spara" : "Sparat";
        setTimeout(() => { save.textContent = "Spara"; }, 1500);
      });
      const dl = el("button", "mt-link", "Ladda ner (.md)");
      dl.type = "button";
      dl.addEventListener("click", () => download(`${safeName(`${m.title} ${m.meeting_date || ""}`)} protokoll.md`, ta.value, "text/markdown"));
      bar.append(save, copyBtn(() => ta.value), dl);
      wrap.appendChild(bar);
      return wrap;
    }

    function renderTranscript(m) {
      const wrap = el("div", "mt-card");
      const parts = Array.isArray(m.parts) ? m.parts : [];
      if (!parts.length) { wrap.appendChild(el("div", "mt-empty", "Ingen text än.")); return wrap; }
      parts.forEach((p) => {
        const row = el("div", "mt-tr");
        if (p.start != null) row.appendChild(el("span", "mt-tr-time", clock(p.start)));
        row.appendChild(el("p", "mt-tr-text", p.text || "(tyst)"));
        wrap.appendChild(row);
      });
      const text = () => m.transcript || parts.map((p) => p.text).join("\n\n");
      const bar = el("div", "mt-actions-bar");
      const dl = el("button", "mt-link", "Ladda ner (.txt)");
      dl.type = "button";
      dl.addEventListener("click", () => download(`${safeName(`${m.title} ${m.meeting_date || ""}`)} transkribering.txt`, text()));
      bar.append(copyBtn(text), dl);
      wrap.appendChild(bar);
      return wrap;
    }

    await showList();
  },
};
