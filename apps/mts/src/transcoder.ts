// The encoder (EP-16.2): a port, and the FFmpeg subprocess behind it.
//
// Node's job here is supervision, not encoding — spawn it, read its progress, kill it when asked,
// and classify what came back. Three outcomes, kept apart because the job does different things
// with each:
//
//   an output          the file exists and its size is known; the caller checksums it.
//   TranscodeRefusal   FFmpeg READ the input and refused it — not media, or media it cannot
//                      decode. No number of retries makes an unreadable file readable, so the
//                      job goes to dead-letter rather than round the retry loop.
//   anything else      the tool or the machine failed: a missing binary, no space, a kill. The
//                      attempt is retried, because the next one may well succeed.
//
// Cancellation is a first-class argument rather than a `kill()` on some handle the caller has to
// keep: a transcode outlives the request that asked for it, and the thing that cancels it is a
// pod shutting down or an operator, both of which have an AbortSignal and nothing else.

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

/** One input of a multi-input run, seeked at the INPUT (`-ss`/`-t` before `-i`). */
export interface TranscodeInput {
  path: string;
  /** Where to start reading, in seconds. Accurate on a re-encode, and nothing before it is decoded. */
  seekSec?: number;
  /** How much of it to read, in seconds. */
  durationSec?: number;
}

export interface TranscodeSpec {
  inputPath: string;
  /**
   * Several inputs instead of `inputPath` (a render, EP-26.6: one per clip). The `args` then name
   * them by index — `-filter_complex` and `-map` — and `inputPath` is only what the error says.
   */
  inputs?: readonly TranscodeInput[];
  outputPath: string;
  /** The arguments between input and output — the preset's. */
  args: readonly string[];
  /** For progress: the input's duration, when something already knows it. */
  durationSec?: number;
}

export interface TranscodeOutput {
  sizeBytes: number;
  /** What the encoder reported for the OUTPUT, when it reported one. */
  durationSec?: number;
}

/** The input is at fault. Never retried: the bytes will be the same next time. */
export class TranscodeRefusal extends Error {
  override readonly name = 'TranscodeRefusal';
}

export interface Transcoder {
  /**
   * Produce one output. Resolves when the file is written, throws {@link TranscodeRefusal} when
   * the input is at fault, and anything else when the tool or the machine is.
   *
   * `onProgress` is best-effort and may never be called — mts.md says progress drives progress
   * bars, not state, and a caller that waits for it waits forever on a still.
   */
  run(
    spec: TranscodeSpec,
    options?: {
      signal?: AbortSignal;
      /** `speed` is the realtime factor FFmpeg reports (2.0 = twice realtime), when it reports one. */
      onProgress?: (percent: number, speed?: number) => void;
    },
  ): Promise<TranscodeOutput>;
  /**
   * The input's duration in seconds, or undefined when it cannot be read.
   *
   * What turns FFmpeg's `out_time` into a percentage. Without it there is no progress to report —
   * which is what shipped in #349: the service never asked, the adapter never reported, and the
   * job's `percent` sat at 0 until it jumped to 100. Undefined is not an error: a transcode without
   * a progress bar is still a transcode.
   */
  probeDuration(inputPath: string): Promise<number | undefined>;
  /**
   * Does the input carry an audio stream? A render (EP-26.6) joins clips with the `concat` filter,
   * which must be told how many audio streams each segment has — and a silent source asked for one
   * is an FFmpeg error, not a silent output. Unreadable reads as no audio.
   */
  hasAudio(inputPath: string): Promise<boolean>;
  /**
   * The video stream's frame rate in frames per second, unrounded (`30000/1001` → 29.97…), or
   * undefined when there is no video stream or it cannot be read. EP-26.4: recorded on every moving
   * rendition, because the editing proxy's rate IS the editor's frame grid (ADR-0011 point 5).
   */
  probeFrameRate(path: string): Promise<number | undefined>;
  /**
   * Can this node actually encode with `encoder` (e.g. `h264_nvenc`)? Decided by a one-frame test
   * encode, not by `-encoders`: a build that LISTS NVENC on a node without the card is the normal
   * case, and it fails only when used. Cached per encoder for the life of the process.
   */
  encoderUsable(encoder: string): Promise<boolean>;
  /** Is the binary there — for readiness, so a deploy without FFmpeg is visible before a job is. */
  available(): Promise<boolean>;
}

export interface FfmpegOptions {
  /** The binary; `ffmpeg` on the PATH by default. */
  binary?: string;
  /** For the input's duration; `ffprobe` on the PATH by default — the same package ships both. */
  probeBinary?: string;
  /**
   * The ceiling on one output. Past it the process is killed and the attempt is RETRYABLE: a
   * transcode that ran out of time may be the machine's fault, unlike one FFmpeg refused.
   */
  timeoutMs?: number;
  /** How long a killed process has to exit before SIGKILL. */
  graceMs?: number;
}

export const DEFAULT_TRANSCODE_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_GRACE_MS = 5_000;

