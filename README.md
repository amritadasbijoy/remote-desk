# Remote Desk

A self-hosted remote desktop. Leave your Mac at home, then see and control it from an iPhone, an iPad, an Android phone or any browser.

I built it so I can travel without my laptop and still work on the Mac: talk to an AI chat with the phone's microphone, write prompts, fetch files, do emergency client work.

![The viewer on an iPad, showing the computer's screen with the toolbar on top](docs/ipad.png)

- No third-party remote desktop service. The host, the relay server and the apps are all in this repository.
- Small code base: the host is one Node.js file, the viewer is one HTML page, the relay is one Node.js file.
- One dependency (`ws`). Screen capture and encoding use ffmpeg.

## Screenshots

On a phone it opens in full screen. One small handle holds the main buttons.

![The viewer on a phone in full screen, with the handle open](docs/phone.png)

| Log in | Your computers | Write | Files |
| --- | --- | --- | --- |
| ![Login page with password and 6-digit code](docs/login.png) | ![List of computers, online and offline](docs/devices.png) | ![Box for writing a longer text first](docs/write.png) | ![Files in the computer's home folder](docs/files.png) |

The pictures were taken on a test server with a made-up desktop and made-up files.

## What you can do with it

- **See the screen live** in H.264 video at 30 frames a second, up to 1920 wide through the hub and up to 3840 on a direct link. JPEG pictures are the fallback.
- **Control mouse and keyboard.** On a phone the screen works like a trackpad: slide to move, tap to click, double tap, two-finger tap or a long press for right click, two-finger scroll, double tap and hold to drag. Slow slides move the pointer finely and a magnifier shows the exact spot. There is also a Touch mode that works like a phone screen: tap to click, swipe to scroll (it glides on), rest a finger to aim with a magnifier and let go to click exactly there, tap with two fingers for a right click, tap and then slide to drag.
- **Type** with the phone keyboard, plus a key row with Esc, Tab, arrows, Del and sticky Cmd / Ctrl / Opt / Shift (tap twice to keep one down).
- **Apps list.** See what is running on the Mac and switch to it, or search everything installed and open it with one tap.
- **Sound.** Tap Sound to hear what the Mac plays on your phone or iPad. The Mac keeps playing on its own speakers too. Needs macOS 13 or newer on the computer and iOS 26 (or a current Chrome, Edge or Safari) on the viewer.
- **Mic.** Tap Mic to use your phone's or iPad's microphone on the Mac. Your voice is played into a virtual sound device there (BlackHole by default, `brew install blackhole-2ch`; another device can be named with `"micDevice"` in `config.json`). In Zoom, Meet and other apps on the Mac, pick that device as the microphone. While Mic is on, the Mac's sound input is switched to that device by itself, and switched back when you stop, so dictation and voice buttons on the Mac hear you with nothing to change by hand (`"micSwitchInput": false` in `config.json` turns this off). One viewer talks at a time.
- **Pinch to zoom** and pan around the picture, or double tap with two fingers to zoom in on the pointer and back.
- **Copy and paste** text in any language between the phone and the computer. One tap on Copy puts what is selected on the computer on the phone's clipboard.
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

There are three parts: the **host** on the computer, the **hub** on a small server, and the **viewer** on your phone or in a browser.

### From opening the app to seeing the screen

1. The host starts when you log in to the Mac and connects **out** to the hub. It stays connected and waits. Nothing is captured while nobody is watching.
2. You open the app or the website and log in with your password and a 6-digit code. The hub shows your computers.
3. You pick one. The viewer opens a WebSocket to the hub, and the hub tells the computer that somebody is watching.
4. The host wakes the display, starts ffmpeg and sends the picture. The hub passes it on to the viewer, which decodes it and draws it.
5. Your taps, keys, text and voice go the other way: viewer, hub, host. The host hands taps and keys to a small helper that moves the real pointer and types the real keys.
6. When the last viewer leaves, the capture stops.

With the **Fast** button steps 3 to 5 go straight to the computer over Tailscale and skip the hub.

### When the connection drops

- The viewer notices within about 6 seconds, says "Connection lost. Reconnecting..." and connects again by itself. Sound and Mic come back too.
- A file transfer that was cut off stops and says so. Tap the file to start again.
- Text in the Write box is kept on the phone until it was sent.

### Talking to an AI chat on the computer

1. Tap **Mic**. The phone's voice goes to the Mac and into a virtual sound device.
2. The host makes that device the Mac's microphone, so the dictation button in the AI app hears you. No setting has to be changed by hand.
3. Tap Mic again and the Mac gets its own microphone back.

Or tap **Write**, type the prompt on the phone, check it, and send it with **Insert + Return**.

### 1. Host (`server.js`, runs on the computer)

- Captures the screen with ffmpeg and sends it to viewers over a WebSocket.
- Receives mouse, keyboard, clipboard and file messages and passes them to a small native helper (`helper/input.swift` on macOS, built with `swiftc` on first run; `helper/input.ps1` on Windows).
- Serves the viewer page and a password login for direct use on your own network.
- Connects **out** to the hub, so the computer needs no open port and no router changes.
- Keeps the Mac awake while it runs and never locks it by itself.
- **Lock** in the viewer locks the Mac and turns its display off. When you connect again the display wakes and you type the Mac's own password on its lock screen from the viewer. Optional: `"lockAfter": 2` in `config.json` locks the same way 2 minutes after the last viewer leaves.

### 2. Hub (`hub/hub.js`, runs on a small server)

- One login for you: password (scrypt hash) plus a 6-digit authenticator code (TOTP). Codes work once.
- Five wrong tries block that address for 15 minutes. Sessions last 30 days and are stored as hashes. A new password ends every old login within half a minute, on the hub and on the computers connected to it.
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

- **Only the level in use is encoded.** One ffmpeg has a branch for every video level, and the others are paused. On my MacBook this took Ultra HD from about 240% CPU to about 90%. The next level starts with a keyframe within about 0.15 seconds, and the old one runs until then, so the picture does not stop.
- **A whole picture on request.** A viewer that just joined or lost a frame asks for a keyframe and gets one in about 0.1 seconds.
- **Adapts to the network.** Once a second the host pings each viewer on the same connection as the picture. Late answers step the quality down, five good seconds step it up. A slow viewer gets fewer frames instead of a frozen screen.
- **Low delay.** x264 with `-preset ultrafast -tune zerolatency`, screen captured at 60 a second and 30 sent, frames forwarded as soon as they are complete. On my MacBook a change on screen leaves the host about 76 ms later. The hardware encoder took about 300 ms because it holds frames back; `"encoder": "hardware"` selects it anyway if you prefer less CPU.
- The toolbar shows the level and the network round trip, for example `HD+ video · 12 ms`.
- **Ultra HD on a direct link.** When every viewer is connected straight to the computer (the fast direct link below, for example from another room on the same Wi-Fi) and nobody through the hub, one more level is added: the screen's full sharpness up to 3840 px wide at 24 Mbit/s. The host climbs to it only while the network keeps up. `"ultra": false` in `config.json` turns it off.

Binary messages start with one byte: `1` JPEG, `2` video keyframe, `3` video frame, `4` sound (Opus, 20 ms each). From the viewer, binary messages are its microphone (16-bit mono samples).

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

Open `http://localhost:8790`. The host listens on this computer only; the hub and the Tailscale link reach it from there. To open it to your local network as well (plain http, so only on a network you trust), set `"lan": true` in `config.json`. On first run the host writes a `config.json` with a random password. `config.example.json` shows how the file looks, and the settings are listed [below](#settings).

macOS asks for two permissions (System Settings > Privacy & Security): **Screen Recording** and **Accessibility**. Restart the host after allowing them.

Start at every login:

```bash
./install-autostart.sh
```

This copies the app to `~/Library/Application Support/RemoteDesk` and adds a LaunchAgent. `./install-autostart.sh remove` turns it off.

### Settings

All of them go in `config.json` on the computer. Restart the host after a change.

| Setting | Default | What it does |
| --- | --- | --- |
| `port` | `8790` | Port of the host |
| `password` | made for you | Login for opening the computer directly, without the hub |
| `hub` | none | Address of your hub and this computer's device key |
| `direct` | none | The computer's own `https://...ts.net` address, for the Fast button |
| `lan` | `false` | `true` opens the host to the local network |
| `lockAfter` | off | Lock the Mac this many minutes after the last viewer left |
| `maxWidth` | `1920` | Widest picture, except for the Ultra HD level |
| `ultra` | `true` | `false` turns off the Ultra HD level on a direct link |
| `video` | `true` | `false` sends JPEG pictures only |
| `encoder` | x264 | `"hardware"` uses the Mac's video encoder: less CPU, more delay |
| `micDevice` | `BlackHole` | Virtual sound device that Mic plays into |
| `micSwitchInput` | `true` | `false` leaves the Mac's sound input alone |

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
2. Put your hub's address in `ios/hub.local` (one line, like `https://your-hub.example.com`; also not in git). Without it the app asks for an address the first time.
3. Plug in the iPhone and run `./ios/install-to-iphone.sh`.

With a free Apple ID the app works for 7 days; run the script again to renew. The app shows a reminder when 3 days or less are left.

### Android app

Put `hub.address=https://your-hub.example.com` in `android/local.properties` (not in git), open the `android` folder in Android Studio and press Run.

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

- The computer must be on and logged in. After a restart the host runs only once somebody has logged in to the Mac.
- A closed laptop lid puts the Mac to sleep, unless an external display and power are connected. Leave the lid open and the charger in.
- Sound and Mic work with a Mac as the computer, not with Windows. Admin prompts on Windows cannot be controlled.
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
config.example.json    example settings, with placeholders
docs/                  screenshots for this page
```

## Built with

Node.js, WebSocket (`ws`), ffmpeg (x264, avfoundation), WebCodecs, Swift (CGEvent, SwiftUI, WKWebView), Java (Android WebView), Caddy, Tailscale.
