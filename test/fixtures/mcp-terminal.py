"""Exercise MCP browser completion and hidden credentials through a real terminal."""
import json
import os
import pty
import select
import subprocess
import sys
import termios
import time

node, script, workspace, url, mode = sys.argv[1:]
master, slave = pty.openpty()
args = [node, script, "--workspace", workspace, "add", "tty-" + mode, url]
machine = mode.startswith("client_credentials")
if machine:
    args += ["--grant", "client_credentials", "--token-url", url.rsplit("/", 1)[0] + "/token", "--scope", "read"]
elif mode != "oauth":
    args += ["--header", "Authorization"]
child = subprocess.Popen(args, stdin=slave, stdout=subprocess.PIPE, stderr=slave,
                         env={**os.environ, "NO_COLOR": "1", "TERM": "xterm-256color"})
os.close(slave)
streams = [master, child.stdout.fileno()]
terminal = b""
stdout = b""
answered = False
client_entered = False
deadline = time.monotonic() + 10
try:
    while streams and time.monotonic() < deadline:
        for descriptor in select.select(streams, [], [], 0.1)[0]:
            try:
                chunk = os.read(descriptor, 65536)
            except OSError:
                chunk = b""
            if not chunk:
                streams.remove(descriptor)
            elif descriptor == master:
                terminal += chunk
            else:
                stdout += chunk
        if machine and not client_entered and b"OAuth client ID" in terminal:
            os.write(master, b"fixture-client\r")
            client_entered = True
        if machine and client_entered and not answered and b"OAuth client secret" in terminal:
            assert not (termios.tcgetattr(master)[3] & termios.ECHO), "client secret input must disable echo"
            value = b"\x03" if mode.endswith("cancel") else b"SECRET_WRONG\r" if mode.endswith("invalid") else b"SECRET_CLIENT\r"
            os.write(master, value)
            answered = True
        elif not machine and mode != "oauth" and not answered and b"Value for Authorization" in terminal:
            assert not (termios.tcgetattr(master)[3] & termios.ECHO), "secret input must disable echo"
            os.write(master, b"\x03" if mode == "cancel" else b"Bearer SECRET_API_KEY\r")
            answered = True
        if child.poll() is not None and streams == [master]:
            break
    child.wait(timeout=1)
    assert termios.tcgetattr(master)[3] & termios.ECHO, "terminal echo must be restored"
    assert b"SECRET_" not in terminal + stdout, "credentials must not appear in output"
    if mode.endswith("cancel"):
        assert child.returncode == 130, (terminal + stdout).decode(errors="replace")
        assert stdout == b""
    elif mode.endswith("invalid"):
        assert child.returncode == 1, (terminal + stdout).decode(errors="replace")
        assert stdout == b""
    else:
        assert child.returncode == 0, (terminal + stdout).decode(errors="replace")
        assert b"Added tty-" in stdout
    if mode == "oauth":
        assert b"Authorize MCP access in your browser" in terminal
    print(json.dumps({"mode": mode, "passed": True}))
finally:
    if child.poll() is None:
        child.kill()
    child.wait()
    os.close(master)
