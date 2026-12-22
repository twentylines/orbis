#!/usr/bin/env python3
"""Check an installed database against migrations inside a pinned Orbis image."""

import json
import hashlib
import re
import uuid


class CompatibilityError(ValueError):
    pass


IMAGE_PROBE = r"""
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = '/app/assets/migrations';
const read = name => {
  const file = path.join(root, name), info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw Error('Invalid migration file');
  return fs.readFileSync(file);
};
const journal = JSON.parse(read('meta/_journal.json').toString('utf8'));
if (journal.dialect !== 'postgresql' || !Array.isArray(journal.entries) || !journal.entries.length || journal.entries.length > 4096) throw Error('Invalid journal');
let bytes = 0;
const ledger = journal.entries.map((entry, index) => {
  if (entry.idx !== index || !Number.isSafeInteger(entry.when) || entry.when < 1 || !/^[0-9]{4}_[A-Za-z0-9_-]+$/.test(entry.tag)) throw Error('Invalid migration');
  const sql = read(entry.tag + '.sql'); bytes += sql.length;
  if (bytes > 16 * 1024 * 1024) throw Error('Migration limit exceeded');
  return {createdAt: entry.when, hash: crypto.createHash('sha256').update(sql).digest('hex')};
});
process.stdout.write(JSON.stringify(ledger));
"""

DATABASE_QUERY = """
SELECT jsonb_build_object(
 'ledger', (SELECT coalesce(jsonb_agg(jsonb_build_object('createdAt', created_at, 'hash', hash) ORDER BY id), '[]'::jsonb) FROM drizzle.__drizzle_migrations),
 'pendingApps', (SELECT count(*) FROM app WHERE status::text NOT IN ('running', 'stopped', 'missing')),
 'postgresMajor', current_setting('server_version_num')::int / 10000
)
"""

# Stock Runtipi 4.12.0, upstream 5c5c691af365b956348ff7a299c10ce291a2499a.
# The shared prefix is a canonical JSON hash of the ordered time/hash pairs.
STOCK_412_COMMON = "ed90c4f22eb28f9c594d4fa56f27eb7447dbd39962659f4a8657cf2a47cca5ae"
STOCK_412_TAIL = [
    {"createdAt": 1788381491829, "hash": "889279c587db4d7adf115759e55255d11f2f8d35b5e7ff2a9cd0a0b81193eaf9"},
    {"createdAt": 1792435767818, "hash": "9f88caf8f83755f8140e127dc1baa8e122a980112e4de5243451f97e0ed52ca3"},
]
ORBIS_412_TAIL = [
    {"createdAt": 1793548800000, "hash": "efa46bdf6a85f92702de0cff73cdfdfe38b0c305db2a0f27f2489a5439b34b27"},
    {"createdAt": 1795203554058, "hash": "931cd10ce91be3582efccc9c17d34d9042db48db925b90b2e88b75496060602a"},
    {"createdAt": 1795305600000, "hash": "838b363174dd85025ce1eff4d4a0c29aaa5cf68a9276b722ff8e8ca39153f3b8"},
]
STOCK_412_SETTLED = """
SELECT
    NOT EXISTS (SELECT FROM public.app_restore_journal)
    AND NOT EXISTS (
        SELECT FROM public.app
        WHERE migration_recovery IS NOT NULL OR status IS NULL OR status::text NOT IN ('running', 'stopped', 'missing')
    )
    AND NOT EXISTS (
        SELECT FROM public.app_migration m LEFT JOIN public.app a ON a.id = m.app_id
        WHERE a.migrations_baselined IS DISTINCT FROM true
           OR m.migration_id IS NULL
           OR m.migration_id COLLATE "C" !~ '^[a-z0-9][a-z0-9_.-]{0,63}$'
    )
    AND NOT EXISTS (SELECT FROM public.app_migration GROUP BY app_id HAVING count(*) > 300)
    AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_class c
        WHERE c.oid IN ('public.app'::regclass, 'public.app_migration'::regclass,
                        'public.app_restore_journal'::regclass, 'drizzle.__drizzle_migrations'::regclass)
          AND (c.relkind <> 'r' OR c.relhasrules OR c.relispartition OR c.relrowsecurity)
    )
    AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_trigger
        WHERE NOT tgisinternal AND tgrelid IN ('public.app'::regclass, 'public.app_migration'::regclass,
            'public.app_restore_journal'::regclass, 'drizzle.__drizzle_migrations'::regclass)
    )
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_event_trigger WHERE evtenabled <> 'D')
    AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_constraint
        WHERE contype = 'f' AND confrelid = 'drizzle.__drizzle_migrations'::regclass
    )
    AND EXISTS (
        SELECT FROM pg_catalog.pg_attribute
        WHERE attrelid = 'public.app_migration'::regclass AND attname = 'migration_id'
          AND atttypid = 'varchar'::regtype AND atttypmod = -1 AND attnotnull AND NOT attisdropped
    )
    AND EXISTS (
        SELECT FROM pg_catalog.pg_constraint
        WHERE conrelid = 'public.app_migration'::regclass AND contype = 'p'
          AND pg_catalog.pg_get_constraintdef(oid) = 'PRIMARY KEY (app_id, migration_id)'
    )
    AND EXISTS (
        SELECT FROM pg_catalog.pg_constraint
        WHERE conrelid = 'public.app_migration'::regclass AND confrelid = 'public.app'::regclass
          AND contype = 'f' AND convalidated
          AND pg_catalog.pg_get_constraintdef(oid) = 'FOREIGN KEY (app_id) REFERENCES public.app(id) ON DELETE CASCADE'
    )
"""


