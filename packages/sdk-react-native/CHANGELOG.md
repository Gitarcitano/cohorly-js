# @cohorly/react-native

## 1.9.2

### Patch Changes

- 85562dc: Android session replay reads a background border from a small drawn sample instead of a private field, so StrictMode no longer reports non-SDK API use.

## 1.9.1

### Patch Changes

- 22b1a63: `$feature_flag_called` dedup is persisted for 24 hours per (flag, value, evaluation reason, id), so an app restart does not re-send it, while a reason change (for example an experiment starting) always sends. A read while opted out no longer marks the exposure as sent. `identify()` and `reset()` still release it.
- Updated dependencies [22b1a63]
  - @cohorly/core@0.7.1

## 1.9.0

### Minor Changes

- 0d934a8: Session replay can be paused and resumed by the app (VEL-2247): `pauseSessionReplay()` stops recording the screen and `resumeSessionReplay()` records again, in the same session and from a full snapshot, while events, errors and breadcrumbs keep flowing. The pause lives in memory only: a new `init()` starts without it.
- 9e9d277: Session replay records the app's JS network requests and console lines for the player's Network and Console tabs: new `sessionReplay.network` and `sessionReplay.console` options, both on by default. Network entries carry only method, URL (no query or fragment, then `sanitizeUrl`), status and duration; console lines follow the web SDK's scrub and 500-lines-a-minute limit. With `false`, `fetch`, `XMLHttpRequest` and `console` are not wrapped for the replay.
- e372d2b: New `sanitizeUrl` option rewrites the URL of failed-request breadcrumbs (`captureExceptions`), and a `debug` option that logs SDK warnings.

### Patch Changes

- fbef151: Android session replay in screenshot mode no longer piles up native memory: every canvas the recorder draws with lets go of its bitmap, so a recycled screenshot frees its pixels at once instead of when the garbage collector runs (peak memory +16 MB over no replay instead of +106 MB on the sample app, VEL-2242).
- 9e21c46: Session replay in error mode on iOS: a snapshot too large to send is captured again smaller as soon as it is recorded, so the first exception of a session already gets a playable recording on heavy screens such as iPad screenshots.
- c169b42: Session replay: a relaunch that resumes a stored session moves its chunk seq 32 ahead, and a failed storage write no longer lets the stored seq fall further behind, so chunks after a relaunch are not dropped as duplicates.
- 9c44781: Error-mode replay sends again when a snapshot comes with a different keyboard than the previous one (closed included).
- e932b4b: Android replay never records an open keyboard of height 0: a keyboard under 1 dp is recorded as closed.
- Updated dependencies [9e9d277]
- Updated dependencies [e372d2b]
  - @cohorly/core@0.7.0

## 1.8.0

### Minor Changes

- 83d2b5a: Session replay on Android records the software keyboard (VEL-2174): opening it sends the `keyboard` event with its height in dp and closing it sends `open: false`, so the player shows the keyboard over the screen. A `GradientDrawable` background with a stroke is recorded with its border (width and color).

### Patch Changes

- a6e6600: iOS session replay: before the first frame is recorded, a touch on another window than the key window (an alert, the keyboard) is no longer recorded.
- be45c9d: Session replay: on iOS a full snapshot too large to send is captured again with smaller screenshots (up to 3 levels) instead of leaving the session without a playable screen, and a storage write that never answers no longer stops replay uploads (the seq reservation waits at most 5 s, then retries with backoff).

## 1.7.2

### Patch Changes

- 2afee31: iOS session replay: a `TextInput` with `multiline` and `editable={false}` is now recorded as a masked input, like every other `TextInput` and like on Android and web. Its text view (`RCTUITextView`) was recorded as plain text when it had never been editable, so its content showed in clear in the replay, in wireframe and screenshot mode. A plain `UITextView` that is not editable still records its text.

## 1.7.1

### Patch Changes

