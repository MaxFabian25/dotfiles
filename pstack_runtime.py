from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import time

import portable
OVERRIDE_KEY = "expose_spawn_agent_model_overrides"
# The model values Claude Code's Agent tool accepts. `claude --help` names only some of them, as examples.
CLAUDE_ALIASES = {"opus", "sonnet", "haiku", "fable"}
# The model each Claude alias runs on in OpenCode's anthropic-api provider: the one Claude Code 2.1.331 resolves it to,
# as `opencode models` listed it on 24 November 2026.
OPENCODE_CLAUDE_MODELS = {"opus": "claude-opus-5-5", "sonnet": "claude-sonnet-5-5", "haiku": "claude-haiku-5-5",
                          "fable": "claude-fable-5-2"}
# The Gemini models and thought levels Antigravity exposes in T3 Code's catalog.
ANTIGRAVITY_MODELS = {"gemini-4-neon", "gemini-pro-orchestrator-neon"}
ANTIGRAVITY_EFFORTS = {"low", "medium", "high", "xhigh"}
HARNESSES = {"codex", "claude-code", "opencode", "antigravity"}


def model_entries(data):
    section = None
    seen = set()
    entries = []
    for line in data.decode("utf-8-sig").splitlines():
        if line.startswith("## "):
            section = line[3:]
            if section not in HARNESSES:
                raise ValueError(f"Unknown pstack harness: {section}")
        elif section and line.strip() and not line.startswith("#"):
            role, separator, values = line.partition(":")
            if not separator or (section, role) in seen:
                raise ValueError(f"Invalid or duplicate pstack role: {section}/{role}")
            seen.add((section, role))
            for entry in values.strip().split(", "):
                model, separator, effort = entry.rpartition("@")
                if not separator or effort not in {"low", "medium", "high", "xhigh", "max"}:
                    raise ValueError(f"Invalid pstack model value: {entry}")
                entries.append((section, role, model, effort))
    if not {"codex", "claude-code"} <= {entry[0] for entry in entries}:
        raise ValueError("Both pstack harness sections must have roles")
    return entries


def cli_command(name, *args):
    executable = portable.codex_cli() if name == 'codex' else portable.claude_cli()
    command = [executable, *args]
    if os.name == "nt" and Path(executable).suffix.lower() in {".cmd", ".bat"}:
        command = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/s", "/c", subprocess.list2cmdline(command)]
    return command


def model_target(section: str, model: str) -> tuple[str, str]:
    """The harness whose catalog names the model, and its name there. OpenCode's own seats name Claude aliases."""
    default = "claude-code" if section == "opencode" else section
    if model.startswith("codex:"):
        harness = "codex"
    elif model.startswith("claude:"):
        harness = "claude-code"
    elif model.startswith("antigravity:"):
        harness = "antigravity"
    else:
        harness = default
    return harness, model.split(":", 1)[-1]


def opencode_model(model: str, effort: str) -> str:
    """The OpenCode model reference that runs an opencode seat, with the effort as its variant."""
    harness, slug = model_target("opencode", model)
    if harness == "antigravity":
        raise ValueError(f"OpenCode has no Antigravity provider for {model}@{effort}")
    if harness == "codex":
        return f"openai-api/{slug}#{effort}"
    return f"anthropic-api/{OPENCODE_CLAUDE_MODELS[slug]}#{effort}"


def validate_models(home, data, *, codex_home=None):
    models = {}
    launcher = None
    if platform.system() == "Linux" and "microsoft" in platform.release().lower():
        prefix = "# WSL standalone Codex launcher:"
        routes = [line for line in data.decode("utf-8-sig").splitlines() if line.startswith(prefix)]
        if routes:
            route = re.fullmatch(r"# WSL standalone Codex launcher: ~/\.local/bin/([\w-]+)", routes[0], re.ASCII)
            if len(routes) != 1 or not route:
                raise ValueError("Expected one WSL standalone Codex launcher under ~/.local/bin")
            launcher = Path(home) / ".local/bin" / route[1]
    with codex_requests(codex_home=codex_home or portable.codex_home(home), launcher=launcher) as request:
        cursor, seen = None, set()
        while True:
            page = request('model/list', {'limit': 100, 'cursor': cursor})
            try:
                for model in page['data']:
                    models[model['model']] = {effort['reasoningEffort']
                                              for effort in model['supportedReasoningEfforts']}
                cursor = page['nextCursor']
            except (KeyError, TypeError) as error:
                raise ValueError('Codex model/list returned an invalid catalog') from error
            if cursor is None:
                break
            if not isinstance(cursor, str) or not cursor or cursor in seen:
                raise ValueError('Codex model/list returned an invalid or repeated cursor')
            seen.add(cursor)
    entries = model_entries(data)
    for section, role, model, effort in entries:
        if model in {"inherit-parent", "auto"}:
            continue
        harness, slug = model_target(section, model)
        if harness == "antigravity":
            if slug not in ANTIGRAVITY_MODELS or effort not in ANTIGRAVITY_EFFORTS:
                raise ValueError(f"Unavailable Antigravity model or effort for {section}/{role}: {model}@{effort}")
            continue
        cli_command("codex" if harness == "codex" else "claude")
        if harness == "codex" and (slug not in models or effort not in models[slug]):
            raise ValueError(f"Unavailable Codex model or effort for {section}/{role}: {model}@{effort}")
        if harness == "claude-code" and slug not in CLAUDE_ALIASES:
            raise ValueError(f"Unconfirmed Claude alias for {section}/{role}: {slug}")
    return len(entries)


@contextmanager
def codex_requests(*, codex_home=None, overrides=(), launcher=None):
    command = ([str(launcher), "app-server", *overrides] if launcher is not None
               else cli_command("codex", "app-server", *overrides))
    environment = portable.native_cli_environment()
    if codex_home is not None:
        environment['CODEX_HOME'] = str(codex_home)
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               text=True, encoding='utf-8', env=environment)
    reader = ThreadPoolExecutor(max_workers=1)
    try:
        def send(value):
            process.stdin.write(json.dumps(value) + "\n")
            process.stdin.flush()

        ident = 0

        def request(method, params):
            nonlocal ident
            ident += 1
            send({'id': ident, 'method': method, 'params': params})
            deadline = time.monotonic() + 30
            while True:
                line = reader.submit(process.stdout.readline).result(timeout=max(0, deadline - time.monotonic()))
                if not line:
                    raise RuntimeError(f"Codex exited before replying to {method}")
                response = json.loads(line)
                if response.get("id") == ident:
                    if "error" in response:
                        raise RuntimeError(f"Codex {method} request was rejected")
                    return response["result"]

        request('initialize', {'clientInfo': {'name': 'pstack-runtime-validation', 'version': '1.0'}})
        send({"method": "initialized"})
        yield request
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        reader.shutdown(wait=True, cancel_futures=True)
        process.stdout.close()


def validate_codex(enabled, *, proposed=False, codex_home=None):
    overrides = ['-c', f"features.multi_agent_v2.{OVERRIDE_KEY}={'true' if enabled else 'false'}"] if proposed else []
    with codex_requests(codex_home=codex_home, overrides=overrides) as request:
        config = request('config/read', {'includeLayers': False})['config']
        if config.get("features", {}).get("multi_agent_v2", {}).get(OVERRIDE_KEY) != enabled:
            raise RuntimeError("Codex did not resolve the requested spawn override setting")
