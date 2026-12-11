// meeting-ai: the only server-side piece of the Möten module (web/modules/meetings/).
//
// A stateless, owner-only proxy to Cloudflare Workers AI:
//   transcribe  -> one short audio piece (base64) to Whisper, returns text
//   notes       -> condenses one part of a long transcript into notes
//   finalize    -> summary, decisions, action points and a draft protocol
//
// Audio is never stored: it arrives, goes to Whisper and is dropped. The
// browser saves the resulting text in public.meetings under owner-only RLS.
//
// Secrets (Supabase -> Edge Functions -> Secrets):
//   CF_ACCOUNT_ID  Cloudflare account id
//   CF_AI_TOKEN    API token with only "Workers AI" permission
// On the Workers Free plan a used-up daily allocation fails instead of
// billing, so this can never cost money there.

import { createClient } from "npm:@supabase/supabase-js@2";

const WHISPER = "@cf/openai/whisper-large-v3-turbo";
const LLM = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MAX_AUDIO_B64 = 9_000_000; // ~6.5 MB of audio per piece
const MAX_TEXT = 60_000;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function runAI(model: string, input: Record<string, unknown>) {
  const account = Deno.env.get("CF_ACCOUNT_ID");
  const token = Deno.env.get("CF_AI_TOKEN");
  if (!account || !token) throw new Error("CF_ACCOUNT_ID eller CF_AI_TOKEN saknas i Supabase-hemligheterna");
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const msg = body.errors?.map((e: { message: string }) => e.message).join("; ") || `HTTP ${res.status}`;
    throw new Error(`Workers AI: ${msg}`);
  }
  return body.result;
}

async function chat(system: string, user: string, maxTokens: number) {
  const r = await runAI(LLM, {
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    max_tokens: maxTokens,
    temperature: 0.2,
  });
  const out = r?.response;
  if (typeof out === "string") return out;
  if (out && typeof out === "object") return JSON.stringify(out);
  throw new Error("tomt svar från språkmodellen");
}

function extractJson(raw: string) {
  const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("språkmodellen svarade inte med JSON");
  return JSON.parse(raw.slice(a, b + 1));
}

const RULES = `Du arbetar med en automatisk transkribering av ett möte på svenska. Transkriberingen kan innehålla hörfel och saknar talarnamn.
- Använd bara det som sägs i texten. Hitta inte på namn, belopp, datum eller beslut.
- Ett beslut är bara ett beslut om det tydligt framgår att mötet bestämde något ("vi beslutar", "då kör vi på det", "bifall"). Annars är det en diskussion.
- Vem som ska göra något: ta bara med ett namn om det sägs i texten. Annars "Ej angivet".
- Är något otydligt eller kan vara ett hörfel: markera med [osäkert].
- Skriv korrekt, saklig svenska utan utfyllnad.`;

async function notes(text: string, part: number, total: number) {
  const system = `${RULES}\nDu får del ${part} av ${total} av transkriberingen. Gör koncisa anteckningar som en sekreterare.`;
  const user = `Transkribering, del ${part}/${total}:\n"""\n${text}\n"""\n\nSkriv anteckningar i punktform under rubrikerna:\nÄMNEN (vad som togs upp, i ordning)\nBESLUT\nÅTGÄRDER (vem gör vad, när)\nSIFFROR OCH DATUM\nOM ÄMNE INLETT ELLER AVSLUTAT MITT I DELEN: skriv det.`;
  return await chat(system, user, 1200);
}

interface Meta { title?: string; date?: string; kind?: string; place?: string; participants?: string; agenda?: string }

