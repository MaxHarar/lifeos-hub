/**
 * voice.ts: hearing and speaking for the door.
 *
 * Speech is turned into text on the hub, not in the browser, so it behaves the same on every device and
 * can be tested with recorded audio (ISA ISC-37). Replies are spoken in the DA's configured voice (ISC-39).
 * The provider is ElevenLabs, behind an interface small enough to swap.
 */

export interface Voice {
  /** Recorded speech in, the words out. */
  transcribe(audio: Uint8Array, mime: string): Promise<string>;
  /** Text in, an audio stream out. The response body is passed straight to the caller as it arrives. */
  speak(text: string): Promise<{ body: ReadableStream<Uint8Array>; type: string }>;
}

export class VoiceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** The longest reply that is spoken whole. Longer ones are cut at a sentence end and say so. */
export const SPEAK_LIMIT = 2500;

/**
 * What is said aloud. Markup that reads well on a screen sounds wrong spoken, so it is removed: code,
 * link targets, emphasis marks, list bullets, heading marks. The words themselves are never changed.
 */
export function speakable(text: string): string {
  let t = text
    .replace(/```[\s\S]*?```/g, " (code omitted) ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?;:]|$)/g, "$1$2")
    .replace(/\|/g, ", ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (t.length > SPEAK_LIMIT) {
    const cut = t.slice(0, SPEAK_LIMIT);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "), cut.lastIndexOf("\n"));
    t = `${cut.slice(0, end > SPEAK_LIMIT / 2 ? end + 1 : SPEAK_LIMIT).trim()} The rest is on screen.`;
  }
  return t;
}

const API = "https://api.elevenlabs.io";

export function elevenLabs(opts: { apiKey: string; voiceId: string; ttsModel?: string; sttModel?: string; fetchFn?: typeof fetch }): Voice {
  const f = opts.fetchFn ?? fetch;
  const fail = async (res: Response, what: string): Promise<never> => {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    if (res.status === 401 || res.status === 403) throw new VoiceError("voice_credential", "The hub's voice key was refused.");
    if (res.status === 402 || /quota|credit|limit/i.test(detail)) throw new VoiceError("voice_quota", "The voice account is out of credit.");
    if (res.status === 429) throw new VoiceError("voice_busy", "The voice service is busy. Try again in a moment.");
    throw new VoiceError("voice_failed", `${what} failed (${res.status}).`);
  };
  return {
    async transcribe(audio, mime) {
      const form = new FormData();
      form.append("model_id", opts.sttModel ?? "scribe_v1");
      form.append("file", new Blob([audio], { type: mime }), `speech.${mime.includes("mp4") ? "mp4" : mime.includes("mpeg") ? "mp3" : mime.includes("wav") ? "wav" : "webm"}`);
      const res = await f(`${API}/v1/speech-to-text`, { method: "POST", headers: { "xi-api-key": opts.apiKey }, body: form, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) await fail(res, "Transcription");
      const out = (await res.json()) as { text?: string };
      return (out.text ?? "").trim();
    },
    async speak(text) {
      const res = await f(`${API}/v1/text-to-speech/${encodeURIComponent(opts.voiceId)}/stream?output_format=mp3_44100_128`, {
        method: "POST",
        headers: { "xi-api-key": opts.apiKey, "content-type": "application/json", accept: "audio/mpeg" },
        body: JSON.stringify({ text, model_id: opts.ttsModel ?? "eleven_flash_v2_5" }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok || !res.body) await fail(res, "Speech");
      return { body: res.body as ReadableStream<Uint8Array>, type: "audio/mpeg" };
    },
  };
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/**
 * Word error rate between what was said and what was heard. Case, punctuation and the way a small number
 * is written are set aside: "four", "4" and "4:00" are the same word spoken. A different number is still
 * an error.
 */
export function wordErrorRate(said: string, heard: string): number {
  const norm = (s: string) => s.toLowerCase()
    .replace(/\b(\d{1,2}):00\b/g, "$1")
    .replace(/\b\d{1,2}\b/g, (d) => NUMBER_WORDS[Number(d)] ?? d)
    .replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  const a = norm(said), b = norm(heard);
  if (!a.length) return b.length ? 1 : 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]! / a.length;
}
