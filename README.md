# Remote Desk

A self-hosted remote desktop. Leave your Mac at home, then see and control it from an iPhone, an Android phone or any browser.

I built it so I can travel without my laptop and still do emergency client work on the Mac from my phone.

- No third-party remote desktop service. The host, the relay server and the apps are all in this repository.
- Small code base: the host is one Node.js file, the viewer is one HTML page, the relay is one Node.js file.
- One dependency (`ws`). Screen capture and encoding use ffmpeg.

## What you can do with it

- **See the screen live** in H.264 video at up to 1920 wide and 30 frames a second, with JPEG as a fallback.
- **Control mouse and keyboard.** On a phone the screen works like a trackpad: slide to move, tap to click, double tap, two-finger tap or a long press for right click, two-finger scroll, double tap and hold to drag. Slow slides move the pointer finely and a magnifier shows the exact spot. There is also a Touch mode that works like a phone screen: tap to click, swipe to scroll (it glides on), rest a finger to aim with a magnifier and let go to click exactly there, tap with two fingers for a right click, tap and then slide to drag.
- **Type** with the phone keyboard, plus a key row with Esc, Tab, arrows, Del and sticky Cmd / Ctrl / Opt / Shift (tap twice to keep one down).
- **Apps list.** See what is running on the Mac and switch to it, or search everything installed and open it with one tap.
- **Sound.** Tap Sound to hear what the Mac plays on your phone or iPad. The Mac keeps playing on its own speakers too. Needs macOS 13 or newer on the computer and iOS 26 (or a current Chrome, Edge or Safari) on the viewer.
- **Mic.** Tap Mic to use your phone's or iPad's microphone on the Mac. Your voice is played into a virtual sound device there (BlackHole by default, `brew install blackhole-2ch`; another device can be named with `"micDevice"` in `config.json`). In Zoom, Meet and other apps on the Mac, pick that device as the microphone. While Mic is on, the Mac's sound input is switched to that device by itself, and switched back when you stop, so dictation and voice buttons on the Mac hear you with nothing to change by hand (`"micSwitchInput": false` in `config.json` turns this off). One viewer talks at a time.
- **Pinch to zoom** and pan around the picture, or double tap with two fingers to zoom in on the pointer and back.
- **Copy and paste** text between the phone and the computer.
- **Write** a longer text on the phone first, check it, then put it on the computer in one go, with or without Return.
- **Send and fetch files** in the computer's home folder (up to 200 MB each, never overwrites).
- **Pick a monitor** when the computer has more than one.
- **Log in from anywhere** through your own hub website with a password and an authenticator code, and see all your computers in one list.
- **Use a faster direct link** over Tailscale when both devices are on it. The hub signs you in with one tap.

## How it works

```mermaid
flowchart LR
    subgraph Viewers
        A[Browser]
        B[iPhone app]
        C[Android app]
    end
    subgraph Hub["Hub (your VPS, HTTPS)"]
        H[Login + device list + relay]
    end
    subgraph Computer["Your Mac"]
        S[server.js host]
        F[ffmpeg screen capture]
        I[Input helper]
    end
    A & B & C -- "wss" --> H
    S -- "connects out, no open port" --> H
    A & B & C -. "Fast: direct over Tailscale" .-> S
    F --> S --> I
```

There are three parts.

### 1. Host (`server.js`, runs on the computer)

- Captures the screen with ffmpeg and sends it to viewers over a WebSocket.
- Receives mouse, keyboard, clipboard and file messages and passes them to a small native helper (`helper/input.swift` on macOS, built with `swiftc` on first run; `helper/input.ps1` on Windows).
- Serves the viewer page and a password login for direct use on your own network.
- Connects **out** to the hub, so the computer needs no open port and no router changes.
- Keeps the Mac awake while it runs and never locks it by itself.
- **Lock** in the viewer locks the Mac and turns its display off. When you connect again the display wakes and you type the Mac's own password on its lock screen from the viewer. Optional: `"lockAfter": 2` in `config.json` locks the same way 2 minutes after the last viewer leaves.

### 2. Hub (`hub/hub.js`, runs on a small server)

- One login for you: password (scrypt hash) plus a 6-digit authenticator code (TOTP). Codes work once.
- Five wrong tries block that address for 15 minutes. Sessions last 30 days and are stored as hashes.
- Each computer has its own device key. Only the hash is stored on the hub.
- Shows your computers with online / offline state and relays traffic between a viewer and a host.
- Only relays a fixed list of message types.
- Listens on `127.0.0.1` and expects an HTTPS reverse proxy in front (I use Caddy).

### 3. Viewers

- `public/index.html` – the whole viewer in one page. Works in any modern browser.
- `ios/` – SwiftUI app that wraps the viewer and adds the share sheet, native clipboard and a clean keyboard.
- `android/` – Java WebView app that wraps the viewer.
- `mac/` – a small Mac app (window + menu bar) that shows host status and can start, stop and restart it.

## The picture

Two modes. The host picks one and changes level without restarting.

| Mode | When | Levels |
| --- | --- | --- |
| H.264 video | Every viewer can decode it (WebCodecs, on HTTPS or localhost) | Low 960 px / 0.35 Mbit/s, Medium 1280 / 0.9, HD 1920 / 2.5, HD+ 1920 / 6 |
| JPEG pictures | Fallback: plain HTTP, old browsers, decoder errors, Windows host | Low 6 fps up to HD 30 fps |

