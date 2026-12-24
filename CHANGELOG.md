# Changelog

All notable changes to the Eufy Security Scrypted monorepo will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Audio for cameras that send AAC-ELD** ([#57](https://github.com/caplaz/eufy-security-scrypted/issues/57)): Some battery cameras, such as the eufyCam 2C, send raw AAC-ELD, which the fMP4 output cannot carry, so live view and recordings had no sound. That audio is now converted to AAC-LC with one FFmpeg process per active stream. Video is still not re-encoded, other cameras keep their direct audio path, and a failed conversion leaves the stream video-only.

## [0.5.2] - 2026-12-24

### Fixed

- **Thumbnail conversion could raise an uncaught exception** ([#68](https://github.com/caplaz/eufy-security-scrypted/pull/68)): If FFmpeg exited before reading the whole keyframe, the broken pipe was not handled. Since 0.5.1 this conversion also runs on every plugin load and stream stop. It now fails like any other conversion error and can be retried.
- **Camera could keep streaming after the viewer left** ([#68](https://github.com/caplaz/eufy-security-scrypted/pull/68)): A viewer that disconnected in the last moments of the audio check was still counted as watching, which kept the camera awake.
- **Shutdown could restart the camera** ([#68](https://github.com/caplaz/eufy-security-scrypted/pull/68)): A viewer still connecting while the stream server stopped could start the stream again. It then ran until the idle timeout.

## [0.5.1] - 2026-12-24

### Fixed

- **Stale "already running" reply reset the cold-start budget** ([#49](https://github.com/caplaz/eufy-security-scrypted/issues/49)): When eufy-security-ws reports a stream as running but delivers no video (seen after a stop), the plugin treated the reply as success, cleared the no-data counter and armed no timer, so recovery waited for the 18 s mid-session watchdog. The attempt now stays in the budget and is re-checked on the 10 s retry window.
- **Direct RTSP falls back to P2P when NAS activation fails** ([#56](https://github.com/caplaz/eufy-security-scrypted/pull/56)): If the camera rejects RTSP activation or the local endpoint cannot be set up, live view now uses the P2P stream instead of failing the request.
- **RTSP credentials no longer leak into logs** ([#56](https://github.com/caplaz/eufy-security-scrypted/pull/56)): The detected-URL and setting-change log lines now strip the whole `user:password@` part, including passwords that contain `@`.
- **No duplicate `start_listening` after an explicit disconnect** ([#56](https://github.com/caplaz/eufy-security-scrypted/pull/56)): The client re-subscribes on its own only after an automatic reconnect, not after the caller disconnected and connected again.
- **One viewer could start the camera twice** ([#58](https://github.com/caplaz/eufy-security-scrypted/issues/58), [#59](https://github.com/caplaz/eufy-security-scrypted/pull/59)): With cached audio and video metadata, a single viewer could send two start commands and use up the cold-start retry before any video arrived. Overlapping requests now wait for the current one and send another start only when the stream slot has to change.
- **Cold-start retries and audio lost on slow wakes** ([#60](https://github.com/caplaz/eufy-security-scrypted/pull/60)): A new viewer after a cancelled start gets the full retry budget again, and the switch to video-only output now counts only time with live video, so a battery camera that wakes slowly keeps its audio. A metadata timeout hands the stream to the background once instead of twice.
- **First H.264 keyframe dropped during probing** ([#60](https://github.com/caplaz/eufy-security-scrypted/pull/60)): FFmpeg now keeps H.264 packets while it probes and analyzes 200 ms instead of 2 s, so live view starts sooner. H.265 probing is unchanged.
- **Blank H.264 view until the next keyframe** ([#62](https://github.com/caplaz/eufy-security-scrypted/issues/62), [#64](https://github.com/caplaz/eufy-security-scrypted/pull/64), [#65](https://github.com/caplaz/eufy-security-scrypted/pull/65)): The first viewer of a session now receives the opening keyframe and the frames after it, including when the camera has no usable audio and the muxer waits up to 2.5 s to find out. Those saved frames play back quickly before live video continues.

### Changed

- **Faster camera thumbnails** ([#61](https://github.com/caplaz/eufy-security-scrypted/issues/61), [#60](https://github.com/caplaz/eufy-security-scrypted/pull/60), [#63](https://github.com/caplaz/eufy-security-scrypted/pull/63)): Requests for the same keyframe share one JPEG conversion. The conversion now runs when a stream stops or a saved frame is restored, so the first dashboard request does not wait for FFmpeg. This adds one background conversion per stream stop and per restored frame.

### Contributors

Thanks to [@dannysteenman](https://github.com/dannysteenman) for the cold-start, first-picture, and thumbnail work in this release, including the reproductions and benchmarks.

## [0.5.0] - 2026-12-01

### Fixed

- **Solar battery cameras behind a HomeBase flapped Rebroadcast's prebuffer** ([#53](https://github.com/caplaz/eufy-security-scrypted/pull/53)): Rebroadcast keeps a continuous prebuffer for battery cameras that report Charging with at least 20% battery, and stops it when charging stops. A solar camera's charge state flaps at dawn and dusk, so the prebuffer started and stopped repeatedly. While it ran, it held the HomeBase's single P2P stream slot, and the station's other cameras got `slot busy`. Battery cameras behind a HomeBase no longer expose the Charger interface, so Rebroadcast serves them on demand. Standalone battery cameras keep Charger. Scrypted and HomeKit no longer show a charging indicator for these cameras, but the battery level remains.
- **Events stop after an eufy-security-ws restart** ([#52](https://github.com/caplaz/eufy-security-scrypted/pull/52)): After an automatic reconnect the client re-sends `start_listening` once the schema is set, so the new connection keeps receiving property changes, motion events, event pictures and livestream data. Before, nothing arrived until the plugin was restarted.
- **HomeBase cold start retried once before a station recycle** ([#49](https://github.com/caplaz/eufy-security-scrypted/issues/49)): A camera behind a HomeBase can take longer than the 5 s upstream no-data limit to wake, so the first start often delivers no frames. The plugin now sends one bounded retry (with a shorter second window) before declaring the upstream wedged, instead of recycling the station on the first empty start.
- **H.264 compatibility stream no longer disappears after an empty start** ([#49](https://github.com/caplaz/eufy-security-scrypted/issues/49)): Session verification resets on a new P2P session, which removed `p2p-h264` from the advertised stream list and made Scrypted drop the compatibility rebroadcast, leaving HomeKit to re-request raw H.265. In `Force` mode the option now remains while the last known codec is H.265, without advertising a stale codec on the native stream.

### Added

- **Direct RTSP streaming** ([#41](https://github.com/caplaz/eufy-security-scrypted/pull/41)): Cameras with NAS/RTSP enabled, or with a custom RTSP URL, can stream locally instead of through the shared HomeBase P2P slot. Live viewers and snapshot captures share one NAS activation, streams are copied without re-encoding, and the existing `p2p` and `p2p-h264` streams remain available.

### Contributors

Thanks to [@resonaura](https://github.com/resonaura) for adding direct RTSP streaming, including the activation lifecycle and its tests, and to [@Konstantin-mp](https://github.com/Konstantin-mp) for the reconnect fix that keeps events flowing after a eufy-security-ws restart and for keeping battery cameras behind a HomeBase on demand in Rebroadcast.

## [0.4.1] - 2026-10-28

### Fixed

- **HomeKit sessions ending after 11–30 seconds** ([#42](https://github.com/caplaz/eufy-security-scrypted/pull/42)): New fMP4 muxers receive cached H.264 SPS/PPS or H.265 VPS/SPS/PPS parameter sets immediately. Clients attaching between keyframes can start muxing without waiting for the next keyframe, preventing an unnecessary video-only fallback that could drop audio and terminate playback.
- **Incorrect timing when a camera reports zero FPS** ([#42](https://github.com/caplaz/eufy-security-scrypted/pull/42)): Apply the intended 15fps fallback instead of allowing JMuxer to default to 30fps. Cameras reporting a frame rate retain their reported value.
- **Unnecessary retries when a livestream is already running** ([#37](https://github.com/caplaz/eufy-security-scrypted/pull/37)): Treat `device_livestream_already_running` as success when the initial status check is stale. The no-data watchdog remains active so an upstream stream that delivers no video can still recover.
- **Camera permanently unavailable after HomeBase slot revocation** ([#46](https://github.com/caplaz/eufy-security-scrypted/issues/46), [#47](https://github.com/caplaz/eufy-security-scrypted/pull/47)): Clear the revoked-slot state when no consumers remain, including the idle-stop path, so the next viewer can start the camera again. Serialize teardown with arriving viewers so the old stream stops and releases its lease before a new viewer acquires one.

- **Scrypted plugin missing from npm packages**: Include the built `dist/plugin.zip` in the npm tarball despite the repository-wide `dist/` ignore rule.

### Changed

- **Documentation refreshed**: Setup instructions, package APIs, CLI examples, Docker configuration, streaming behavior, release steps, and the in-app README now match the current implementation.

### Contributors

Thanks to [@realAbitbol](https://github.com/realAbitbol) for diagnosing and fixing muxer initialization and zero-FPS timing, including a regression test using the real JMuxer; [@engim4-git](https://github.com/engim4-git) for the detailed idle-slot revocation report and reproduction; and [@jeepster5](https://github.com/jeepster5) for the shared-HomeBase streaming reports that exposed the already-running state mismatch.

## [0.4.0] - 2026-07-20

### Added

- **Optional H.265 compatibility stream** (#36): H.265-only cameras can now be
  viewed in HomeKit and the browser via one **shared** per-camera H.264 encoder
  (a single `libx264` transcode fanned out to all consumers, not one per
  viewer). The plugin distinguishes the truthful native `p2p` stream from the
  strictly H.264 `p2p-h264` compatibility stream. `Auto` transcodes only verified H.265 interactive live views and
  keeps recorder/prebuffer destinations native; `Force` requires compatibility
  for verified H.265; and `Native` always preserves the source stream. Unknown
  codecs are never guessed or relabelled. Explicit `p2p-h264` requests fail
  rather than silently falling back when verification or encoder admission is
  unavailable.
- **Compatibility encoder admission controls** (#36): Compatibility transcodes are
  capacity-accounted per active encoder, including continuously running
  prebuffers. New admissions are thermally gated at 85 °C and resume at 75 °C;
  the gate does not terminate an encoder already running and is inert on hosts
  without a usable temperature reading. Except for a continuous prebuffer, an
  encoder is not retained beyond its consumer lifecycle and configured linger.
- **eufy-security-ws 3.1.0 / schema 21 support** (#35): Typed client support for the schema-21 PTZ preset commands (`device.preset_position`, `device.save_preset_position`, `device.delete_preset_position`) via `presetPosition()` / `savePresetPosition()` / `deletePresetPosition()` on the device command builder. New upstream device models are recognized with correct capabilities and names: HomeBase Mini (T8025), NVR S4 Max (T8N00), PoE Bullet-PTZ Cam S4 (T8E00), Camera S4 / SoloCam E42 / 4G LTE Cam S330 as battery PTZ cameras, FamiLock S3 (T85V0) as a battery dual video doorbell + lock, FamiLock E34 (T85P0), Smart Lock C33/C30, Motion Sensor E20, Siren E20, and the Water and Freeze Sensor (T8920). The development Docker Compose image is pinned to `bropat/eufy-security-ws:3.1.0`.
- **Per-HomeBase stream coordination** (#28): A Eufy HomeBase serves only one camera P2P stream at a time. A new station stream coordinator serializes `startLivestream` across cameras on the same HomeBase — live view preempts with a clean stop-before-start handoff ("newest tap wins"), a warm-up guard absorbs the Home-app grid's burst of simultaneous requests, and background work never interrupts a viewer.
- **Wedge detection and automatic station recovery** (#28): Cold-start (no first frame within 18s) and mid-session (15s data stall) watchdogs detect a wedged upstream P2P session, recycle the station connection (`station.disconnect`/`connect`), and automatically restart the livestream for waiting consumers — no more plugin restarts to recover a dead stream. Suppression guards (no-signal, chronic-failure, busy-sibling) protect healthy cameras on a shared HomeBase from recycle storms.
- **Cache-served snapshots and thumbnails** (#28): Camera tiles are served from the last-seen keyframe (persisted across plugin reloads) instead of waking the camera; a placeholder image is returned on a true cache miss rather than throwing, which previously made Scrypted's Snapshot plugin fall back to starting a livestream. Optional per-camera **Background Thumbnail Refresh** setting (Off / 30 min – 4 h) keeps tiles fresh only when the camera is idle and the HomeBase slot is free.
- **Audio-aware fMP4 muxing** (#28): JMuxer mode (`both` vs `video`) is chosen by whether the camera actually delivers a usable ADTS audio track — mic-off and config-packet-only cameras no longer hang the muxer (which left live view black). A muxer that emits nothing within 4s is rebuilt video-only as a backstop.
- **Codec persistence** (#28): The detected video codec (H.264/H.265) is persisted per device and used as a hint on the next plugin start, so the first `getVideoStream()` after a reload advertises the correct codec before any frame arrives.
- **TCP write backpressure** (#34): A stream client whose socket buffer exceeds 4 MB (a consumer that stopped reading, e.g. a wedged FFmpeg) is disconnected instead of accumulating video frames in memory without bound.

### Changed

- **Scrypted interfaces are now built from device capabilities** (#35): Every registered device previously received camera interfaces unconditionally — locks, sirens, and sensors showed up as broken cameras. A shared capability-driven builder now assigns only the interfaces a device actually supports (locks get Settings/Refresh, entry sensors get BinarySensor, motion sensors get MotionSensor, video locks follow doorbell precedence). **Note for existing installs**: locks/sensors/sirens that were registered as cameras will change interfaces on upgrade, so Scrypted/HomeKit will re-sync those accessories. The Scrypted `Lock` interface is deliberately not advertised yet — schema 21 exposes `device.unlock` but no non-deprecated lock command.
- **True source codec reported to Scrypted** (#28): The consumer's requested codec no longer overrides the detected one, so an H.265 stream is not relabeled H.264 and `-vcodec copy`'d as-is (fixes black browser preview / HomeKit "Unable to find sync frame").
- **Streaming lifecycle tuning** (#28): Snapshot default timeout 15s → 60s (battery-camera cold start), post-view idle stop 30s → 12s, post-snapshot 8s livestream linger so a follow-up stream request doesn't pay a second cold start.
- **Streaming hot-path performance** (#34): NAL units are parsed once per video frame instead of twice; the per-frame debug string is only built when debug logging is enabled; each WebSocket message is classified in a single pass instead of up to four full-payload scans; NAL type-name tables are module constants.
- **`maxConnections` stream-server option is now actually applied** (#33) — it was previously accepted but ignored (the connection manager hardcoded 10).

### Fixed

- **H.265 cameras produced no decodable stream through the muxed path** (#23, #28): JMuxer was never told the stream was H.265, so HEVC NAL units were written into an `avc1` (H.264) fMP4 container that no downstream consumer could decode — snapshots, prebuffer, and live view all timed out with "no keyframe". The muxer is now constructed with the detected codec (`hvc1` for H.265).
- **WebSocket rate limiter dropped livestream frames** (#32): A global 100 messages/second cap silently discarded messages beyond it. A single streaming camera produces ~15 video + ~40 audio events per second, so two simultaneous streams exceeded the cap and lost video NAL units (corrupted/black video). Livestream data and command results (dropping one strands its pending promise) are now exempt.
- **Parameter-set cache held stale keyframes** (#32): The SPS/PPS/VPS cache stored the entire video event instead of the individual NAL. Eufy bundles parameter sets with the IDR frame, so new TCP clients received old keyframes ahead of the live stream and snapshots could decode a stale picture. The cache now stores just the parameter-set NAL, re-framed with a start code.
- **Plugin reload left the camera streaming** (#32): `stop()` only stopped the upstream livestream when raw TCP clients existed, but the normal HomeKit path uses only muxed-port consumers — so every plugin restart left the camera streaming (battery drain) until the upstream idled it out. Now gated on livestream intent.
- **Talk button missing on doorbells without microphone/speaker properties** (#25): The `Intercom` interface is now gated on the server-side `hasCommand("deviceStartTalkback")` check (the authoritative upstream `DeviceCommands` table) instead of inferring support from `microphone`/`speaker` property presence — models like the Video Doorbell S220 support talkback but don't expose those properties. Thanks [@retrography](https://github.com/retrography).
- **Custom Motion Sensor extension was ignored** (#26, #31): The plugin unconditionally overwrote `motionDetected` with Eufy-reported motion on every state sync, defeating Scrypted's Custom Motion Sensor mixin (the documented way to drive HKSV from an external sensor). Motion sync is now skipped while such a mixin is active, failing open if the mixin can't be resolved. Thanks [@jonkdugan-debug](https://github.com/jonkdugan-debug) for the root cause and validated fix.

### Removed

- **"Memory Threshold" plugin setting and the inert MemoryManager machinery** (#33): The 432-line memory-manager singleton (cleanup-callback registry, monitoring interval, tiered cleanup levels) was never wired up — no cleanup callback was ever registered — so the setting configured machinery that could not act. The settings page and README still display live process memory usage.
- **Deprecated `debug` option on `StreamServerOptions`** (#33): logger `minLevel` has controlled verbosity for a long time.
- Internal dead module `device-manifest-builder.ts` (#33) — zero imports; manifest building lives in `DeviceUtils`.

_Thanks to [@josha](https://github.com/josha) for the shared-HomeBase reliability work (#28) and for the H.265→H.264 compatibility concept and thermal governor (#29), which the shared-relay implementation in #36 builds on._

## [0.3.1] - 2026-04-20

### Added

- **Device Support**: sync device types with upstream bropat/eufy-security-client

### Fixed

- **Device Support**: ensure standalone devices route through EufyStation by defaulting providerNativeId to station\_<serial>
- **Error Handling**: use Promise.allSettled so one bad device doesn't block all others (#22)
- **State Updates**: guard against state updates before device initialization (#17)

## [0.3.0] - 2026-04-19

### Added

- **Audio Streaming**: Live audio is now included in the video stream. The stream server captures AAC/ADTS audio frames from Eufy cameras and muxes them in-process using JMuxer into fragmented MP4, which is served over a dedicated local TCP port. Downstream consumers (Scrypted Rebroadcast, FFmpeg) receive a complete A/V fMP4 stream without any extra transcoding step.
- **Intercom / Talkback**: Cameras that have both microphone and speaker now implement the `Intercom` Scrypted interface, enabling two-way audio. Incoming audio is transcoded by FFmpeg to AAC-LC/ADTS at 16 kHz mono 16 kbps and forwarded to the device over the Eufy talkback channel. The implementation correctly waits for the `TALKBACK_STARTED` confirmation event before sending audio, automatically bootstraps the livestream when none is running, and cleans up on `stopIntercom`.
- **Zombie Connection Cleanup**: `cleanupStaleConnections` now calls `disconnectClient` to force-close TCP connections older than 5 minutes, fixing a case where a SIGKILL-ed FFmpeg peer would leave the connection open indefinitely and keep the activity monitor running.
- **`TALKBACK_AUDIO_DATA` Command**: New `talkbackAudioData(buffer)` method on `DeviceCommandBuilder` and matching `DeviceTalkbackAudioDataCommand` interface for sending raw audio to the device during a talkback session.
- **`IStreamServer.getMuxedPort()`**: New interface method to expose the fMP4 mux server port to the scrypted plugin.
- **H.265/HEVC Camera Support**: Full H.265 support in `H264Parser` — correct NAL unit type extraction (`(byte0 >> 1) & 0x3F`), IRAP keyframe detection (NAL types 16–23), and parameter set identification (VPS/SPS/PPS, NAL types 32–34)
- **VPS Caching**: `StreamServer` now caches the H.265 Video Parameter Set alongside SPS/PPS and sends VPS → SPS → PPS in order to new TCP clients, enabling FFmpeg to initialize H.265 streams immediately
- **Codec Detection**: `StreamServer` reads `videoCodec` from `VideoMetadata` on the first livestream event and dispatches H.264 or H.265 NAL parsing accordingly
- **FFmpeg Codec Helpers**: `FFmpegUtils.toFFmpegFormat()` maps Eufy codec strings to FFmpeg demuxer names (`"hevc"` for H.265, `"h264"` for H.264); `FFmpegUtils.toScryptedCodec()` maps to Scrypted codec strings (`"h265"` / `"h264"`)
- **`IStreamServer.getVideoMetadata()`**: New method on the stream server interface so `StreamService` and `SnapshotService` can read the detected codec at runtime
- **H.265 Parser Tests**: 23 new tests covering NAL type extraction, IRAP keyframe detection, parameter set caching, and codec dispatch in `H264Parser`
- **H.265 Integration Tests**: 4 new `StreamServer` tests covering H.265 snapshot resolution, P-frame rejection, and VPS/SPS/PPS caching
- **eufy-security-ws 2.1.0 Compatibility**: Full support for the updated server schema (schema version 21), including all new station protocol types and command/event payload shapes
- **Missing Station Protocol Types**: Added `StationSetGuardModeCommand` interface and wired it into `StationCommandResponseMap` for guard mode control
- **Corrected Database Event Payloads**: Fixed `StationDatabaseDeleteEventPayload`, `StationDatabaseCountByDateEventPayload`, and `StationDatabaseQueryLocalEventPayload` shapes to match server schema

### Changed

- **Stream container**: The `P2P Stream` media stream option now reports `container: "mp4"` with `audio: { codec: "aac" }` when the muxed port is available, replacing the previous raw `h264`/`h265` container with no audio.
- **FFmpeg input for muxed path**: When a muxed port is available, `StreamService` passes an fMP4 TCP input to FFmpeg (`-f mp4 -i tcp://127.0.0.1:<port>`) instead of the raw NAL unit input, so codec parameters are embedded in the stream header and downstream re-encoding is not needed.
- **Prettier config**: Added `.prettierrc` (2-space, no tabs) so editors with Prettier auto-format stay consistent with the codebase style.
- **`FFmpegUtils.convertH264ToJPEG`**: Accepts an optional `videoCodec` parameter (default `"H264"`); uses the correct FFmpeg demuxer (`-f hevc` for H.265 cameras)
- **`StreamService`**: Detects codec from `streamServer.getVideoMetadata()` and passes the correct FFmpeg input format and Scrypted codec string to `createFFmpegMediaObject`
- **`SnapshotService`**: Passes the detected codec to `FFmpegUtils.convertH264ToJPEG` so H.265 keyframes are decoded correctly
- **`DeviceUtils.convertH264ToJPEG`**: Delegates to `FFmpegUtils.convertH264ToJPEG` (removed ~80-line duplicate FFmpeg implementation)
- **FFmpeg flags**: Added `-hide_banner` and `-loglevel error` to suppress informational output in both stream and snapshot FFmpeg invocations
- **`registerDevicesFromServerState`**: Batches `onDevicesChanged` calls per station instead of one call per device, reducing redundant Scrypted reconciliation cycles
- **Dependency pinning**: `eufy-security-ws` pinned to `^2.1.0` in client and scrypted packages; phantom direct dependency removed from the repo root

### Fixed

- **Intercom capability gating**: `Intercom` is only added to a device's Scrypted interface list when both `microphone` and `speaker` properties are present, preventing a non-functional Talk button from appearing on cameras and sensors that do not support talkback.
- **H.265 NAL type extraction was completely broken**: The old parser used `byte0 & 0x1F` (H.264 formula) on H.265 data, producing wrong NAL types and never detecting keyframes on H.265 cameras
- **H.265 snapshots always failed**: Snapshot capture timed out on H.265 cameras because no keyframe was ever detected
- **Wrong FFmpeg demuxer for H.265**: Streams always passed `-f h264` to FFmpeg regardless of camera codec; H.265 cameras now correctly use `-f hevc`
- **`providerNativeId=undefined` edge case**: `registerDevicesFromServerState` now handles stations with an undefined `providerNativeId` without throwing

_Thanks to [@DTse](https://github.com/DTse) for contributing audio streaming and intercom support._

## [0.2.1] - 2025-10-26

### Added

- **Error Resilient Camera Types**: Added `ERROR_RESILIENT_CAMERA_TYPES` set for cameras requiring special FFmpeg handling
- **Device-Specific FFmpeg Configuration**: Conditional application of `-enable_er 1` flag only for cameras that need H.264 error resilience
- **requiresErrorResilience() Function**: Helper function to check if a device type requires error resilience settings
- **Extensible Camera Support**: Framework for easily adding future cameras with similar H.264 data partitioning issues

### Changed

- **StreamService Refactoring**: Updated to use device type detection instead of hardcoded camera checks
- **FFmpeg Configuration**: Made error resilience conditional based on device capabilities rather than global setting

### Fixed

- **Selective Error Resilience**: Prevented FFmpeg error resilience from being applied to cameras that don't need it, avoiding stream corruption on other devices

## [0.2.0] - 2025-10-26

### Fixed

- **SoloCam S340 Video Streaming**: Fixed video streaming failures for Eufy SoloCam S340 cameras caused by H.264 data partitioning not being supported by FFmpeg
- **FFmpeg Error Resilience**: Added `-enable_er` flag to FFmpeg commands for better handling of damaged or fragmented video frames
- **H.264 NAL Type Support**: Added support for NAL type 14 (Data Partitioning) in the H.264 parser

### Changed

- **Package Metadata**: Updated author information and repository URLs in all package.json files for proper attribution and issue tracking

## [0.1.6] - 2025-10-12

### Added

- **Enhanced Dynamic README**: Added banner image and comprehensive eufy-security-ws server setup instructions
- **Quick Setup Guide**: Step-by-step instructions for both Docker and NPM installation of eufy-security-ws
- **Visual Branding**: Banner image display in the dynamic plugin documentation

### Fixed

- **Release Workflow**: Fixed GitHub Actions workflow to properly extract changelog from CHANGELOG.md format with square brackets
- **Banner Image Path**: Corrected banner image URL to use GitHub raw content for proper display

### Enhanced

- **User Onboarding**: Improved setup experience with clear server configuration steps
- **Documentation**: Better integration of setup instructions in the dynamic README interface

## [0.1.5] - 2025-10-12

### Added

- **Custom README Interface**: Implemented dynamic README generation with real-time plugin status
- **WebSocket Connection Monitoring**: Live connection status display with troubleshooting guidance
- **Cloud Authentication Dashboard**: Current authentication state with setup instructions
- **Memory Management Status**: Real-time memory usage monitoring and performance recommendations
- **System Status Overview**: Push/MQTT connection status and debug settings display

### Enhanced

- **Plugin Documentation**: Replaced static README with dynamic, context-aware documentation
- **User Experience**: Improved setup and troubleshooting with live status information

## [0.1.4] - 2025-10-12

### Added

- **BinarySensor Interface**: Added support for doorbell ring events as binary sensors in Scrypted
- **Event Listener**: Added `DEVICE_EVENTS.RINGS` event handling for doorbell devices
- **Device State Management**: Enhanced `DeviceStateService` with `binaryState` support for doorbell rings

### Fixed

- **Banner Image Display**: Moved banner image to `public/` folder for proper serving in Scrypted plugin README
- **Sensor Logging**: Improved debug logging for sensor state changes with JSON serialization

### Changed

- **Event Handling**: Consolidated motion detection events into unified handling system
- **State Synchronization**: Updated state change logging to show detailed object values

## [0.1.0] - 2025-10-03

### 🎉 Initial Release

**Eufy Security Scrypted Plugin** - Complete home automation integration for Eufy Security cameras and devices.

#### ✨ Major Features

- **Live Video Streaming**: Real-time H.264 video streaming with FFmpeg compatibility
- **Device Discovery**: Automatic detection and registration of Eufy cameras, doorbells, and stations
- **Snapshot Capture**: High-quality JPEG snapshots from live video streams
- **Motion Detection**: Real-time motion event notifications and alerts
- **Device Control**: Remote control of camera settings, PTZ movement, and device configuration
- **Two-Tier Architecture**: Modern Node.js plugin with legacy protocol server for compatibility

#### 🔧 Technical Improvements

- **SPS/PPS Header Caching**: Automatic FFmpeg stream initialization for new clients
- **Race Condition Fixes**: Eliminated duplicate livestream start attempts during snapshot capture
- **Enhanced State Management**: Improved livestream state synchronization with device status queries
- **Connection Management**: Robust TCP connection handling with automatic cleanup
- **Event-Driven Architecture**: Comprehensive WebSocket event handling and device state updates

#### 📦 Package Ecosystem

- **@caplaz/eufy-security-scrypted**: Main Scrypted plugin with full device integration
- **@caplaz/eufy-security-client**: Type-safe WebSocket client library (318 tests, 100% pass rate)
- **@caplaz/eufy-stream-server**: High-performance TCP streaming server for H.264 video
- **@caplaz/eufy-security-cli**: Command-line interface for testing and automation

#### 🧪 Quality Assurance

- **Comprehensive Testing**: 318 total tests across all packages
- **Type Safety**: Full TypeScript coverage with strict type checking
- **Code Quality**: ESLint configuration with zero warnings
- **Documentation**: Complete API documentation and usage examples

#### 🏗️ Architecture

- **Monorepo Structure**: Unified development with shared tooling and CI/CD
- **Modern Tooling**: TypeScript, Jest, ESLint, Prettier, and GitHub Actions
- **Legacy Compatibility**: Works with all Eufy device generations through eufy-security-ws
- **Home Automation Ready**: Full Scrypted integration with device interfaces

### Changed

- **Versioning**: Changed from independent to fixed versioning across all packages to align with monorepo versioning scheme
- **Package Versions**: Updated all packages from 1.0.0 to 0.1.0 to reflect initial development phase

### Added

- **Monorepo Structure**: Consolidated four packages into a unified monorepo with shared tooling and CI/CD
- **Comprehensive Testing**: Added extensive test coverage across all packages (318 total tests)
- **Documentation**: Standardized README files with consistent formatting and comprehensive examples
- **CI/CD Pipeline**: GitHub Actions workflows for automated testing, building, and publishing

## [0.0.1] - 2024-12-19

### Added

#### Eufy Security Client (`@caplaz/eufy-security-client`)

- Initial release of WebSocket client library for Eufy Security systems
- Complete API coverage for devices, stations, and drivers
- Type-safe event handling and command execution
- Comprehensive test suite (184 tests, 100% pass rate)
- Schema negotiation and version compatibility
- WebSocket client implementation with automatic reconnection
- TypeScript type definitions and event-driven architecture

#### Eufy Security CLI (`@caplaz/eufy-security-cli`)

- Initial release of command-line interface for Eufy Security cameras
- **Stream Command**: Real-time video streaming from Eufy Security cameras
- **List Devices Command**: Discovery and listing of available camera devices
- **Device Info Command**: Detailed information about specific camera devices
- **Monitor Command**: Real-time monitoring of camera connection status and events
- Media player integration (TCP streaming compatible with VLC, FFmpeg)
- WebSocket server integration support
- Comprehensive testing (83 tests covering unit and integration scenarios)
- Cross-platform support (Windows, macOS, Linux)

#### Eufy Security Scrypted (`@scrypted/eufy-security-scrypted`)

- Initial release of Scrypted plugin for Eufy Security devices
- Full integration with Scrypted home automation platform
- Support for Eufy Security cameras, doorbells, and sensors
- Real-time video streaming capabilities
- Device discovery and management through Scrypted interface
- Event handling and notifications (motion detection, doorbell alerts)
- WebSocket server integration for legacy protocol support
- TypeScript implementation with comprehensive test suite

#### Eufy Stream Server (`@caplaz/eufy-stream-server`)

- Initial release of simplified TCP streaming server for raw H.264 video streams
- Raw H.264 video streaming without audio complexity
- TCP server supporting multiple concurrent client connections
- H.264 NAL unit parsing and key frame detection
- Connection management and streaming statistics
- Comprehensive test suite (22 tests, 100% pass rate)
- Event-driven architecture with TypeScript support

### Features

- **Unified Architecture**: All packages work together to provide complete Eufy Security integration
- **Type Safety**: Full TypeScript coverage across all packages for reliability
- **Comprehensive Testing**: 206 total tests ensuring quality and stability
- **Modern Development**: ESLint, Prettier, and GitHub Actions integration
- **Open Source**: MIT licensed for community use and contributions

### Technical

- **Monorepo Management**: Lerna for coordinated package management and publishing
- **Shared Tooling**: Consistent TypeScript configuration and build processes
- **CI/CD Ready**: Automated testing, building, and publishing pipelines
- **Documentation**: Comprehensive README files with usage examples and troubleshooting
- **Security**: Modern Node.js with isolated legacy protocol handling

---

**Note**: This project follows [Semantic Versioning](https://semver.org/). Given a version number MAJOR.MINOR.PATCH:

- **MAJOR** version increases for incompatible API changes
- **MINOR** version increases for backwards-compatible functionality additions
- **PATCH** version increases for backwards-compatible bug fixes

All packages in this monorepo are versioned together and released simultaneously.
