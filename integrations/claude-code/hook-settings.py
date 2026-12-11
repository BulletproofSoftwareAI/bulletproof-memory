#!/usr/bin/env python3
"""Add (or remove) the Bulletproof memory hooks in a Claude Code settings.json.

Called by install-hooks.sh; standard library only.

    hook-settings.py install   <settings.json> <hooks-dir>
    hook-settings.py uninstall <settings.json> <hooks-dir>
    hook-settings.py snippet   <hooks-dir>          (print the entries as JSON)

Registers hooks/prompt-memory-recall.sh on UserPromptSubmit and
hooks/load-project-memory.sh on SessionStart, by resolved absolute path, each with an
explicit timeout. The rules:

- The command is `bash -p <script>`: privileged mode makes the bash that runs the
  script ignore BASH_ENV, ENV, CDPATH and exported functions. It does not cover the outer
  shell Claude Code runs the command line in.
- install counts the hook as present when a command hook in that event runs exactly
  `bash [-p] <script>` (the path quoted or not) for a path that resolves to our script,
  whatever other keys it has, in a group that applies to every occurrence of the event
  (no "matcher", or null, "" or "*"). A command that only mentions the script (a pipeline, a
  commented-out entry), or an entry under a narrower matcher such as "startup", does not
  count. An entry exactly as an earlier installer wrote it (`bash <script>`, our
  timeout) is upgraded in place to the `bash -p` form. A second install changes nothing
  (and writes nothing), whichever spelling of the checkout path it was run through.
- uninstall removes only an entry exactly as an installer writes it: {"type":
  "command", "command": "bash -p <resolved script>" (or the earlier "bash <resolved
  script>"), "timeout": <ours>} and no other key, and only from a group without a
  narrower matcher. A group is dropped only when that removal empties it; event arrays
  and the "hooks" object are left in place even when empty, so containers the user had
  are never deleted. A hand-pasted entry byte-identical to ours cannot be told apart.
- Nothing else in the file is touched: other keys keep their values and order, other
  hooks stay where they are. The file is re-serialised as 2-space JSON (numbers are
  re-printed by Python: 1e2 becomes 100.0).
- A missing file (and its directory) is created. The file is refused (exit 2, file
  untouched, no backup) when it is not valid JSON, has a duplicate key, NaN/Infinity or
  a number too large for a float, a string that cannot be written back as UTF-8 (a lone
  surrogate), a "hooks" value or event value of the wrong shape (null included), no
  write permission for its owner (chmod 444: a deliberately read-only file), or more
  than one hard link (replacing it would detach the other names).
- The read-modify-replace runs under an exclusive lock (flock on the settings file's
  directory), so concurrent installs do not lose each other's entries. Waiting for the
  lock gives up after BPM_HOOK_SETTINGS_LOCK_TIMEOUT seconds, exit 1 (default 10, also
  used when the value is not a finite positive number). Claude Code itself does not take
  this lock, so a settings write it makes during the install can be lost: install while
  no Claude Code session is running.
- Before an existing file changes, it is copied to a new <file>.bak-<UTC timestamp>
  (created with O_EXCL|O_NOFOLLOW, so never through an existing name or symlink; mode
  kept). The new content goes to a temp file in the same directory, which then replaces
  the file atomically with the original's mode. If that fails, the backup is removed.
- A settings file that is a symlink is written through deliberately: the link is kept
  and its target is updated (the backup sits beside the target). This is the usual
  dotfiles layout, and replacing the link with a regular file would silently detach it.
  A dangling symlink is refused.
"""
import errno
import fcntl
import json
import math
import os
import shlex
import stat
import sys
import tempfile
import time

HOOKS = (
    ("UserPromptSubmit", "prompt-memory-recall.sh", 15),
    ("SessionStart", "load-project-memory.sh", 10),
)


class Refused(Exception):
    """The file is left untouched; exit 2."""


class Failed(Exception):
    """The file is left untouched; exit 1."""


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
    if "hooks" in data and not isinstance(data["hooks"], dict):
        raise Refused('"hooks" is not a JSON object')
    hooks = data.get("hooks") or {}
    for event, _, _ in HOOKS:
        if event in hooks and not isinstance(hooks[event], list):
            raise Refused(f'"hooks.{event}" is not a JSON array')
    return data


