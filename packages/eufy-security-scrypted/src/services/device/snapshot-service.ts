/**
 * Snapshot Service
 *
 * Handles camera snapshot/picture capture operations.
 * Captures H.264 keyframes from stream and converts to JPEG.
 *
 * @module services/device
 */

import { MediaObject, RequestPictureOptions } from "@scrypted/sdk";
import sdk from "@scrypted/sdk";
import { Logger, ILogObj } from "tslog";
import { FFmpegUtils } from "../../utils/ffmpeg-utils";
import { IStreamServer } from "./types";

/**
 * SnapshotService handles camera snapshot and picture operations
 *
 * This service captures H.264 keyframes from the camera stream
 * and converts them to JPEG images using FFmpeg.
 */
// Tiny solid-color JPEG (320x180) returned for a thumbnail when no real frame
// has been cached yet. Returning a VALID image (rather than throwing) is
// essential: on a takePicture rejection, Scrypted's Snapshot plugin falls back
// to pulling a frame from the *video stream*, which starts a livestream and
// re-introduces the HomeBase stampede we're trying to avoid.
const PLACEHOLDER_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAAAAEQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAC0AUADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCNgKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP//Z",
  "base64",
);

export class SnapshotService {
  // StreamServer replaces the buffer on each keyframe. Reuse the conversion
  // while that frame is cached, including concurrent HomeKit tile requests.
  private readonly jpegByFrame = new WeakMap<Buffer, Promise<Buffer>>();

  constructor(
    private serialNumber: string,
    private streamServer: IStreamServer,
    private logger: Logger<ILogObj>,
  ) {
    this.prepareThumbnail();
  }

  /** Prepare a restored or final keyframe without opening a stream. */
  prepareThumbnail(): void {
    const cached = this.streamServer.getCachedKeyframe(
      Number.POSITIVE_INFINITY,
    );
    if (!cached) return;
    void this.convertFrame(cached.data, cached.codec).catch((error) =>
      this.logger.debug(`Thumbnail preparation failed: ${error}`),
    );
  }

  /**
   * Get picture options supported by this device
   *
   * @returns Picture options with default timeout
   */
  getPictureOptions(): RequestPictureOptions {
    // 60s default. Battery cameras (T8170 S340 deep sleep, T86P2 4G LTE
    // cold-start) need 30–45s of P2P warm-up before the first IDR arrives.
    return {
      timeout: 60000,
    };
  }

  /**
   * Take a picture/snapshot from the camera
   *
   * Captures an H.264 keyframe from the camera stream and converts it to JPEG.
   *
   * @param options - Snapshot options (timeout, etc.)
   * @returns MediaObject containing the JPEG image
   */
  async takePicture(options?: RequestPictureOptions): Promise<MediaObject> {
    this.logger.info("📸 Taking snapshot from camera stream");

    try {
      // Thumbnails are served from cache ONLY — never wake the camera.
      //
      // A HomeBase serves just one camera P2P stream at a time. The Home-app
      // "Cameras" grid fires a snapshot request for every camera at once; if
      // each cache-miss woke its camera, they'd all stampede the single
      // HomeBase slot and fail together (the wedge cascade). The cache is
      // refreshed for free whenever the camera is genuinely awake — live
      // view, motion/HKSV recording, or the serial background refresh — so
      // thumbnails are "last seen", which is the correct, battery-friendly
      // behavior for these cameras. `options` (incl. any timeout) is ignored
      // on purpose: there is no on-demand wake here.
      void options;
      const cached = this.streamServer.getCachedKeyframe(
        Number.POSITIVE_INFINITY,
      );
      if (cached) {
        this.logger.info(
          `📸 Serving snapshot from cached keyframe: ${cached.data.length} bytes, ` +
            `${Math.round(cached.ageMs / 1000)}s old, ${cached.codec} — no camera wake`,
        );
        const jpeg = await this.convertFrame(cached.data, cached.codec);
        return await sdk.mediaManager.createMediaObject(jpeg, "image/jpeg", {
          sourceId: this.serialNumber,
        });
      }

      // No frame cached yet (camera hasn't streamed this session — e.g. right
      // after a plugin reload). Return a placeholder rather than throwing:
      // throwing makes Scrypted's Snapshot plugin fall back to the video
      // stream, which starts a livestream and re-creates the stampede. The
      // real frame appears once the camera next streams (tap / motion / the
      // serial background refresh).
      this.logger.info(
        "📸 No cached frame yet — serving placeholder (not waking camera for a thumbnail)",
      );
      return sdk.mediaManager.createMediaObject(
        PLACEHOLDER_JPEG,
        "image/jpeg",
        {
          sourceId: this.serialNumber,
        },
      );
    } catch (error) {
      this.logger.error(`Failed to capture snapshot: ${error}`);
      throw error;
    }
  }

  /**
   * Convert a raw H.264/H.265 keyframe to a JPEG, sharing pending work with live requests.
   *
   * @param keyframe - Self-contained keyframe bitstream (parameter sets included)
   * @param videoCodec - Codec of the keyframe ("H264" or "H265")
   */
  private convertFrame(keyframe: Buffer, videoCodec: string): Promise<Buffer> {
    let conversion = this.jpegByFrame.get(keyframe);
    if (!conversion) {
      conversion = FFmpegUtils.convertH264ToJPEG(keyframe, 2, videoCodec)
        .then((jpeg) => {
          this.logger.info(
            `✅ Snapshot converted to JPEG: ${jpeg.length} bytes`,
          );
          return jpeg;
        })
        .catch((error) => {
          this.jpegByFrame.delete(keyframe);
          throw error;
        });
      this.jpegByFrame.set(keyframe, conversion);
    }
    return conversion;
  }

  /**
   * Clean up resources
   */
  dispose(): void {
    this.logger.debug("Snapshot service disposed");
  }
}
