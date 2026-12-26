import WebSocket from "ws";
import pkg from "../package.json" with { type: "json" };
import { once } from "node:events";

export const actions = Object.freeze([
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "hotkey",
  "tap",
  "swipe",
  "long_press",
  "point",
  "draw",
  "describe",
  "ask",
  "confirm",
]);

export class OS1Error extends Error {
  constructor({ code, message, retry_after }, status) {
    super(message);
    this.name = "OS1Error";
    this.code = code;
    this.retry_after = retry_after;
    this.status = status;
  }
}

function result(body, status) {
  if (body?.error?.code) throw new OS1Error(body.error, status);
  return body;
}

function validateActions(allowed) {
  if (
    !Array.isArray(allowed) ||
    !allowed.length ||
    allowed.some((a) => !actions.includes(a)) ||
    new Set(allowed).size !== allowed.length
  )
    throw TypeError("Choose a nonempty list of distinct OS1 actions");
}

function frameData(frame, binary = false) {
  if (
    typeof frame === "string" &&
    /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(frame)
  )
    return frame;
  if (!(frame instanceof Uint8Array))
    throw TypeError("Pass PNG or JPEG bytes or an image data URL");
  if (frame.length > 4 * 1024 * 1024) throw RangeError("Image exceeds 4 MiB");
  const bytes = Buffer.from(frame);
  const mime =
    bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
      ? "png"
      : bytes.subarray(0, 3).toString("hex") === "ffd8ff"
        ? "jpeg"
        : undefined;
  if (!mime) throw TypeError("Expected a PNG or JPEG image");
  return binary
    ? bytes
    : "data:image/" + mime + ";base64," + bytes.toString("base64");
}

function muted() {
  return new OS1Error({ code: "input_muted", message: "Audio input is muted" });
}

export class VoiceOS {
  #key;
  #url;
  constructor({
    apiKey = process.env.VOICEOS_API_KEY,
    baseURL = "https://beta.api.voiceos.com",
  } = {}) {
    const url = new URL(baseURL);
    if (
      url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)
      )
    )
      throw Error("Use HTTPS");
    if (
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw TypeError("Pass an API origin without credentials, path or query");
    if (!apiKey?.trim())
      throw Error(
        "Set VOICEOS_API_KEY to your key from https://developer.voiceos.com",
      );
    this.#key = apiKey.trim();
    this.#url = url.origin;
  }
  async next({
    frame,
    signal,
    command,
    audio,
    frame_id,
    allowed_actions,
    audio_input,
    audio_output,
    model,
  }) {
    if (model !== undefined && model !== "os1")
      throw TypeError("Only os1 is supported");
    if (audio !== undefined && audio_input === false) throw muted();
    if ((command === undefined) === (audio === undefined))
      throw TypeError("Provide exactly one command or audio clip");
    if (
      command !== undefined &&
      (typeof command !== "string" || !command.trim() || command.length > 2000)
    )
      throw TypeError("Use a command of 1–2000 characters");
    if (allowed_actions !== undefined) validateActions(allowed_actions);
    const options = {
      command,
      audio,
      frame_id,
      allowed_actions,
      audio_input,
      audio_output,
      model,
    };
    const response = await fetch(this.#url + "/v1/os1/next", {
      method: "POST",
      redirect: "error",
      signal:
        signal ?? AbortSignal.timeout(options.audio_output ? 55000 : 40000),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "voiceos-node/" + pkg.version,
        Authorization: "Bearer " + this.#key,
      },
      body: JSON.stringify({ ...options, frame: frameData(frame) }),
    });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const body = result(data, response.status);
    if (!response.ok || !body?.action?.type)
      throw new OS1Error(
        {
          code: "invalid_response",
          message: "Unexpected OS1 response (HTTP " + response.status + ")",
        },
        response.status,
      );
    return body;
  }
  async connect({
    allowed_actions = ["click"],
    onPartial = () => {},
    onAudio = () => {},
    onAudioStop = () => {},
    audio_input,
    audio_output,
  } = {}) {
    validateActions(allowed_actions);
    const socket = new WebSocket(
      this.#url.replace(/^http/, "ws") + "/v1/os1/stream",
      {
        headers: {
          Authorization: "Bearer " + this.#key,
          "User-Agent": "voiceos-node/" + pkg.version,
        },
        handshakeTimeout: 12000,
        perMessageDeflate: false,
        maxPayload: 65536,
      },
    );
    const session = new Session(
      socket,
      [...allowed_actions],
      onPartial,
      onAudio,
      onAudioStop,
    );
    // An HTTP rejection happens before any WebSocket messages can arrive.
    let rejected;
    socket.once("unexpected-response", (_, response) => {
      const status = response.statusCode;
      rejected = new OS1Error(
        {
          code: "handshake_failed",
          message: "OS1 refused the WebSocket connection (HTTP " + status + ")",
        },
        status,
      );
      response.destroy();
      socket.terminate();
    });
    try {
      await once(socket, "open");
    } catch (error) {
      throw rejected ?? error;
    }
    if (audio_input !== undefined || audio_output !== undefined) {
      try {
        await session.update({ audio_input, audio_output });
      } catch (error) {
        session.close();
        throw error;
      }
    }
    return session;
  }
}

