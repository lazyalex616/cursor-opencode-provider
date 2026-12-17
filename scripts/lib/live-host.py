"""Local review host utilities. The caller owns startup, deadlines and cleanup."""

import base64
import json
import os
import re
import shlex
import shutil
import subprocess
import time
import urllib.error
import urllib.request


class Failure(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Failure(message)


def wait_for(check, seconds, message, *, interval):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(interval)
    raise Failure(message)


def configured_environment(scripts, root, tree, major):
    home = root / "home"
    home.mkdir()
    env = {
        "HOME": str(home), "PATH": os.environ["PATH"], "LANG": "C",
        "SHELL": shutil.which("bash") or "/bin/bash",
        "OPENCODE_CONFIG_ROOT": str(tree), "OPENCODE_REVIEW_HOME": str(root),
        "OPENCODE_DISABLE_PROJECT_CONFIG": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1",
        "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_LSP_DOWNLOAD": "1",
    }
    subprocess.run(["bash", str(scripts / "configure-opencode.sh")], env=env,
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    env_name = "env-opencode1" if major == 1 else "env"
    for line in (root / env_name).read_text(encoding="utf-8").splitlines():
        name, value = line.removeprefix("export ").split("=", 1)
        env[name] = shlex.split(value)[0]
    return env


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


class LocalServer:
    def request(self, method, route, data=None, timeout=10):
        require(route.startswith("/") and not route.startswith("//"), "Invalid review API route")
        credential = base64.b64encode(f"opencode:{self.password}".encode()).decode()
        request = urllib.request.Request(
            self.base + route, method=method,
            headers={"Authorization": f"Basic {credential}", "Content-Type": "application/json"},
            data=None if data is None else json.dumps(data).encode(),
        )
        try:
            with HTTP.open(request, timeout=timeout) as response:
                body = response.read()
        except urllib.error.HTTPError as error:
            error.close()
            raise Failure(f"Native API returned HTTP {error.code} for {method}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            operation = re.sub(r"/(?:ses|que|frm|sh)_[^/?]+", "/<id>", route).split("?", 1)[0]
            raise Failure(f"Native API did not answer {method} {operation}") from None
        return json.loads(body) if body else None

    def listen(self):
        require(self.process.poll() is None, "OpenCode exited during server startup")
        output = self.stdout.read_text(encoding="utf-8", errors="replace")
        return re.search(r"server listening on http://127\.0\.0\.1:(\d+)", output)

    def messages(self, session):
        path = f"/session/{session}/message"
        if self.major == 2:
            return self.request("GET", "/api" + path + "?order=asc&limit=200")["data"]
        return self.request("GET", path)