- 80bfe8b: Android: the library now builds with Android Gradle Plugin 9 and its built-in Kotlin. `android/build.gradle` applies `kotlin-android` only when AGP has not registered the `kotlin` extension, and sets the JVM target through `kotlin.compilerOptions` in that case, instead of failing configuration with "Cannot add extension with name 'kotlin'". Builds on AGP 8, or on AGP 9 with `android.builtInKotlin=false`, are unchanged.

## 1.7.0

### Minor Changes

- 2a6b2de: Session replay: `sessionReplay.remoteConfig: true` applies the rates and the minimum duration saved in Settings > Session replay (`GET /replay/config`), cached for 1 hour per token, for new sessions only. Off by default.
- f73cb03: Automatic screen views: `trackScreenViews: true` makes `trackNavigation(navigationRef)` send `$screen` with `$screen_name` (the route name, never params) for the initial route and every route change. Off by default.

### Patch Changes

- 88778f2: Android: depend on cohorly-android v0.4.0, so an uncaught JVM exception or a watchdog ANR carries the replay's `$session_id` and its error issue links to the recording.

## 1.6.0

### Minor Changes

- 33fff49: Session replay on Android (VEL-2142). The `sessionReplay` option of `init()` now records on Android too, with the same options, sampling, session rules, error buffer and upload as iOS (`lib: "react-native"`): the native module `CohorlyReactNativeReplay` ships a copy of the Cohorly Android recorder (wireframe and screenshot modes, Compose masking) and records on API 26+; on older devices `$session_id` is still stamped and nothing is recorded. `<CohorlyMask>` hides its content on Android as on iOS. The library now depends on `com.squareup.curtains:curtains` 1.2.5 and ships consumer ProGuard rules for Compose. Do not also add the native `cohorly-replay` artifact to the app: its classes clash with the copy.
- b21b017: Session replay on iOS (VEL-2153). `init({ sessionReplay: { sampleRate, onErrorSampleRate, mode, maskAllImages } })`: rates from 0 to 1 (default 0, invalid values count as 0), `mode` `"screenshot"` (default) or `"wireframe"` (experimental), `maskAllImages` default true. With a rate above 0 and an app rebuilt with this version, every event, `$exception` included, carries `$session_id`, and the native crash config carries it too, so a native crash reported on the next launch links to the recording. Each session is drawn once (kept across relaunches): recorded whole and uploaded every 5 s, when the app goes to background and on an exception (`sampleRate`); kept in memory, 30 to 60 s, and sent only when the SDK records an exception (`onErrorSampleRate`; for a fatal JS error the send is best effort, the app may terminate first); or not recorded. A session ends after more than 30 min in background or without activity, after 24 h, and on `reset()`. Chunks are sent as JSON (`lib: "react-native"`) with the web SDK's retry rules, from an in-memory outbox of at most 5 MB. `optOutTracking()` stops the recorder and drops what it held; replay starts again on the next `init()`. Without the native module (Expo Go, an app not rebuilt) replay stays off, with one warning in development builds. New `<CohorlyMask>`: a `View` whose content is never recorded. The pod's minimum iOS version is now 15.1.

### Patch Changes

- Updated dependencies [b15ca9e]
  - @cohorly/core@0.6.0

## 1.5.1

### Patch Changes

- Updated dependencies [916660e]
  - @cohorly/core@0.5.0

## 1.5.0

### Minor Changes

- 97d8fd8: Add `metricKitDiagnostics` (iOS) to turn MetricKit on or off apart from KSCrash, including a MetricKit-only mode that installs no signal handler, and `setNativeCrashReporting()` to change either option after init for the next launch (persisted, so the next launch starts from the last choice).

## 1.4.0

### Minor Changes

- 69ac1e5: Stamp `$release` and `$release_dist` on every event (the same release and OTA dist as `$exception_release` / `$exception_dist`), so crash-free users by release can count active users per release.

## 1.3.0

### Minor Changes

