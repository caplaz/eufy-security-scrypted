/**
 * Tests for StreamServer
 */

import * as net from "net";
import { Duplex } from "stream";
import { StreamServer } from "../src/stream-server";
import {
  createTestLogger,
  createTestH264Data,
  createTestHevcData,
  createTestHevcVpsData,
  createTestHevcSpsData,
  createTestHevcPpsData,
  createTestHevcPFrameData,
  wait,
} from "./test-utils";

// Mock the eufy-security-client
jest.mock("@caplaz/eufy-security-client", () => ({
  DEVICE_EVENTS: {
    LIVESTREAM_VIDEO_DATA: "livestream video data",
    LIVESTREAM_AUDIO_DATA: "livestream audio data",
  },
}));

jest.mock("jmuxer", () => {
  const { Duplex } = require("stream");
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      feed: jest.fn(),
      createStream: jest.fn(() => new Duplex({ read() {} })),
      destroy: jest.fn(),
    })),
  };
});

describe("StreamServer", () => {
  let server: StreamServer;
  let testPort: number;
  let mockWsClient: any;

  beforeEach(() => {
    // Use random port for testing to avoid conflicts
    testPort = 9000 + Math.floor(Math.random() * 1000);

    // Create mock WebSocket client
    mockWsClient = {
      addEventListener: jest.fn().mockReturnValue(() => {}),
      commands: {
        device: jest.fn().mockReturnValue({
          startLivestream: jest.fn().mockResolvedValue({}),
          stopLivestream: jest.fn().mockResolvedValue({}),
        }),
      },
    };

    server = new StreamServer({
      port: testPort,
      host: "127.0.0.1",
      wsClient: mockWsClient,
      serialNumber: "TEST_DEVICE_123",
    });
  });

  afterEach(async () => {
    if (server.isRunning()) {
      await server.stop();
    }
  });

  describe("server lifecycle", () => {
    it("should start and stop successfully", async () => {
      expect(server.isRunning()).toBe(false);

      await server.start();
      expect(server.isRunning()).toBe(true);

      await server.stop();
      expect(server.isRunning()).toBe(false);
    });

    it("should emit started and stopped events", async () => {
      const startedSpy = jest.fn();
      const stoppedSpy = jest.fn();

      server.on("started", startedSpy);
      server.on("stopped", stoppedSpy);

      await server.start();
      expect(startedSpy).toHaveBeenCalledTimes(1);

      await server.stop();
      expect(stoppedSpy).toHaveBeenCalledTimes(1);
    });

    it("should reject starting when already running", async () => {
      await server.start();

      await expect(server.start()).rejects.toThrow("Server is already running");
    });

    it("reinstalls WebSocket listeners after a normal stop/start", async () => {
      const listeners: Array<{
        event: string;
        callback: (event: any) => void;
      }> = [];
      mockWsClient.addEventListener.mockImplementation(
        (event: string, callback: (payload: any) => void) => {
          const listener = { event, callback };
          listeners.push(listener);
          return () => {
            const index = listeners.indexOf(listener);
            if (index !== -1) listeners.splice(index, 1);
            return index !== -1;
          };
        },
      );

      const restarted = new StreamServer({
        port: testPort + 1,
        host: "127.0.0.1",
        wsClient: mockWsClient,
        serialNumber: "TEST_DEVICE_123",
      });
      await restarted.start();
      await restarted.stop();
      await restarted.start();

      const video = listeners.find(
        ({ event }) => event === "livestream video data",
      );
      const audio = listeners.find(
        ({ event }) => event === "livestream audio data",
      );
      video?.callback({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "H264",
          videoFPS: 15,
          videoWidth: 1280,
          videoHeight: 720,
        },
      });
      audio?.callback({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0, 0x1f, 0xfc]) },
        metadata: { audioCodec: "AAC" },
      });

      expect(restarted.getVideoMetadata()?.videoCodec).toBe("H264");
      expect(restarted.getAudioStatus()).toBe("aac");
      await restarted.stop();
    });
  });

  describe("client connections", () => {
    it("should handle client connections", async () => {
      await server.start();

      const clientConnectedSpy = jest.fn();
      const clientDisconnectedSpy = jest.fn();

      server.on("clientConnected", clientConnectedSpy);
      server.on("clientDisconnected", clientDisconnectedSpy);

      // Create test client
      const client = new net.Socket();

      await new Promise<void>((resolve) => {
        client.connect(testPort, "127.0.0.1", () => {
          resolve();
        });
      });

      // Wait for connection event
      await wait(50);
      expect(clientConnectedSpy).toHaveBeenCalledTimes(1);
      expect(server.getActiveConnectionCount()).toBe(1);

      // Close client
      client.destroy();

      // Wait for disconnection event
      await wait(50);
      expect(clientDisconnectedSpy).toHaveBeenCalledTimes(1);
      expect(server.getActiveConnectionCount()).toBe(0);
    });

    it("notifies one next-consumer callback once and supports unsubscribe", async () => {
      await server.start();
      const attached = jest.fn();
      const unsubscribe = server.onNextConsumerAttached(attached);

      const client = net.createConnection({
        port: testPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => client.on("connect", resolve));
      await wait(20);
      expect(attached).toHaveBeenCalledTimes(1);

      const ignored = jest.fn();
      const removeIgnored = server.onNextConsumerAttached(ignored);
      removeIgnored();
      const second = net.createConnection({
        port: testPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => second.on("connect", resolve));
      await wait(20);
      expect(ignored).not.toHaveBeenCalled();
      unsubscribe();
      client.destroy();
      second.destroy();
    });

    it("notifies once when a muxed client attaches while pending and not again on muxer activation", async () => {
      await server.start();
      const attached = jest.fn();
      server.onNextConsumerAttached(attached);

      const socket = net.createConnection({
        port: server.getMuxedPort()!,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      await wait(20);
      expect((server as any).pendingMuxerSockets.size).toBe(1);
      expect(attached).toHaveBeenCalledTimes(1);

      const videoCallback = mockWsClient.addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream video data",
      )[1];
      (server as any).deliversAudio = true;
      videoCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "H264",
          videoFPS: 15,
          videoWidth: 1280,
          videoHeight: 720,
        },
      });
      await wait(20);
      expect((server as any).muxerStreams.size).toBe(1);
      expect(attached).toHaveBeenCalledTimes(1);
      socket.destroy();
    });
  });

  describe("video streaming", () => {
    it("should stream video data to connected clients", async () => {
      await server.start();

      // Create test client
      const client = new net.Socket();
      const receivedData: Buffer[] = [];

      client.on("data", (data) => {
        receivedData.push(data as Buffer);
      });

      await new Promise<void>((resolve) => {
        client.connect(testPort, "127.0.0.1", () => {
          resolve();
        });
      });

      // Wait for connection
      await wait(50);

      // Stream video data
      const testData = createTestH264Data();
      const success = await server.streamVideo(testData, Date.now(), true);

      expect(success).toBe(true);

      // Wait for data to be received
      await wait(50);

      expect(receivedData).toHaveLength(1);
      expect(receivedData[0]).toEqual(testData);

      client.destroy();
    });

    it("should reject invalid video data", async () => {
      await server.start();

      const invalidData = Buffer.from([0xff, 0xff, 0xff, 0xff]);
      const success = await server.streamVideo(invalidData);

      expect(success).toBe(false);
    });

    it("should handle streaming when no clients connected", async () => {
      await server.start();

      const testData = createTestH264Data();
      const success = await server.streamVideo(testData);

      expect(success).toBe(true); // Should succeed even with no clients
    });

    it("should reject streaming when server not active", async () => {
      const testData = createTestH264Data();
      const success = await server.streamVideo(testData);

      expect(success).toBe(false);
    });
  });

  describe("statistics", () => {
    it("should provide server statistics", async () => {
      await server.start();

      // Wait a small amount of time for uptime calculation
      await wait(10);

      const stats = server.getStats();

      expect(stats.isActive).toBe(true);
      expect(stats.port).toBe(testPort);
      expect(stats.uptime).toBeGreaterThanOrEqual(0);
      expect(stats.connections.active).toBe(0);
      expect(stats.streaming.framesProcessed).toBe(0);
    });

    it("should update statistics after streaming", async () => {
      await server.start();

      const testData = createTestH264Data();
      await server.streamVideo(testData);

      const stats = server.getStats();

      expect(stats.streaming.framesProcessed).toBe(1);
      expect(stats.streaming.bytesTransferred).toBe(testData.length);
      expect(stats.streaming.lastFrameTime).not.toBeNull();
    });

    it("should reset statistics", async () => {
      await server.start();

      const testData = createTestH264Data();
      await server.streamVideo(testData);

      server.resetStats();

      const stats = server.getStats();
      expect(stats.streaming.framesProcessed).toBe(0);
      expect(stats.streaming.bytesTransferred).toBe(0);
      expect(stats.streaming.lastFrameTime).toBeNull();
    });
  });

  describe("snapshot capture", () => {
    it("should capture snapshot from stream", async () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();

      // Get the event handler that was registered
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      // Start snapshot capture in background
      const snapshotPromise = serverWithWs.captureSnapshot(5000);

      // Wait a bit for the snapshot request to be registered
      await wait(100);

      // Simulate receiving a keyframe event
      const testH264Keyframe = createTestH264Data();
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: testH264Keyframe },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      // Wait for snapshot to resolve
      const snapshot = await snapshotPromise;

      expect(snapshot).toEqual(testH264Keyframe);
      expect(snapshot.length).toBeGreaterThan(0);

      await serverWithWs.stop();
    });

    it("should timeout if no keyframe received", async () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();

      // Try to capture snapshot with short timeout and no keyframe
      await expect(serverWithWs.captureSnapshot(100)).rejects.toThrow(
        /Snapshot capture timed out/,
      );

      await serverWithWs.stop();
    });

    it("should handle multiple simultaneous snapshot requests", async () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();

      // Get the event handler that was registered
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      // Start multiple snapshot captures
      const snapshot1Promise = serverWithWs.captureSnapshot(5000);
      const snapshot2Promise = serverWithWs.captureSnapshot(5000);

      // Wait a bit for the snapshot requests to be registered
      await wait(100);

      // Simulate receiving a keyframe event
      const testH264Keyframe = createTestH264Data();
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: testH264Keyframe },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      // Wait for both snapshots to resolve
      const [snapshot1, snapshot2] = await Promise.all([
        snapshot1Promise,
        snapshot2Promise,
      ]);

      expect(snapshot1).toEqual(testH264Keyframe);
      expect(snapshot2).toEqual(testH264Keyframe);

      await serverWithWs.stop();
    });
  });

  describe("WebSocket integration", () => {
    it("should setup WebSocket listener when wsClient and serialNumber provided", () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      expect(mockWsClient.addEventListener).toHaveBeenCalledWith(
        "livestream video data",
        expect.any(Function),
        {
          source: "device",
          serialNumber: "TEST123",
        },
      );
    });

    it("should handle video data events from WebSocket", async () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();

      // Create test client
      const client = new net.Socket();
      const receivedData: Buffer[] = [];

      client.on("data", (data) => {
        receivedData.push(data as Buffer);
      });

      await new Promise<void>((resolve) => {
        client.connect(testPort, "127.0.0.1", () => {
          resolve();
        });
      });

      // Wait for connection
      await wait(50);

      // Get the event handler that was registered
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      // Simulate receiving video data event
      const testH264Data = createTestH264Data();
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: testH264Data },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      // Wait for data to be processed and received
      await wait(50);

      expect(receivedData).toHaveLength(1);
      expect(receivedData[0]).toEqual(testH264Data);

      client.destroy();
      await serverWithWs.stop();
    });

    it("should filter events by serial number", async () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();

      // Create test client
      const client = new net.Socket();
      const receivedData: Buffer[] = [];

      client.on("data", (data) => {
        receivedData.push(data as Buffer);
      });

      await new Promise<void>((resolve) => {
        client.connect(testPort, "127.0.0.1", () => {
          resolve();
        });
      });

      // Wait for connection
      await wait(50);

      // Get the event handler that was registered
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      // Simulate receiving video data event for different serial number
      const testH264Data = createTestH264Data();
      eventHandler({
        serialNumber: "OTHER456", // Different serial number
        buffer: { data: testH264Data },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      // Wait a bit
      await wait(50);

      // Should not have received any data since serial numbers don't match
      expect(receivedData).toHaveLength(0);

      client.destroy();
      await serverWithWs.stop();
    });

    it("should cleanup WebSocket event listener on stop", async () => {
      const mockEventRemover = jest.fn();
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(mockEventRemover),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();
      await serverWithWs.stop();

      // Two event listeners are registered: one for video data, one for audio data
      expect(mockEventRemover).toHaveBeenCalledTimes(2);
    });
  });

  describe("SPS/PPS header caching", () => {
    it("should cache SPS/PPS headers and send to new clients", async () => {
      const { createTestSPSData, createTestPPSData } = require("./test-utils");

      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };

      const serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });

      await serverWithWs.start();

      // Get the WebSocket event handler
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      // Simulate receiving SPS header
      const spsData = createTestSPSData();
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: spsData },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      await wait(50);

      // Simulate receiving PPS header
      const ppsData = createTestPPSData();
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: ppsData },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      await wait(50);

      // Now connect a client - it should receive cached SPS/PPS headers
      const client = new net.Socket();
      const receivedData: Buffer[] = [];

      client.on("data", (data) => {
        receivedData.push(data as Buffer);
      });

      await new Promise<void>((resolve) => {
        client.connect(testPort, "127.0.0.1", () => {
          resolve();
        });
      });

      // Wait for headers to be sent
      await wait(100);

      // Client should have received at least one buffer
      expect(receivedData.length).toBeGreaterThanOrEqual(1);

      // Combine all received buffers for verification
      const combinedData = Buffer.concat(receivedData);

      // Verify we received SPS (contains NAL type 7)
      const hasSPS =
        combinedData.includes(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67])) ||
        combinedData.includes(Buffer.from([0x00, 0x00, 0x01, 0x67]));
      expect(hasSPS).toBe(true);

      // Verify we received PPS (contains NAL type 8)
      const hasPPS =
        combinedData.includes(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68])) ||
        combinedData.includes(Buffer.from([0x00, 0x00, 0x01, 0x68]));
      expect(hasPPS).toBe(true);

      client.destroy();
      await serverWithWs.stop();
    });
  });

  describe("H.265 / HEVC support", () => {
    let serverWithWs: StreamServer;
    let eventHandler: (event: any) => void;

    const makeH265WsClient = () => ({
      addEventListener: jest.fn().mockReturnValue(() => {}),
      commands: {
        device: jest.fn().mockReturnValue({
          startLivestream: jest.fn().mockResolvedValue({}),
          stopLivestream: jest.fn().mockResolvedValue({}),
        }),
      },
    });

    const h265Metadata = {
      videoCodec: "H265",
      videoFPS: 30,
      videoWidth: 1920,
      videoHeight: 1080,
    };

    beforeEach(async () => {
      const wsClient = makeH265WsClient();
      serverWithWs = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "H265_DEVICE",
      });
      await serverWithWs.start();
      eventHandler = wsClient.addEventListener.mock.calls[0][1];
    });

    afterEach(async () => {
      if (serverWithWs.isRunning()) await serverWithWs.stop();
    });

    it("detects H.265 keyframe and resolves snapshot", async () => {
      const hevcData = createTestHevcData(); // VPS+SPS+PPS+IDR

      // Kick off snapshot; wait for its internal resolver to be registered
      const snapshotPromise = serverWithWs.captureSnapshot(3000);
      await wait(100);

      // Simulate first video data event with H.265 IDR access unit
      eventHandler({
        serialNumber: "H265_DEVICE",
        buffer: { data: hevcData },
        metadata: h265Metadata,
      });

      const snapshot = await snapshotPromise;
      expect(snapshot.length).toBeGreaterThan(0);
      expect(snapshot).toEqual(hevcData);
    });

    it("does NOT resolve snapshot on H.265 P-frame (TRAIL_R)", async () => {
      const pFrame = createTestHevcPFrameData();

      // Seed metadata first so the server knows it's H.265
      eventHandler({
        serialNumber: "H265_DEVICE",
        buffer: { data: createTestHevcData() },
        metadata: h265Metadata,
      });
      await wait(50);

      // Start snapshot; wait for resolver to register
      const snapshotPromise = serverWithWs.captureSnapshot(200);
      await wait(50);

      // P-frame must not resolve the snapshot
      eventHandler({
        serialNumber: "H265_DEVICE",
        buffer: { data: pFrame },
        metadata: h265Metadata,
      });

      await expect(snapshotPromise).rejects.toThrow(/timed out/i);
    });

    it("does NOT resolve snapshot on H.265 parameter sets without IRAP", async () => {
      // Seed metadata via a parameter-set-only event (codec still gets
      // detected from event.metadata).
      const psOnly = Buffer.concat([
        createTestHevcVpsData(),
        createTestHevcSpsData(),
        createTestHevcPpsData(),
      ]);

      // Begin snapshot capture
      const snapshotPromise = serverWithWs.captureSnapshot(200);
      await wait(50);

      // Deliver only VPS+SPS+PPS — no IRAP/IDR slice. FFmpeg can't decode
      // a JPEG from parameter sets alone, so the resolver must wait.
      eventHandler({
        serialNumber: "H265_DEVICE",
        buffer: { data: psOnly },
        metadata: h265Metadata,
      });

      await expect(snapshotPromise).rejects.toThrow(/timed out/i);
    });

    it("caches H.265 VPS, SPS and PPS and sends them to new clients", async () => {
      const vpsData = createTestHevcVpsData();
      const spsData = createTestHevcSpsData();
      const ppsData = createTestHevcPpsData();

      // Feed VPS, SPS, PPS buffers sequentially
      for (const buf of [vpsData, spsData, ppsData]) {
        eventHandler({
          serialNumber: "H265_DEVICE",
          buffer: { data: buf },
          metadata: h265Metadata,
        });
        await wait(20);
      }

      // Connect a fresh TCP client — it should receive the three cached parameter sets
      const client = new net.Socket();
      const receivedData: Buffer[] = [];
      client.on("data", (d) => receivedData.push(d as Buffer));

      await new Promise<void>((resolve) =>
        client.connect(testPort, "127.0.0.1", resolve),
      );
      await wait(100);

      const combined = Buffer.concat(receivedData);

      // VPS byte0 = 0x40 (type 32)
      const hasVPS =
        combined.includes(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40])) ||
        combined.includes(Buffer.from([0x00, 0x00, 0x01, 0x40]));
      expect(hasVPS).toBe(true);

      // SPS byte0 = 0x42 (type 33)
      const hasSPS =
        combined.includes(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x42])) ||
        combined.includes(Buffer.from([0x00, 0x00, 0x01, 0x42]));
      expect(hasSPS).toBe(true);

      // PPS byte0 = 0x44 (type 34)
      const hasPPS =
        combined.includes(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x44])) ||
        combined.includes(Buffer.from([0x00, 0x00, 0x01, 0x44]));
      expect(hasPPS).toBe(true);

      client.destroy();
    });

    it("exposes H.265 codec in getVideoMetadata() after first frame", async () => {
      expect(serverWithWs.getVideoMetadata()).toBeNull();

      eventHandler({
        serialNumber: "H265_DEVICE",
        buffer: { data: createTestHevcData() },
        metadata: h265Metadata,
      });
      await wait(20);

      expect(serverWithWs.getVideoMetadata()?.videoCodec).toBe("H265");
    });
  });

  describe("station stream slot gating (acquireStreamSlot)", () => {
    const makeWs = () => {
      const startLivestream = jest.fn().mockResolvedValue({});
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream,
            stopLivestream: jest.fn().mockResolvedValue({}),
            isLivestreaming: jest.fn().mockResolvedValue({
              livestreaming: false,
            }),
          }),
        },
      };
      return { mockWsClient, startLivestream };
    };

    describe("overlapping livestream requests", () => {
      const nextTurn = () =>
        new Promise<void>((resolve) => setImmediate(resolve));
      let device: Record<string, jest.Mock>;
      let socket: net.Socket | undefined;
      let acquireStreamSlot: jest.Mock;
      let acknowledge: () => void;
      let pending: Promise<void>;

      beforeEach(async () => {
        ({ mockWsClient } = makeWs());
        device = mockWsClient.commands.device();
        pending = new Promise<void>((resolve) => (acknowledge = resolve));
        acquireStreamSlot = jest.fn(() => ({
          active: true,
          release: jest.fn(),
          markDelivering: jest.fn(),
          whenReady: Promise.resolve(),
        }));
        server = new StreamServer({
          port: 0,
          host: "127.0.0.1",
          wsClient: mockWsClient,
          serialNumber: "TEST123",
          acquireStreamSlot,
        });
        await server.start();
      });

      afterEach(() => {
        acknowledge();
        socket?.destroy();
        socket = undefined;
      });

      const connect = async (port: number) => {
        const attached = new Promise<void>((resolve) =>
          server.onNextConsumerAttached(resolve),
        );
        socket = net.createConnection({ port, host: "127.0.0.1" });
        await attached;
        await nextTurn();
      };

      const sendMetadata = () => {
        const emit = (type: string, event: object) =>
          mockWsClient.addEventListener.mock.calls.find(
            (call: any[]) => call[0] === type,
          )[1]({ serialNumber: "TEST123", ...event });
        emit("livestream audio data", {
          buffer: {
            data: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0, 0x1f, 0xfc]),
          },
          metadata: { audioCodec: "AAC" },
        });
        emit("livestream video data", {
          buffer: { data: createTestH264Data() },
          metadata: {
            videoCodec: "H264",
            videoFPS: 15,
            videoWidth: 1920,
            videoHeight: 1080,
          },
        });
      };

      it("starts once for one muxed viewer when metadata arrives before the status reply", async () => {
        sendMetadata();
        device.isLivestreaming.mockReturnValue(
          pending.then(() => ({ livestreaming: false })),
        );
        await connect(server.getMuxedPort()!);
        acknowledge();
        await nextTurn();
        expect(device.startLivestream).toHaveBeenCalledTimes(1);
      });

      it("rechecks a busy slot when the pending muxer becomes active", async () => {
        acquireStreamSlot.mockReturnValueOnce(null);
        await connect(server.getMuxedPort()!);
        expect(device.startLivestream).not.toHaveBeenCalled();
        sendMetadata();
        await nextTurn();
        expect(device.startLivestream).toHaveBeenCalledTimes(1);
      });

      it("waits for the pending start before stopping on shutdown", async () => {
        device.startLivestream.mockReturnValue(pending);
        server.holdWarmLease();
        await nextTurn();
        expect(device.startLivestream).toHaveBeenCalledTimes(1);
        device.isLivestreaming.mockResolvedValue({ livestreaming: true });
        const stopping = server.stop();
        await nextTurn();
        expect(device.stopLivestream).not.toHaveBeenCalled();
        acknowledge();
        await stopping;
        expect(device.stopLivestream).toHaveBeenCalledTimes(1);
      });

      it("reacquires a live slot when a viewer replaces a pending warm start", async () => {
        device.startLivestream.mockReturnValueOnce(pending);
        server.holdWarmLease();
        await nextTurn();
        await connect(server.getPort()!);
        acknowledge();
        await nextTurn();
        expect(
          acquireStreamSlot.mock.calls.map(([priority]) => priority),
        ).toEqual(["background", "live"]);
        expect(device.startLivestream).toHaveBeenCalledTimes(2);
      });
    });

    it("does NOT start the livestream when a background request is denied", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      const acquireStreamSlot = jest.fn().mockReturnValue(null); // slot busy
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();

      // captureSnapshot starts the stream at background priority (no consumers).
      await expect(s.captureSnapshot(150)).rejects.toThrow(/timed out/);

      expect(acquireStreamSlot).toHaveBeenCalledWith(
        "background",
        expect.any(Function),
      );
      expect(startLivestream).not.toHaveBeenCalled();
      await s.stop();
    });

    it("yields (slotRevoked, no wedge/recycle) when the slot is revoked", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      let capturedRevoke: (() => void) | undefined;
      const lease = { release: jest.fn(), active: true };
      const acquireStreamSlot = jest.fn((_p: string, onRevoke: () => void) => {
        capturedRevoke = onRevoke;
        return lease;
      });
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot: acquireStreamSlot as any,
      });
      await s.start();
      const wedged = jest.fn();
      s.on("upstreamWedged", wedged);

      // Begin a capture so the server acquires the slot and starts.
      const snap = s.captureSnapshot(400).catch(() => {});
      await wait(80);
      expect(startLivestream).toHaveBeenCalled();
      expect(capturedRevoke).toBeDefined();

      // A higher-priority camera preempts us — assert the immediate contract.
      capturedRevoke!();
      await wait(30);

      expect((s as any).slotRevoked).toBe(true);
      // Yielding the slot is contention, NOT an upstream wedge — must not recycle.
      expect(wedged).not.toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalled();
      await snap;
      await s.stop();
    });

    it("can start a new viewer after an idle stream loses its slot", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      let revoke: (() => void) | undefined;
      const acquireStreamSlot = jest.fn(
        (_priority: string, onRevoke: () => void) => {
          revoke = onRevoke;
          return {
            active: true,
            release: jest.fn(),
            markDelivering: jest.fn(),
            whenReady: Promise.resolve(),
          };
        },
      );
      const s = new StreamServer({
        port: 0,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      const sockets: net.Socket[] = [];
      try {
        await s.start();
        const first = net.createConnection({
          port: s.getPort(),
          host: "127.0.0.1",
        });
        sockets.push(first);
        await new Promise<void>((resolve) => first.once("connect", resolve));
        await wait(30);
        const video = mockWsClient.addEventListener.mock.calls.find(
          (call: any[]) => call[0] === "livestream video data",
        )![1] as (event: any) => void;
        video({
          serialNumber: "TEST123",
          buffer: { data: createTestH264Data() },
          metadata: {
            videoCodec: "H264",
            videoFPS: 15,
            videoWidth: 1920,
            videoHeight: 1080,
          },
        });
        first.destroy();
        await wait(30);
        expect((s as any).getTotalConsumers()).toBe(0);
        expect(startLivestream).toHaveBeenCalledTimes(1);

        // The stream lingers after its viewer leaves; another camera takes
        // its slot before the idle monitor has stopped it.
        revoke!();
        await wait(30);
        const next = net.createConnection({
          port: s.getPort(),
          host: "127.0.0.1",
        });
        sockets.push(next);
        await new Promise<void>((resolve) => next.once("connect", resolve));
        await wait(30);
        expect(acquireStreamSlot).toHaveBeenCalledTimes(2);
        expect(startLivestream).toHaveBeenCalledTimes(2);
      } finally {
        for (const socket of sockets) socket.destroy();
        await s.stop();
      }
    });

    it("waits for revoked stream teardown before granting an arriving viewer", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      const oldRelease = jest.fn();
      const newRelease = jest.fn();
      let finishStop!: () => void;
      const stop = new Promise<void>((resolve) => {
        finishStop = resolve;
      });
      mockWsClient.commands
        .device()
        .isLivestreaming.mockResolvedValue({ livestreaming: true });
      mockWsClient.commands.device().stopLivestream.mockReturnValue(stop);
      const acquireStreamSlot = jest.fn().mockReturnValue({
        active: true,
        release: newRelease,
        markDelivering: jest.fn(),
        whenReady: Promise.resolve(),
      });
      const s = new StreamServer({
        port: 0,
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      (s as any).streamLease = { active: false, release: oldRelease };
      (s as any).livestreamIntendedState = true;
      try {
        (s as any).handleSlotRevoked();
        await wait(0); // stop is now in flight
        (s as any).metadataBootstrapConsumers = 1;
        const attach = (s as any).updateLivestreamStateForMuxerClients();
        await wait(0);
        expect(acquireStreamSlot).not.toHaveBeenCalled();
        expect(startLivestream).not.toHaveBeenCalled();
        mockWsClient.commands
          .device()
          .isLivestreaming.mockResolvedValue({ livestreaming: false });
        finishStop();
        await attach;
        await wait(0);
        expect(oldRelease).toHaveBeenCalledTimes(1);
        expect(acquireStreamSlot).toHaveBeenCalledTimes(1);
        expect(startLivestream).toHaveBeenCalledTimes(1);
        expect(newRelease).not.toHaveBeenCalled();
      } finally {
        finishStop();
        await wait(0);
        (s as any).metadataBootstrapConsumers = 0;
        (s as any).stopActivityMonitoring();
        if ((s as any).startStopTimeout)
          clearTimeout((s as any).startStopTimeout);
      }
    });

    it("clears a stale revoke when the idle monitor finds no consumers", async () => {
      jest.useFakeTimers();
      const { mockWsClient } = makeWs();
      const s = new StreamServer({
        port: 0,
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });
      try {
        (s as any).slotRevoked = true;
        (s as any).lastClientActivity = Date.now() - 13000;
        (s as any).startActivityMonitoring();
        await jest.advanceTimersByTimeAsync(5000);
        expect((s as any).slotRevoked).toBe(false);
      } finally {
        (s as any).stopActivityMonitoring();
        jest.useRealTimers();
      }
    });

    it("on revoke, stops the livestream BEFORE releasing the slot (clean staggered handoff)", async () => {
      const order: string[] = [];
      let started = false;
      const startLivestream = jest.fn().mockImplementation(async () => {
        started = true;
        return {};
      });
      const stopLivestream = jest.fn().mockImplementation(async () => {
        started = false;
        order.push("stop");
        return {};
      });
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream,
            stopLivestream,
            // Reflect reality: not streaming until start, streaming after.
            isLivestreaming: jest
              .fn()
              .mockImplementation(async () => ({ livestreaming: started })),
          }),
        },
      };
      let capturedRevoke: (() => void) | undefined;
      const lease = {
        release: jest.fn(() => order.push("release")),
        active: true,
      };
      const acquireStreamSlot = jest.fn((_p: string, onRevoke: () => void) => {
        capturedRevoke = onRevoke;
        return lease;
      });
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot: acquireStreamSlot as any,
      });
      await s.start();

      const snap = s.captureSnapshot(400).catch(() => {});
      await wait(80);
      expect(startLivestream).toHaveBeenCalled();
      expect(capturedRevoke).toBeDefined();

      // Preempted: must stop our P2P, THEN release — so the preemptor's
      // whenReady (gated on release) can't start it mid-teardown and starve
      // the one-stream HomeBase.
      capturedRevoke!();
      await wait(120);

      expect(order).toContain("stop");
      expect(order).toContain("release");
      expect(order.indexOf("stop")).toBeLessThan(order.indexOf("release"));
      expect(stopLivestream).toHaveBeenCalled();
      await snap;
      await s.stop();
    });

    it("starts the livestream when the slot is granted", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      const lease = { release: jest.fn(), active: true };
      const acquireStreamSlot = jest.fn().mockReturnValue(lease);
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();

      await expect(s.captureSnapshot(150)).rejects.toThrow(/timed out/);

      expect(acquireStreamSlot).toHaveBeenCalled();
      expect(startLivestream).toHaveBeenCalled();
      await s.stop();
    });

    it("holds a background slot briefly, then stops upstream before releasing it", async () => {
      const order: string[] = [];
      let streaming = false;
      const deviceApi = {
        startLivestream: jest.fn().mockImplementation(async () => {
          streaming = true;
        }),
        stopLivestream: jest.fn().mockImplementation(async () => {
          streaming = false;
          order.push("stop");
        }),
        isLivestreaming: jest
          .fn()
          .mockImplementation(async () => ({ livestreaming: streaming })),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const lease = {
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(() => order.push("release")),
      };
      const acquireStreamSlot = jest.fn().mockReturnValue(lease);
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();

      s.holdWarmLease(30);
      await wait(20);
      expect(acquireStreamSlot).toHaveBeenCalledWith(
        "background",
        expect.any(Function),
      );
      expect(deviceApi.startLivestream).toHaveBeenCalled();

      await wait(60);
      expect(order).toEqual(["stop", "release"]);
      await s.stop();
    });

    it("hands a timed-out viewer to one background start even when stop is slow", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      const { stopLivestream } = mockWsClient.commands.device();
      let acknowledge!: () => void;
      stopLivestream.mockReturnValue(
        new Promise<void>((resolve) => {
          acknowledge = resolve;
        }),
      );
      const acquireStreamSlot = jest.fn(() => ({
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      }));
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      jest.useFakeTimers();
      try {
        const waiter = s.acquireMetadataWaiter(15000);
        const timeout = expect(waiter.promise).rejects.toThrow(/timeout/i);
        await jest.advanceTimersByTimeAsync(15000);
        await timeout;
        expect(startLivestream).toHaveBeenCalledTimes(1);

        acknowledge();
        await jest.advanceTimersByTimeAsync(0);
        expect(stopLivestream).toHaveBeenCalledTimes(1);
        expect(acquireStreamSlot).toHaveBeenCalledTimes(2);
        expect(acquireStreamSlot).toHaveBeenLastCalledWith(
          "background",
          expect.any(Function),
        );
        expect(startLivestream).toHaveBeenCalledTimes(2);
      } finally {
        acknowledge();
        await s.stop();
        jest.useRealTimers();
      }
    });

    it("stops and releases a live grant before a denied warm background retry", async () => {
      const order: string[] = [];
      let streaming = false;
      const deviceApi = {
        startLivestream: jest.fn().mockImplementation(async () => {
          streaming = true;
        }),
        stopLivestream: jest.fn().mockImplementation(async () => {
          streaming = false;
          order.push("stop");
        }),
        isLivestreaming: jest
          .fn()
          .mockImplementation(async () => ({ livestreaming: streaming })),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const liveLease = {
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(() => order.push("release")),
      };
      const acquireStreamSlot = jest
        .fn()
        .mockReturnValueOnce(liveLease)
        .mockImplementationOnce(() => {
          order.push("background-denied");
          return null;
        });
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      const bootstrap = s.acquireMetadataWaiter(5000);
      await wait(20);
      expect(acquireStreamSlot).toHaveBeenLastCalledWith(
        "live",
        expect.any(Function),
      );

      s.holdWarmLease(500);
      await wait(30);

      expect(order).toEqual(["stop", "release", "background-denied"]);
      expect((s as any).livestreamIntendedState).toBe(false);
      expect((s as any).streamLease).toBeNull();
      void bootstrap.promise.catch(() => {});
      bootstrap.release();
      await s.stop();
    });

    it("does not create a warm lease for a real consumer and ignores duplicate holds", async () => {
      const { mockWsClient } = makeWs();
      const acquireStreamSlot = jest.fn().mockReturnValue({
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      });
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      const client = net.createConnection({
        port: testPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => client.on("connect", resolve));
      await wait(20);

      s.holdWarmLease(500);
      expect((s as any).warmLease).toBeUndefined();
      client.destroy();

      const isolated = new StreamServer({
        port: testPort + 1,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST124",
        acquireStreamSlot,
      });
      await isolated.start();
      isolated.holdWarmLease(500);
      isolated.holdWarmLease(500);
      await wait(20);
      expect((isolated as any).metadataBootstrapConsumers).toBe(1);
      await isolated.stop();
      await s.stop();
    });

    it("ends a warm lease on its first live frame", async () => {
      const { mockWsClient } = makeWs();
      let streaming = false;
      const deviceApi = mockWsClient.commands.device();
      deviceApi.startLivestream.mockImplementation(async () => {
        streaming = true;
      });
      deviceApi.stopLivestream.mockImplementation(async () => {
        streaming = false;
      });
      deviceApi.isLivestreaming = jest.fn(async () => ({
        livestreaming: streaming,
      }));
      const acquireStreamSlot = jest.fn().mockReturnValue({
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      });
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      s.holdWarmLease(500);
      await wait(20);
      const videoCallback = mockWsClient.addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream video data",
      )[1];
      videoCallback({
        serialNumber: "TEST123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "H264",
          videoFPS: 15,
          videoWidth: 1280,
          videoHeight: 720,
        },
      });
      await wait(20);
      expect((s as any).warmLease).toBeUndefined();
      expect(deviceApi.stopLivestream).toHaveBeenCalled();
      await s.stop();
    });

    it("ends a warm lease when a sibling preempts its background slot", async () => {
      const { mockWsClient } = makeWs();
      let revoke: (() => void) | undefined;
      let streaming = false;
      const deviceApi = mockWsClient.commands.device();
      deviceApi.startLivestream.mockImplementation(async () => {
        streaming = true;
      });
      deviceApi.stopLivestream.mockImplementation(async () => {
        streaming = false;
      });
      deviceApi.isLivestreaming = jest.fn(async () => ({
        livestreaming: streaming,
      }));
      const lease = {
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      };
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot: jest.fn((_priority, onRevoke) => {
          revoke = onRevoke;
          return lease;
        }),
      });
      await s.start();
      s.holdWarmLease(500);
      await wait(20);
      revoke!();
      await wait(20);
      expect((s as any).warmLease).toBeUndefined();
      expect(deviceApi.stopLivestream).toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalled();
      await s.stop();
    });

    it("replaces an expiring background warm slot with a live consumer lease", async () => {
      let streaming = false;
      const deviceApi = {
        startLivestream: jest.fn().mockImplementation(async () => {
          streaming = true;
        }),
        stopLivestream: jest.fn().mockImplementation(async () => {
          streaming = false;
        }),
        isLivestreaming: jest
          .fn()
          .mockImplementation(async () => ({ livestreaming: streaming })),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const backgroundLease = {
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      };
      const liveLease = {
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      };
      const acquireStreamSlot = jest
        .fn()
        .mockReturnValueOnce(backgroundLease)
        .mockReturnValueOnce(liveLease);
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      s.holdWarmLease(80);
      await wait(20);

      const client = net.createConnection({
        port: testPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => client.on("connect", resolve));
      await wait(20);
      expect(backgroundLease.release).toHaveBeenCalled();
      expect(acquireStreamSlot).toHaveBeenLastCalledWith(
        "live",
        expect.any(Function),
      );

      await wait(100);
      expect(liveLease.release).not.toHaveBeenCalled();
      client.destroy();
      await s.stop();
    });

    it("keeps a warm background consumer through wedge recycle and re-arms it", async () => {
      const { mockWsClient, startLivestream } = makeWs();
      const leases = [
        {
          active: true,
          whenReady: Promise.resolve(),
          markDelivering: jest.fn(),
          release: jest.fn(),
        },
        {
          active: true,
          whenReady: Promise.resolve(),
          markDelivering: jest.fn(),
          release: jest.fn(),
        },
      ];
      const acquireStreamSlot = jest
        .fn()
        .mockImplementation(() => leases.shift()!);
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      s.holdWarmLease(500);
      await wait(20);
      expect(acquireStreamSlot).toHaveBeenLastCalledWith(
        "background",
        expect.any(Function),
      );

      (s as any).markUpstreamWedged("cold-start-counter-maxed", {
        attempts: 1,
      });
      s.setRecycleInFlight(true);
      s.setRecycleInFlight(false);
      await wait(20);

      expect(acquireStreamSlot).toHaveBeenLastCalledWith(
        "background",
        expect.any(Function),
      );
      expect(startLivestream).toHaveBeenCalledTimes(2);
      await s.stop();
    });

    it("stops before releasing a wedged warm slot, then re-arms it after recycle", async () => {
      const order: string[] = [];
      let streaming = false;
      const deviceApi = {
        startLivestream: jest.fn().mockImplementation(async () => {
          streaming = true;
        }),
        stopLivestream: jest.fn().mockImplementation(async () => {
          streaming = false;
          order.push("stop");
        }),
        isLivestreaming: jest
          .fn()
          .mockImplementation(async () => ({ livestreaming: streaming })),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const leases = [
        {
          active: true,
          whenReady: Promise.resolve(),
          markDelivering: jest.fn(),
          release: jest.fn(() => order.push("release")),
        },
        {
          active: true,
          whenReady: Promise.resolve(),
          markDelivering: jest.fn(),
          release: jest.fn(),
        },
      ];
      const acquireStreamSlot = jest
        .fn()
        .mockImplementation(() => leases.shift()!);
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
        acquireStreamSlot,
      });
      await s.start();
      s.holdWarmLease(500);
      await wait(20);

      (s as any).markUpstreamWedged("cold-start-counter-maxed", {
        attempts: 1,
      });
      await wait(20);
      expect(order).toEqual(["stop", "release"]);

      s.setRecycleInFlight(true);
      s.setRecycleInFlight(false);
      await wait(20);
      expect(acquireStreamSlot).toHaveBeenLastCalledWith(
        "background",
        expect.any(Function),
      );
      expect(deviceApi.startLivestream).toHaveBeenCalledTimes(2);
      await s.stop();
    });
  });

  describe("keyframe cache (getCachedKeyframe)", () => {
    const makeServer = () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });
      return { s, mockWsClient };
    };

    it("returns null before any keyframe is seen", async () => {
      const { s } = makeServer();
      await s.start();
      expect(s.getCachedKeyframe(60000)).toBeNull();
      await s.stop();
    });

    it("caches a keyframe that flows through with no snapshot pending", async () => {
      const { s, mockWsClient } = makeServer();
      await s.start();
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      // No captureSnapshot() in flight — keyframe arrives because some other
      // consumer (live view, HKSV, motion recording) woke the camera.
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      const cached = s.getCachedKeyframe(60000);
      expect(cached).not.toBeNull();
      expect(cached!.codec).toBe("H264");
      expect(cached!.data.length).toBeGreaterThan(0);
      expect(cached!.ageMs).toBeGreaterThanOrEqual(0);
      await s.stop();
    });

    it("records the codec for an H.265 keyframe", async () => {
      const { s, mockWsClient } = makeServer();
      await s.start();
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: createTestHevcData() },
        metadata: {
          videoCodec: "h265",
          videoFPS: 15,
          videoWidth: 1280,
          videoHeight: 720,
        },
      });

      const cached = s.getCachedKeyframe(60000);
      expect(cached).not.toBeNull();
      expect(cached!.codec).toBe("H265");
      await s.stop();
    });

    it("setCachedKeyframe seeds the cache (restore-after-reload)", async () => {
      const { s } = makeServer();
      await s.start();
      expect(s.getCachedKeyframe(60000)).toBeNull();

      const restored = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40, 0x01]);
      s.setCachedKeyframe(restored, "H265");

      const cached = s.getCachedKeyframe(60000);
      expect(cached).not.toBeNull();
      expect(cached!.codec).toBe("H265");
      expect(cached!.data).toEqual(restored);
      await s.stop();
    });

    it("setCachedKeyframe does NOT overwrite a live keyframe", async () => {
      const { s, mockWsClient } = makeServer();
      await s.start();
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];
      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });
      s.setCachedKeyframe(Buffer.from([0xde, 0xad]), "H265");
      expect(s.getCachedKeyframe(60000)!.codec).toBe("H264");
      await s.stop();
    });

    it("returns null when the cached keyframe is older than maxAgeMs", async () => {
      const { s, mockWsClient } = makeServer();
      await s.start();
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      await wait(50);
      // Freshness window shorter than the elapsed time → treated as stale.
      expect(s.getCachedKeyframe(10)).toBeNull();
      // But still available within a generous window.
      expect(s.getCachedKeyframe(60000)).not.toBeNull();
      await s.stop();
    });
  });

  describe("livestream active/inactive events (station registry signals)", () => {
    const makeServer = () => {
      const mockWsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: {
          device: jest.fn().mockReturnValue({
            startLivestream: jest.fn().mockResolvedValue({}),
            stopLivestream: jest.fn().mockResolvedValue({}),
          }),
        },
      };
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: mockWsClient as any,
        serialNumber: "TEST123",
      });
      return { s, mockWsClient };
    };

    it("emits livestreamActive with the serial when video first flows", async () => {
      const { s, mockWsClient } = makeServer();
      await s.start();
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      const active = jest.fn();
      s.on("livestreamActive", active);

      eventHandler({
        serialNumber: "TEST123",
        buffer: { data: createTestH264Data() },
        metadata: {
          videoCodec: "h264",
          videoFPS: 30,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });

      expect(active).toHaveBeenCalledTimes(1);
      expect(active).toHaveBeenCalledWith({ serialNumber: "TEST123" });
      await s.stop();
    });

    it("emits livestreamInactive on stop, and only once per transition", async () => {
      const { s, mockWsClient } = makeServer();
      await s.start();
      const eventHandler = mockWsClient.addEventListener.mock.calls[0][1];

      const active = jest.fn();
      const inactive = jest.fn();
      s.on("livestreamActive", active);
      s.on("livestreamInactive", inactive);

      // Two video events — active should fire only once (transition).
      for (let i = 0; i < 2; i++) {
        eventHandler({
          serialNumber: "TEST123",
          buffer: { data: createTestH264Data() },
          metadata: {
            videoCodec: "h264",
            videoFPS: 30,
            videoWidth: 1920,
            videoHeight: 1080,
          },
        });
      }
      expect(active).toHaveBeenCalledTimes(1);

      await s.stop();
      expect(inactive).toHaveBeenCalledWith({ serialNumber: "TEST123" });
    });
  });

  describe("getMuxedPort", () => {
    it("returns undefined before server starts", () => {
      expect(server.getMuxedPort()).toBeUndefined();
    });

    it("returns a positive number after server starts", async () => {
      await server.start();
      const port = server.getMuxedPort();
      expect(typeof port).toBe("number");
      expect(port).toBeGreaterThan(0);
    });
  });

  describe("metadata sessions and wait hygiene", () => {
    const fireVideoMetadata = (codec: "H264" | "H265") => {
      const videoListener = mockWsClient.addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream video data",
      );
      videoListener[1]({
        serialNumber: "TEST_DEVICE_123",
        buffer: {
          data: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e]),
        },
        metadata: {
          videoCodec: codec,
          videoFPS: 15,
          videoWidth: 1280,
          videoHeight: 720,
        },
      });
    };

    it("removes a waiter after metadata wait timeout", async () => {
      await expect(server.waitForVideoMetadata(50)).rejects.toThrow();
      expect((server as any).metadataWaiters.length).toBe(0);
    });

    it("removes a waiter after metadata wait cancellation", async () => {
      const controller = new AbortController();
      const waitForMetadata = server.waitForVideoMetadata(5000, {
        signal: controller.signal,
      });

      controller.abort();

      await expect(waitForMetadata).rejects.toThrow(/cancel/i);
      expect((server as any).metadataWaiters.length).toBe(0);
    });

    it("requires metadata confirmation for every livestream session", () => {
      fireVideoMetadata("H264");
      expect(server.getVideoMetadata()?.videoCodec).toBe("H264");
      expect(server.isMetadataVerifiedForCurrentSession()).toBe(true);

      (server as any).beginMetadataSession();

      expect(server.isMetadataVerifiedForCurrentSession()).toBe(false);
      expect(server.getVideoMetadata()?.videoCodec).toBe("H264");

      fireVideoMetadata("H265");

      expect(server.isMetadataVerifiedForCurrentSession()).toBe(true);
      expect(server.getVideoMetadata()?.videoCodec).toBe("H265");
    });

    it("does not carry audio detection into a new metadata session", () => {
      const audioListener = mockWsClient.addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream audio data",
      )[1];
      audioListener({
        serialNumber: "TEST_DEVICE_123",
        buffer: {
          data: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc]),
        },
        metadata: { audioCodec: "AAC" },
      });
      expect(server.getAudioStatus()).toBe("aac");

      (server as any).beginMetadataSession();

      expect(server.getAudioStatus()).toBe("unknown");
      expect((server as any).audioMetadata).toBeNull();
    });

    it("boots upstream for a metadata waiter and holds its consumer until release", async () => {
      await server.start();

      const waiter = server.acquireMetadataWaiter(5000);
      await wait(20);

      expect((server as any).getTotalConsumers()).toBe(1);
      expect(mockWsClient.commands.device().startLivestream).toHaveBeenCalled();

      fireVideoMetadata("H265");
      await expect(waiter.promise).resolves.toEqual(
        expect.objectContaining({ videoCodec: "H265" }),
      );
      expect((server as any).getTotalConsumers()).toBe(1);

      waiter.release();
      expect((server as any).getTotalConsumers()).toBe(0);
    });

    it("cancels a metadata bootstrap cleanly and turns its timeout into a background warm lease", async () => {
      const acquireStreamSlot = jest.fn().mockImplementation(() => ({
        active: true,
        whenReady: Promise.resolve(),
        markDelivering: jest.fn(),
        release: jest.fn(),
      }));
      const s = new StreamServer({
        port: testPort + 1,
        host: "127.0.0.1",
        wsClient: mockWsClient,
        serialNumber: "TEST_DEVICE_123",
        acquireStreamSlot,
      });
      await s.start();
      const cancelled = s.acquireMetadataWaiter(5000);
      cancelled.cancel();
      await expect(cancelled.promise).rejects.toThrow(/cancel/i);
      expect((s as any).getTotalConsumers()).toBe(0);

      const timedOut = s.acquireMetadataWaiter(20);
      await expect(timedOut.promise).rejects.toThrow(/timeout/i);
      await wait(20);
      expect(acquireStreamSlot.mock.calls.map((call) => call[0])).toEqual([
        "live",
        "live",
        "background",
      ]);
      await s.stop();
    });
  });

  describe("audio event handler", () => {
    let audioCallback: (event: any) => void;
    let videoCallback: (event: any) => void;

    // Seed video metadata so handleMuxedClient's waitForVideoMetadata
    // resolves quickly. Without this it would block for 15s waiting for
    // the first video frame, and tests that rely on a muxer being attached
    // would time out.
    const seedVideoMetadata = () => {
      // These tests exercise audio, so mark the device as audio-capable to
      // skip the muxer's audio-detection wait and create it immediately
      // (in "both" mode), matching the assumption these tests were written under.
      const startCode = Buffer.from([0x00, 0x00, 0x00, 0x01]);
      // Minimal H.264 SPS NAL — content irrelevant for metadata capture.
      const nal = Buffer.from([0x67, 0x42, 0x00, 0x1e]);
      void attached.then(() => {
        (server as any).deliversAudio = true;
        videoCallback({
          serialNumber: "TEST_DEVICE_123",
          buffer: { data: Buffer.concat([startCode, nal]) },
          metadata: {
            videoCodec: "H264",
            videoFPS: 30,
            videoWidth: 1280,
            videoHeight: 720,
          },
        });
      });
    };

    let attached: Promise<void>;
    beforeEach(async () => {
      attached = new Promise<void>((resolve) =>
        server.onNextConsumerAttached(resolve),
      );
      await server.start();
      const videoCall = mockWsClient.addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream video data",
      );
      videoCallback = videoCall[1];
      const audioCall = mockWsClient.addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream audio data",
      );
      audioCallback = audioCall[1];
    });

    it("ignores events for wrong serialNumber", () => {
      // Connect a muxed client would normally be needed, but we just verify no
      // crash and no side-effects when serialNumber doesn't match.
      // Since muxerStreams is empty the early-return for wrong SN is the first guard.
      const JMuxerMock = require("jmuxer").default;
      JMuxerMock.mockClear();

      audioCallback({
        serialNumber: "OTHER_DEVICE",
        buffer: {
          data: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc]),
        },
        metadata: { audioCodec: "AAC" },
      });

      // JMuxer should never have been constructed or fed
      expect(JMuxerMock).not.toHaveBeenCalled();
    });

    it("captures audio metadata on first event", async () => {
      expect((server as any).audioMetadata).toBeNull();

      const adtsBuffer = Buffer.from([
        0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc,
      ]);
      audioCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data: adtsBuffer },
        metadata: { audioCodec: "AAC" },
      });

      expect((server as any).audioMetadata).toEqual({ audioCodec: "AAC" });
    });

    it("drops non-ADTS frames when muxers are attached", async () => {
      // Connect a muxed client
      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      // Seed video metadata so handleMuxedClient's metadata-wait resolves
      // and the JMuxer gets constructed.
      seedVideoMetadata();
      await wait(50);

      expect((server as any).muxerStreams.size).toBe(1);

      // Get the muxer instance that was created
      const JMuxerMock = require("jmuxer").default;
      const muxerInstance =
        JMuxerMock.mock.results[JMuxerMock.mock.results.length - 1].value;
      muxerInstance.feed.mockClear();

      // Fire audio event with non-ADTS buffer (doesn't start with 0xFF 0xFx)
      const nonAdtsBuffer = Buffer.from([
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06,
      ]);
      audioCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data: nonAdtsBuffer },
        metadata: { audioCodec: "AAC" },
      });

      expect(muxerInstance.feed).not.toHaveBeenCalledWith(
        expect.objectContaining({ audio: expect.anything() }),
      );

      socket.destroy();
    });

    it("only an ADTS frame marks the camera as audio-capable (non-ADTS stays video-only)", () => {
      // A camera that emits audio events but no usable ADTS frame must NOT be
      // flagged as delivering audio — otherwise the muxer picks `both` mode and
      // hangs forever waiting for an audio sample that never arrives, and the
      // live view stays black. Such a camera must be muxed video-only.
      expect((server as any).deliversAudio).toBeUndefined();

      audioCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: {
          data: Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]),
        },
        metadata: { audioCodec: "AAC" },
      });
      expect((server as any).deliversAudio).toBeUndefined();

      // A real ADTS frame flips it on so audio-capable cameras use `both`.
      audioCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: {
          data: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc]),
        },
        metadata: { audioCodec: "AAC" },
      });
      expect((server as any).deliversAudio).toBe(true);
    });

    it("reports unknown, aac, and video-only audio detection states", () => {
      expect(server.getAudioStatus()).toBe("unknown");

      audioCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: {
          data: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc]),
        },
        metadata: { audioCodec: "AAC" },
      });
      expect(server.getAudioStatus()).toBe("aac");

      (server as any).deliversAudio = false;
      expect(server.getAudioStatus()).toBe("none");
    });

    it("feeds valid ADTS frames to all muxers", async () => {
      // Connect a muxed client
      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      seedVideoMetadata();
      await wait(50);

      expect((server as any).muxerStreams.size).toBe(1);

      const JMuxerMock = require("jmuxer").default;
      const muxerInstance =
        JMuxerMock.mock.results[JMuxerMock.mock.results.length - 1].value;
      muxerInstance.feed.mockClear();

      // Valid ADTS: sync word 0xFFF, ID=0, layer=00, protection_absent=1
      const adtsBuffer = Buffer.from([
        0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc,
      ]);
      audioCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data: adtsBuffer },
        metadata: { audioCodec: "AAC" },
      });

      expect(muxerInstance.feed).toHaveBeenCalledWith({ audio: adtsBuffer });

      socket.destroy();
    });
  });

  describe("handleMuxedClient", () => {
    let attached: Promise<void>;
    beforeEach(() => {
      attached = new Promise<void>((resolve) =>
        server.onNextConsumerAttached(resolve),
      );
    });

    // JMuxer is only constructed after the first video event arrives (so
    // the muxer can be created with the correct codec). Helper to seed
    // that metadata and unblock the in-flight `waitForVideoMetadata`.
    const seedVideoMetadata = (s: StreamServer, codec: string = "H264") => {
      // Default these tests to audio-capable so the muxer is built
      // immediately (mode "both"), as they were written before audio-aware
      // mode existed. The video-only path has its own dedicated tests.
      const videoCall = (
        (s as any).options.wsClient as any
      ).addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream video data",
      );
      const videoCallback = videoCall[1];
      const startCode = Buffer.from([0x00, 0x00, 0x00, 0x01]);
      const nal = Buffer.from([0x67, 0x42, 0x00, 0x1e]);
      // The client can report "connect" before the server accepts the socket.
      void attached.then(() => {
        (s as any).deliversAudio = true;
        videoCallback({
          serialNumber: "TEST_DEVICE_123",
          buffer: { data: Buffer.concat([startCode, nal]) },
          metadata: {
            videoCodec: codec,
            videoFPS: 30,
            videoWidth: 1280,
            videoHeight: 720,
          },
        });
      });
    };

    it("adds muxer to map on connection", async () => {
      await server.start();

      expect((server as any).muxerStreams.size).toBe(0);

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      // Connection alone only registers the socket as pending; the muxer
      // is built after the first video event delivers metadata. Seed the
      // metadata, then wait for handleMuxedClient to construct the muxer.
      seedVideoMetadata(server);
      await wait(50);

      expect((server as any).muxerStreams.size).toBe(1);
      expect((server as any).pendingMuxerSockets.size).toBe(0);

      socket.destroy();
    });

    it("removes muxer on socket close", async () => {
      await server.start();

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      seedVideoMetadata(server);
      await wait(50);

      expect((server as any).muxerStreams.size).toBe(1);

      const JMuxerMock = require("jmuxer").default;
      const muxerInstance =
        JMuxerMock.mock.results[JMuxerMock.mock.results.length - 1].value;

      socket.destroy();
      await wait(100);

      expect((server as any).muxerStreams.size).toBe(0);
      expect(muxerInstance.destroy).toHaveBeenCalled();
    });

    it("constructs JMuxer with videoCodec=H264 for H.264 streams", async () => {
      await server.start();

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      seedVideoMetadata(server, "H264");
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const lastCall =
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0];
      expect(lastCall.videoCodec).toBe("H264");

      socket.destroy();
    });

    it("constructs JMuxer with videoCodec=H265 for H.265 streams", async () => {
      await server.start();

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      seedVideoMetadata(server, "H265");
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const lastCall =
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0];
      expect(lastCall.videoCodec).toBe("H265");

      socket.destroy();
    });

    it("rebuilds a stalled 'both' muxer as video-only so video still flows", async () => {
      await server.start();
      // Make the fallback fire fast; the mocked muxer never emits any fMP4.
      (server as any).BOTH_TO_VIDEO_FALLBACK_MS = 80;

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      // seedVideoMetadata sets deliversAudio=true → muxer built in "both" mode.
      seedVideoMetadata(server, "H265");
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const callsBefore = JMuxerMock.mock.calls.length;
      expect(JMuxerMock.mock.calls[callsBefore - 1][0].mode).toBe("both");

      // No fMP4 within the window → muxer is rebuilt video-only, same client.
      await wait(140);

      expect(JMuxerMock.mock.calls.length).toBeGreaterThan(callsBefore);
      expect(
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0].mode,
      ).toBe("video");
      expect((server as any).muxerStreams.size).toBe(1);

      socket.destroy();
    });

    it("muxes in 'both' mode when the device delivers audio", async () => {
      await server.start();
      const socket = net.createConnection({
        port: server.getMuxedPort()!,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      seedVideoMetadata(server, "H265"); // helper marks deliversAudio = true
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const lastCall =
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0];
      expect(lastCall.mode).toBe("both");
      socket.destroy();
    });

    it("muxes in 'video' mode for a video-only (mic-off) camera", async () => {
      await server.start();
      const socket = net.createConnection({
        port: server.getMuxedPort()!,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));

      // Let the connection handler establish its new metadata session before
      // simulating the first P2P video frame.
      await wait(0);

      // Seed video metadata directly — the helper would force audio=true.
      const videoCallback = (
        (server as any).options.wsClient as any
      ).addEventListener.mock.calls.find(
        (call: any[]) => call[0] === "livestream video data",
      )[1];
      // Known video-only: set this after the new session clears stale audio
      // detection, so the muxer does not wait for a track that will not arrive.
      (server as any).deliversAudio = false;
      videoCallback({
        serialNumber: "TEST_DEVICE_123",
        buffer: {
          data: Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e]),
        },
        metadata: {
          videoCodec: "H265",
          videoFPS: 15,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const lastCall =
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0];
      expect(lastCall.mode).toBe("video");
      socket.destroy();
    });

    it("pending muxer client counts as a consumer (triggers livestream start)", async () => {
      await server.start();

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      // Don't seed metadata — leave the socket pending. The livestream
      // state machine should still consider it a consumer and ask the WS
      // client to start the livestream.
      await wait(20);

      expect(mockWsClient.commands.device().startLivestream).toHaveBeenCalled();

      socket.destroy();
    });

    it("cancels a pending metadata wait when its muxed socket closes", async () => {
      await server.start();

      const socket = net.createConnection({
        port: server.getMuxedPort()!,
        host: "127.0.0.1",
      });
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on("unhandledRejection", onUnhandledRejection);

      try {
        await new Promise((resolve) => socket.on("connect", resolve));
        await wait(20);

        expect((server as any).metadataWaiters.length).toBe(1);

        const pendingServerSocket = Array.from(
          (server as any).pendingMuxerSockets,
        )[0] as net.Socket;
        const serverSocketClosed = new Promise<void>((resolve) =>
          pendingServerSocket.once("close", resolve),
        );
        socket.destroy();
        await serverSocketClosed;
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect((server as any).metadataWaiters.length).toBe(0);
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.removeListener("unhandledRejection", onUnhandledRejection);
        socket.destroy();
      }
    });

    it("cancels pending metadata waits before server stop resolves", async () => {
      await server.start();

      const socket = net.createConnection({
        port: server.getMuxedPort()!,
        host: "127.0.0.1",
      });
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on("unhandledRejection", onUnhandledRejection);

      try {
        await new Promise((resolve) => socket.on("connect", resolve));
        await wait(20);

        expect((server as any).metadataWaiters.length).toBe(1);

        await server.stop();
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect((server as any).metadataWaiters.length).toBe(0);
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.removeListener("unhandledRejection", onUnhandledRejection);
        socket.destroy();
      }
    });

    it("JMuxer duplex data is written to socket", async () => {
      await server.start();

      const muxedPort = server.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });

      const receivedChunks: Buffer[] = [];
      socket.on("data", (chunk) => receivedChunks.push(chunk as Buffer));

      await new Promise((resolve) => socket.on("connect", resolve));
      seedVideoMetadata(server);
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const muxerInstance =
        JMuxerMock.mock.results[JMuxerMock.mock.results.length - 1].value;

      // Get the duplex stream that was created by muxer.createStream()
      const duplex: Duplex =
        muxerInstance.createStream.mock.results[0]?.value ??
        muxerInstance.createStream();

      // Push data into the duplex — the handler should write it to the socket
      const testChunk = Buffer.from("fmp4-data-chunk");
      duplex.push(testChunk);

      await wait(100);

      const combined = Buffer.concat(receivedChunks);
      expect(combined).toEqual(testChunk);

      socket.destroy();
    });
  });

  describe("muxer priming with cached parameter sets", () => {
    const START = Buffer.from([0x00, 0x00, 0x00, 0x01]);
    const SPS_NAL = Buffer.from([0x67, 0x42, 0x00, 0x1e]);
    const PPS_NAL = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const IDR_NAL = Buffer.from([0x65, 0xaa, 0xaa, 0xaa, 0xaa]);

    const nalTypes = (buf: Buffer, hevc = false): number[] => {
      const types: number[] = [];
      let i = 0;
      while (i < buf.length) {
        const sc = buf.indexOf(START, i);
        if (sc < 0) break;
        const header = sc + START.length;
        if (header >= buf.length) break;
        types.push(hevc ? (buf[header] >> 1) & 0x3f : buf[header] & 0x1f);
        i = header + 1;
      }
      return types;
    };

    const fireVideo = (data: Buffer, videoCodec = "H264", videoFPS = 30) => {
      const handler = mockWsClient.addEventListener.mock.calls.find(
        (c: any[]) => c[0] === "livestream video data",
      )[1];
      handler({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data },
        metadata: {
          videoCodec,
          videoFPS,
          videoWidth: 1920,
          videoHeight: 1080,
        },
      });
    };

    // Connect a muxed client and let it graduate to an active muxer. The
    // connect starts a fresh metadata session (clearing stale audio state), so
    // audio capability is re-declared afterwards to skip the 2.5s audio probe.
    const attachMuxer = async () => {
      await server.start();
      const started = new Promise<void>((resolve) => {
        mockWsClient.commands
          .device("TEST_DEVICE_123")
          .startLivestream.mockImplementationOnce(async () => {
            resolve();
            return {};
          });
      });
      const socket = net.createConnection({
        port: server.getMuxedPort()!,
        host: "127.0.0.1",
      });
      // A client-side connect can precede the server accepting the socket
      // and resetting the session's audio state.
      await started;
      (server as any).deliversAudio = true;
      return socket;
    };

    const lastMuxer = () => {
      const JMuxerMock = require("jmuxer").default;
      return JMuxerMock.mock.results[JMuxerMock.mock.results.length - 1].value;
    };

    it("primes a new H.264 muxer with the cached SPS/PPS (never the stale IDR)", async () => {
      const socket = await attachMuxer();

      // Make the IDR older than the opening sequence window. Only its
      // parameter sets should survive a delayed muxer attach.
      const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() - 10000);
      try {
        fireVideo(
          Buffer.concat([START, SPS_NAL, START, PPS_NAL, START, IDR_NAL]),
        );
      } finally {
        clock.mockRestore();
      }
      await wait(50);

      const muxer = lastMuxer();
      const feeds = muxer.feed.mock.calls.map((c: any[]) => c[0]);
      const primed = feeds.filter((f: any) => f.video);

      expect(primed).toHaveLength(1);
      // Parameter sets only: a stale keyframe ahead of the live stream would
      // make ffmpeg decode an old picture first.
      expect(nalTypes(primed[0].video)).toEqual([7, 8]);
      expect(primed[0].video.includes(IDR_NAL)).toBe(false);

      socket.destroy();
    });

    it("primes an H.265 muxer with VPS→SPS→PPS in decoder order", async () => {
      const socket = await attachMuxer();

      fireVideo(createTestHevcData(), "H265");
      await wait(50);

      const muxer = lastMuxer();
      const primed = muxer.feed.mock.calls
        .map((c: any[]) => c[0])
        .filter((f: any) => f.video);

      expect(primed).toHaveLength(1);
      expect(nalTypes(primed[0].video, true)).toEqual([32, 33, 34]);

      socket.destroy();
    });

    it("does not prime a muxer when no parameter sets are cached", async () => {
      const socket = await attachMuxer();

      // IDR-only event: no SPS/PPS to cache, so there is nothing to prime with.
      fireVideo(Buffer.concat([START, IDR_NAL]));
      await wait(50);

      expect(lastMuxer().feed).not.toHaveBeenCalled();

      socket.destroy();
    });

    it("uses the fallback fps when the camera reports 0 (JMuxer would use 30)", async () => {
      const socket = await attachMuxer();

      fireVideo(
        Buffer.concat([START, SPS_NAL, START, PPS_NAL, START, IDR_NAL]),
        "H264",
        0,
      );
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const options =
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0];
      expect(options.fps).toBe(15);

      socket.destroy();
    });

    it("keeps a reported fps when the camera advertises one", async () => {
      const socket = await attachMuxer();

      fireVideo(
        Buffer.concat([START, SPS_NAL, START, PPS_NAL, START, IDR_NAL]),
        "H264",
        24,
      );
      await wait(50);

      const JMuxerMock = require("jmuxer").default;
      const options =
        JMuxerMock.mock.calls[JMuxerMock.mock.calls.length - 1][0];
      expect(options.fps).toBe(24);

      socket.destroy();
    });
  });

  describe("parameter-set caching (individual NAL units, not whole events)", () => {
    const START = Buffer.from([0x00, 0x00, 0x00, 0x01]);
    const SPS_NAL = Buffer.from([0x67, 0x42, 0x00, 0x1e]);
    const PPS_NAL = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    // Distinctive payloads so we can detect which IDR ended up where.
    const IDR_A = Buffer.from([0x65, 0xaa, 0xaa, 0xaa, 0xaa]);
    const IDR_B = Buffer.from([0x65, 0xbb, 0xbb, 0xbb, 0xbb]);

    const h264Metadata = {
      videoCodec: "H264",
      videoFPS: 30,
      videoWidth: 1920,
      videoHeight: 1080,
    };

    const fireVideo = (data: Buffer) => {
      const handler = mockWsClient.addEventListener.mock.calls.find(
        (c: any[]) => c[0] === "livestream video data",
      )[1];
      handler({
        serialNumber: "TEST_DEVICE_123",
        buffer: { data },
        metadata: h264Metadata,
      });
    };

    it("caches only the parameter-set NALs from a bundled SPS+PPS+IDR event", async () => {
      await server.start();

      // Eufy typically bundles parameter sets with the IDR in one event.
      fireVideo(Buffer.concat([START, SPS_NAL, START, PPS_NAL, START, IDR_A]));
      await wait(50);

      // A new raw TCP client receives the cached headers on connect. It must
      // get the SPS and PPS — and must NOT get the stale IDR frame.
      const client = new net.Socket();
      const received: Buffer[] = [];
      client.on("data", (d) => received.push(d as Buffer));
      await new Promise<void>((resolve) => {
        client.connect(testPort, "127.0.0.1", () => resolve());
      });
      await wait(100);

      const combined = Buffer.concat(received);
      expect(combined.includes(SPS_NAL)).toBe(true);
      expect(combined.includes(PPS_NAL)).toBe(true);
      expect(combined.includes(IDR_A)).toBe(false);

      client.destroy();
    });

    it("snapshot for a later IDR-only event does not embed the previous IDR", async () => {
      await server.start();

      // Frame A arrives bundled with the parameter sets.
      fireVideo(Buffer.concat([START, SPS_NAL, START, PPS_NAL, START, IDR_A]));
      await wait(20);

      // A snapshot is requested, then frame B arrives as an IDR-only event
      // (no parameter sets in the same event → the cached ones get prepended).
      const snapshotPromise = server.captureSnapshot(3000);
      await wait(20);
      fireVideo(Buffer.concat([START, IDR_B]));

      const payload = await snapshotPromise;

      // Decodable: parameter sets present, followed by frame B.
      expect(payload.includes(SPS_NAL)).toBe(true);
      expect(payload.includes(PPS_NAL)).toBe(true);
      expect(payload.includes(IDR_B)).toBe(true);
      // Correct: the stale frame A must not precede frame B in the payload —
      // ffmpeg decodes the FIRST picture it finds, which would be frame A.
      expect(payload.includes(IDR_A)).toBe(false);
    });
  });

  describe("stop() with muxer-only consumers", () => {
    it("stops the upstream livestream even when no raw TCP clients exist", async () => {
      // The normal HomeKit path: consumers attach only via the muxed port
      // (zero raw TCP clients). stop() must still stop the camera.
      const deviceApi = {
        startLivestream: jest.fn().mockResolvedValue({}),
        stopLivestream: jest.fn().mockResolvedValue({}),
        isLivestreaming: jest.fn().mockResolvedValue({ livestreaming: true }),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const s = new StreamServer({
        port: testPort + 1,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST_DEVICE_123",
      });
      await s.start();

      // Attach a muxed client — this sets livestream intent.
      const muxedPort = s.getMuxedPort()!;
      const socket = net.createConnection({
        port: muxedPort,
        host: "127.0.0.1",
      });
      await new Promise((resolve) => socket.on("connect", resolve));
      await wait(100);
      expect((s as any).livestreamIntendedState).toBe(true);

      await s.stop();

      expect(deviceApi.stopLivestream).toHaveBeenCalled();
      socket.destroy();
    });
  });

  describe("livestream state-desync error handling", () => {
    it("retries a stale already-running start on the retry window instead of waiting for the watchdog", async () => {
      // The pre-flight isLivestreaming() check can return a stale "false"
      // while the server actually has the stream running; startLivestream then
      // rejects with "already running". When the server's state is stale (no
      // video arrives), treating it as success used to reset the cold-start
      // counter and hide it until the 18s mid-session watchdog fired. It must
      // stay in the attempt budget and be re-checked on the 10s retry window.
      jest.useFakeTimers();
      const startLivestream = jest
        .fn()
        .mockRejectedValue(
          new Error("Command failed: device_livestream_already_running"),
        );
      const deviceApi = {
        startLivestream,
        stopLivestream: jest.fn().mockResolvedValue({}),
        isLivestreaming: jest.fn().mockResolvedValue({ livestreaming: false }),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
      });
      const streamErrors: unknown[] = [];
      const wedges: Array<{ reason: string; attempts?: number }> = [];
      s.on("streamError", (e) => streamErrors.push(e));
      s.on("upstreamWedged", (e: any) => wedges.push(e));

      // Drive ensureLivestreamState directly (no TCP server needed).
      (s as any).livestreamIntendedState = true;
      const p = (s as any).ensureLivestreamState();
      await jest.advanceTimersByTimeAsync(10000);
      await p;

      // One retry on the short window, no failure escalation, session
      // anchored so the watchdog can still fire if data never arrives.
      expect(startLivestream).toHaveBeenCalledTimes(2);
      expect(streamErrors).toHaveLength(0);
      expect(wedges).toHaveLength(0);
      expect((s as any).livestreamSessionStartedAt).toBeGreaterThan(0);

      // The second stale start exhausts the budget and escalates to a
      // station recycle on the next window.
      await jest.advanceTimersByTimeAsync(10000);
      expect(wedges).toHaveLength(1);
      expect(wedges[0].reason).toBe("cold-start-counter-maxed");
      expect(wedges[0].attempts).toBe(2);

      jest.useRealTimers();
    });

    it("keeps a genuinely running stream without retrying", async () => {
      // Same race, but the server really is streaming: the re-check reports
      // it running, so no extra start and no wedge.
      jest.useFakeTimers();
      const startLivestream = jest
        .fn()
        .mockRejectedValue(
          new Error("Command failed: device_livestream_already_running"),
        );
      // First check is the stale pre-flight that triggers the start; the
      // re-check after the race reports the stream genuinely running.
      let statusChecks = 0;
      const deviceApi = {
        startLivestream,
        stopLivestream: jest.fn().mockResolvedValue({}),
        isLivestreaming: jest.fn().mockImplementation(async () => ({
          livestreaming: ++statusChecks > 1,
        })),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
      });
      const wedges: unknown[] = [];
      s.on("upstreamWedged", (e) => wedges.push(e));

      (s as any).livestreamIntendedState = true;
      const p = (s as any).ensureLivestreamState();
      await jest.advanceTimersByTimeAsync(10000);
      await p;

      expect(startLivestream).toHaveBeenCalledTimes(1);
      expect(wedges).toHaveLength(0);

      jest.useRealTimers();
    });
  });

  describe("cold-start retry before recycle", () => {
    const makeNoDataServer = () => {
      const startLivestream = jest.fn().mockResolvedValue({});
      const deviceApi = {
        startLivestream,
        stopLivestream: jest.fn().mockResolvedValue({}),
        // bropat accepts the start but never reports it running.
        isLivestreaming: jest.fn().mockResolvedValue({ livestreaming: false }),
      };
      const wsClient = {
        addEventListener: jest.fn().mockReturnValue(() => {}),
        commands: { device: jest.fn().mockReturnValue(deviceApi) },
      };
      const s = new StreamServer({
        port: testPort,
        host: "127.0.0.1",
        wsClient: wsClient as any,
        serialNumber: "TEST123",
      });
      const wedges: Array<{ reason: string; attempts?: number }> = [];
      s.on("upstreamWedged", (e: any) => wedges.push(e));
      return { s, startLivestream, wedges, deviceApi, wsClient };
    };

    it("starts a fresh viewer after the previous viewer left during a retry", async () => {
      const { s, startLivestream, wedges } = makeNoDataServer();
      await s.start();
      jest.useFakeTimers();
      try {
        const abandoned = s.acquireMetadataWaiter(30000);
        await jest.advanceTimersByTimeAsync(18000);
        expect(startLivestream).toHaveBeenCalledTimes(2);
        abandoned.cancel();
        await expect(abandoned.promise).rejects.toThrow("cancelled");
        await jest.advanceTimersByTimeAsync(0);

        const viewer = s.acquireMetadataWaiter(30000);
        await jest.advanceTimersByTimeAsync(0);
        const starts = startLivestream.mock.calls.length;
        viewer.cancel();
        await expect(viewer.promise).rejects.toThrow("cancelled");
        expect(wedges).toHaveLength(0);
        expect(starts).toBe(3);
      } finally {
        await s.stop();
        jest.useRealTimers();
      }
    });

    it("retries a cold start even when a frame arrived after the previous stop", async () => {
      const { s, startLivestream, wedges, wsClient, deviceApi } =
        makeNoDataServer();
      await s.start();
      const video = wsClient.addEventListener.mock.calls.find(
        ([event]) => event === "livestream video data",
      )![1];
      const frame = {
        serialNumber: "TEST123",
        buffer: { data: createTestH264Data() },
        metadata: { videoCodec: "H264", videoFPS: 15 },
      };
      jest.useFakeTimers();
      try {
        const first = s.acquireMetadataWaiter();
        await jest.advanceTimersByTimeAsync(0);
        video(frame);
        await first.promise;
        deviceApi.isLivestreaming.mockResolvedValueOnce({
          livestreaming: true,
        });
        first.release();
        await jest.advanceTimersByTimeAsync(0);
        expect(deviceApi.stopLivestream).toHaveBeenCalledTimes(1);

        video(frame);
        const viewer = s.acquireMetadataWaiter(30000);
        await viewer.promise;
        await jest.advanceTimersByTimeAsync(18000);
        expect(wedges).toHaveLength(0);
        expect(startLivestream).toHaveBeenCalledTimes(3);
        viewer.release();
      } finally {
        await s.stop();
        jest.useRealTimers();
      }
    });

    it("retries one no-data cold start before declaring the upstream wedged", async () => {
      jest.useFakeTimers();
      const { s, startLivestream, wedges } = makeNoDataServer();

      (s as any).livestreamIntendedState = true;
      const p = (s as any).ensureLivestreamState();
      await jest.advanceTimersByTimeAsync(0);
      await p;
      expect(startLivestream).toHaveBeenCalledTimes(1);

      // First cold-start window expires with no video: retry, don't recycle.
      await jest.advanceTimersByTimeAsync(18000);
      expect(startLivestream).toHaveBeenCalledTimes(2);
      expect(wedges).toHaveLength(0);

      // The retry gets a shorter window; after it, give up and recycle.
      await jest.advanceTimersByTimeAsync(10000);
      expect(wedges).toHaveLength(1);
      expect(wedges[0].reason).toBe("cold-start-counter-maxed");
      expect(wedges[0].attempts).toBe(2);

      await s.stop();
      jest.useRealTimers();
    });

    it("does not retry after video has confirmed the session", async () => {
      jest.useFakeTimers();
      const { s, startLivestream, wedges } = makeNoDataServer();

      (s as any).livestreamIntendedState = true;
      await (s as any).ensureLivestreamState();
      expect(startLivestream).toHaveBeenCalledTimes(1);

      // First frame arrives inside the cold-start window.
      (s as any).setLivestreamActual(true);

      await jest.advanceTimersByTimeAsync(40000);
      expect(startLivestream).toHaveBeenCalledTimes(1);
      expect(wedges).toHaveLength(0);

      await s.stop();
      jest.useRealTimers();
    });
  });
});