- **All levels are encoded at the same time**, so changing level is instant. Video switches on the next keyframe.
- **Adapts to the network.** Once a second the host pings each viewer on the same connection as the picture. Late answers step the quality down, five good seconds step it up. A slow viewer gets fewer frames instead of a frozen screen.
- **Low delay.** x264 with `-preset ultrafast -tune zerolatency`, screen captured at 60 a second and 30 sent, frames forwarded as soon as they are complete. On my MacBook a change on screen leaves the host about 76 ms later. The hardware encoder took about 300 ms because it holds frames back; `"encoder": "hardware"` selects it anyway if you prefer less CPU.
- The toolbar shows the level and the network round trip, for example `HD+ video · 12 ms`.
- **Ultra HD on a direct link.** When every viewer is connected straight to the computer (the fast direct link below, for example from another room on the same Wi-Fi) and nobody through the hub, one more level is added: the screen's full sharpness up to 3840 px wide at 24 Mbit/s. The host climbs to it only while the network keeps up. `"ultra": false` in `config.json` turns it off.

Binary messages start with one byte: `1` JPEG, `2` video keyframe, `3` video frame.

## The fast direct link

Traffic through the hub takes a detour through the server. If the phone and the computer are both on Tailscale, the device list shows a **Fast** button.

- On the computer: `tailscale serve --bg --https=443 http://127.0.0.1:8790`, and put the resulting `https://…ts.net` address in `config.json` as `"direct"`.
- The hub gives the viewer a ticket that lasts 60 seconds, works once, and is signed with a secret only the hub and that computer share. The computer checks it at `/sso`. No second password.

## Setup

### Host on a Mac

You need Node.js, ffmpeg (`brew install ffmpeg`) and the Xcode command line tools.

```bash
npm install
npm start
```

Open `http://localhost:8790`. The host listens on this computer only; the hub and the Tailscale link reach it from there. To open it to your local network as well (plain http, so only on a network you trust), set `"lan": true` in `config.json`. On first run the host writes a `config.json` with a random password. See `config.example.json` for all settings.

macOS asks for two permissions (System Settings > Privacy & Security): **Screen Recording** and **Accessibility**. Restart the host after allowing them.

Start at every login:

```bash
./install-autostart.sh
```

This copies the app to `~/Library/Application Support/RemoteDesk` and adds a LaunchAgent. `./install-autostart.sh remove` turns it off.

### Hub on a server

Any small Linux server with Node.js and an HTTPS reverse proxy works.

```bash
node hub.js init                 # creates the login, written once to first-login.txt
node hub.js set-password         # type your own password (hidden)
node hub.js add-device "My Mac"  # prints the device key once
node hub.js                      # run the hub on 127.0.0.1:8795
```

Point your proxy at `127.0.0.1:8795` and add the device key to the computer's `config.json`:

```json
"hub": { "url": "wss://your-hub.example.com/host", "key": "<device key>" }
```

The proxy must set `X-Real-IP` to the visitor's address itself, replacing whatever the visitor sent. The hub counts wrong logins per address. In Caddy: `header_up X-Real-IP {remote_host}`.

`HUB_SSH=user@host ./hub/deploy.sh` copies new hub code to `/opt/remote-desk-hub` and restarts the service. It never touches the login or the keys.

### iPhone app

1. Put your Apple team ID in `ios/team.local` (one line; this file is not in git).
2. Plug in the iPhone and run `./ios/install-to-iphone.sh`.

With a free Apple ID the app works for 7 days; run the script again to renew. The app shows a reminder when 3 days or less are left. Change the default hub address in `ios/RemoteDesk/RemoteDeskApp.swift`.

### Android app

Open the `android` folder in Android Studio and press Run. Change the default hub address in `MainActivity.java`.

### Mac status app

`./mac/build.sh` builds "Remote Desk.app" into `~/Applications`.

### Windows host

`start-windows.bat` starts the host on Windows (Node.js and ffmpeg needed). This part is written but **not tested on a real PC yet**. It uses JPEG only.

## Security

- Passwords and keys live only in `config.json` (computer) and `hub-config.json` (server). Both are in `.gitignore`. This repository contains no secrets.
- Hub: HTTPS only, HttpOnly + Secure + SameSite=Strict cookie, CSP and HSTS headers, origin checks, login lockout, single-use authenticator codes.
- Host: its own password login with lockout, `/status` answers only to programs on the same computer.
- File access is limited to the home folder. Hidden files are not listed.
- Known limit: the hub can see the stream it relays. There is no end-to-end encryption yet. The direct Tailscale link does not pass through the hub.

## Testing safely

```bash
RD_TEST=1 node server.js
```

Shows a test pattern instead of the real screen and sends no mouse or keyboard input. `RD_HOME=<folder>` sets a pretend home folder for file tests.

## Limits

- The computer must be on, logged in and awake. A closed laptop lid sleeps it.
- No sound.
- The lock screen and (on Windows) admin prompts cannot be controlled.
- Android: no native file save or clipboard yet; tested only in an emulator.
- One screen capture at a time per computer.

## Project layout

```
server.js              host
public/index.html      viewer page
helper/                input helpers (Swift for macOS, PowerShell for Windows)
hub/                   hub server, its page and deploy script
ios/                   iPhone / iPad app
android/               Android app
mac/                   Mac status app
install-autostart.sh   run the host at login on macOS
config.example.json    all host settings, with placeholders
```

## Built with

Node.js, WebSocket (`ws`), ffmpeg (x264, avfoundation), WebCodecs, Swift (CGEvent, SwiftUI, WKWebView), Java (Android WebView), Caddy, Tailscale.
