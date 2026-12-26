import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { VoiceOS, motion } from "../src/index.js";

test("local motion preserves both endpoints and the time budget", () => {
  const path = motion({
    type: "drag",
    from: [199, 289],
    to: [760, 289],
    duration_ms: 800,
  });
  assert.equal(path.length, 49);
  assert.deepEqual(path[0], { at_ms: 0, x: 199, y: 289 });
  assert.deepEqual(path[24], { at_ms: 400, x: 480, y: 289 });
  assert.deepEqual(path[48], { at_ms: 800, x: 760, y: 289 });
  assert.ok(path.every((p, i) => !i || p.at_ms > path[i - 1].at_ms));
  assert.throws(() => motion({ type: "confirm" }));
  assert.throws(() =>
    motion({ type: "swipe", from: [-1, 2], to: [30, 4], duration_ms: 200 }),
  );
});

test(
  "a late transcript cannot replace a new voice turn",
  { timeout: 5000 },
  async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => {
      for (const socket of server.clients) socket.terminate();
      server.close();
    });
    await once(server, "listening");
    let starts = 0;
    server.on("connection", (socket) => {
      const send = (body) => socket.send(JSON.stringify(body));
      socket.on("message", (raw, binary) => {
        if (binary) return;
        const event = JSON.parse(raw.toString());
        if (event.type === "audio.start") {
          if (++starts === 2) {
            send({ type: "transcript.partial", text: "stale" });
            send({ type: "transcript.final", text: "old" });
          }
          send({ type: "audio.ready" });
        } else if (event.type === "audio.commit") {
          send({ type: "transcript.final", text: "new" });
        }
      });
    });
    const partials = [];
    const client = new VoiceOS({
      baseURL: "http://127.0.0.1:" + server.address().port,
      apiKey: "test-only",
    });
    const session = await client.connect({
      onPartial: (text) => partials.push(text),
    });
    try {
      const first = await session.startAudio();
      const cancelled = assert.rejects(first.transcript, /interrupted/);
      const second = await session.startAudio({ mode: "manual" });
      await cancelled;
      assert.equal(first.write(Buffer.alloc(3200)), false);
      assert.equal(second.write(Buffer.alloc(3200)), true);
      assert.equal(await second.commit(), "new");
      assert.equal(second.write(Buffer.alloc(3200)), false);
      assert.deepEqual(partials, []);
    } finally {
      session.close();
    }
  },
);

test(
  "mute input and output independently while listening, predicting and speaking",
  { timeout: 5000 },
  async (t) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => {
      for (const s of server.clients) s.terminate();
      server.close();
    });
    await once(server, "listening");
    let send,
      sc = 0,
      pending,
      starts = 0;
    const state = { audio_input: true, audio_output: false };
    server.on("connection", (s) => {
      send = (body) => s.send(JSON.stringify(body));
      s.on("message", (data, binary) => {
        if (binary) return;
        const { type, ...fields } = JSON.parse(data);
        if (type === "session.update") {
          Object.assign(state, fields);
          send({ type: "session.updated", ...state });
          if (pending) {
            send({
              id: "r",
              frame_id: pending,
              action: { type: "describe", text: "12A" },
              speech: { status: "streaming" },
            });
            pending = undefined;
            send({ type: "speech.chunk", id: "r", audio: "AAE=" });
          }
        } else if (type === "audio.start") {
          starts++;
          send({ type: "audio.ready" });
        } else {
          pending = fields.frame_id;
        }
      });
    });
    const audio = [];
    const client = new VoiceOS({
      apiKey: "test",
      baseURL: "http://127.0.0.1:" + server.address().port,
    });
    const session = await client.connect({
      audio_input: false,
      onAudio: (b, id) => audio.push([id, ...b]),
      onAudioStop: () => sc++,
    });
    try {
      await assert.rejects(session.startAudio(), { code: "input_muted" });
      await assert.rejects(session.next({ frame: "x", audio: "x" }), {
        code: "input_muted",
      });
      await assert.rejects(
        session.update({ audio_output: "false" }),
        TypeError,
      );
      const result = session.next({
        frame: "data:image/png;base64,AA==",
        command: "describe",
      });
      assert.equal(
        (await session.update({ audio_output: true })).audio_input,
        false,
      );
      assert.equal((await result).action.text, "12A");
      const end = session.waitForSpeech();
      await session.update({ audio_input: true });
      assert.deepEqual(audio, [["r", 0, 1]]);
      await session.update({ audio_output: false });
      assert.equal(await end, "interrupted");
      assert.equal(sc, 1);
      send({ type: "speech.chunk", id: "r", audio: "AAAA" });
      send({ type: "speech.end", id: "r", reason: "complete" });
      const turn = await session.startAudio();
      const off = assert.rejects(turn.transcript, { code: "input_muted" });
      const ack = session.update({ audio_input: false });
      assert.equal(turn.write(Buffer.alloc(2)), false);
      await off;
      await ack;
      assert.equal(starts, 1);
      assert.equal(audio.length, 1);
      await session.update({ audio_input: true });
      await session.startAudio();
      assert.equal(starts, 2);
    } finally {
      session.close();
    }
  },
);

test(
  "WebSocket connection failures include HTTP status and never follow redirects",
  { timeout: 3000 },
  async (t) => {
    const { createServer } = await import("node:http");
    let requests = 0;
    const server = createServer((req, res) => {
      requests++;
      res.writeHead(302, { Location: "/redirected" }).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const client = new VoiceOS({
      apiKey: "test",
      baseURL: "http://127.0.0.1:" + server.address().port,
    });
    await assert.rejects(client.connect(), {
      code: "handshake_failed",
      status: 302,
    });
    assert.equal(requests, 1);
  },
);
