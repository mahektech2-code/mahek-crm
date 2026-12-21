import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { sarvamSpeechToText } from "./sarvam";

/* The label is what Sarvam judges the upload by, and a refusal is silent from
 * every screen: OpenAI answers instead. So what is SENT is what is pinned. */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function sent(mediaType: string): Promise<File> {
  let file: File | undefined;
  globalThis.fetch = async (_url, init) => {
    file = (init?.body as FormData).get("file") as File;
    return Response.json({ transcript: "ok", language_code: "hi-IN" });
  };
  await sarvamSpeechToText({
    apiKey: "test",
    audio: new Uint8Array([1, 2, 3]),
    mediaType,
    model: "saaras:v3",
    mode: "transcribe",
  });
  assert.ok(file, "nothing was sent");
  return file;
}

for (const [recorded, type, name] of [
  ["audio/webm;codecs=opus", "audio/webm", "speech.webm"],
  ["audio/ogg; codecs=opus", "audio/ogg", "speech.ogg"],
  ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "speech.mp4"],
  ["Audio/WebM", "audio/webm", "speech.webm"],
  ["audio/wav", "audio/wav", "speech.wav"],
]) {
  test(`${recorded} is sent to Sarvam as ${type}`, async () => {
    const file = await sent(recorded);
    assert.equal(file.type, type);
    assert.equal(file.name, name);
  });
}
