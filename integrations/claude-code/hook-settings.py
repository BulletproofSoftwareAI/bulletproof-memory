#!/usr/bin/env python3
"""Add (or remove) the Bulletproof memory hooks in a Claude Code settings.json.

Called by install-hooks.sh; standard library only.

    hook-settings.py install   <settings.json> <hooks-dir>
    hook-settings.py uninstall <settings.json> <hooks-dir>

Registers hooks/prompt-memory-recall.sh on UserPromptSubmit and
hooks/load-project-memory.sh on SessionStart, by resolved absolute path, each with an
explicit timeout. The rules:

- Our entry is a command hook whose command is exactly `bash <script>` (the script path
  quoted or not), where <script> resolves to the same file as ours. Any other command,
  even one that mentions the script, belongs to the user: install does not count it as
  installed, and uninstall never removes it. A second install changes nothing (and
  writes nothing), whichever spelling of the checkout path it was run through.
- Nothing else in the file is touched: other keys keep their values and order, other
  hooks stay where they are. The file is re-serialised as 2-space JSON.
- A missing file (and its directory) is created. The file is refused (exit 2, file
  untouched, no backup) when it is not valid JSON, has a duplicate key, NaN/Infinity or
  a number too large for a float, a string that cannot be written back as UTF-8 (a lone
  surrogate), or a "hooks" value of the wrong shape.
- The read-modify-replace runs under an exclusive lock (flock on the settings file's
  directory), so concurrent installs do not lose each other's entries.
- Before an existing file changes, it is copied to <file>.bak-<UTC timestamp> (mode
  kept). The new content goes to a temp file in the same directory, which then replaces
  the file atomically with the original's mode.
- A settings file that is a symlink is written through deliberately: the link is kept
  and its target is updated (the backup sits beside the target). This is the usual
  dotfiles layout, and replacing the link with a regular file would silently detach it.
  A dangling symlink is refused.
"""
import fcntl
import json
import math
import os
import shlex
import shutil
import stat
import sys
import tempfile
import time

