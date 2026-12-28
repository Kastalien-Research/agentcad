"""Owner commands, local authenticated socket, and a one-shot client."""

import argparse
import contextlib
import fcntl
import os
import socket
import socketserver
import sqlite3
import sys
import time
from pathlib import Path

from .authority import admin, initialize, private
from .broker import Broker
from .validation import MAX_PACKET, SCHEMA, Fault, canonical, decode, fields, opaque, require


def transmit(sock, payload):
    sock.sendall(canonical(payload).encode() + b"\n")


def receive(sock, response=False):
    with sock.makefile("rb") as stream:
        data = stream.readline(MAX_PACKET + 1)
    require(data.endswith(b"\n"), "LIMIT")
    if response:
        import json

        return json.loads(data)
    return decode(data)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(3)
        try:
            payload = fields(receive(self.request), "token cwd request")
            self.server.broker.request(
                payload["token"],
                payload["cwd"],
                payload["request"],
                lambda answer: transmit(self.request, answer),
            )
            return
        except Fault as e:
            code = str(e)
        except sqlite3.IntegrityError:
            code = "KEY_REUSED"
        except sqlite3.OperationalError as e:
            code = (
                "BUSY" if e.sqlite_errorcode in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED} else "UNAVAILABLE"
            )
        except (KeyError, TypeError, IndexError, ValueError):
            code = "INVALID"
        except Exception:
            code = "UNAVAILABLE"
        with contextlib.suppress(OSError):
            transmit(self.request, {"error": code})


def serve(directory):
    directory = Path(directory).resolve(strict=True)
    private(directory)
    private(directory / "control.db")
    path = directory / "broker.sock"
    # The socket is just a transport. A stale socket file is not a live writer.
    with (directory / "instance.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if path.is_socket():
            path.unlink()
        with socketserver.UnixStreamServer(str(path), Handler) as server:
            server.broker = Broker(directory)
            print("ready", flush=True)
            try:
                server.serve_forever()
            finally:
                path.unlink(missing_ok=True)


def client(profile, op, params, audience="private", request_id=None):
    private(Path(profile))
    config = decode(Path(profile).read_bytes())
    require(config["schema"] == SCHEMA)
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(4)
        connection.connect(config["socket"])
        transmit(
            connection,
            {
                "token": config["token"],
                "cwd": config["tree"],
                "request": {
                    "schema": SCHEMA,
                    "requestId": request_id or opaque(),
                    "op": op,
                    "params": params,
                    "audience": audience,
                },
            },
        )
        return receive(connection, response=True)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("op", choices=["init", "grant", "revoke", "policy", "serve", "call", "watch"])
    parser.add_argument("path")
    parser.add_argument("argument", nargs="?")
    parser.add_argument("--project", action="store_true", help="read the approved project audience")
    parser.add_argument("--request-id")
    args = parser.parse_args()
    if args.op == "serve":
        return serve(args.path)
    if args.op == "watch":
        while True:
            result = client(args.path, "inbox", {"consume": True})
            require("error" not in result, result.get("error"))
            for item in result["items"]:
                print(canonical(item), flush=True)
            time.sleep(0.15)
    params = decode(sys.stdin.buffer.read(MAX_PACKET + 1) or b"{}")
    if args.op == "call":
        result = client(
            args.path, args.argument, params, "project" if args.project else "private", args.request_id
        )
    elif args.op == "init":
        result = {"project": initialize(args.path, args.argument, params)}
    elif args.op == "grant":
        path = Path(args.argument).resolve()
        require(path.parent == Path(args.path).resolve())
        with path.open("x") as stream:
            profile = admin(args.path, "grant", params)
            stream.write(canonical(profile))
        result = {"grant": profile["grant"]}
    else:
        result = admin(args.path, args.op, params)
    print(canonical(result), flush=True)
    if "error" in result:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except Fault as e:
        sys.exit(str(e))
    except (OSError, sqlite3.Error):
        sys.exit("UNAVAILABLE")
