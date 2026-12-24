/**
 * AAC-ELD camera audio, end to end: raw frames in over the WebSocket events,
 * fMP4 with AAC-LC out of the muxed port. Uses the real JMuxer and, where
 * installed, the real FFmpeg.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EldAudioTranscoder } from "../src/eld-audio-transcoder";
import { StreamServer } from "../src/stream-server";
import { ELD_TONE_FRAMES } from "./fixtures/aac-eld-tone";
import { wait } from "./test-utils";

jest.mock("@caplaz/eufy-security-client", () => ({
  DEVICE_EVENTS: {
    LIVESTREAM_VIDEO_DATA: "livestream video data",
    LIVESTREAM_AUDIO_DATA: "livestream audio data",
  },
}));

const SERIAL = "TEST_DEVICE_123";
// The reported camera runs at 24 fps. JMuxer would time audio by that rate.
const FPS = 24;
const ACCESS_UNIT = Buffer.from([0, 0, 0, 1, 9]);

const PICTURE = Buffer.from(
  "000000016742e01e9a7405037800000001" + "68ce3c80000000016588840033fffef6f0",
  "hex",
);
const DEPENDENT = Buffer.from("00000001419a0118ffeedd", "hex");

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return execFileSync("ffmpeg", ["-hide_banner", "-encoders"], {
      stdio: ["ignore", "pipe", "ignore"],
    }).includes("libx264");
  } catch {
    return false;
  }
}

const run = (command: string, args: string[]): Buffer =>
  execFileSync(command, ["-v", "error", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });

const createServer = async (ffmpegPath: jest.Mock) => {
  const wsClient: any = {
    addEventListener: jest.fn().mockReturnValue(() => {}),
    commands: {
      device: jest.fn().mockReturnValue({
        isLivestreaming: jest
          .fn()
          .mockResolvedValueOnce({ livestreaming: false })
          .mockResolvedValue({ livestreaming: true }),
        startLivestream: jest.fn().mockResolvedValue({}),
        stopLivestream: jest.fn().mockResolvedValue({}),
      }),
    },
  };
  const server = new StreamServer({
    port: 0,
    host: "127.0.0.1",
    wsClient,
    serialNumber: SERIAL,
    ffmpegPath,
  });
  await server.start();
  const handler = (type: string) =>
    wsClient.addEventListener.mock.calls.find((c: any[]) => c[0] === type)[1];
  const onVideo = handler("livestream video data");
  const onAudio = handler("livestream audio data");
  return {
    server,
    sendVideo: (data: Buffer) =>
      onVideo({
        serialNumber: SERIAL,
        buffer: { data },
        metadata: {
          videoCodec: "H264",
          videoFPS: FPS,
          videoWidth: 160,
          videoHeight: 90,
        },
      }),
    sendAudio: (data: Buffer) =>
      onAudio({
        serialNumber: SERIAL,
        buffer: { data },
        metadata: { audioCodec: "AAC_ELD" },
      }),
  };
};

const connect = async (server: StreamServer) => {
  const received: Buffer[] = [];
  const attached = new Promise<void>((resolve) =>
    server.onNextConsumerAttached(resolve),
  );
  const socket = net.createConnection({
    port: server.getMuxedPort()!,
    host: "127.0.0.1",
  });
  socket.on("data", (chunk) => received.push(chunk as Buffer));
  await attached;
  await wait(20);
  return { socket, received };
};

(hasFfmpeg() ? describe : describe.skip)("AAC-ELD audio with FFmpeg", () => {
  it("serves audible AAC-LC in step with the video", async () => {
    const h264 = run("ffmpeg", [
      ...["-f", "lavfi", "-i", `testsrc2=size=160x90:rate=${FPS}`, "-t", "2"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency"],
      ...["-x264-params", "aud=1:keyint=999:slices=1:sliced-threads=0"],
      ...["-pix_fmt", "yuv420p", "-f", "h264", "pipe:1"],
    ]);
    const starts: number[] = [];
    for (let i = h264.indexOf(ACCESS_UNIT); i >= 0; ) {
      starts.push(i);
      i = h264.indexOf(ACCESS_UNIT, i + 1);
    }
    const pictures = starts.map((s, i) => h264.subarray(s, starts[i + 1]));

    const { server, sendVideo, sendAudio } = await createServer(
      jest.fn().mockReturnValue("ffmpeg"),
    );
    const directory = mkdtempSync(join(tmpdir(), "eld-audio-"));
    let socket: net.Socket | undefined;
    try {
      const client = await connect(server);
      socket = client.socket;

      const startedAt = Date.now();
      let video = 0;
      let audio = 0;
      while (video < pictures.length || audio < ELD_TONE_FRAMES.length) {
        const elapsed = Date.now() - startedAt;
        while (video < pictures.length && video * (1000 / FPS) <= elapsed) {
          sendVideo(pictures[video++]);
        }
        while (audio < ELD_TONE_FRAMES.length && audio * 30 <= elapsed) {
          sendAudio(ELD_TONE_FRAMES[audio++]);
        }
        await wait(5);
      }
      await wait(300);
      expect(server.getAudioStatus()).toBe("aac");

      const file = join(directory, "out.mp4");
      writeFileSync(file, Buffer.concat(client.received));
      const { streams, packets } = JSON.parse(
        run("ffprobe", [
          ...["-show_streams", "-show_packets", "-of", "json", file],
        ]).toString(),
      );
      expect(streams.find((s: any) => s.codec_type === "audio")).toMatchObject({
        codec_name: "aac",
        profile: "LC",
        sample_rate: "16000",
        channels: 1,
      });

      const end = (type: string) =>
        Math.max(
          ...packets
            .filter((p: any) => p.codec_type === type)
            .map((p: any) => Number(p.pts_time)),
        );
      expect(end("video")).toBeGreaterThan(1);
      expect(Math.abs(end("video") - end("audio"))).toBeLessThan(0.35);

      // Count rising zero crossings in half a second to find the pitch.
      const pcm = run("ffmpeg", [
        ...["-i", file, "-map", "0:a", "-af", "atrim=0.5:1"],
        ...["-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"],
      ]);
      expect(pcm.length).toBe(16000);
      let crossings = 0;
      let peak = 0;
      for (let i = 2; i < pcm.length; i += 2) {
        const sample = pcm.readInt16LE(i);
        if (pcm.readInt16LE(i - 2) < 0 && sample >= 0) crossings++;
        peak = Math.max(peak, sample);
      }
      expect(crossings * 2).toBeGreaterThan(980);
      expect(crossings * 2).toBeLessThan(1020);
      expect(peak).toBeGreaterThan(3000);
    } finally {
      socket?.destroy();
      await server.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("waits for a converter that is still starting", async () => {
    // Audio begins near the end of the 2.5 s probe and FFmpeg needs longer.
    const { server, sendVideo, sendAudio } = await createServer(
      jest.fn(async () => {
        await wait(500);
        return "ffmpeg";
      }),
    );
    let socket: net.Socket | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      const client = await connect(server);
      socket = client.socket;
      sendVideo(PICTURE);
      let i = 0;
      timer = setInterval(() => {
        sendVideo(DEPENDENT);
        if (i++ > 75) sendAudio(ELD_TONE_FRAMES[i % ELD_TONE_FRAMES.length]);
      }, 30);
      for (let n = 0; n < 100 && !client.received.length; n++) await wait(50);
      expect(Buffer.concat(client.received).includes("mp4a")).toBe(true);
    } finally {
      clearInterval(timer);
      socket?.destroy();
      await server.stop();
    }
  }, 15_000);

  it("stops promising audio when the converter dies mid-session", async () => {
    const { server, sendVideo, sendAudio } = await createServer(
      jest.fn().mockReturnValue("ffmpeg"),
    );
    let socket: net.Socket | undefined;
    try {
      ({ socket } = await connect(server));
      sendVideo(PICTURE);
      for (let i = 0; i < 100 && server.getAudioStatus() !== "aac"; i++) {
        sendAudio(ELD_TONE_FRAMES[i % ELD_TONE_FRAMES.length]);
        await wait(30);
      }
      expect(server.getAudioStatus()).toBe("aac");
      (server as any).eldTranscoder.child.kill("SIGKILL");
      for (let i = 0; i < 40 && server.getAudioStatus() === "aac"; i++) {
        await wait(25);
      }
      expect(server.getAudioStatus()).toBe("none");
    } finally {
      socket?.destroy();
      await server.stop();
    }
  });
});

describe("AAC-ELD audio without a usable converter", () => {
  it("still serves video when FFmpeg cannot start", async () => {
    const ffmpegPath = jest.fn().mockReturnValue("/nonexistent/ffmpeg");
    const { server, sendVideo, sendAudio } = await createServer(ffmpegPath);
    let socket: net.Socket | undefined;
    try {
      const client = await connect(server);
      socket = client.socket;
      sendVideo(PICTURE);
      for (let i = 0; i < 70 && !client.received.length; i++) {
        sendAudio(ELD_TONE_FRAMES[i % ELD_TONE_FRAMES.length]);
        sendVideo(DEPENDENT);
        await wait(50);
      }
      const output = Buffer.concat(client.received);
      expect(output.includes("moov")).toBe(true);
      expect(output.includes("mp4a")).toBe(false);
      expect(server.getAudioStatus()).toBe("none");
      // One failure per session: no respawn for every audio frame.
      expect(ffmpegPath).toHaveBeenCalledTimes(1);
    } finally {
      socket?.destroy();
      await server.stop();
    }
  });

  it("does not start FFmpeg without a viewer", async () => {
    const ffmpegPath = jest.fn().mockReturnValue("/nonexistent/ffmpeg");
    const { server, sendVideo, sendAudio } = await createServer(ffmpegPath);
    try {
      sendVideo(PICTURE);
      sendAudio(ELD_TONE_FRAMES[0]);
      await wait(20);
      expect(ffmpegPath).not.toHaveBeenCalled();
    } finally {
      await server.stop();
    }
  });

  it("gives up when FFmpeg stops reading instead of dropping frames", async () => {
    const onFailure = jest.fn();
    const transcoder = new EldAudioTranscoder({
      ffmpegPath: () => new Promise<string>(() => {}),
      logger: { warn: jest.fn() } as any,
      onFrame: jest.fn(),
      onFailure,
    });
    // Two minutes of audio, far beyond the buffer.
    for (let i = 0; i < 4000; i++) {
      transcoder.write(ELD_TONE_FRAMES[i % ELD_TONE_FRAMES.length]);
    }
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("does not restart the converter for a frame that arrives after a stop", async () => {
    const ffmpegPath = jest.fn().mockReturnValue("/nonexistent/ffmpeg");
    const { server, sendVideo, sendAudio } = await createServer(ffmpegPath);
    let socket: net.Socket | undefined;
    try {
      ({ socket } = await connect(server));
      sendVideo(PICTURE);
      sendAudio(ELD_TONE_FRAMES[0]);
      expect(ffmpegPath).toHaveBeenCalledTimes(1);

      // The state a slot revoke leaves behind: stopped, viewer still attached.
      (server as any).livestreamIntendedState = false;
      (server as any).setLivestreamActual(false);
      sendAudio(ELD_TONE_FRAMES[1]);
      expect(ffmpegPath).toHaveBeenCalledTimes(1);
    } finally {
      socket?.destroy();
      await server.stop();
    }
  });

  it("muxes ADTS frames directly even when they are labelled AAC-ELD", async () => {
    const ffmpegPath = jest.fn().mockReturnValue("/nonexistent/ffmpeg");
    const { server, sendVideo, sendAudio } = await createServer(ffmpegPath);
    let socket: net.Socket | undefined;
    try {
      ({ socket } = await connect(server));
      sendVideo(PICTURE);
      sendAudio(Buffer.from("fff16040017ffc0102030405", "hex"));
      expect(server.getAudioStatus()).toBe("aac");
      expect(ffmpegPath).not.toHaveBeenCalled();
    } finally {
      socket?.destroy();
      await server.stop();
    }
  });
});
