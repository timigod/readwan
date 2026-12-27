# Apple WebKit & Xcode iOS Simulator Validation Harness

Runs disposable macOS Playwright WebKit and Xcode iOS Simulator Mobile Safari validation against Readwan with zero leftover profiles, processes, or simulator devices.

## Key Empirical WebKit / iOS Findings (Verified on Apple Silicon macOS + iPhone 16 iOS 18.1 Simulator)

1. **Worker OPFS must use `createSyncAccessHandle()`:** iOS 18.1 Mobile Safari does not expose `createWritable()` on OPFS file handles inside dedicated Web Workers. Readwan's OPFS worker path must rely on `createSyncAccessHandle()`.
2. **Desktop WebKit OPFS requires a disk-backed profile:** Playwright's ephemeral `browser.newContext()` fails OPFS with `UnknownError`; always launch a fresh temporary `webkit.launchPersistentContext(tmpDir)` and delete it on teardown.
3. **WebGL2 must remain first-class alongside WebGPU:** Neither Playwright WebKit 26.4 nor iOS 18.1 Simulator Mobile Safari exposed `navigator.gpu`, whereas both passed WebGL2 context creation, clear, and pixel readback cleanly.

## Usage

```bash
chmod +x bench/ios/apple-smoke.sh
bash bench/ios/apple-smoke.sh
```

Environment overrides:
- `READWAN_PLAYWRIGHT_PATH`: path to Playwright package (defaults to `playwright`)
- `READWAN_IOS_DEVICE`: simulator device type (default `iPhone 16`)
- `READWAN_IOS_RUNTIME`: CoreSimulator runtime ID (default `com.apple.CoreSimulator.SimRuntime.iOS-18-1`)
