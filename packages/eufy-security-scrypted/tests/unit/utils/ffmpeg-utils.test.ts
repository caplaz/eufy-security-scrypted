import { FFmpegUtils } from "../../../src/utils/ffmpeg-utils";

// Stand in for an FFmpeg that exits without reading its input.
jest.mock("child_process", () => {
  const actual = jest.requireActual("child_process");
  return { ...actual, spawn: () => actual.spawn("sh", ["-c", "exit 1"]) };
});

describe("FFmpegUtils.convertH264ToJPEG", () => {
  it("rejects when FFmpeg exits before reading the keyframe", async () => {
    // Larger than a pipe buffer, so the write is still pending at exit. The
    // resulting EPIPE must not surface as an uncaught exception.
    await expect(
      FFmpegUtils.convertH264ToJPEG(Buffer.alloc(1024 * 1024)),
    ).rejects.toThrow("FFmpeg conversion failed with code 1");
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});
