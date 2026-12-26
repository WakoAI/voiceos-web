import {
  VoiceOS,
  motion,
  actions,
  OS1Error,
  type Prediction,
  type ActionName,
} from "voiceos";

async function check(
  client: VoiceOS,
  frame: Uint8Array,
  allowed_actions: readonly ActionName[] = actions,
) {
  const { action }: Prediction = await client.next({
    frame,
    command: "Click",
    allowed_actions,
  });
  if (action.type === "drag") motion(action)[0].x.toFixed();
  if (action.type === "confirm") console.log(action.pending_action.type);
  if (action.type === "draw" && action.shape === "highlight")
    action.bounds[0].toFixed();
  const session = await client.connect({
    audio_output: true,
    onAudio: (b) => b.byteLength,
  });
  await session.next({ frame, status: "answered", answer: "12A" });
  await session.next({ frame, status: "skipped" });
  const turn = await session.startAudio();
  turn.write(frame);
  await turn.commit();
  await session.update({ audio_input: false });
  session.close();
  // @ts-expect-error A frame alone needs session context.
  await client.next({ frame });
  // @ts-expect-error Text and audio are mutually exclusive.
  await client.next({ frame, command: "Click", audio: "clip" });
  // @ts-expect-error A model can't request an arbitrary execution primitive.
  await client.connect({ allowed_actions: ["shell"] });
  // @ts-expect-error An answer must include its text.
  await session.next({ frame, status: "answered" });
}
function message(error: unknown) {
  return error instanceof OS1Error ? error.retry_after : undefined;
}