- 07d60b9: Android native crash reporting (VEL-1770, ADR-0020). The Android module now depends on the Cohorly Android SDK v0.3.0, whose startup provider reports uncaught Java/Kotlin exceptions and, on API 30+, ANRs, native crashes and foreground low-memory kills as `$exception` events sent on the next launch. New native method `configureNativeCrashes(json)` writes the crash config the JS layer owns. New Expo config plugin (`"plugins": [["@cohorly/react-native", { "projectToken", "apiHost", "androidAnrWatchdog"? }]]`) writes the `com.cohorly.PROJECT_TOKEN`, `com.cohorly.API_HOST` and optional `com.cohorly.ANR_WATCHDOG` manifest meta-data.
- 4860878: Custom metrics in the React Native client (VEL-1801). `metrics.count()`, `gauge()` and `distribution()` (module helpers and `client.metrics`) send the same `$metric` events as `@cohorly/core`, with the `cohorly_metrics` kill switch and a `metrics` option. The pending window is queued when the app goes to the background. `$metric` events wait in the queue while the first flag evaluation is running and are dropped if the flag turns out to be off.
- 569f902: Privacy controls for error tracking (VEL-1774). `@cohorly/core`, `@cohorly/web` and `@cohorly/react-native`: `optOutTracking()`, `optInTracking()` and `hasOptedOutTracking()` (persisted; while opted out nothing is queued or sent, `$exception` included, no feature flag request is made, breadcrumbs are cleared, and queued data is dropped). `captureExceptions: false` turns exception capture off entirely, manual calls included; on web and React Native, omitting it keeps the previous behavior. If you passed `captureExceptions: false` explicitly to mean "no automatic capture", remove it: it now also blocks manual `captureException()`. `@cohorly/core` and `@cohorly/react-native` also expose `isExceptionCaptureEnabled()` (on React Native it is `false` until the persisted state is read, with `onExceptionCaptureChange()` to follow it; the module functions do not throw before `init()`). `@cohorly/node`: `captureExceptions: false` makes `captureException()` a no-op and skips the uncaught handlers. `@cohorly/react` inherits the new `useCohorly()` methods.
- d33a3c0: Error tracking (ADR-0019). `captureException()`, `addBreadcrumb()`, `trackNavigation()` and `<CohorlyErrorBoundary>`, built on the `@cohorly/core` exception queue (persisted apart from events, fatal first). `captureExceptions: true` chains a global `ErrorUtils` handler (fatal exceptions written to AsyncStorage before the previous handler runs and sent on the next launch with the release they crashed in), tracks unhandled promise rejections on Hermes and records AppState and failed-fetch breadcrumbs. Hermes and JavaScriptCore stacks are parsed with the app bundle named `index.android.bundle` / `main.jsbundle`. New `release` (default `<bundleId>@<version>+<build>`), `dist` (default: the `expo-updates` update id of a downloaded OTA update, with `expo_*` properties), `beforeSendException` and `maxExceptionQueueSize` options.
- 4232b55: Native crash reporting on iOS (ADR-0020), opt-in with `nativeCrashReporting: true` plus the new config plugin (`["@cohorly/react-native", { projectToken, apiHost }]`, both required). KSCrash records signals, Mach exceptions, uncaught NSExceptions and C++ exceptions; native code sends them on the next launch, before JS starts, through a background upload, with the release, OTA dist and identity of the launch that crashed. MetricKit crash, hang and CPU diagnostics are sent as `error` / `warning`. The JS layer writes the switch, release, dist and identity on every launch and on `identify()` / `reset()` for the next launch to read. The pod now depends on `KSCrash/Recording` ~> 2.6.
- e56c8b4: `@cohorly/core`: the local exception rate limit (`ExceptionRateLimiter`, 10 per fingerprint per minute), the unhandled rejection builder (`buildRejectionList`, `UnhandledRejection` for non-Error reasons) and the React error boundary (`@cohorly/core/error-boundary`, `react` as an optional peer) now live in core and are shared by the client SDKs.

  `@cohorly/react-native`: the same error is sent at most 10 times per minute, a promise rejected with something that is not an Error is reported as `UnhandledRejection` like on the web, and an exception captured before the stored identity was read keeps the identity of the moment it was captured (an `identify()` or `reset()` made during startup no longer claims it).

  `@cohorly/web` and `@cohorly/react`: no behavior change; they use the shared implementations.

