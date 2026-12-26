export type Point = [number, number];
type Physical =
  | {
      type: "click" | "double_click" | "right_click" | "move" | "tap";
      x: number;
      y: number;
    }
  | { type: "long_press"; x: number; y: number; duration_ms: number }
  | { type: "drag" | "swipe"; from: Point; to: Point; duration_ms: number }
  | { type: "scroll"; x: number; y: number; delta_x: number; delta_y: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string }
  | { type: "hotkey"; keys: string[] };
export type Action =
  | Physical
  | { type: "point"; x: number; y: number }
  | { type: "draw"; shape: "circle"; center: Point; radius: number }
  | { type: "draw"; shape: "arrow" | "underline"; from: Point; to: Point }
  | {
      type: "draw";
      shape: "highlight";
      bounds: [number, number, number, number];
    }
  | { type: "confirm"; message: string; pending_action: Physical }
  | { type: "ask"; message: string }
  | { type: "describe"; text: string }
  | { type: "wait" | "blocked" | "done" };

export type ActionName = Exclude<Action["type"], "done" | "blocked" | "wait">;
export const actions: readonly ActionName[];
export type Frame = Uint8Array | string;
export type Speech =
  | { status: "unavailable" }
  | ({ format: "pcm_s16le"; sample_rate: 16000; channels: 1 } & (
      | { status: "complete"; audio: string }
      | { status: "streaming" }
    ));
export interface Prediction {
  id: string;
  frame_id?: string;
  width: number;
  height: number;
  action: Action;
  speech?: Speech;
}
export interface AudioSettings {
  audio_input?: boolean;
  audio_output?: boolean;
}
export interface ConnectionOptions extends AudioSettings {
  allowed_actions?: readonly ActionName[];
  onAudio?: (pcm: Uint8Array, id: string) => void;
  onAudioStop?: () => void;
  onPartial?: (text: string) => void;
}
type Instruction =
  | { command: string; audio?: never }
  | { command?: never; audio: string };
export type NextRequest = Instruction &
  AudioSettings & {
    frame: Frame;
    model?: "os1";
    frame_id?: string;
    signal?: AbortSignal;
    allowed_actions?: readonly ActionName[];
  };
export class OS1Error extends Error {
  constructor(
    error: { code: string; message: string; retry_after?: number },
    status?: number,
  );
  readonly code: string;
  readonly retry_after?: number;
  readonly status?: number;
}
export class VoiceOS {
  constructor(options?: { apiKey?: string; baseURL?: string });
  /** Return one proposal, with coordinates in the original image. */
  next(request: NextRequest): Promise<Prediction>;
  connect(options?: ConnectionOptions): Promise<Session>;
}
export type Feedback =
  | { status: "answered"; answer: string }
  | { status: "executed" | "failed" | "skipped" | "denied"; answer?: never };
export interface VoiceTurn {
  readonly transcript: Promise<string>;
  /** Return false if this turn has already ended. */
  write(pcm: Uint8Array): boolean;
  commit(): Promise<string>;
}
export interface Session {
  next(
    request: { frame: Frame } & (
      | Instruction
      | { command?: never; audio?: never }
    ) &
      (Feedback | { status?: never; answer?: never }),
  ): Promise<Prediction>;
  update(
    options: AudioSettings,
  ): Promise<Required<AudioSettings> & { type: "session.updated" }>;
  startAudio(options?: { mode?: "vad" | "manual" }): Promise<VoiceTurn>;
  waitForSpeech(): Promise<
    "complete" | "unavailable" | "interrupted" | "silent"
  >;
  screens(
    source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    command: string,
  ): AsyncGenerator<Prediction, void, Feedback | undefined>;
  cancel(): Promise<{ type: "cancelled" }>;
  close(): void;
}
export function motion(
  action: Extract<Action, { type: "drag" | "swipe" }>,
  fps?: number,
): { at_ms: number; x: number; y: number }[];
