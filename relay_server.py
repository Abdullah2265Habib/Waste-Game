#!/usr/bin/env python3
"""
Waste Game - Co-Op Multiplayer Relay Server
============================================
A zero-dependency (uses built-in Tornado) WebSocket & HTTP static server.
- Automatically serves game files at http://localhost:8080
- Provides low-latency WebSocket relay at /ws for cross-network Co-Op play
- No 3rd-party accounts, no API keys, no WebRTC STUN/TURN headaches.
"""

import json
import os
import socket
import sys
import time
import tornado.ioloop
import tornado.web
import tornado.websocket

PORT = 8080
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Active game rooms: { room_code: {"host": handler|None, "host_gone_at": ts|None, "clients": {client_id: handler}} }
ROOMS = {}
CLEANUP_GRACE_SECONDS = 30  # Allow 30 seconds for page navigation (Lobby -> Game)
MAX_CLIENTS_PER_ROOM = 8    # the game itself caps players at 4


def get_local_ip():
    """Detect the local LAN IP address of this machine."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        # Doesn't actually send data, just identifies routing interface
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip


def safe_send(handler, message):
    if handler is None or handler.ws_connection is None:
        return
    try:
        handler.write_message(message if isinstance(message, str) else json.dumps(message))
    except Exception as e:
        print(f"[Relay] Send error: {e}")


class RelayWebSocketHandler(tornado.websocket.WebSocketHandler):
    """
    Routes co-op traffic for rooms of up to 4 players (the game does the join handshake):
      host   -> CREATE_ROOM {roomCode}          -> ROOM_CREATED
      client -> JOIN_ROOM {roomCode, clientId}  -> JOINED_ROOM | ROOM_NOT_FOUND
      client packets go to the host (with "from" = clientId)
      host packets go to one client ("to") or are broadcast to all clients
      closes are reported as PEER_GONE (to host) / HOST_GONE (to clients)
    """

    def check_origin(self, origin):
        # Allow connections from any origin (local IP, localhost, or tunnel)
        return True

    def open(self):
        self.room_code = None
        self.role = None  # 'host' or 'client'
        self.client_id = None
        print(f"[WebSocket] New connection from {self.request.remote_ip}")

    def on_message(self, raw_message):
        try:
            msg = json.loads(raw_message)
        except Exception:
            return
        if not isinstance(msg, dict):
            return

        msg_type = msg.get("type")

        if msg_type == "KEEPALIVE":
            return

        if msg_type == "CREATE_ROOM":
            self.role = "host"
            self.room_code = str(msg.get("roomCode") or "").upper().strip()
            room = ROOMS.get(self.room_code)
            if room is None:
                room = {"host": None, "host_gone_at": None, "clients": {}}
                ROOMS[self.room_code] = room
                print(f"[Relay] Room created by Host: {self.room_code}")
            else:
                print(f"[Relay] Host reconnected to room: {self.room_code}")
            room["host"] = self
            room["host_gone_at"] = None
            safe_send(self, {"type": "ROOM_CREATED", "roomCode": self.room_code})
            return

        if msg_type == "JOIN_ROOM":
            self.role = "client"
            self.room_code = str(msg.get("roomCode") or "").upper().strip()
            self.client_id = str(msg.get("clientId") or id(self))
            room = ROOMS.get(self.room_code)
            if room is None:
                print(f"[Relay] Join rejected - room not found: {self.room_code}")
                safe_send(self, {"type": "ROOM_NOT_FOUND", "roomCode": self.room_code})
                return
            if len(room["clients"]) >= MAX_CLIENTS_PER_ROOM and self.client_id not in room["clients"]:
                safe_send(self, {"type": "ROOM_NOT_FOUND", "roomCode": self.room_code, "message": "Room is full."})
                return
            room["clients"][self.client_id] = self
            print(f"[Relay] Client joined room {self.room_code} ({len(room['clients'])} connected)")
            safe_send(self, {"type": "JOINED_ROOM", "roomCode": self.room_code})
            return

        room = ROOMS.get(self.room_code) if self.room_code else None
        if room is None:
            return

        if self.role == "host":
            target = msg.get("to")
            if target:
                safe_send(room["clients"].get(target), raw_message)
            else:
                for client in list(room["clients"].values()):
                    safe_send(client, raw_message)
        elif self.role == "client":
            msg["from"] = self.client_id
            safe_send(room["host"], msg)

    def on_close(self):
        print(f"[WebSocket] Connection closed for {self.role} in room {self.room_code}")
        room = ROOMS.get(self.room_code) if self.room_code else None
        if room is None:
            return

        # Ignore a late close from a stale socket that was already replaced.
        if self.role == "host" and room["host"] is self:
            room["host"] = None
            room["host_gone_at"] = time.time()
            for client in list(room["clients"].values()):
                safe_send(client, {"type": "HOST_GONE"})
        elif self.role == "client" and room["clients"].get(self.client_id) is self:
            del room["clients"][self.client_id]
            safe_send(room["host"], {"type": "PEER_GONE", "from": self.client_id})


def cleanup_stale_rooms():
    """Removes rooms whose host has been gone longer than the grace period."""
    now = time.time()
    for code, room in list(ROOMS.items()):
        if room["host"] is None and (now - (room["host_gone_at"] or 0)) > CLEANUP_GRACE_SECONDS:
            print(f"[Relay] Cleaning up expired room: {code}")
            del ROOMS[code]


def make_app():
    return tornado.web.Application([
        (r"/ws", RelayWebSocketHandler),
        (r"/(.*)", tornado.web.StaticFileHandler, {
            "path": BASE_DIR,
            "default_filename": "index.html"
        }),
    ])


def main():
    local_ip = get_local_ip()
    app = make_app()
    app.listen(PORT)

    # Run room cleanup check every 5 seconds
    cleanup_timer = tornado.ioloop.PeriodicCallback(cleanup_stale_rooms, 5000)
    cleanup_timer.start()

    border = "=" * 62
    print(border)
    print("   WASTE GAME - DEDICATED CO-OP RELAY & WEB SERVER")
    print(border)
    print(f"  [Status]     Running on port {PORT}")
    print(f"  [Local URL]  http://localhost:{PORT}/html/coopLobby.html")
    print(f"  [Wi-Fi/LAN]  http://{local_ip}:{PORT}/html/coopLobby.html")
    print(f"  [WebSocket]  ws://{local_ip}:{PORT}/ws")
    print(border)
    print("  HOW TO PLAY WITH FRIENDS:")
    print("  1. Same Wi-Fi / LAN:")
    print(f"     Share http://{local_ip}:{PORT}/html/coopLobby.html with Player 2!")
    print("  2. Over the Internet (Different Locations):")
    print("     Run: ngrok http 8080   (or: cloudflared tunnel --url http://localhost:8080)")
    print("     Share the public tunnel URL with Player 2!")
    print(border)
    print("  Press Ctrl+C to stop the server.\n")

    try:
        tornado.ioloop.IOLoop.current().start()
    except KeyboardInterrupt:
        print("\nShutting down relay server. Goodbye!")
        sys.exit(0)


if __name__ == "__main__":
    main()
