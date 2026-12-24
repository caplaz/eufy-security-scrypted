/**
 * Muxed viewers that leave or attach at an awkward moment must not leave the
 * camera streaming. Uses the real JMuxer and a real socket.
 */

import * as net from "node:net";
import { StreamServer } from "../src/stream-server";
import { wait } from "./test-utils";

jest.mock("@caplaz/eufy-security-client", () => ({
  DEVICE_EVENTS: {
    LIVESTREAM_VIDEO_DATA: "livestream video data",
    LIVESTREAM_AUDIO_DATA: "livestream audio data",
  },
}));

const SERIAL = "TEST_DEVICE_123";
const PICTURE = Buffer.from(
  "000000016742e01e9a7405037800000001" + "68ce3c80000000016588840033fffef6f0",
  "hex",
);
const ADTS_FRAME = Buffer.from("fff16040017ffc0102030405", "hex");

describe("muxed viewer lifecycle", () => {
  let server: StreamServer;
  let socket: net.Socket;
  let sendVideo: () => void;
  let sendAudio: () => void;

  beforeEach(async () => {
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
    server = new StreamServer({
      port: 0,
      host: "127.0.0.1",
      wsClient,
      serialNumber: SERIAL,
    });
    await server.start();

    const emit = (type: string, data: Buffer, metadata: object) =>
      wsClient.addEventListener.mock.calls.find((c: any[]) => c[0] === type)[1](
        { serialNumber: SERIAL, buffer: { data }, metadata },
      );
    sendVideo = () =>
      emit("livestream video data", PICTURE, {
        videoCodec: "H264",
        videoFPS: 15,
        videoWidth: 1920,
        videoHeight: 1080,
      });
    sendAudio = () =>
      emit("livestream audio data", ADTS_FRAME, { audioCodec: "AAC" });

    const attached = new Promise<void>((resolve) =>
      server.onNextConsumerAttached(resolve),
    );
    socket = net.createConnection({
      port: server.getMuxedPort()!,
      host: "127.0.0.1",
    });
    await attached;
    await wait(20);
  });

  afterEach(async () => {
    socket.destroy();
    await server.stop();
  });

  it("forgets a viewer that disconnects during the audio probe", async () => {
    sendVideo();
    await wait(20);
    // The viewer leaves, then audio ends the probe on its next check.
    socket.destroy();
    await wait(30);
    sendAudio();
    await wait(250);
    expect((server as any).muxerStreams.size).toBe(0);
  });

  it("does not restart the camera for a viewer still attaching during stop", async () => {
    sendVideo();
    // Known audio lets the muxer attach at once, while stop() is in progress.
    sendAudio();
    await server.stop();
    await wait(50);
    expect((server as any).livestreamIntendedState).toBe(false);
    expect((server as any).activityCheckInterval).toBeUndefined();
  });
});
