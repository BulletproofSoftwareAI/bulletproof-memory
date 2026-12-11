#!/usr/bin/env python3
"""Add (or remove) the Bulletproof memory hooks in a Claude Code settings.json.

Called by install-hooks.sh; standard library only.

    hook-settings.py install   <settings.json> <hooks-dir>
    hook-settings.py uninstall <settings.json> <hooks-dir>

Registers hooks/prompt-memory-recall.sh on UserPromptSubmit and
hooks/load-project-memory.sh on SessionStart, by absolute path. The rules:

- An entry already counts as installed when a command hook in that event names the
  script's absolute path, so a second run changes nothing (and writes nothing).
- Nothing else in the file is touched: other keys keep their values and order, other
  hooks stay where they are. The file is re-serialised as 2-space JSON.
- A missing file (and its directory) is created. A file that is not valid JSON, has a
  duplicate key, or has a "hooks" value of the wrong shape is refused: exit 2, file
  untouched.
- Before an existing file changes, it is copied to <file>.bak-<UTC timestamp> (mode
  kept). The new content goes to a temp file in the same directory, which then
  replaces the file atomically with the original's mode. A symlinked settings file
  is followed: its target is updated and the link is kept.
"""
import json
import os
import shlex
import shutil
import stat
import sys
import tempfile
import time

HOOKS = (
    ("UserPromptSubmit", "prompt-memory-recall.sh"),
    ("SessionStart", "load-project-memory.sh"),
)


class Refused(Exception):
    pass


def no_duplicate_keys(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise Refused(f"duplicate key {key!r}")
        seen[key] = value
    return seen


def load(path):
    if not os.path.exists(path):
        return {}, False
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if not text.strip():
        return {}, True
    try:
        data = json.loads(text, object_pairs_hook=no_duplicate_keys)
    except ValueError as e:
        raise Refused(f"not valid JSON ({e})")
    if not isinstance(data, dict):
        raise Refused("the top level is not a JSON object")
    hooks = data.get("hooks")
    if hooks is not None and not isinstance(hooks, dict):
        raise Refused('"hooks" is not a JSON object')
    for event, _ in HOOKS:
        groups = (hooks or {}).get(event)
        if groups is not None and not isinstance(groups, list):
            raise Refused(f'"hooks.{event}" is not a JSON array')
    return data, True


def commands(group):
    if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
        return []
    return [h.get("command") for h in group["hooks"] if isinstance(h, dict) and isinstance(h.get("command"), str)]


def has_script(groups, script):
    return any(script in cmd for group in groups for cmd in commands(group))


def install(data, hook_dir):
    report = []
    for event, name in HOOKS:
        script = os.path.join(hook_dir, name)
        hooks = data.get("hooks") or {}
        groups = hooks.get(event) or []
        if has_script(groups, script):
            report.append(f"{event}: already installed ({script})")
            continue
        data.setdefault("hooks", {}).setdefault(event, []).append(
            {"hooks": [{"type": "command", "command": "bash " + shlex.quote(script)}]}
        )
        report.append(f"{event}: added {script}")
    return report


def uninstall(data, hook_dir):
    report = []
    hooks = data.get("hooks")
    for event, name in HOOKS:
        script = os.path.join(hook_dir, name)
        groups = (hooks or {}).get(event)
        if not groups or not has_script(groups, script):
            report.append(f"{event}: not installed ({script})")
            continue
        kept = []
        for group in groups:
            if script in " ".join(commands(group)):
                group = dict(group)
                group["hooks"] = [h for h in group["hooks"]
                                  if not (isinstance(h, dict) and isinstance(h.get("command"), str) and script in h["command"])]
                if not group["hooks"]:
                    continue
            kept.append(group)
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
        report.append(f"{event}: removed {script}")
    if hooks == {} and any(r.split(": ", 1)[1].startswith("removed") for r in report):
        del data["hooks"]
    return report


def write(path, data, existed):
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    mode = stat.S_IMODE(os.stat(path).st_mode) if existed else 0o600
    backup = None
    if existed:
        stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
        backup = f"{path}.bak-{stamp}"
        n = 1
        while os.path.exists(backup):
            backup = f"{path}.bak-{stamp}-{n}"
            n += 1
        shutil.copy2(path, backup)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix="." + os.path.basename(path) + ".")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return backup


def main(argv):
    if len(argv) != 4 or argv[1] not in ("install", "uninstall"):
        print("usage: hook-settings.py install|uninstall <settings.json> <hooks-dir>", file=sys.stderr)
        return 64
    action, settings, hook_dir = argv[1], argv[2], os.path.abspath(argv[3])
    # Follow a symlinked settings file so the link itself survives the rename.
    path = os.path.realpath(os.path.abspath(os.path.expanduser(settings)))
    try:
        data, existed = load(path)
    except (Refused, OSError, UnicodeDecodeError) as e:
        print(f"Refusing to change {settings}: {e}. The file was not modified.", file=sys.stderr)
        return 2
    before = json.dumps(data, sort_keys=False)
    report = (install if action == "install" else uninstall)(data, hook_dir)
    for line in report:
        print("  " + line)
    if json.dumps(data, sort_keys=False) == before and existed:
        print(f"No change to {settings}.")
        return 0
    if not existed and action == "uninstall":
        print(f"No change: {settings} does not exist.")
        return 0
    try:
        backup = write(path, data, existed)
    except OSError as e:
        print(f"Could not write {settings}: {e}. The file was not modified.", file=sys.stderr)
        return 1
    if backup:
        print(f"Backup of the previous file: {backup}")
    print(f"Updated {settings}.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
