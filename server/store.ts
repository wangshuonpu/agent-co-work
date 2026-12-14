import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';

export const id = () => randomUUID();
export const now = () => new Date().toISOString();

const createReviews = `CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(id), attempt INTEGER NOT NULL,
  artifact_version INTEGER NOT NULL, reviewer_id TEXT NOT NULL REFERENCES people(id), reviewer_name TEXT NOT NULL,
  decision TEXT NOT NULL, feedback TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(step_id, attempt, reviewer_id)
);`;

export class Problem extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL UNIQUE, role TEXT NOT NULL
      );
      INSERT OR IGNORE INTO people VALUES ('varsha', 'varsha', 'admin'), ('siena', 'siena', 'member');
      CREATE TABLE IF NOT EXISTS identities (
        token TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES people(id), created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS accounts (
        person_id TEXT PRIMARY KEY REFERENCES people(id), password_hash TEXT NOT NULL, salt TEXT NOT NULL, disabled_at TEXT,
        username TEXT COLLATE NOCASE
      );
      CREATE TABLE IF NOT EXISTS account_invites (
        person_id TEXT PRIMARY KEY REFERENCES people(id), token_hash TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_registration_invites (
        token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_sessions (
        token_hash TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES accounts(person_id), expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS account_sessions_person ON account_sessions(person_id);
      CREATE TABLE IF NOT EXISTS runner_devices (
        id TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES accounts(person_id), name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS runner_devices_person ON runner_devices(person_id);
      CREATE TABLE IF NOT EXISTS runner_device_rooms (
        device_id TEXT NOT NULL REFERENCES runner_devices(id), room_id TEXT NOT NULL REFERENCES rooms(id),
        PRIMARY KEY(device_id, room_id)
      );

      CREATE TABLE IF NOT EXISTS skill_versions (
        id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, workflow TEXT, PRIMARY KEY (id, version)
      );
      CREATE TABLE IF NOT EXISTS tool_versions (
        id TEXT NOT NULL, version INTEGER NOT NULL, config TEXT NOT NULL, PRIMARY KEY (id, version)
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, current_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_versions (
        agent_id TEXT NOT NULL REFERENCES agents(id), version INTEGER NOT NULL, config TEXT NOT NULL,
        PRIMARY KEY (agent_id, version)
      );
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY, current_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS team_versions (
        team_id TEXT NOT NULL REFERENCES teams(id), version INTEGER NOT NULL, config TEXT NOT NULL,
        PRIMARY KEY (team_id, version)
      );
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, team_name TEXT NOT NULL, team_version INTEGER NOT NULL,
        team_config TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_people (
        room_id TEXT NOT NULL REFERENCES rooms(id), person_id TEXT NOT NULL REFERENCES people(id),
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (room_id, person_id)
      );
      CREATE TABLE IF NOT EXISTS room_roles (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
        name TEXT NOT NULL COLLATE NOCASE, description TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        UNIQUE(room_id, name), UNIQUE(room_id, id)
      );
      CREATE TABLE IF NOT EXISTS room_role_members (
        room_id TEXT NOT NULL, role_id TEXT NOT NULL, person_id TEXT NOT NULL,
        PRIMARY KEY (room_id, role_id, person_id),
        FOREIGN KEY (room_id, role_id) REFERENCES room_roles(room_id, id) ON DELETE CASCADE,
        FOREIGN KEY (room_id, person_id) REFERENCES room_people(room_id, person_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS room_agents (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), role TEXT NOT NULL,
        definition_id TEXT NOT NULL REFERENCES agents(id), version INTEGER NOT NULL, config TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_lead_per_room ON room_agents(room_id) WHERE role = 'lead';

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, room_id TEXT NOT NULL REFERENCES rooms(id),
        author_type TEXT NOT NULL, author_id TEXT, author_name TEXT NOT NULL, text TEXT NOT NULL, target_id TEXT,
        reply_id TEXT, plan_id TEXT, client_key TEXT, created_at TEXT NOT NULL, review_request TEXT, mention_ids TEXT,
        UNIQUE (room_id, author_id, client_key)
      );
      CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, seq);
      CREATE TABLE IF NOT EXISTS message_mentions (
        room_id TEXT NOT NULL REFERENCES rooms(id),
        message_seq INTEGER NOT NULL,
        message_id TEXT NOT NULL REFERENCES messages(id),
        person_id TEXT NOT NULL REFERENCES people(id),
        PRIMARY KEY (message_id, person_id)
      );
      CREATE INDEX IF NOT EXISTS message_mentions_person ON message_mentions(person_id, room_id, message_seq);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id)
      );
      CREATE INDEX IF NOT EXISTS events_room ON events(room_id, seq);

      CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), name TEXT NOT NULL, kind TEXT NOT NULL,
        current_version INTEGER NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS resource_versions (
        resource_id TEXT NOT NULL REFERENCES resources(id), version INTEGER NOT NULL, mime TEXT NOT NULL,
        content BLOB NOT NULL, author_name TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(resource_id, version)
      );

      CREATE INDEX IF NOT EXISTS resources_room ON resources(room_id);
      CREATE INDEX IF NOT EXISTS room_people_person ON room_people(person_id, room_id);
      CREATE TABLE IF NOT EXISTS personal_files (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES people(id), current_version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS personal_files_owner ON personal_files(owner_id);
      CREATE TABLE IF NOT EXISTS personal_file_versions (
        file_id TEXT NOT NULL REFERENCES personal_files(id) ON DELETE CASCADE, version INTEGER NOT NULL,
        name TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(file_id, version)
      );

      CREATE TABLE IF NOT EXISTS team_resources (
        id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), current_version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS team_resources_team ON team_resources(team_id);
      CREATE TABLE IF NOT EXISTS team_resource_versions (
        resource_id TEXT NOT NULL REFERENCES team_resources(id), version INTEGER NOT NULL, name TEXT NOT NULL,
        description TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL, author_name TEXT NOT NULL,
        created_at TEXT NOT NULL, PRIMARY KEY (resource_id, version)
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, version INTEGER NOT NULL,
        source_plan_id TEXT, suggested_scope TEXT, suggested_agent_id TEXT, source_memory_id TEXT, source_version INTEGER,
        UNIQUE(scope, owner, source_memory_id, source_version)
      );
      CREATE INDEX IF NOT EXISTS memories_owner ON memories(scope, owner);
      CREATE TABLE IF NOT EXISTS memory_versions (
        memory_id TEXT NOT NULL REFERENCES memories(id), version INTEGER NOT NULL, title TEXT NOT NULL,
        content TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (memory_id, version)
      );
      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), title TEXT NOT NULL, goal TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, workflow_refs TEXT
      );
      CREATE TABLE IF NOT EXISTS steps (
        id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id), step_key TEXT NOT NULL, ordinal INTEGER NOT NULL,
        config TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, artifact_id TEXT REFERENCES resources(id),
        artifact_version INTEGER, error TEXT, UNIQUE(plan_id, step_key)
      );
      CREATE INDEX IF NOT EXISTS steps_plan ON steps(plan_id, ordinal);
      ${createReviews}

      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        room_id TEXT NOT NULL REFERENCES rooms(id), kind TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES room_agents(id), message_id TEXT, step_id TEXT REFERENCES steps(id), attempt INTEGER,
        forwarded INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error TEXT,
        UNIQUE(message_id, agent_id), UNIQUE(step_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS queued_jobs ON jobs(status, seq);
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), room_id TEXT NOT NULL REFERENCES rooms(id),
        attempt INTEGER NOT NULL, runtime TEXT, model TEXT, status TEXT NOT NULL,
        started_at TEXT NOT NULL, finished_at TEXT, timeout_ms INTEGER NOT NULL, idle_timeout_ms INTEGER, error TEXT,
        phase TEXT NOT NULL, export_status TEXT NOT NULL DEFAULT 'disabled', trace_url TEXT, export_error TEXT,
        trace_input TEXT, trace_output TEXT,
        UNIQUE(job_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS agent_runs_room ON agent_runs(room_id, started_at DESC);
      CREATE TABLE IF NOT EXISTS agent_run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES agent_runs(id),
        kind TEXT NOT NULL, detail TEXT NOT NULL, trace TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_run_events_run ON agent_run_events(run_id, id);
    `);
    this.transaction(() => {
      if (!this.one("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'username'")) {
        this.db.exec(`ALTER TABLE accounts ADD COLUMN username TEXT COLLATE NOCASE;
          UPDATE accounts SET username = (SELECT name FROM people WHERE people.id = accounts.person_id);`);
      }
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS accounts_username ON accounts(username)');
      if (!this.one("SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'owner_id'")) {
        this.db.exec(`ALTER TABLE rooms ADD COLUMN owner_id TEXT REFERENCES people(id);
          UPDATE rooms SET owner_id = (SELECT person_id FROM room_people WHERE room_id = rooms.id ORDER BY rowid LIMIT 1)`);
      }
      const messageColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(messages)').map(({ name }) => name));
      if (!messageColumns.has('attachments')) this.db.exec('ALTER TABLE messages ADD COLUMN attachments TEXT');
      if (!this.all<{ name: string }>('PRAGMA table_info(resource_versions)').some(({ name }) => name === 'name')) {
        this.db.exec(`ALTER TABLE resource_versions ADD COLUMN name TEXT;
          UPDATE resource_versions SET name = (SELECT name FROM resources WHERE id = resource_id)`);
      }
      if (!messageColumns.has('review_request')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN review_request TEXT');
      }
      if (!messageColumns.has('mention_ids')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN mention_ids TEXT');
      }
      if (!this.all<{ name: string }>('PRAGMA table_info(room_people)').some(({ name }) => name === 'last_read_seq')) {
        this.db.exec('ALTER TABLE room_people ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0');
        this.db.exec(`UPDATE room_people SET last_read_seq = COALESCE(
          (SELECT MAX(seq) FROM messages WHERE messages.room_id = room_people.room_id), 0
        )`);
      }
      if (!this.all<{ name: string }>('PRAGMA table_info(skill_versions)').some(({ name }) => name === 'workflow')) {
        this.db.exec('ALTER TABLE skill_versions ADD COLUMN workflow TEXT');
      }
      if (!this.all<{ name: string }>('PRAGMA table_info(plans)').some(({ name }) => name === 'workflow_refs')) {
        this.db.exec('ALTER TABLE plans ADD COLUMN workflow_refs TEXT');
      }
      const planColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(plans)').map(({ name }) => name));
      for (const column of ['deleted_at', 'archived_at']) {
        if (!planColumns.has(column)) this.db.exec(`ALTER TABLE plans ADD COLUMN ${column} TEXT`);
      }
      for (const table of ['rooms', 'resources'] as const) {
        if (!this.all<{ name: string }>(`PRAGMA table_info(${table})`).some(({ name }) => name === 'deleted_at')) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN deleted_at TEXT`);
        }
      }
      const jobColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(jobs)').map(({ name }) => name));
      for (const column of ['runner_id', 'lease_until']) {
        if (!jobColumns.has(column)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${column} TEXT`);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS jobs_runner ON jobs(runner_id, status, lease_until)');
      const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(agent_runs)').map(({ name }) => name));
      if (!columns.has('agent_version')) this.db.exec('ALTER TABLE agent_runs ADD COLUMN agent_version INTEGER');
      if (!columns.has('export_error')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN export_error TEXT');
      }
      if (!columns.has('idle_timeout_ms')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN idle_timeout_ms INTEGER');
      }
      if (!columns.has('trace_input')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN trace_input TEXT');
      }
      if (!columns.has('trace_output')) {
        this.db.exec('ALTER TABLE agent_runs ADD COLUMN trace_output TEXT');
      }
      const eventColumns = new Set(this.all<{ name: string }>('PRAGMA table_info(agent_run_events)').map(({ name }) => name));
      if (!eventColumns.has('trace')) {
        this.db.exec('ALTER TABLE agent_run_events ADD COLUMN trace TEXT');
      }
      if (!this.all<{ name: string }>('PRAGMA table_info(plans)').some(({ name }) => name === 'version')) {
        this.db.exec('ALTER TABLE plans ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
      }
      const multiReviewer = this.one(`SELECT 1 FROM pragma_index_list('reviews') AS i
        JOIN pragma_index_info(i.name) AS c WHERE i.origin = 'u' AND c.name = 'reviewer_id'`);
      if (!multiReviewer) {
        this.db.exec(`ALTER TABLE reviews RENAME TO reviews_legacy;
          ${createReviews}
          INSERT INTO reviews SELECT * FROM reviews_legacy;
          DROP TABLE reviews_legacy;`);
      }
    });
  }

  one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
