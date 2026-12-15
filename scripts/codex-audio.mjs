// Temporary compatibility patch until codex-acp forwards ACP audio natively.
// Both sendPrompt and steerTurn use buildPromptItems. Never advertise audio
// unless we can change the matching converter in the same build.
import { readFileSync, writeFileSync } from 'node:fs';

const entry = process.argv[2];
const source = readFileSync(entry, 'utf8');
const supported = 'new Set(["text", "image", "resource_link", "resource"])';
const withAudio = 'new Set(["text", "image", "audio", "resource_link", "resource"])';
const dropped = 'case "audio":\n        return null;';
const capability = 'promptCapabilities: {\n          embeddedContext: true,\n          image: true';
const conversion =
  'case "audio":\n        return { type: "audio", url: `data:${block.mimeType};base64,${block.data}` };';
const enabled = capability + ',\n          audio: true';

// The ACP handshake is process-wide. Decide at delivery time, after any
// model switch, without changing the original request on an idle steer.
const router = `function routeAudio(params, sessionState) {
  if (sessionState.supportedInputModalities?.includes("audio")) return params;
  return { ...params, prompt: params.prompt.map(block => {
    if (block.type !== "audio") return block;
    const text = block._meta?.["agentrove.dev/audioFallback"];
    if (!text) throw RequestError.invalidRequest("The current model does not support audio input");
    return { type: "text", text };
  }) };
}
`;
const build = 'function buildPromptItems(prompt) {';
const steer = 'this.injectSteerIntoActiveTurn(params, turnId, sessionState,';
const send = '() => promptClient.sendPrompt(\n          params,';
const edits = [
  [supported, withAudio],
  [dropped, conversion],
  [capability, enabled],
  [build, router + build],
  [steer, steer.replace('params,', 'routeAudio(params, sessionState),')],
  [send, send.replace('params,', 'routeAudio(params, sessionState),')],
];
if (!edits.every(([, replacement]) => source.includes(replacement))) {
  let patched = source;
  for (const [original, replacement] of edits) {
    if (patched.split(original).length !== 2 || patched.includes(replacement)) {
      throw new Error('Review codex-acp audio support before updating the provider');
    }
    patched = patched.replace(original, replacement);
  }
  writeFileSync(entry, patched);
}
