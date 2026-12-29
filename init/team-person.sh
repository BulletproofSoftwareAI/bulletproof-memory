#!/usr/bin/env bash
# Give a person their own keys for a store that several people use (docs/TEAM-MEMORY.md).
#
#   bash init/team-person.sh add alex --projects website,docs     ("*" = all, "docs-*" = a prefix)
#   bash init/team-person.sh new-key alex
#   bash init/team-person.sh remove alex
#
# Run it on the server, in the folder with .env. It writes
#   team/access-policy.json   who may do what (no key in it); a file .env already names is extended
#   team/keys.env             the keys, for the memory server only (mode 600)
#   team/people/alex.txt      Alex's two keys, to hand over and delete (mode 600)
# and sets BPM_TEAM=on, BPM_ACCESS_POLICY_FILE and BPM_PEOPLE_KEYS_FILE in .env. No key is printed.
# Everything is checked first: a refusal changes nothing. A second run waits until the first has finished.
# Needs python3 (standard library only).
set -euo pipefail
command -v python3 >/dev/null 2>&1 || { echo "team-person: python3 not found" >&2; exit 1; }
exec python3 -I - "$@" <<'PY'
import fcntl, json, os, re, secrets, sys, tempfile

USE = """Usage:
  bash init/team-person.sh add NAME --projects PROJECT[,PROJECT...]
  bash init/team-person.sh new-key NAME
  bash init/team-person.sh remove NAME"""
APPLY = "docker compose up -d --force-recreate mcp-server dashboard n8n"


def stop(why):
    sys.exit(f"team-person: {why}")


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text, mode):
    """Whole or not at all: a new file takes the old one's place."""
    path = os.path.realpath(path)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".team-person-")  # mode 600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def clear_leftovers(folders):
    """The temporary files of a run that was killed: they can hold a copy of .env or of keys."""
    for folder in folders:
        if os.path.isdir(folder) and not os.path.islink(folder):
            for name in os.listdir(folder):
                if re.fullmatch(r"\.team-person-[a-z0-9_]{8}", name):
                    os.unlink(os.path.join(folder, name))


def setting(env, name):
    found = re.findall(rf"^{name}=(.*)$", env, re.M)
    value = found[-1].strip() if found else ""
    # As Compose reads the line: a comment starts at a # after a space, but not inside quotes.
    quoted = re.fullmatch(r"""(["'])(.*?)\1(?:\s+#.*)?""", value)
    return (quoted[2] if quoted else re.split(r"\s#", value)[0].strip().strip("\"'")).strip()


def with_setting(env, name, value):
    line = f"{name}={value}"
    if re.search(rf"^{name}=", env, re.M):
        return re.sub(rf"^{name}=.*$", lambda _: line, env, flags=re.M)
    return env + ("" if not env or env.endswith("\n") else "\n") + line + "\n"


def without(keys, names):
    return "".join(l for l in keys.splitlines(keepends=True) if l.split("=", 1)[0].strip() not in names)


