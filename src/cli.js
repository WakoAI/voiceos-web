#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { actions, OS1Error, VoiceOS } from "./index.js";
import pkg from "../package.json" with { type: "json" };
const { version } = pkg;

const tty =
  process.stdout.isTTY &&
  !("NO_COLOR" in process.env) &&
  process.env.TERM !== "dumb";
const style = (code) => (text) =>
  tty ? "\x1b[" + code + "m" + text + "\x1b[0m" : text;
const blue = style("1;38;5;75");
const bold = style("1");
const muted = style("2");
const header =
  "\n  " +
  blue("◉") +
  bold("  VoiceOS") +
  "   " +
  blue("OS1") +
  muted("   v" + version);
const example = "Select seat 12A.";
const json = process.argv.slice(2).includes("--json");

function help() {
  console.log(
    [
      header,
      "",
      "  One screenshot. One instruction. One proposed action.",
      "",
      "  " + bold("Try it"),
      "    " +
        blue("voiceos demo") +
        muted("             Offline example · no API key"),
      "    " +
        blue("voiceos demo --live") +
        muted("      Send the sample to OS1"),
      "    " + blue('voiceos next screen.png "Select seat 12A."'),
      "",
      "  " + bold("Options"),
      "    --allow click,scroll     Actions to allow on next (default click)",
      "    --json                   Print the full response as JSON",
      "    -v, --version            Print the installed version",
      "",
      "  Live requests use VOICEOS_API_KEY and may incur charges.",
      "  " + muted("developer.voiceos.com   ·   docs.voiceos.com"),
      "",
    ].join("\n"),
  );
}

function display(result, demo, offline) {
  if (json) return console.log(JSON.stringify(result));
  const { action, width, height } = result;
  const label = offline ? "Offline example" : "Live response";
  const lines = [header + "   " + muted(label), ""];
  if (demo) {
    const hit = (x) =>
      action.type === "click" &&
      action.y >= 200 &&
      action.y < 340 &&
      action.x >= x &&
      action.x < x + 240;
    const seats = ["12A", "12B", "12C"].map((s, i) =>
      hit(80 + i * 280) ? blue("[ " + s + " ]") : muted("  " + s + "  "),
    );
    lines.push("  " + bold(example), "", "    " + seats.join("   "), "");
  }
  const proposal =
    action.type === "click"
      ? "click(" + action.x + ", " + action.y + ")"
      : JSON.stringify(action);
  lines.push(
    "  " +
      blue("→") +
      "  " +
      bold(proposal) +
      "   " +
      muted(width + " × " + height + " px"),
  );
  lines.push(
    "",
    "  " +
      muted(
        offline
          ? "Try voiceos demo --live with your API key."
          : "Proposal only. No input was applied.",
      ),
    "",
  );
  console.log(lines.join("\n"));
}

async function main() {
  const {
    values,
    positionals: [cmd, file, instruction, ...extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      json: { type: "boolean" },
      live: { type: "boolean" },
      allow: { type: "string" },
    },
  });
  if (values.version) return console.log(version);
  if (values.help || !cmd || cmd === "help") return help();
  const demo = cmd === "demo";
  if (demo && (file !== undefined || values.allow !== undefined))
    throw Error("Use voiceos demo [--live] [--json]");
  if (
    !demo &&
    (cmd !== "next" ||
      !file ||
      !instruction?.trim() ||
      extra.length ||
      values.live)
  ) {
    throw Error(
      'Use voiceos next screen.png "Select seat 12A." or voiceos --help',
    );
  }
  if (demo && !values.live) {
    return display(
      {
        id: "demo",
        width: 960,
        height: 540,
        action: { type: "click", x: 199, y: 289 },
      },
      true,
      true,
    );
  }
  const allowed_actions = (values.allow ?? "click")
    .split(",")
    .map((s) => s.trim());
  if (
    allowed_actions.some((a) => !actions.includes(a)) ||
    new Set(allowed_actions).size !== allowed_actions.length
  )
    throw Error("Choose distinct actions from " + actions.join(", "));
  const client = new VoiceOS();
  const path = demo ? new URL("./seat-map.png", import.meta.url) : file;
  const info = await stat(path);
  if (!info.isFile() || info.size > 4194304)
    throw Error("Choose a PNG or JPEG file up to 4 MiB");
  const frame = await readFile(path);
  if (process.stderr.isTTY && !json) process.stderr.write("  Asking OS1…\r");
  try {
    const result = await client.next({
      frame,
      command: demo ? example : instruction,
      allowed_actions,
    });
    display(result, demo, false);
  } finally {
    if (process.stderr.isTTY && !json) process.stderr.write("              \r");
  }
}

main().catch((error) => {
  const api = error instanceof OS1Error;
  const code = api ? error.code : "client_error";
  const message = error.code?.startsWith("ERR_PARSE_ARGS")
    ? "Invalid flags. Run voiceos --help."
    : ["ENOENT", "EACCES", "EISDIR"].includes(error.code)
      ? "Cannot read the screenshot. Check the file path."
      : error.message.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  const hint = error.retry_after
    ? " Retry with a fresh screenshot in " + error.retry_after + "s."
    : "";
  console.error(
    json
      ? JSON.stringify({
          error: { code, message, retry_after: error.retry_after },
        })
      : "  VoiceOS · " + (api ? code + " · " : "") + message + hint,
  );
  process.exitCode = 1;
});