### Patch Changes

- Updated dependencies [2b570a9]
- Updated dependencies [4860878]
- Updated dependencies [569f902]
- Updated dependencies [757925b]
- Updated dependencies [e56c8b4]
  - @cohorly/core@0.4.0

## 1.2.0

### Minor Changes

- Feature flags: remote evaluation on every SDK (`isFeatureEnabled`, `getFeatureFlag`, `getFeatureFlagPayload`, `getAllFlags`, `reloadFeatureFlags`, `onFeatureFlags`), identity-scoped persisted flag cache on client SDKs (reloaded on init/identify/reset), local evaluation for server SDKs (`@cohorly/node` and `@cohorly/nest` via a flag secret and polled definitions, ADR-0011), and `$feature_flag_called` exposure events (deduped per identity session on client SDKs via `sendExposureEvents`, per-call opt-in on server SDKs).

## 1.1.3

### Patch Changes

- 9d06dd2: Server behavior change: the destructive `/engage` verbs `$unset` and `$delete`
  (`people.unset` / `people.delete` / `people.delete_user` / `deleteUser`) are no
  longer honored when a request is authenticated only by the project token, which
  ships in public client bundles. They now require an org-owner or superadmin
  `Authorization: Bearer` credential on the same request. Refused ops are skipped
  individually - the rest of the batch still applies - and the server keeps
  answering HTTP 200 with `{ status: 0, error, applied, refused: [{ index, op }] }`,
  so SDK retry queues are not wedged. From these SDKs (which send only the project
  token) the destructive calls become server-side no-ops; remove profile data from
  the dashboard or via `DELETE /api/privacy/subjects/:distinctId` (audited).
  `set` / `set_once` / `increment` ($add) are unaffected. No SDK code changed;
  docs and type annotations updated.

## 1.1.2

### Patch Changes

- a5ba8cc: Fix `$lib_version` reporting: the `src/version.ts` constants had drifted from
  package.json (stuck at 0.1.0) because releases only bumped package.json. The
  constants are now corrected and kept in sync automatically at release time.

## 1.1.1

### Patch Changes

- 0a7559e: Move `CohorlyReactNative.podspec` to the package root and fix `react-native.config.js` to export the standard self-describing `dependency` key (was `dependencies` keyed by the package's own name, the app-override shape).

  Both Expo's built-in autolinking (`expo-modules-autolinking`) and the classic community CLI only discover a native iOS module's podspec via a non-recursive scan of the package root, and only read a library's own `dependency` config when its own name isn't found there - so with the podspec nested under `ios/` and the config keyed under `dependencies`, the native module silently failed to link in any Expo-prebuild consumer (verified against monoriders), even though the pure-JS SDK worked fine. This matches the convention used by `react-native-mmkv`, `react-native-reanimated`, and other widely-used libraries.

## 1.1.0

### Minor Changes

- c09f00b: Auto-capture device/app properties (`$app_version_string`, `$app_build_number`, `$model`, `$manufacturer`, `$brand`, `$carrier`) via a bundled native module, with fallback to `react-native-device-info` or `expo-device`/`expo-application` when the native module isn't linked.
- 219627e: Reposition the SDKs as hosted SaaS instead of a local self-hosted project, and
  make the ingestion host zero-config.

  - Descriptions, README intros, and examples now describe Cohorly as hosted
    product analytics.
  - `apiHost` is now optional across the client SDKs and defaults to the hosted
    endpoint (`https://cohorly-service.velloalabs.com`); the server-side default
    ingestion host moved off `http://localhost:4000` too. Existing callers that
    pass `apiHost` are unaffected.