/**
 * The lines FFmpeg prints when it will not decode the input. Matching on prose is unpleasant and
 * version-dependent, which is why the set is narrow and the DEFAULT is to retry: mistaking a
 * machine fault for a bad file dead-letters something that would have worked, and that is the
 * more expensive error of the two.
 */
const REFUSAL_PATTERNS = [
  /Invalid data found when processing input/i,
  /Unknown format|Unrecognized/i,
  /Decoder \(codec .*\) not found/i,
  /does not contain any stream/i,
  /Output file (is empty|does not contain any stream)/i,
  /moov atom not found/i,
  // MXF's own refusals (the broadcast preset): a frame rate no broadcast format uses, and an
  // input with no picture to put in the one video track MXF requires. Both are the input's.
  /Unsupported frame rate/i,
  /there must be exactly one video stream/i,
];

/**
 * Reads FFmpeg's `-progress pipe:1` stream, a block of `key=value` lines at a time, and reports a
 * percentage of `durationSec` when each block ends.
 *
 * Exported so the parsing is tested on the exact lines FFmpeg prints rather than on whatever one
 * run of the real binary happens to print (#718).
 */
export function progressReader(
  durationSec: number | undefined,
  onProgress?: (percent: number, speed?: number) => void,
): { push(chunk: string): void; outputDurationSec(): number | undefined } {
  let outputDurationSec: number | undefined;
  let speed: number | undefined;
  // A chunk is whatever the pipe delivered, not a line: one can end mid-line, and the rest of
  // that line opens the next chunk. Split per chunk and `out_time_us=12` + `34000` reads as 12.
  let partial = '';

  const line = (text: string): void => {
    const [key, value] = text.trim().split('=');
    if (key === 'out_time_us' || key === 'out_time_ms') {
      // `out_time_ms` is a misnomer in FFmpeg's own output: it is MICROseconds, the same as
      // `out_time_us`. Reading it as milliseconds makes every progress report 1000x too small,
      // which looks like a stuck job rather than a wrong unit.
      const seconds = Number(value) / 1_000_000;
      // NEGATIVE early on: an encoder that reorders frames (x264's B-frames) starts its output
      // timeline a frame before zero, so the first block of a proxy can say `-40000` (-1 frame at
      // 25 fps). It is a position before the start, i.e. 0 — not a fault, and not a percentage
      // below zero, which is what the port promised never to report (#718). `N/A` is not finite.
      if (Number.isFinite(seconds)) outputDurationSec = Math.max(0, seconds);
    } else if (key === 'speed') {
      // `speed=2.34x`, or `N/A` until FFmpeg has timed enough frames to say.
      const factor = Number.parseFloat(value ?? '');
      speed = Number.isFinite(factor) ? factor : undefined;
    } else if (key === 'progress') {
      // Each block ENDS with `progress=continue|end`, and that is when to report: `speed` comes
      // AFTER `out_time` within a block, so reporting on `out_time` always carried the previous
      // block's speed — `N/A` on a short job. The real-binary test caught it.
      if (outputDurationSec !== undefined && durationSec && durationSec > 0 && onProgress) {
        onProgress(Math.min(100, (outputDurationSec / durationSec) * 100), speed);
      }
    }
  };

  return {
    push(chunk) {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      for (const text of lines) line(text);
    },
    outputDurationSec: () => outputDurationSec,
  };
}

