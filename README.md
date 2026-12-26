<p align="center">
  <a href="https://docs.voiceos.com"><img src="https://docs.voiceos.com/logo/os1-sphere.webp" width="110" height="110" alt="OS1"></a>
</p>

# VoiceOS for Node.js

Give **OS1** a screenshot and a command. Get back one proposed action in the screenshot’s original coordinates. Your application decides whether to carry it out.

[Get an API key](https://developer.voiceos.com) · [Documentation](https://docs.voiceos.com) · [Action reference](https://docs.voiceos.com/guides/actions) · [Python SDK](https://github.com/WakoAI/voiceos-python)

## Try it in 10 seconds

Install the **1.0 GitHub preview** in your Node.js project with Node.js 22.12 or newer and Git. The npm release still serves the previous API.

```sh
npm install github:WakoAI/voiceos-web
npx voiceos demo
```

```text
  ◉  VoiceOS   OS1   v1.0.0   Offline example

  Select seat 12A.

    [ 12A ]     12B       12C

  →  click(199, 289)   960 × 540 px
```

The demo replays a fixed example offline. No key, microphone, screen capture or network request is involved. For a live prediction, set `VOICEOS_API_KEY` in your server environment and run the same demo with `--live`. Only the bundled [seat map](https://developer.voiceos.com/examples/seat-map.png) and instruction are sent. Live requests require preview access and can incur charges.

```sh
npx voiceos demo --live
npx voiceos next screen.png "Click the search field" --json
npx voiceos next screen.png "Circle the search field" --allow draw
```

Use `--json` to pipe a full response to another tool. Errors go to stderr with a nonzero exit code. Set `NO_COLOR=1` for plain text.

## Your first prediction

Save a PNG or JPEG as `screen.png`, or [use our sample](https://developer.voiceos.com/examples/seat-map.png). Save this example as `first.mjs` and run `node first.mjs`. CommonJS can also use `const { VoiceOS } = require("voiceos")`.

```js
import { readFile } from "node:fs/promises";
import { VoiceOS } from "voiceos";

const client = new VoiceOS();
const { action } = await client.next({
  frame: await readFile("screen.png"),
  command: "Select seat 12A.",
});

if (action.type === "click") {
  console.log(action.x, action.y);
}
```

By default, OS1 may suggest a click. It can also return `wait`, `done` or `blocked`. Pass `allowed_actions` to opt into more capabilities. Keep this list as narrow as the task allows.

| Task | Allowed actions |
| --- | --- |
| Navigate a desktop | `click`, `double_click`, `right_click`, `move`, `drag`, `scroll` |
| Enter text | `type`, `key`, `hotkey` |
| Use a touch screen | `tap`, `swipe`, `long_press` |
| Show someone where to look | `point`, `draw`, `describe` |
| Ask the user first | `ask`, `confirm` |

Frames can be bytes or image data URLs up to 4 MiB decoded. For a recorded command, replace `command` with an `audio` data URL. [HTTP request and response fields](https://docs.voiceos.com/api-reference/os1)

## Keep a task open

A WebSocket session remembers the instruction across frames. For example, ask OS1 to describe the seat map and collect the spoken reply as raw PCM.

```js
import { readFile, writeFile } from "node:fs/promises";
import { VoiceOS } from "voiceos";

const chunks = [];
const session = await new VoiceOS().connect({
  allowed_actions: ["describe"],
  audio_input: false,
  audio_output: true,
  onAudio: (pcm) => chunks.push(pcm),
});

try {
  const reply = await session.next({
    frame: await readFile("screen.png"),
    command: "Which seats are available?",
  });
  console.log(reply.action);
  if (await session.waitForSpeech() === "complete") {
    await writeFile("reply.pcm", Buffer.concat(chunks));
  }
  await session.update({ audio_output: false });
} finally {
  session.close();
}
```

### Speak instead of typing

Your app controls microphone access. Feed a paced async iterable of mono 16 kHz signed 16-bit little-endian PCM chunks into an open session. A 20 ms chunk contains 640 bytes. The following helper finishes when the audio source ends. Capture a **fresh** frame after the final transcript.

```js
async function listen(session, chunks, capture) {
  await session.update({ audio_input: true, audio_output: false });
  const turn = await session.startAudio({ mode: "manual" });
  for await (const pcm of chunks) {
    if (!turn.write(pcm)) break;
  }
  await turn.commit();
  return session.next({ frame: await capture() });
}
```

Switch to `"vad"` for automatic end-of-speech detection. Toggle either audio channel independently with `update`. Input starts enabled and idle. Output starts muted. [Live voice](https://docs.voiceos.com/api-reference/audio) · [WebSocket protocol](https://docs.voiceos.com/api-reference/stream)

## Build a safe action loop

1. Capture only the pixels you intend to share. Keep the key on your server.
2. Check the action against your app’s permissions. For `confirm`, show the proposed action to the user and wait for explicit approval.
3. After applying or declining an action, send a fresh frame with `status` set to `executed`, `skipped`, `denied` or `failed`. For `ask`, use `status="answered"` and supply `answer`. The session attaches the previous action ID.
4. Stop on `done` or `blocked`. For `wait`, take another frame after the interface settles. Call `cancel` to interrupt a task.

Catch `OS1Error` to inspect `code`, HTTP `status` and optional `retry_after` in seconds. For `warming_up`, wait and capture a new frame. The client never silently replays a billable request. Reconnect after a stream error.

## Upgrading from 0.8

Version 1.0 is an OS1-only rewrite for JavaScript and TypeScript. Existing phone, agent and conversation clients must stay pinned to `voiceos@0.8.14` until migrated. The 1.0 SDK exposes no transcription-only endpoint.

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

The test suite runs without a VoiceOS key or GPU access.