def serialise(data):
    try:
        return (json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
    except (ValueError, UnicodeEncodeError) as e:
        raise Refused(f"its content cannot be written back unchanged ({e.__class__.__name__}: {e})")


def entry_for(script, timeout):
    return {"type": "command", "command": "bash -p " + shlex.quote(script), "timeout": timeout}


def earlier_entry_for(script, timeout):
    """The entry as the first version of this installer wrote it (no -p)."""
    return {"type": "command", "command": "bash " + shlex.quote(script), "timeout": timeout}


def applies_always(group):
    """A group that runs on every occurrence of its event (no narrower matcher).

    A missing, null, "" or "*" matcher all match every occurrence."""
    return isinstance(group, dict) and group.get("matcher") in (None, "", "*")


def runs_script(hook, script):
    """True when `hook` is a command hook running exactly `bash [-p] <path>`, path -> `script`."""
    if not isinstance(hook, dict) or hook.get("type", "command") != "command":
        return False
    command = hook.get("command")
    if not isinstance(command, str):
        return False
    try:
        words = shlex.split(command)
    except ValueError:
        return False
    if words[:2] in (["bash", "-p"], ["/bin/bash", "-p"]):
        words = words[1:]
        words[0] = "bash"
    return (len(words) == 2 and words[0] in ("bash", "/bin/bash") and os.path.isabs(words[1])
            and os.path.realpath(words[1]) == os.path.realpath(script))


def group_hooks(group):
    if isinstance(group, dict) and isinstance(group.get("hooks"), list):
        return group["hooks"]
    return []


def install(data, hook_dir):
    report = []
    for event, name, timeout in HOOKS:
        script = os.path.join(hook_dir, name)
        groups = [g for g in (data.get("hooks") or {}).get(event) or [] if applies_always(g)]
        earlier, current = earlier_entry_for(script, timeout), entry_for(script, timeout)
        upgraded = False
        for g in groups:
            entries = group_hooks(g)
            for i, h in enumerate(entries):
                if h == earlier:
                    entries[i] = dict(current)
                    upgraded = True
        if upgraded:
            report.append(f"{event}: upgraded to bash -p ({script})")
            continue
        if any(runs_script(h, script) for g in groups for h in group_hooks(g)):
            report.append(f"{event}: already installed ({script})")
            continue
        data.setdefault("hooks", {}).setdefault(event, []).append({"hooks": [entry_for(script, timeout)]})
        report.append(f"{event}: added {script}")
    return report


def uninstall(data, hook_dir):
    report = []
    hooks = data.get("hooks") or {}
    for event, name, timeout in HOOKS:
        script = os.path.join(hook_dir, name)
        mine = (entry_for(script, timeout), earlier_entry_for(script, timeout))
        groups = hooks.get(event) or []
        if not any(h in mine for g in groups if applies_always(g) for h in group_hooks(g)):
            report.append(f"{event}: not installed ({script})")
            continue
        kept = []
        for group in groups:
            entries = group_hooks(group)
            if applies_always(group) and any(h in mine for h in entries):
                group = dict(group)
                group["hooks"] = [h for h in entries if h not in mine]
                if not group["hooks"]:
                    continue  # the removal emptied this group
            kept.append(group)
        hooks[event] = kept  # left in place even when empty
        report.append(f"{event}: removed {script}")
    return report


def lock_timeout():
    """Seconds to wait for the lock. A value that is not a finite, positive number of
    seconds (nan, inf, 0, -1, junk) falls back to 10, so the wait is always bounded."""
    try:
        limit = float(os.environ.get("BPM_HOOK_SETTINGS_LOCK_TIMEOUT", "10"))
    except ValueError:
        return 10.0
    return limit if math.isfinite(limit) and limit > 0 else 10.0


def lock_directory(directory):
    limit = lock_timeout()
    fd = os.open(directory, os.O_RDONLY)
    deadline = time.monotonic() + limit
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EACCES, errno.EWOULDBLOCK):
                os.close(fd)
                raise
        if time.monotonic() >= deadline:
            os.close(fd)
            raise Failed(f"another process has held the lock on {directory} for {limit:g} s; try again")
        time.sleep(0.1)


def make_backup(path, raw, st):
    """Write `raw` to a fresh <path>.bak-<stamp>[-n]; never through an existing name or link."""
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    mode = stat.S_IMODE(st.st_mode)
    for n in range(1000):
        backup = f"{path}.bak-{stamp}" + (f"-{n}" if n else "")
        try:
            fd = os.open(backup, flags, mode)
        except FileExistsError:
            continue
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(backup, mode)
            os.utime(backup, ns=(st.st_atime_ns, st.st_mtime_ns))
        except BaseException:
            try:
                os.unlink(backup)
            except OSError:
                pass
            raise
        return backup
    raise Failed(f"could not pick a backup name beside {path}")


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
    lock = lock_directory(directory)
    try:
        st = None
        raw = b""
        if os.path.exists(path):
            st = os.stat(path)
            if not stat.S_ISREG(st.st_mode):
                raise Refused("it is not a regular file")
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
        if json.dumps(data, allow_nan=False) == before or (st is None and action == "uninstall"):
            return report, None, False
        if st is not None:
            if not st.st_mode & stat.S_IWUSR:
                raise Refused("it is read-only (no owner write permission); make it writable to change it")
            if st.st_nlink > 1:
                raise Refused(f"it has {st.st_nlink} hard links, which replacing it would detach")
        payload = serialise(data)  # before any backup: a refusal here leaves nothing behind
        backup = make_backup(path, raw, st) if st is not None else None
        try:
            replace(path, payload, stat.S_IMODE(st.st_mode) if st is not None else 0o600)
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


def snippet(hook_dir):
    hooks = {event: [{"hooks": [entry_for(os.path.join(hook_dir, name), timeout)]}] for event, name, timeout in HOOKS}
    return json.dumps({"hooks": hooks}, indent=2, ensure_ascii=False)


def main(argv):
    if len(argv) == 3 and argv[1] == "snippet":
        print(snippet(os.path.realpath(os.path.abspath(argv[2]))))
        return 0
    if len(argv) != 4 or argv[1] not in ("install", "uninstall"):
        print("usage: hook-settings.py install|uninstall <settings.json> <hooks-dir> | snippet <hooks-dir>",
              file=sys.stderr)
        return 64
    action, settings = argv[1], argv[2]
    hook_dir = os.path.realpath(os.path.abspath(argv[3]))
    try:
        report, backup, written = run(action, settings, hook_dir)
    except Refused as e:
        print(f"Refusing to change {settings}: {e}. The file was not modified.", file=sys.stderr)
        return 2
    except (Failed, OSError) as e:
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
