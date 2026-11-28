# Waste Game - Custom Co-Op Relay Server Guide

This project includes a **dedicated Co-Op Relay Server** that replaces the complicated and error-prone `metered.live` setup.

---

## Default: Public Cloud Relay (no setup)

When the game is opened from static hosting (e.g. GitHub Pages) and no relay URL is configured,
co-op automatically uses free public MQTT-over-WebSocket brokers (HiveMQ, EMQX, Mosquitto) as the relay.
Both players connect to all of them at once, so play works across different Wi-Fi / mobile networks
as long as any one broker is reachable. Nothing to install - just share the room code.

Transport order in auto mode: dedicated relay (if served by it / URL configured) -> public cloud relay -> WebRTC P2P.
Force one with `localStorage.fate_coop_network_mode = 'relay' | 'mqtt' | 'webrtc'`.

The dedicated relay below is still the lowest-latency option if you want to run your own server.

---

## Why Use the Custom Relay Server?

- **Zero Configuration**: No external accounts, no API keys, no monthly quotas.
- **100% Reliable Cross-Network Play**: WebSockets bypass symmetric NAT, mobile 4G/5G carrier-grade NAT (CGNAT), and university/office firewalls that break WebRTC P2P.
- **Low Latency**: Microsecond packet forwarding for buttery-smooth 60fps co-op synchronization.
- **Built-in Web Server**: Automatically serves the entire game to your local network.

---

## 🚀 Quick Start (Local / Same Wi-Fi)

1. **Start the Relay Server**:
   - Simply double-click **`start_server.bat`** (or open terminal and run `python relay_server.py`).
2. **Open the Game**:
   - **Host (Player 1)**: Open `http://localhost:8080/html/coopLobby.html` in your browser.
   - **Player 2 (Friend on Same Wi-Fi)**: Look at the console window from step 1 for your Wi-Fi URL (e.g. `http://192.168.1.15:8080/html/coopLobby.html`).
3. **Connect & Play**:
   - Host gives their 6-letter Room Code to Player 2.
   - Player 2 enters the code and clicks **Connect**.
   - Host clicks **Start Co-Op Game**!

---

## 🌐 Playing Over the Internet (Different Locations)

If you and your friend are in different houses or on cellular data, use one of these completely free options:

### Option A: Free Cloudflare Tunnel (Recommended - No signup needed!)
1. Download `cloudflared` from Cloudflare or winget (`winget install Cloudflare.cloudflared`).
2. Start the relay server: `start_server.bat`
3. In a new command prompt, run:
   ```bash
   cloudflared tunnel --url http://localhost:8080
   ```
4. Copy the public `https://...trycloudflare.com` URL and send it to your friend! They can open it directly on phone, PC, or Mac.

### Option B: Free ngrok Tunnel
1. Start the relay server: `start_server.bat`
2. Run:
   ```bash
   ngrok http 8080
   ```
3. Share the `https://....ngrok-free.app` URL with your friend!

### Option C: Deploy 24/7 in the Cloud (Free)
You can deploy `server.js` or `relay_server.py` to **Render.com**, **Railway**, **Fly.io**, or **Glitch**:
- Build command: `npm install`
- Start command: `node server.js`
- Set the WebSocket URL in the game's Lobby Relay settings to: `wss://your-app-name.onrender.com/ws`.

---

## 🛠️ Architecture & Technical Details

- **Backend**: Python 3 (Tornado framework) running at `PORT 8080`.
- **Endpoints**:
  - `GET /*`: Serves static game assets (HTML, JS, CSS, audio, sprites).
  - `WS /ws`: WebSocket endpoint managing rooms and message forwarding.
- **Room Lifecycle**: Rooms feature a 30-second reconnection grace period so players stay synchronized when moving from the lobby to the game screen.
