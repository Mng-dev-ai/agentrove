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

if (!(source.includes(withAudio) && source.includes(conversion) && source.includes(enabled))) {
  if (
    source.split(supported).length !== 2 ||
    source.split(dropped).length !== 2 ||
    source.split(capability).length !== 2 ||
    !source.includes('function buildPromptItems(prompt) {')
  ) {
    throw new Error('Review codex-acp audio support before updating the provider');
  }
  writeFileSync(
    entry,
    source.replace(supported, withAudio).replace(dropped, conversion).replace(capability, enabled),
  );
}
