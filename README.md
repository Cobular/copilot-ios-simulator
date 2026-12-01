# iOS Simulator canvas for GitHub Copilot App

An embedded iOS Simulator canvas and agent tools for GitHub Copilot App. It provides live simulator video, device selection and lifecycle controls, touch and keyboard input, rotation, screenshots, configurable streaming, safe agent-control leasing, and `ios_simulator` tools that let the agent see and drive a simulator the way Claude Code Desktop's simulator tool does. Simulators it boots are shut down when nobody uses them any more, including after crashes.

This is a fork of [cschleiden/copilot-ios-simulator](https://github.com/cschleiden/copilot-ios-simulator) that adds the agent tools, ownership-based lifecycle management and Xcode 27 support.

![iOS Simulator canvas running an app in GitHub Copilot](docs/images/ios-simulator-canvas.png)

## Requirements

- macOS 15 or later
- Xcode with at least one iOS Simulator runtime installed
- Swift 6.1 or later (Xcode 16.3 or later). Tested with Xcode 27.2.

## Installation

### Install from the plugin marketplace (recommended)

1. Open **Plugins**, select **Install**, and choose **Add marketplace**.

   ![Add a plugin marketplace in GitHub Copilot](docs/images/install-1.png)

2. Enter `Cobular/copilot-ios-simulator` and choose **Add marketplace**.

   ![Enter the iOS Simulator marketplace repository](docs/images/install-2.png)

3. Expand **copilot-ios-simulator** and select **Install** for
   **ios-simulator**.

   ![Install the iOS Simulator plugin](docs/images/install-3.png)

You can also install it from the Copilot CLI:

```text
/plugin marketplace add Cobular/copilot-ios-simulator
/plugin install ios-simulator
```

Reload GitHub Copilot after installation, then open the **iOS Simulator**
canvas and select a device. The Swift bridge builds automatically on first use.

### Install directly from GitHub

In GitHub Copilot App, paste this prompt:

```text
Install the extension from https://github.com/Cobular/copilot-ios-simulator/tree/main/.github/extensions/ios-simulator
```

When prompted, choose an installation scope:

- **User** makes the extension available across all your projects.
- **Project** installs it in the current repository for the whole team.
- **Session** installs it only for the current Copilot session.

The URL must point to the `ios-simulator` extension directory, not the repository root. Copilot installs the complete directory, including its native Swift source and web assets. After installation, open the **iOS Simulator** canvas and select a device. The Swift bridge builds automatically on first use.

### Install manually

Clone this repository, then copy the extension into the target repository:

```sh
git clone --depth 1 https://github.com/Cobular/copilot-ios-simulator.git
mkdir -p <target-repository>/.github/extensions
cp -R copilot-ios-simulator/.github/extensions/ios-simulator \
  <target-repository>/.github/extensions/ios-simulator
```

Reload extensions in GitHub Copilot after copying it. No separate package or dependency installation is required.

## Usage

Ask GitHub Copilot to open the iOS Simulator, or let the agent call `ios_simulator` with `attach`: it picks a simulator, boots one only if none is running, and opens the live pane. Choose a device from the dropdown to switch, then use the canvas controls to interact with it, rotate it, change keyboard mode, configure stream quality, restart it, or shut it down.

The agent and you share one device. While the agent drives it, the pane shows what it is doing and blocks manual input; **Take back control** stops the agent, and the agent's tools then refuse to drive the device for a minute so it has to ask first.

## Agent tools

| Tool | Actions |
| --- | --- |
| `ios_simulator` | `attach`, `detach`, `list_devices`, `screenshot`, `tap` (a `duration_ms` over 500 is a long press), `swipe`, `touch_path`, `text`, `press_key` (keys and edit commands such as `select_all`, `undo`, with `count`), `button` (home, lock, side, siri, apple_pay, volume_up, volume_down), `rotate`, `set_appearance`, `set_keyboard`, `get_clipboard`, `list_apps`, `logs`, `crash_report`, `record_start`, `record_stop` |
| `ios_simulator_manage` | `boot`, `shutdown`, `launch` (installs `app_path` first; optional `args` and `env`), `install`, `terminate`, `uninstall`, `open_url`, `set_clipboard`, `set_location`, `clear_location`, `privacy`, `push`, `status_bar`, `add_media` |

Behaviour that matches Claude Code Desktop's simulator tool:

- Call `attach` first. It reuses the attached or an already running simulator before booting one, opens the pane, and reports the coordinate space.
- Coordinates are device points with the origin at the top left, the same as the screenshot the agent sees (screenshots are scaled to points).
- After `launch`, `open_url` or an input action, `screenshot` waits until the screen has been still for a moment (up to 2 seconds, 5 after a launch) and says how long it waited, or that the screen was still changing.
- Text the hardware keyboard cannot type (anything outside ASCII) is pasted, and the clipboard is restored afterwards.
- `shutdown` refuses to stop a simulator the extension did not boot unless the user asked (`force: true`).

`ios_simulator` runs without a permission prompt. `ios_simulator_manage` follows the session's permission mode because it installs apps, opens URLs and changes device state.

## Lifecycle

The extension records which simulators it booted in a ledger shared by every Copilot session (`~/.copilot/extensions/ios-simulator/artifacts/ledger.json`). Each extension process also starts a small detached watchdog that outlives it.

| What happened | Simulators the extension booted |
| --- | --- |
| Nobody used them for 10 minutes (no agent action, no visible pane, pane closed) | Shut down |
| A pane stays open but nobody uses or watches it for an hour | Shut down |
| The session ended (archived or deleted) | Shut down within seconds, unless another session is using them |
| The app quit | Shut down about 15 seconds later |
| The extension crashed, was killed or reloaded | Kept for a reloaded extension in the same session; otherwise shut down after 10 minutes without use |
| The Mac slept | Idle time spent asleep does not count |

Simulators you booted yourself, or that another tool booted, are never shut down automatically; the extension only adopts them. If a simulator is rebooted by someone else after the extension booted it, it stops counting as the extension's.

Every `simctl` call has a timeout and is stopped (SIGTERM, then SIGKILL, for its whole process group) when it hangs. A boot that does not finish is shut down again, and a shutdown that hangs escalates to stopping that simulator's `launchd_sim`. The Swift bridge and stream processes exit when the extension process disappears, the canvas stops streaming while it is hidden or the device is off, and recordings stop when the device shuts down (or are finalized by the watchdog if the extension dies). The next extension start reconciles anything left over.

The Swift bridge is built once per source revision into `~/Library/Caches/copilot-ios-simulator/bridge/` and shared by all sessions; builds unused for two weeks are removed.

### Settings

For the Copilot CLI, or when testing, these environment variables adjust the lifecycle:

| Variable | Default |
| --- | --- |
| `IOS_SIMULATOR_IDLE_MINUTES` | 10 |
| `IOS_SIMULATOR_UNATTENDED_MINUTES` | 60 |
| `IOS_SIMULATOR_REAP_GRACE_SECONDS` | 45 (wait for a reloaded extension after a crash) |
| `IOS_SIMULATOR_STATE_DIR` | `~/.copilot/extensions/ios-simulator/artifacts` |
| `IOS_SIMULATOR_BUILD_CACHE` | `~/Library/Caches/copilot-ios-simulator/bridge` |

## Canvas actions

The canvas also exposes these actions through `invoke_canvas_action`:

| Action | Description |
| --- | --- |
| `diagnose_native_backend` | Build and validate the native Swift bridge. |
| `list_devices` | List available simulators and their runtime state. |
| `get_device_state` | Get state, lease, and metadata for a simulator. |
| `acquire_control` | Acquire an exclusive, time-limited control lease. |
| `renew_control` | Renew an active control lease. |
| `release_control` | Release an active control lease. |
| `set_keyboard_mode` | Switch between hardware and software keyboard modes. |
| `capture_screen` | Capture a PNG screenshot as a session artifact without acquiring control. |
| `start_video_recording` | Start a lease-bound H.264 recording while agent input continues. |
| `stop_video_recording` | Finalize an active recording as a QuickTime session artifact. |
| `boot_device` | Boot a simulator and wait until it is ready. |
| `shutdown_device` | Shut down a simulator. |
| `restart_device` | Shut down and boot a simulator. |
| `rotate_device` | Rotate a simulator left or right. |
| `press_button` | Press a supported simulator hardware button. |
| `tap` | Tap at normalized coordinates by default, or explicit point coordinates. |
| `swipe` | Swipe using normalized coordinates by default, or explicit point coordinates. |
| `send_key` | Send a keyboard event with optional modifiers. |
| `send_text` | Send text input. |
| `perform_inputs` | Run an ordered input sequence under one lease. |

Canvas actions that control a simulator require a lease acquired with `acquire_control`; `capture_screen` does not.

## Development

```sh
node --test test/*.test.mjs
```

The end-to-end lifecycle checks boot and shut down a real simulator, so give them a throwaway one:

```sh
xcrun simctl create "Lifecycle E2E" "iPhone 17"
IOS_SIMULATOR_E2E_UDID=<udid> node test/e2e/lifecycle.e2e.mjs
```

To work on the extension from a checkout, link it into a session or user extensions directory (for example `~/.copilot/extensions/ios-simulator`) and reload extensions.
