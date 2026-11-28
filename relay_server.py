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

# Active game rooms
# Format: {
#   room_code: {
#       "host": WebSocketHandler or None,
#       "client": WebSocketHandler or None,
#       "created_at": timestamp,
#       "host_disconnect_time": timestamp or None,
#       "client_disconnect_time": timestamp or None
#   }
# }
ROOMS = {}
CLEANUP_GRACE_SECONDS = 30  # Allow 30 seconds for page navigation (Lobby -> Game)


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


class RelayWebSocketHandler(tornado.websocket.WebSocketHandler):
    def check_origin(self, origin):
        # Allow connections from any origin (local IP, localhost, or tunnel)
        return True

    def open(self):
        self.room_code = None
        self.role = None  # 'host' or 'client'
        print(f"[WebSocket] New connection from {self.request.remote_ip}")

    def on_message(self, raw_message):
        try:
            msg = json.loads(raw_message)
        except Exception:
            return

        msg_type = msg.get("type")
        payload = msg.get("payload", {})
        code = (msg.get("roomCode") or payload.get("roomCode") or "").upper().strip()

        # 1. CREATE OR RECONNECT ROOM AS HOST
        if msg_type == "CREATE_ROOM":
            self.role = "host"
            self.room_code = code
            now = time.time()

            if self.room_code in ROOMS:
                room = ROOMS[self.room_code]
                room["host"] = self
                room["host_disconnect_time"] = None
                print(f"[Relay] Host reconnected to existing room: {self.room_code}")
            else:
                ROOMS[self.room_code] = {
                    "host": self,
                    "client": None,
                    "created_at": now,
                    "host_disconnect_time": None,
                    "client_disconnect_time": None
                }
                print(f"[Relay] Room created by Host: {self.room_code}")

            self.write_message(json.dumps({
                "type": "ROOM_CREATED",
                "roomCode": self.room_code
            }))

            # If client was already connected and waiting
            client = ROOMS[self.room_code].get("client")
            if client:
                self.write_message(json.dumps({
                    "type": "PLAYER_JOINED",
                    "playerId": 2,
                    "name": "Player 2 (Orange)"
                }))
                client.write_message(json.dumps({
                    "type": "HOST_ACK",
                    "roomCode": self.room_code
                }))
            return

        # 2. JOIN ROOM AS CLIENT
        if msg_type == "JOIN_ROOM":
            self.role = "client"
            self.room_code = code

            if self.room_code not in ROOMS:
                print(f"[Relay] Join rejected - room not found: {self.room_code}")
                self.write_message(json.dumps({
                    "type": "ROOM_NOT_FOUND",
                    "roomCode": self.room_code,
                    "message": "Room not found. Check code and verify host is waiting."
                }))
                return

            room = ROOMS[self.room_code]
            room["client"] = self
            room["client_disconnect_time"] = None
            print(f"[Relay] Client joined room: {self.room_code}")

            # Notify client they are connected
            self.write_message(json.dumps({
                "type": "HOST_ACK",
                "roomCode": self.room_code
            }))

            # Notify host that player 2 joined
            if room["host"]:
                room["host"].write_message(json.dumps({
                    "type": "PLAYER_JOINED",
                    "playerId": 2,
                    "name": "Player 2 (Orange)"
                }))
            return

        # 3. PING / HEARTBEAT
        if msg_type == "PING":
            self.write_message(json.dumps({
                "type": "PONG",
                "time": msg.get("time") or payload.get("time")
            }))
            return

        # 4. GAME PACKET RELAY (Bidirectional)
        if self.room_code and self.room_code in ROOMS:
            room = ROOMS[self.room_code]
            target = None
            if self.role == "host":
                target = room.get("client")
            elif self.role == "client":
                target = room.get("host")

            if target and target.ws_connection:
                try:
                    target.write_message(raw_message)
                except Exception as e:
                    print(f"[Relay] Error relaying message: {e}")

    def on_close(self):
        print(f"[WebSocket] Connection closed for {self.role} in room {self.room_code}")
        if not self.room_code or self.room_code not in ROOMS:
            return

        room = ROOMS[self.room_code]
        now = time.time()

        # Ignore a late close from a stale socket (e.g. the lobby page) that was already replaced.
        if self.role == "host" and room["host"] is self:
            room["host"] = None
            room["host_disconnect_time"] = now
            # Inform client about temporary disconnection
            if room["client"] and room["client"].ws_connection:
                room["client"].write_message(json.dumps({
                    "type": "PEER_DISCONNECTED",
                    "role": "host"
                }))
        elif self.role == "client" and room["client"] is self:
            room["client"] = None
            room["client_disconnect_time"] = now
            # Inform host about client disconnect
            if room["host"] and room["host"].ws_connection:
                room["host"].write_message(json.dumps({
                    "type": "PLAYER_LEFT"
                }))


def cleanup_stale_rooms():
    """Periodically removes rooms where both host and client are disconnected beyond grace time."""
    now = time.time()
    to_delete = []

    for code, room in list(ROOMS.items()):
        host_gone = room["host"] is None
        client_gone = room["client"] is None

        # If both are gone
        if host_gone and client_gone:
            h_time = room["host_disconnect_time"] or 0
            c_time = room["client_disconnect_time"] or 0
            if (now - max(h_time, c_time)) > CLEANUP_GRACE_SECONDS:
                to_delete.append(code)
        # If host abandoned room for more than grace period
        elif host_gone:
            h_time = room["host_disconnect_time"] or 0
            if (now - h_time) > CLEANUP_GRACE_SECONDS:
                to_delete.append(code)

    for code in to_delete:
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
