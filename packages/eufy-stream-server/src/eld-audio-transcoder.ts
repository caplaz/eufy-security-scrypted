import { spawn } from "node:child_process";
import type { ILogObj, Logger } from "tslog";

/**
 * Some battery cameras (e.g. eufyCam 2C) send raw AAC-ELD frames and no
 * AudioSpecificConfig. The layout is 480-sample frames, mono, 16 kHz: about 33
 * frames arrive per second, and the frame headers only parse as mono.
 */
const SAMPLE_RATE = 16000;
const FRAME_MS = 30;

/**
 * AudioSpecificConfig for AAC-ELD, mono, 480-sample frames, labelled 24 kHz.
 * FFmpeg has no ELD band tables for 16 kHz and refuses to open it. AAC uses
 * the 24 kHz tables at that rate, so the frames decode to the same samples
 * under this label, and `asetrate` then restores the real rate.
 */
const ELD_CONFIG = Buffer.from([0xf8, 0xec, 0x30, 0x00]);

const FLV_HEADER = Buffer.from("464c5601040000000900000000", "hex");
/**
 * About 15 seconds of audio. An FFmpeg this far behind has stalled. Give up
 * rather than drop frames: ADTS output has no timestamps, so a gap would leave
 * the sound permanently ahead of the video.
 */
const MAX_BUFFERED_BYTES = 64 * 1024;

/** Duration of one transcoded AAC-LC frame (1024 samples at 16 kHz). */
export const TRANSCODED_FRAME_MS = (1024 * 1000) / SAMPLE_RATE;

/** Wrap one AAC payload in an FLV audio tag. */
function flvAudioTag(
  packetType: 0 | 1,
  payload: Buffer,
  timestampMs: number,
): Buffer {
  const dataSize = payload.length + 2;
  const tag = Buffer.alloc(11 + dataSize + 4);
  tag[0] = 8; // audio
  tag.writeUIntBE(dataSize, 1, 3);
  tag.writeUIntBE(timestampMs & 0xffffff, 4, 3);
  tag[7] = (timestampMs >>> 24) & 0xff;
  tag[11] = 0xaf; // AAC; the config carries the real parameters
  tag[12] = packetType;
  payload.copy(tag, 13);
  tag.writeUInt32BE(11 + dataSize, 13 + payload.length);
  return tag;
}

export interface EldAudioTranscoderOptions {
  ffmpegPath: () => string | Promise<string>;
  logger: Logger<ILogObj>;
  /** Receives one complete ADTS AAC-LC frame at a time. */
  onFrame: (adtsFrame: Buffer) => void;
  /** Called once if conversion fails; not called after `stop()`. */
  onFailure: () => void;
}

/**
 * Converts one stream session of raw AAC-ELD to ADTS AAC-LC with FFmpeg.
 * A failure ends audio for the session and never affects video.
 */
export class EldAudioTranscoder {
  private child?: ReturnType<typeof spawn>;
  private pending: Buffer[] = [FLV_HEADER, flvAudioTag(0, ELD_CONFIG, 0)];
  private pendingBytes = 0;
  private output: Buffer = Buffer.alloc(0);
  private frames = 0;
  private closed = false;

  constructor(private readonly options: EldAudioTranscoderOptions) {
    void this.start();
  }

  write(frame: Buffer): void {
    if (this.closed) return;
    const stdin = this.child?.stdin;
    const buffered = stdin ? stdin.writableLength : this.pendingBytes;
    if (buffered > MAX_BUFFERED_BYTES) {
      this.fail("FFmpeg stopped reading");
      return;
    }

    const tag = flvAudioTag(1, frame, this.frames++ * FRAME_MS);
    if (stdin) {
      stdin.write(tag);
    } else {
      this.pending.push(tag);
      this.pendingBytes += tag.length;
    }
  }

  stop(): void {
    this.closed = true;
    this.pending = [];
    this.child?.kill("SIGKILL");
    this.child = undefined;
  }

  private async start(): Promise<void> {
    try {
      const ffmpegPath = await this.options.ffmpegPath();
      if (this.closed) return;
      const child = spawn(
        ffmpegPath,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-fflags",
          "nobuffer",
          "-probesize",
          "32",
          "-analyzeduration",
          "0",
          "-f",
          "flv",
          "-i",
          "pipe:0",
          "-map",
          "0:a:0",
          "-af",
          `asetrate=${SAMPLE_RATE}`,
          "-c:a",
          "aac",
          "-b:a",
          "48k",
          "-ar",
          String(SAMPLE_RATE),
          "-ac",
          "1",
          "-flush_packets",
          "1",
          "-f",
          "adts",
          "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      this.child = child;
      let detail = "";
      child.on("error", (error) => this.fail(error.message));
      child.on("close", (code, signal) =>
        this.fail(`FFmpeg exited (${code ?? signal}) ${detail}`.trim()),
      );
      child.stdin.on("error", (error) => this.fail(error.message));
      child.stderr.on("data", (chunk: Buffer) => {
        detail = (detail + chunk.toString()).slice(-500);
      });
      child.stdout.on("data", (chunk: Buffer) => this.acceptOutput(chunk));
      for (const data of this.pending) child.stdin.write(data);
      this.pending = [];
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  private acceptOutput(chunk: Buffer): void {
    this.output = Buffer.concat([this.output, chunk]);
    while (!this.closed && this.output.length >= 7) {
      const length =
        ((this.output[3] & 0x03) << 11) |
        (this.output[4] << 3) |
        (this.output[5] >> 5);
      if (
        this.output[0] !== 0xff ||
        (this.output[1] & 0xf0) !== 0xf0 ||
        length < 7
      ) {
        this.fail("FFmpeg returned invalid ADTS data");
        return;
      }
      if (this.output.length < length) return;
      const frame = this.output.subarray(0, length);
      this.output = this.output.subarray(length);
      this.options.onFrame(frame);
    }
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.stop();
    this.options.logger.warn(
      `AAC-ELD audio conversion stopped, continuing without audio: ${reason}`,
    );
    this.options.onFailure();
  }
}