export function ffmpegTranscoder(options: FfmpegOptions = {}): Transcoder {
  const binary = options.binary ?? 'ffmpeg';
  const probeBinary = options.probeBinary ?? 'ffprobe';
  const usable = new Map<string, Promise<boolean>>();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TRANSCODE_TIMEOUT_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

  return {
    async run(spec, runOptions = {}) {
      // `-nostdin` because a transcode has no console: without it FFmpeg can block reading a
      // stdin nobody will ever write to. `-y` because the output path is ours and a retry of the
      // same attempt must overwrite its own half-written file rather than stop and ask.
      const args = [
        '-nostdin',
        '-y',
        '-loglevel',
        'error',
        '-progress',
        'pipe:1',
        ...inputArgs(spec),
        ...spec.args,
        spec.outputPath,
      ];

      const stderr: string[] = [];

      const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });

      const finished = new Promise<{ code: number | null; error?: Error }>((resolve) => {
        child.on('error', (error) => resolve({ code: null, error }));
        child.on('close', (code) => resolve({ code }));
      });

      let timedOut = false;
      let cancelled = false;
      const stop = (): void => {
        child.kill('SIGTERM');
        // A transcode that ignores SIGTERM is holding a CPU we need back. The grace is generous
        // enough for FFmpeg to flush its output file and short enough to matter to a drain.
        setTimeout(() => child.kill('SIGKILL'), graceMs).unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      const onAbort = (): void => {
        cancelled = true;
        stop();
      };
      runOptions.signal?.addEventListener('abort', onAbort, { once: true });

      const progress = progressReader(spec.durationSec, runOptions.onProgress);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => progress.push(chunk));
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr.push(chunk);
        // Bounded: a pathological input can print a line per frame, and the reason field this
        // ends up in is a sentence, not a log.
        if (stderr.length > 50) stderr.splice(0, stderr.length - 50);
      });

      const { code, error } = await finished;
      clearTimeout(timer);
      runOptions.signal?.removeEventListener('abort', onAbort);

      const message = stderr.join('').trim();
      if (cancelled) throw new Error('transcode cancelled');
      if (timedOut) throw new Error(`transcode exceeded ${timeoutMs}ms`);
      if (error) throw error;
      if (code !== 0) {
        if (REFUSAL_PATTERNS.some((p) => p.test(message))) {
          throw new TranscodeRefusal(message || `ffmpeg refused the input (exit ${code})`);
        }
        throw new Error(message || `ffmpeg exited ${code}`);
      }

      // The file, not the exit code, is the evidence. FFmpeg can exit 0 having written nothing
      // when every input stream was filtered away — a "success" that produces no rendition is a
      // refusal of the input, not a completion.
      const info = await stat(spec.outputPath).catch(() => undefined);
      if (!info || info.size === 0) {
        throw new TranscodeRefusal(message || 'ffmpeg produced no output');
      }

      const durationSec = progress.outputDurationSec();
      return { sizeBytes: info.size, ...(durationSec !== undefined ? { durationSec } : {}) };
    },

    async probeDuration(inputPath) {
      return new Promise<number | undefined>((resolve) => {
        let out = '';
        const child = spawn(
          probeBinary,
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', inputPath],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => (out += chunk));
        child.on('error', () => resolve(undefined));
        child.on('close', (code) => {
          const seconds = Number.parseFloat(out.trim());
          resolve(code === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined);
        });
      });
    },

    async probeFrameRate(path) {
      return new Promise<number | undefined>((resolve) => {
        let out = '';
        const child = spawn(
          probeBinary,
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=avg_frame_rate',
            '-of',
            'csv=p=0',
            path,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => (out += chunk));
        child.on('error', () => resolve(undefined));
        child.on('close', (code) => resolve(code === 0 ? parseFrameRate(out) : undefined));
      });
    },

    async hasAudio(inputPath) {
      return new Promise<boolean>((resolve) => {
        let out = '';
        const child = spawn(
          probeBinary,
          [
            '-v',
            'error',
            '-select_streams',
            'a',
            '-show_entries',
            'stream=index',
            '-of',
            'csv=p=0',
            inputPath,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => (out += chunk));
        child.on('error', () => resolve(false));
        child.on('close', (code) => resolve(code === 0 && out.trim() !== ''));
      });
    },

    encoderUsable(encoder) {
      let answer = usable.get(encoder);
      if (!answer) {
        answer = new Promise<boolean>((resolve) => {
          const child = spawn(
            binary,
            [
              '-nostdin',
              '-loglevel',
              'error',
              '-f',
              'lavfi',
              '-i',
              'color=size=256x144:rate=25:duration=0.04',
              '-frames:v',
              '1',
              '-c:v',
              encoder,
              '-f',
              'null',
              '-',
            ],
            { stdio: 'ignore' },
          );
          child.on('error', () => resolve(false));
          child.on('close', (code) => resolve(code === 0));
        });
        usable.set(encoder, answer);
      }
      return answer;
    },

    async available() {
      return new Promise<boolean>((resolve) => {
        const child = spawn(binary, ['-version'], { stdio: 'ignore' });
        child.on('error', () => resolve(false));
        child.on('close', (code) => resolve(code === 0));
      });
    },
  };
}

/** The `-i` arguments: one input, or several, each seeked at the input (a render's clips). */
export function inputArgs(spec: Pick<TranscodeSpec, 'inputPath' | 'inputs'>): string[] {
  if (spec.inputs === undefined || spec.inputs.length === 0) return ['-i', spec.inputPath];
  return spec.inputs.flatMap((input) => [
    ...(input.seekSec !== undefined ? ['-ss', seconds(input.seekSec)] : []),
    ...(input.durationSec !== undefined ? ['-t', seconds(input.durationSec)] : []),
    '-i',
    input.path,
  ]);
}

/**
 * Seconds as FFmpeg reads them: fixed to the microsecond, never exponent notation — `1e-7` is not
 * a time FFmpeg parses, and a float's shortest string can be one.
 */
function seconds(value: number): string {
  return value.toFixed(6);
}

/**
 * ffprobe's rate, `num/den` (`30000/1001`, `25/1`) or a bare number, as frames per second.
 * `0/0` — what ffprobe says of a stream with no rate (a still, a data track) — is undefined.
 */
export function parseFrameRate(text: string): number | undefined {
  const first = text.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const m = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/.exec(first);
  if (!m) return undefined;
  const fps = Number(m[1]) / (m[2] !== undefined ? Number(m[2]) : 1);
  return Number.isFinite(fps) && fps > 0 ? fps : undefined;
}