def main(args):
    if len(args) < 2 or args[0] not in ("add", "new-key", "remove") or len(args) != (4 if args[0] == "add" else 2) or (args[0] == "add" and args[2] != "--projects"):
        stop("what should be done?\n" + USE)
    action, name = args[:2]
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", name) or name.endswith("-dashboard") or name in ("operator", "local"):
        stop(f"{name!r} cannot be a name here: use a-z, 0-9 and -, starting with a letter, at most 40; not operator, local or ...-dashboard")
    if not os.path.isfile(".env"):
        stop(".env not found: run this in the folder of bulletproof-memory, after install.sh")
    # From before the first read to after the last write: the lock is on this folder, and ends with this process.
    folder = os.open(".", os.O_RDONLY)
    try:
        fcntl.flock(folder, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("team-person: another run is at work here; waiting until it has finished", file=sys.stderr, flush=True)
        fcntl.flock(folder, fcntl.LOCK_EX)
    env = read(".env")
    policy_file = setting(env, "BPM_ACCESS_POLICY_FILE") or "./team/access-policy.json"
    keys_file = setting(env, "BPM_PEOPLE_KEYS_FILE") or "./team/keys.env"
    clear_leftovers({os.path.dirname(os.path.realpath(p)) for p in (".env", policy_file, keys_file)} | {"team", "team/people"})
    for var, path in (("BPM_ACCESS_POLICY_FILE", policy_file), ("BPM_PEOPLE_KEYS_FILE", keys_file)):
        if setting(env, var) and not os.path.isfile(path):
            stop(f"{var} in .env names {path}, which is not there")

    first = not os.path.exists(policy_file)
    if first:
        # With a policy file BPM_ACCESS_DEFAULT no longer counts: the assistant's stdio session gets the same rights by name.
        default = setting(env, "BPM_ACCESS_DEFAULT").lower() or "admin"
        if default not in ("admin", "agent"):
            stop("BPM_ACCESS_DEFAULT in .env must be admin or agent (empty means admin); the memory server refuses any other value too")
        grants = [default]
        policy = {"version": 1, "name": "team", "stdio_principal": "local", "principals": {"local": {"description": "The assistant's stdio session, with the rights it had before.", "grants": grants}}}
    else:
        try:
            policy = json.loads(read(policy_file))
        except ValueError:
            stop(f"{policy_file} is not valid JSON")
        if not isinstance(policy, dict) or policy.get("version") != 1 or not isinstance(policy.get("principals"), dict):
            stop(f"{policy_file} is not an access policy (version 1 with principals)")
    people, both = policy["principals"], (name, f"{name}-dashboard")
    variables = [f"BPM_PERSON_KEY_{p.upper().replace('-', '_')}" for p in both]
    keys = read(keys_file) if os.path.exists(keys_file) else ""

    if action == "add":
        projects = args[3].split(",")
        for p in projects:
            if not re.fullmatch(r"\*|[^\s*]{1,200}\*?", p):
                stop(f"{p!r} is not a project: use a name, a prefix ending in *, or * for all")
        if any(p in people for p in both):
            if not all(setting(env, v) for v in ("BPM_TEAM", "BPM_ACCESS_POLICY_FILE", "BPM_PEOPLE_KEYS_FILE")):
                stop(f"{name} is there already, but .env does not name everything yet: an earlier run was probably cut off. To finish it, run: bash init/team-person.sh new-key {name}")
            stop(f"{name} is there already. For new keys: new-key {name}. For other projects: remove {name}, then add again; the memories stay {name}'s")
        used = {e.get("key_env") for e in people.values() if isinstance(e, dict)}
        if used & set(variables):
            stop(f"{policy_file} already uses {variables[0]} or {variables[1]} for somebody else")
        people[both[0]] = {"description": f"{name}: assistant and hooks", "person": name, "grants": ["read", "write"], "projects": projects, "key_env": variables[0]}
        people[both[1]] = {"description": f"{name}: signs in to the dashboard", "person": name, "sign_in": True, "grants": ["read", "write", "verify", "forget"], "projects": projects, "key_env": variables[1]}
    else:
        for p, v in zip(both, variables):
            if not isinstance(people.get(p), dict) or people[p].get("key_env") != v or people[p].get("person") != name:
                stop(f"{name} was not added with this script")
        if action == "remove":
            for p in both:
                del people[p]
    text = json.dumps(policy, indent=2, ensure_ascii=False) + "\n"
    if len(text.encode()) > 64 * 1024:
        stop(f"{policy_file} would be larger than the 64 KiB the server reads")

    sheet = f"team/people/{name}.txt"
    for path in ("team/people", sheet):
        if os.path.islink(path):
            stop(f"{path} is a link, and keys are not written through one: remove it first")

    # Nothing is written before this line. The keys come first: an entry without its key lets nobody in.
    os.makedirs("team/people", exist_ok=True)
    os.chmod("team/people", 0o700)
    keys = without(keys, variables)
    if action != "remove":
        new = [secrets.token_hex(32) for _ in both]
        # With this key in the hooks' settings, they send every session's summary to this server.
        where = "It goes into BPM_TEAM_SERVER_KEY in the .env of bulletproof-memory on your own computer, never into GOVERNANCE_API_KEY (docs/PRIVATE-MEMORY.md)"
        if setting(env, "BPM_SHARED_ONLY").lower() in ("", "off"):
            where += ". Only if you have no memory server of your own and your private memories are to be on the team's: GOVERNANCE_API_KEY in the env file of your Claude Code hooks"
        keys += ("" if not keys or keys.endswith("\n") else "\n") + "".join(f"{v}={k}\n" for v, k in zip(variables, new))
        write(sheet, f"""Keys of {name}. Whoever has them can act as {name}: keep them like a password, then delete this file.

Dashboard key (paste it on the sign-in page):
{new[1]}

Assistant key. {where}:
{new[0]}
""", 0o600)
    elif os.path.exists(sheet):
        os.unlink(sheet)
    write(keys_file, keys, 0o600)
    if action != "new-key":
        write(policy_file, text, 0o644)
    changed = env
    for var, value in (("BPM_TEAM", "on"), ("BPM_ACCESS_POLICY_FILE", policy_file), ("BPM_PEOPLE_KEYS_FILE", keys_file)):
        changed = with_setting(changed, var, value)
    if changed != env:
        write(".env", changed, os.stat(".env").st_mode & 0o777)

    if action == "remove":
        print(f"Removed {name}. Shared memories stay. Private ones stay in the store, where no teammate sees them.")
        print(f"Do not give the name {name} to somebody else: the memories belong to it.")
    else:
        print(f"{'Added' if action == 'add' else 'New keys for'} {name}. The keys are in {sheet}: hand them over on a safe channel, then delete the file.")
    if action == "add":
        print(f"Memories belong to the name: if somebody else was {name} here before, their private ones are now this person's.")
    if first:
        print("Team mode is on now. The assistant's stdio session on this server keeps the rights it had.")
    if action == "add" and not setting(env, "BPM_UNOWNED_OWNER"):
        print("Memories stored without an owner, such as those from before team mode, are hidden until you name one in .env: BPM_UNOWNED_OWNER=NAME")
    print(f"To apply it, run:\n  {APPLY}")
    if action != "add":
        print(f"Until then {name}'s old keys still work.")


try:
    main(sys.argv[1:])
except (OSError, UnicodeDecodeError) as e:
    stop(f"{getattr(e, 'filename', None) or 'a file'}: {getattr(e, 'strerror', None) or 'is not text'}")
PY