class Session {
  #ws;
  #allowed;
  #seq = 0;
  #pending;
  #speaking = false;
  #final;
  #last;
  #input = true;
  #output = false;
  #updates = [];
  #speech;
  #stop;
  constructor(ws, allowed, onPartial, onAudio, onAudioStop) {
    this.#stop = onAudioStop;
    this.#ws = ws;
    this.#allowed = allowed;
    const fail = (error) => {
      for (const item of this.#updates.splice(0)) item.reject(error);
      this.#silence();
      this.#speaking = false;
      this.#pending?.reject(error);
      this.#pending = undefined;
      this.#final?.reject(error);
      this.#final = undefined;
    };
    ws.on("error", fail);
    ws.on("close", () => fail(Error("OS1 connection closed")));
    ws.on("message", (bytes) => {
      try {
        const body = result(JSON.parse(bytes.toString()));
        if (body.type === "session.updated") {
          const pending = this.#updates.shift();
          if (!pending) return;
          // An older ack must never reopen audio while a newer mute is pending.
          this.#input =
            body.audio_input &&
            !this.#updates.some((p) => p.audio_input === false);
          this.#output =
            body.audio_output &&
            !this.#updates.some((p) => p.audio_output === false);
          pending.resolve(body);
          return;
        }
        if (body.type === "audio.muted") {
          if (this.#pending?.expected === (body.frame_id ?? "audio.ready"))
            this.#muteInput();
          return;
        }
        if (body.type === "speech.chunk" || body.type === "speech.end") {
          if (this.#speech?.id !== body.id || this.#speech.ended) return;
          if (body.type === "speech.end") {
            this.#speech.ended = true;
            this.#speech.resolve(body.reason);
            if (body.reason !== "complete") this.#stop();
          } else if (this.#output)
            onAudio(Buffer.from(body.audio, "base64"), body.id);
          return;
        }
        if (body.type === "transcript.partial") {
          if (this.#speaking) onPartial(body.text);
          return;
        }
        if (body.type === "transcript.final") {
          // A result sent just before interruption belongs to the old turn.
          // The new turn is authoritative only after its audio.ready event.
          if (!this.#speaking) return;
          this.#speaking = false;
          this.#final?.resolve(body.text);
          return;
        }
        const p = this.#pending;
        if (!p || p.expected !== (body.type ?? body.frame_id)) return;
        this.#pending = undefined;
        if (body.type === "audio.ready") this.#speaking = true;
        if (body.action) {
          this.#last = body.id;
          this.#speech = undefined;
          if (body.speech?.status === "streaming" && this.#output) {
            const { promise, resolve } = Promise.withResolvers();
            this.#speech = { id: body.id, promise, resolve };
          }
        }
        p.resolve(body);
      } catch (error) {
        fail(error);
        ws.close();
      }
    });
  }
  #muteInput() {
    const error = muted();
    this.#speaking = false;
    this.#final?.reject(error);
    this.#final = undefined;
    if (this.#pending?.audio) {
      this.#pending.reject(error);
      this.#pending = undefined;
    }
  }
  #silence() {
    if (!this.#speech) return;
    const ended = this.#speech.ended;
    this.#speech.resolve("interrupted");
    this.#speech = undefined;
    if (!ended) this.#stop();
  }
  // Resolves for the latest action once all PCM has arrived (not device playback).
  waitForSpeech() {
    return this.#speech?.promise ?? Promise.resolve("silent");
  }
  async update({ audio_input, audio_output, ...extra }) {
    if (
      Object.keys(extra).length ||
      (audio_input === undefined && audio_output === undefined) ||
      [audio_input, audio_output].some(
        (v) => v !== undefined && typeof v !== "boolean",
      )
    )
      throw TypeError("Set audio_input or audio_output to a boolean");
    if (this.#ws.readyState !== WebSocket.OPEN)
      throw Error("Connection closed");
    const { promise, resolve, reject } = Promise.withResolvers();
    this.#updates.push({ audio_input, audio_output, resolve, reject });
    this.#ws.send(
      JSON.stringify({ type: "session.update", audio_input, audio_output }),
    );
    if (audio_input === false) {
      this.#input = false;
      this.#muteInput();
    }
    if (audio_output === false) {
      this.#output = false;
      this.#silence();
    }
    return promise;
  }
  #request(fields, expected, bytes) {
    if (this.#pending) throw Error("Wait for the pending response");
    if (this.#ws.readyState !== WebSocket.OPEN)
      throw Error("Connection closed");
    return new Promise((resolve, reject) => {
      this.#pending = {
        expected,
        resolve,
        reject,
        audio: fields.audio !== undefined || fields.type === "audio.start",
      };
      this.#ws.send(JSON.stringify(fields));
      if (bytes) this.#ws.send(bytes);
    });
  }
  #interrupt() {
    this.#silence();
    const error = Error("Task interrupted");
    this.#pending?.reject(error);
    this.#final?.reject(error);
    this.#speaking = false;
    this.#pending = undefined;
    this.#final = undefined;
    this.#last = undefined;
  }
  cancel() {
    this.#interrupt();
    return this.#request({ type: "cancel" }, "cancelled");
  }
  close() {
    this.#interrupt();
    this.#ws.close();
  }
  async next({ frame, command, audio, status, answer }) {
    if (this.#speaking) throw Error("Wait for the final transcript");
    if (!this.#input && audio !== undefined) throw muted();
    const id = String(++this.#seq);
    const previous_action = status
      ? { id: this.#last, status, answer }
      : undefined;
    const data = frameData(frame, true);
    const binary = typeof data !== "string";
    return this.#request(
      {
        frame_id: id,
        frame: binary ? "binary" : frame,
        command,
        audio,
        previous_action,
        allowed_actions: this.#allowed,
      },
      id,
      binary ? data : undefined,
    );
  }
  async startAudio({ mode = "vad" } = {}) {
    if (!this.#input) throw muted();
    this.#interrupt();
    let resolve, reject;
    const transcript = new Promise((ok, no) => {
      resolve = ok;
      reject = no;
    });
    transcript.catch(() => {}); // Also deliver failures to callers awaiting .transcript.
    const turn = { resolve, reject };
    this.#final = turn;
    await this.#request(
      { type: "audio.start", mode, allowed_actions: this.#allowed },
      "audio.ready",
    );
    let committed = false;
    const active = () => !committed && this.#speaking && this.#final === turn;
    return {
      transcript,
      write: (pcm) => {
        if (!active()) return false;
        if (this.#ws.bufferedAmount > 128000) {
          this.close();
          throw Error("Audio backpressure");
        }
        this.#ws.send(Buffer.from(pcm));
        return true;
      },
      commit: () => {
        if (active()) {
          committed = true;
          this.#ws.send(JSON.stringify({ type: "audio.commit" }));
        }
        return transcript;
      },
    };
  }
  // Pull fresh frames at the client's pace. A single pending prediction keeps
  // newer frames from stacking up. Never repeat an action on unchanged pixels.
  async *screens(source, command) {
    let previous, feedback;
    for await (const bytes of source) {
      const current = Buffer.from(bytes);
      if (previous?.equals(current) && !feedback) continue;
      const response = await this.next({
        frame: current,
        command,
        ...feedback,
      });
      command = undefined;
      feedback = yield response;
      if (["done", "blocked"].includes(response.action.type)) return;
      previous = response.action.type === "wait" ? undefined : current;
    }
  }
}

// Generate local waypoints, never operating a device or issuing another request.
export function motion(action, fps = 60) {
  const point = (p) =>
    Array.isArray(p) &&
    p.length === 2 &&
    p.every((n) => Number.isInteger(n) && n >= 0 && n <= 8191);
  const { from, to, duration_ms: ms } = action;
  if (
    !["drag", "swipe"].includes(action.type) ||
    !point(from) ||
    !point(to) ||
    !Number.isInteger(ms) ||
    ms < 50 ||
    ms > 3000 ||
    !Number.isInteger(fps) ||
    fps < 1 ||
    fps > 240
  )
    throw Error("Expected a drag or swipe and 1–240 frames per second");
  const steps = Math.ceil((ms * fps) / 1000);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps,
      ease = t * t * (3 - 2 * t);
    const at = (axis) =>
      Math.round(from[axis] + (to[axis] - from[axis]) * ease);
    return { at_ms: Math.round(ms * t), x: at(0), y: at(1) };
  });
}