def ledger(value) -> list[dict]:
    if not isinstance(value, list) or not 1 <= len(value) <= 4096:
        raise CompatibilityError("The database migration history is missing or exceeds its limit")
    result = []
    previous = 0
    for item in value:
        if (
            not isinstance(item, dict) or set(item) != {"createdAt", "hash"}
            or type(item["createdAt"]) is not int or not previous < item["createdAt"] <= 2**53 - 1
            or not isinstance(item["hash"], str) or not re.fullmatch(r"[0-9a-f]{64}", item["hash"])
        ):
            raise CompatibilityError("The database migration history is invalid")
        previous = item["createdAt"]
        result.append(dict(item))
    return result


def require_compatible(installed, target) -> None:
    actual, expected = ledger(installed), ledger(target)
    if len(actual) > len(expected) or actual != expected[:len(actual)]:
        raise CompatibilityError("The installed database has newer or different migrations than this Orbis release")


def stock_412_conversion(installed, target) -> list[dict]:
    source, destination = ledger(installed), ledger(target)
    common = source[:32]
    digest = hashlib.sha256(json.dumps(common, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if (digest != STOCK_412_COMMON or source[32:] != STOCK_412_TAIL
            or destination[:35] != common + ORBIS_412_TAIL):
        raise CompatibilityError("Stock Runtipi 4.12.0 database migrations do not match this Orbis conversion")
    return destination[:35]


def stock_412_sql(installed, target) -> str:
    converted = stock_412_conversion(installed, target)
    # Each value was restricted to integer timestamps and lowercase hex hashes by ledger().
    source_json, target_json = (json.dumps(ledger(value), separators=(",", ":")) for value in (installed, converted))
    original_versions = ", ".join(str(entry["createdAt"]) for entry in STOCK_412_TAIL)
    new_rows = ", ".join(f"('{entry['hash']}', {entry['createdAt']})" for entry in converted[32:])
    history = "(SELECT jsonb_agg(jsonb_build_object('createdAt',created_at,'hash',hash) ORDER BY id) FROM drizzle.__drizzle_migrations)"
    return f"""
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE public.app, public.app_migration, public.app_restore_journal, drizzle.__drizzle_migrations IN ACCESS EXCLUSIVE MODE;
DO $orbis$
DECLARE removed int;
BEGIN
    IF current_setting('server_version_num')::int / 10000 <> 14
       OR {history} IS DISTINCT FROM '{source_json}'::jsonb
       OR ({STOCK_412_SETTLED}) IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Stock database state changed or needs review';
    END IF;
    ALTER TABLE public.app_migration ALTER COLUMN migration_id TYPE varchar(128);
    DROP TABLE public.app_restore_journal;
    ALTER TABLE public.app DROP COLUMN migration_recovery;
    CREATE TABLE public.orbis_reset_receipt (id varchar PRIMARY KEY NOT NULL, completed_at integer NOT NULL);
    CREATE TABLE public.app_migration_commit (
        request_id varchar(36) PRIMARY KEY NOT NULL, app_id integer NOT NULL,
        stage_id varchar(36) NOT NULL, operation_sha256 varchar(64) NOT NULL, ledger_sha256 varchar(64) NOT NULL,
        version integer NOT NULL, committed_at integer NOT NULL,
        CONSTRAINT app_migration_commit_stage_id_unique UNIQUE(stage_id)
    );
    DELETE FROM drizzle.__drizzle_migrations WHERE created_at IN ({original_versions});
    GET DIAGNOSTICS removed = ROW_COUNT;
    IF removed <> 2 THEN
        RAISE EXCEPTION 'Stock migration history changed';
    END IF;
    INSERT INTO drizzle.__drizzle_migrations(hash, created_at) VALUES {new_rows};
    IF {history} IS DISTINCT FROM '{target_json}'::jsonb THEN
        RAISE EXCEPTION 'Orbis migration history was not established';
    END IF;
END
$orbis$;
COMMIT;
"""


def require_stock_412_settled(reader, identifier, database) -> None:
    if database["postgresMajor"] != 14 or reader._read([
        "exec", identifier, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "tipi", "-d", "tipi",
        "-Atqc", "SET search_path = pg_catalog; " + STOCK_412_SETTLED,
    ]).strip() != "t":
        raise CompatibilityError("Stock Runtipi database layout or pending app recovery needs review before replacement")


def bounded_json(text: str):
    if len(text.encode()) > 512 * 1024:
        raise CompatibilityError("Installation compatibility data exceeds its limit")
    try:
        return json.loads(text)
    except (UnicodeError, json.JSONDecodeError) as error:
        raise CompatibilityError("Installation compatibility data could not be read") from error


def database(reader, identifier: str, *, require_idle: bool = True) -> dict:
    value = bounded_json(reader._read([
        "exec", identifier, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "tipi", "-d", "tipi", "-Atqc", DATABASE_QUERY,
    ]))
    if (not isinstance(value, dict) or type(value.get("pendingApps")) is not int
            or value["pendingApps"] < 0 or require_idle and value["pendingApps"] != 0):
        raise CompatibilityError("Finish pending app operations before replacing the controller")
    if type(value.get("postgresMajor")) is not int or value["postgresMajor"] < 14:
        raise CompatibilityError("The installed database version needs a separate compatibility review")
    value["ledger"] = ledger(value.get("ledger"))
    return value


POSTGRES_QUEUE = "postgres.v1"


def queue_backend(config):
    backend = (config.get("Labels") or {}).get("io.orbis.queue.backend")
    if backend not in (None, POSTGRES_QUEUE):
        raise CompatibilityError("The controller queue backend is unsupported")
    return backend


def postgres_queue_command(identifier, user, name, sql):
    if any(not isinstance(value, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", value) for value in (user, name)):
        raise CompatibilityError("The PostgreSQL queue database identity is invalid")
    return ["exec", identifier, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", name, "-Atqc", sql]


def postgres_queue_probe(identifier, user, name):
    sql = """SET search_path = pg_catalog;
SELECT json_build_object(
  'idle', NOT EXISTS (SELECT FROM public.orbis_queue_jobs WHERE status IN ('pending','processing')),
  'oid', (SELECT oid::bigint FROM pg_database WHERE datname=current_database()),
  'listeners', (SELECT coalesce(json_agg(json_build_object('pid', pid, 'address', host(client_addr),
                'user', usename, 'database', datname, 'started', backend_start)), '[]')
                FROM pg_stat_activity WHERE application_name='orbis-queue-listener')
)"""
    return postgres_queue_command(identifier, user, name, sql)


def require_idle_postgres(value, database, peers):
    if (not isinstance(value, dict) or set(value) != {"idle", "listeners", "oid"} or value["idle"] is not True
            or type(value["oid"]) is not int or value["oid"] != database["oid"] or not isinstance(value["listeners"], list)
            or len(value["listeners"]) != (0 if peers is None else 1)):
        raise CompatibilityError("The PostgreSQL queue is busy or its database or listeners changed")
    if peers is not None:
        listener = value["listeners"][0]
        if (not isinstance(listener, dict) or set(listener) != {"pid", "address", "user", "database", "started"}
                or listener["address"] not in peers or listener["user"] != database["user"] or listener["database"] != database["name"]
                or type(listener["pid"]) is not int or listener["pid"] <= 0 or not isinstance(listener["started"], str) or not listener["started"]):
            raise CompatibilityError("The PostgreSQL queue listener does not belong to the reviewed controller")


def broker_inventory(reader, identifier: str) -> list:
    value = bounded_json(reader._read([
        "exec", identifier, "rabbitmqctl", "-q", "list_queues", "--formatter", "json",
        "name", "messages_ready", "messages_unacknowledged", "consumers",
    ]))
    if not isinstance(value, list) or len(value) > 4096:
        raise CompatibilityError("The application queue could not be reviewed")
    return value


def idle_broker_handoff(reader, identifier: str, *, stopped_controller: bool, standby: bool) -> None:
    rows = broker_inventory(reader, identifier)
    names = set()
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get("name"), str) or not row["name"] or row["name"] in names
                or any(type(row.get(key)) is not int or row[key] < 0 for key in ("messages_ready", "messages_unacknowledged", "consumers"))
                or row["messages_ready"] or row["messages_unacknowledged"] or (standby or stopped_controller) and row["consumers"]):
            raise CompatibilityError("The legacy broker is busy or its inventory is invalid")
        names.add(row["name"])
    if not standby and "app-events-queue" not in names:
        raise CompatibilityError("The application queue could not be identified")


def idle_app_queue(reader, identifier: str, *, stopped_controller: bool) -> dict:
    value = broker_inventory(reader, identifier)
    selected = [item for item in value if isinstance(item, dict) and item.get("name") == "app-events-queue"]
    if len(selected) != 1:
        raise CompatibilityError("The application queue could not be identified")
    state = selected[0]
    if any(type(state.get(key)) is not int or state[key] < 0 for key in ("messages_ready", "messages_unacknowledged", "consumers")):
        raise CompatibilityError("The application queue returned invalid counters")
    if state["messages_ready"] or state["messages_unacknowledged"] or (stopped_controller and state["consumers"]):
        raise CompatibilityError("Pending app commands or another consumer prevent replacement; no messages were removed")
    return state


def logging_defaults(value: dict) -> dict:
    if not isinstance(value, dict) or not isinstance(value.get("Type"), str) or not re.fullmatch(r"[!-~]{1,256}", value["Type"]):
        raise CompatibilityError("Docker returned invalid logging defaults")
    options = {} if value.get("Config") is None else value["Config"]
    if not isinstance(options, dict) or len(options) > 128 or any(not isinstance(key, str) or not 1 <= len(key) <= 256 or not isinstance(item, str) or len(item) > 16384 for key, item in options.items()):
        raise CompatibilityError("Docker returned invalid logging defaults")
    return {"driver": value["Type"], "options": {key: hashlib.sha256(item.encode()).hexdigest() for key, item in options.items()}}


def image_ledger(reader, target: dict, *, logging_driver=None) -> dict:
    reference = f"{target['image']}@{target['digest']}"
    metadata = reader._object([
        "image", "inspect", "--format", '{"id":{{json .Id}},"os":{{json .Os}},"labels":{{json .Config.Labels}}}', reference,
    ])
    if (
        metadata.get("os") != "linux" or not re.fullmatch(r"sha256:[0-9a-f]{64}", str(metadata.get("id", "")))
        or (metadata.get("labels") or {}).get("org.opencontainers.image.revision") != target["commit"]
    ):
        raise CompatibilityError("The local Orbis image does not match the verified release")
    token = str(uuid.uuid4())
    if logging_driver is not None:
        logging_defaults({"Type": logging_driver})
    identifier = reader._read([
        "container", "create", "--name", "orbis-install-probe-" + token,
        "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--memory", "96m", "--cpus", "0.5", "--pids-limit", "64", "--restart", "no",
        "--label", "io.orbis.installation.probe=" + token, *(["--log-driver", logging_driver] if logging_driver is not None else []), "--entrypoint", "node", reference, "-e", IMAGE_PROBE,
    ])
    if not re.fullmatch(r"[0-9a-f]{64}", identifier):
        raise CompatibilityError("The isolated image probe did not return a container identity")
    try:
        defaults = logging_defaults(reader._object(["container", "inspect", "--format", "{{json .HostConfig.LogConfig}}", identifier])) if logging_driver is not None else None
        expected = ledger(bounded_json(reader._read(["container", "start", "--attach", identifier])))
    finally:
        raw = reader.app(identifier)
        if raw.get("imageId") != metadata["id"] or raw.get("labels", {}).get("io.orbis.installation.probe") != token:
            raise CompatibilityError("The image probe changed identity; inspect it before continuing")
        if raw.get("state") == "running":
            reader.change(["stop", identifier])
        reader.change(["rm", identifier])
    return {"image": reference, "imageId": metadata["id"], "ledger": expected, **({"loggingDefaults": defaults} if defaults is not None else {})}
