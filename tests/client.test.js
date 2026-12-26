import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VoiceOS, OS1Error, actions } from "voiceos";

const frame = readFileSync(new URL("../src/seat-map.png", import.meta.url));
const result = {
  id: "demo",
  width: 960,
  height: 540,
  action: { type: "click", x: 199, y: 289 },
};
const cli = (...args) =>
  spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args],
    {
      encoding: "utf8",
      env: { ...process.env, VOICEOS_API_KEY: "" },
    },
  );

test("offline demo, help, JSON for pipes and actionable errors", () => {
  const demo = cli("demo", "--json");
  assert.equal(demo.status, 0);
  assert.deepEqual(JSON.parse(demo.stdout), result);
  assert.equal(demo.stderr, "");
  assert.match(cli().stdout, /voiceos demo/);
  assert.match(cli("demo").stdout, /\[ 12A \]/);
  const missing = cli("demo", "--live", "--json");
  assert.equal(missing.stdout, "");
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stderr).error.message, /VOICEOS_API_KEY/);
  assert.match(
    cli("next", "screen.png", "Click", "--allow", "shell").stderr,
    /distinct actions/,
  );
  assert.doesNotMatch(cli("demo", "--api-key", "private").stderr, /private/);
});

test("validate credentials, instructions, capabilities and images before upload", async () => {
  assert.throws(() => new VoiceOS({ apiKey: "" }), /VOICEOS_API_KEY/);
  assert.throws(
    () => new VoiceOS({ apiKey: "x", baseURL: "http://example.com" }),
    /HTTPS/,
  );
  const client = new VoiceOS({ apiKey: "fake", baseURL: "http://127.0.0.1:1" });
  await assert.rejects(client.next({ frame }), /exactly one/);
  await assert.rejects(
    client.next({ frame, command: "Click", audio: "clip" }),
    /exactly one/,
  );
  await assert.rejects(
    client.next({ frame, command: "Click", model: "other" }),
    /os1/,
  );
  await assert.rejects(
    client.next({
      frame,
      command: "Click",
      allowed_actions: ["click", "click"],
    }),
    /distinct/,
  );
  await assert.rejects(
    client.next({ frame: Buffer.from("private"), command: "Click" }),
    /PNG/,
  );
  await assert.rejects(
    client.next({ frame, audio: "clip", audio_input: false }),
    { code: "input_muted" },
  );
  assert.equal(actions.length, 17);
});

test("one authenticated POST per instruction, no redirects or implicit retries", async (t) => {
  const received = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const data = JSON.parse(raw);
    received.push({
      auth: req.headers.authorization,
      path: req.url,
      method: req.method,
      data,
    });
    if (data.command === "wait") {
      res.writeHead(503);
      res.end(
        JSON.stringify({
          error: { code: "warming_up", message: "Starting", retry_after: 15 },
        }),
      );
    } else if (data.command === "redirect") {
      res.writeHead(307, { Location: "/unexpected" }).end();
    } else if (data.command === "html") {
      res.writeHead(502).end("<html>");
    } else res.end(JSON.stringify(result));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = new VoiceOS({
    apiKey: "test-only",
    baseURL: "http://127.0.0.1:" + server.address().port,
  });
  const request = {
    frame,
    command: "Select",
    allowed_actions: ["click", "scroll"],
    frame_id: "example",
  };
  assert.deepEqual(await client.next(request), result);
  assert.deepEqual(received[0], {
    auth: "Bearer test-only",
    path: "/v1/os1/next",
    method: "POST",
    data: {
      ...request,
      frame: "data:image/png;base64," + frame.toString("base64"),
    },
  });
  await client.next({
    frame,
    audio: "data:audio/wav;base64,AAA=",
    audio_output: true,
  });
  assert.equal(received[1].data.audio_output, true);
  assert.equal(received[1].data.command, undefined);
  await assert.rejects(
    client.next({ frame, command: "wait" }),
    (e) =>
      e instanceof OS1Error &&
      e.code === "warming_up" &&
      e.retry_after === 15 &&
      e.status === 503,
  );
  await assert.rejects(client.next({ frame, command: "html" }), {
    code: "invalid_response",
    status: 502,
  });
  await assert.rejects(client.next({ frame, command: "redirect" }));
  assert.equal(received.length, 5);
});