async function finalize(source: string, meta: Meta) {
  const idv = meta.kind === "idv_styrelse";
  const header = idv
    ? `Protokoll fört vid styrelsemöte med Idrottsveteranerna ${meta.date || "[datum]"}`
    : `Minnesanteckningar: ${meta.title || "Möte"} ${meta.date || ""}`.trim();
  const format = idv
    ? `Protokollet ska följa Idrottsveteranernas format:
# ${header}
Plats: ${meta.place || "[plats]"}
Närvarande: ${meta.participants || "[fyll i]"}

§ 1 Mötet öppnas
§ 2 Val av justeringsman
§ 3 Föregående protokoll
… sedan en § per punkt på dagordningen (eller per ämne om dagordning saknas), med rubrik, kort referat av diskussionen och, där det finns, en rad "Beslut: …" och en rad "Ansvarig: …".
Näst sist: § Övriga frågor och § Nästa möte. Sist: § Mötet avslutas.
Avsluta med underskriftsrader:
Vid protokollet: ______________________
Justeras: ______________________ (ordförande)   ______________________ (justeringsman)`
    : `Minnesanteckningarna ska ha rubriken "# ${header}", deltagare om de angetts, en § per ämne med kort referat, "Beslut:" och "Ansvarig:" där det finns.`;
  const system = `${RULES}\nDu är sekreterare och skriver ${idv ? "ett protokollutkast" : "minnesanteckningar"} och en sammanfattning.`;
  const user = `${meta.agenda ? `Dagordning:\n"""\n${meta.agenda}\n"""\n\n` : ""}Underlag från mötet:\n"""\n${source}\n"""\n\n${format}

Svara med ENBART giltig JSON:
{
  "sammanfattning": "4–8 meningar om vad mötet handlade om och kom fram till",
  "beslut": ["ett beslut per rad, med belopp och datum om de nämns"],
  "atgarder": [{ "vad": "vad ska göras", "vem": "namn eller Ej angivet", "nar": "datum/tid eller Ej angivet" }],
  "protokoll": "hela ${idv ? "protokollutkastet" : "minnesanteckningarna"} i Markdown enligt formatet ovan"
}`;
  const raw = await chat(system, user, 3500);
  const j = extractJson(raw);
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  return {
    sammanfattning: typeof j.sammanfattning === "string" ? j.sammanfattning : "",
    beslut: arr(j.beslut).filter((x) => typeof x === "string"),
    atgarder: arr(j.atgarder)
      .filter((a) => a && typeof a.vad === "string")
      .map((a) => ({ vad: a.vad, vem: typeof a.vem === "string" ? a.vem : "Ej angivet", nar: typeof a.nar === "string" ? a.nar : "Ej angivet" })),
    protokoll: typeof j.protokoll === "string" ? j.protokoll : "",
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

  // Owner check with the caller's own session: same rule as every table.
  const auth = req.headers.get("Authorization") || "";
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });
  const { data: owner, error: ownerError } = await supabase.rpc("is_owner");
  if (ownerError || owner !== true) return json({ error: "unauthorized" }, 401);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "ogiltig JSON" }, 400); }

  try {
    switch (body.action) {
      case "transcribe": {
        const audio = body.audio;
        if (typeof audio !== "string" || !audio.length || audio.length > MAX_AUDIO_B64) return json({ error: "ljuddelen saknas eller är för stor" }, 400);
        const r = await runAI(WHISPER, { audio, language: "sv", vad_filter: true, initial_prompt: "Styrelsemöte i föreningen Idrottsveteranerna (IDV)." });
        return json({ text: typeof r?.text === "string" ? r.text.trim() : "" });
      }
      case "notes": {
        const text = String(body.text || "").slice(0, MAX_TEXT);
        if (!text) return json({ error: "text saknas" }, 400);
        return json({ notes: await notes(text, Number(body.part) || 1, Number(body.total) || 1) });
      }
      case "finalize": {
        const source = String(body.source || "").slice(0, MAX_TEXT);
        if (!source) return json({ error: "underlag saknas" }, 400);
        return json(await finalize(source, (body.meta || {}) as Meta));
      }
      default:
        return json({ error: "okänd action" }, 400);
    }
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
});