HOOKS = (
    ("UserPromptSubmit", "prompt-memory-recall.sh", 15),
    ("SessionStart", "load-project-memory.sh", 10),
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


def no_constant(name):
    raise Refused(f"{name} is not valid JSON")


def finite_float(text):
    value = float(text)
    if not math.isfinite(value):
        raise Refused(f"the number {text[:40]} is too large to keep exactly")
    return value


def parse(text):
    if not text.strip():
        return {}
    try:
        data = json.loads(text, object_pairs_hook=no_duplicate_keys,
                          parse_constant=no_constant, parse_float=finite_float)
    except ValueError as e:
        raise Refused(f"not valid JSON ({e})")
    if not isinstance(data, dict):
        raise Refused("the top level is not a JSON object")
    hooks = data.get("hooks")
    if hooks is not None and not isinstance(hooks, dict):
        raise Refused('"hooks" is not a JSON object')
    for event, _, _ in HOOKS:
        groups = (hooks or {}).get(event)
        if groups is not None and not isinstance(groups, list):
            raise Refused(f'"hooks.{event}" is not a JSON array')
    return data


def serialise(data):
    try:
        return (json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
    except (ValueError, UnicodeEncodeError) as e:
        raise Refused(f"its content cannot be written back unchanged ({e.__class__.__name__}: {e})")


def same_file(a, b):
    return os.path.realpath(a) == os.path.realpath(b)


def is_ours(hook, script):
    """True when `hook` is exactly `bash <path>` for a path that resolves to `script`."""
    if not isinstance(hook, dict) or hook.get("type", "command") != "command":
        return False
    command = hook.get("command")
    if not isinstance(command, str):
        return False
    try:
        words = shlex.split(command)
    except ValueError:
        return False
    return len(words) == 2 and words[0] == "bash" and os.path.isabs(words[1]) and same_file(words[1], script)


def group_hooks(group):
    if isinstance(group, dict) and isinstance(group.get("hooks"), list):
        return group["hooks"]
    return []


def installed(groups, script):
    return any(is_ours(h, script) for group in groups for h in group_hooks(group))


def install(data, hook_dir):
    report = []
    for event, name, timeout in HOOKS:
        script = os.path.join(hook_dir, name)
        groups = (data.get("hooks") or {}).get(event) or []
        if installed(groups, script):
            report.append(f"{event}: already installed ({script})")
            continue
        data.setdefault("hooks", {}).setdefault(event, []).append(
            {"hooks": [{"type": "command", "command": "bash " + shlex.quote(script), "timeout": timeout}]}
        )
        report.append(f"{event}: added {script}")
    return report


def uninstall(data, hook_dir):
    report = []
    hooks = data.get("hooks")
    removed_any = False
    for event, name, _ in HOOKS:
        script = os.path.join(hook_dir, name)
        groups = (hooks or {}).get(event)
        if not groups or not installed(groups, script):
            report.append(f"{event}: not installed ({script})")
            continue
        kept = []
        for group in groups:
            entries = group_hooks(group)
            if any(is_ours(h, script) for h in entries):
                group = dict(group)
                group["hooks"] = [h for h in entries if not is_ours(h, script)]
                if not group["hooks"]:
                    continue  # the group held only our entry
            kept.append(group)
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
        removed_any = True
        report.append(f"{event}: removed {script}")
    if removed_any and hooks == {}:
        del data["hooks"]
    return report


def make_backup(path):
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    backup = f"{path}.bak-{stamp}"
    n = 1
    while os.path.exists(backup):
        backup = f"{path}.bak-{stamp}-{n}"
        n += 1
    shutil.copy2(path, backup)
    return backup


def replace(path, payload, mode):
    directory = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix="." + os.path.basename(path) + ".")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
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


def resolve(settings):
    path = os.path.abspath(os.path.expanduser(settings))
    if os.path.islink(path) and not os.path.exists(path):
        raise Refused(f"it is a symlink to {os.readlink(path)}, which does not exist")
    return os.path.realpath(path)


def run(action, settings, hook_dir):
    path = resolve(settings)
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    lock = os.open(directory, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        existed = os.path.exists(path)
        if existed:
            with open(path, "rb") as f:
                raw = f.read()
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError as e:
                raise Refused(f"not UTF-8 ({e})")
            data = parse(text)
        else:
            data = {}
        before = json.dumps(data, allow_nan=False)
        report = (install if action == "install" else uninstall)(data, hook_dir)
        changed = json.dumps(data, allow_nan=False) != before
        if not changed or (not existed and action == "uninstall"):
            return report, None, False
        payload = serialise(data)  # before any backup: a refusal here leaves nothing behind
        mode = stat.S_IMODE(os.stat(path).st_mode) if existed else 0o600
        backup = make_backup(path) if existed else None
        try:
            replace(path, payload, mode)
        except BaseException:
            if backup:
                try:
                    os.unlink(backup)
                except OSError:
                    pass
            raise
        return report, backup, True
    finally:
        os.close(lock)  # releases the lock


def main(argv):
    if len(argv) != 4 or argv[1] not in ("install", "uninstall"):
        print("usage: hook-settings.py install|uninstall <settings.json> <hooks-dir>", file=sys.stderr)
        return 64
    action, settings = argv[1], argv[2]
    hook_dir = os.path.realpath(os.path.abspath(argv[3]))
    try:
        report, backup, written = run(action, settings, hook_dir)
    except Refused as e:
        print(f"Refusing to change {settings}: {e}. The file was not modified.", file=sys.stderr)
        return 2
    except OSError as e:
        print(f"Could not update {settings}: {e}. The file was not modified.", file=sys.stderr)
        return 1
    for line in report:
        print("  " + line)
    if not written:
        print(f"No change to {settings}.")
        return 0
    if backup:
        print(f"Backup of the previous file: {backup}")
    if os.path.islink(os.path.abspath(os.path.expanduser(settings))):
        print(f"Updated {settings} (a symlink: wrote its target {resolve(settings)}).")
    else:
        print(f"Updated {settings}.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
