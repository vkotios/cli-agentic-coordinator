// The Foreman's SQLite store (DESIGN.md D2): a local file in the orch state root, never on a
// network share. Built-in `node:sqlite`; every multi-statement change runs in one
// transaction, and every state change appends an `events` row in the same transaction, so
// the audit trail can never disagree with the table.
//
// Run evidence stays in orch's own run folders; this database holds only what the Foreman
// decides: items, dependencies, goals, checks, settings and the audit log.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { OrchError } from '../errors.mjs';
import { TRANSITIONS, PRIORITIES, isProjectId, isItemId, STATES, PARK_TAGS, sha256Hex, LIVE_PLAN_STATES, isLivePlanState, DELIVERING_PLAN_STATES } from './schema.mjs';
import { decideNext } from './review-decision.mjs';
import { decideAttempt } from './review-attempt.mjs';
import { renderCorrectionContract } from './review-contract.mjs';
import { gitSafe } from './git.mjs';
import { verifyRestoredSnapshot } from './review-restore.mjs';
import { loadConfig } from '../config.mjs';

export const SCHEMA_VERSION = 8;
const QUEUE_REVIEW = Symbol('queueReview');
const OVERRIDE_REVIEW = Symbol('overrideReview');

const MIGRATIONS = [
  // 1
  `
  CREATE TABLE projects(
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE goals(
    id TEXT NOT NULL,
    project TEXT NOT NULL REFERENCES projects(id),
    text TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('proposed','approved','retired')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(project, id)
  );
  CREATE TABLE items(
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL REFERENCES projects(id),
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    domain TEXT NOT NULL,
    goal_ref TEXT,
    priority TEXT NOT NULL,
    latency TEXT NOT NULL,
    size TEXT NOT NULL,
    capability TEXT,
    review TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    state TEXT NOT NULL,
    park_tag TEXT,
    park_reason TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    wp TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX items_state ON items(state, priority, created_at);
  CREATE INDEX items_project ON items(project, state);
  CREATE TABLE deps(
    item TEXT NOT NULL REFERENCES items(id),
    depends_on TEXT NOT NULL REFERENCES items(id),
    PRIMARY KEY(item, depends_on)
  );
  CREATE TABLE events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    item TEXT,
    run TEXT,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    data_json TEXT
  );
  CREATE INDEX events_item ON events(item, seq);
  CREATE TABLE checks(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item TEXT NOT NULL REFERENCES items(id),
    run TEXT NOT NULL,
    tier INTEGER NOT NULL CHECK(tier IN (1,2)),
    at TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','done')),
    signals_json TEXT,
    verdict TEXT,
    reason TEXT,
    executor TEXT,
    packet_path TEXT
  );
  CREATE INDEX checks_item ON checks(item, id);
  CREATE TABLE settings(
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    at TEXT NOT NULL
  );
  CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 2: one row per launch attempt, written BEFORE any side effect so a crash leaves evidence.
  `
  CREATE TABLE runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item TEXT NOT NULL REFERENCES items(id),
    attempt INTEGER NOT NULL,
    wp TEXT NOT NULL,
    slice TEXT NOT NULL,
    worktree TEXT,
    run_id TEXT,
    route_json TEXT,
    state TEXT NOT NULL CHECK(state IN ('preparing','running','finished','abandoned')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    result_json TEXT
  );
  CREATE INDEX runs_item ON runs(item, id);
  `,
  // 3: a verdict is applied exactly once; an off-track verdict may name the park tag.
  `
  ALTER TABLE checks ADD COLUMN applied INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE checks ADD COLUMN tag TEXT;
  `,
  // 4: a per-project setup command ({argv, timeout_s} as JSON), run once in each fresh worktree before the worker.
  `
  ALTER TABLE projects ADD COLUMN setup_json TEXT;
  `,
  // 5: review history remains separate from worker runs and survives manual requeue.
  `
  ALTER TABLE items ADD COLUMN failed_reviews INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE items ADD COLUMN improvement_rounds INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE items ADD COLUMN phase TEXT NOT NULL DEFAULT 'local';
  ALTER TABLE items ADD COLUMN carry TEXT;
  ALTER TABLE items ADD COLUMN cloud_runs INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE items ADD COLUMN waiting_for TEXT;
  CREATE TABLE reviews(
    id INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL REFERENCES items(id),
    round INTEGER NOT NULL, attempt INTEGER NOT NULL, run_id TEXT NOT NULL, run_row_id INTEGER NOT NULL REFERENCES runs(id),
    phase TEXT NOT NULL, state TEXT NOT NULL, snapshot TEXT NOT NULL, snapshot_tree TEXT NOT NULL, claim_token TEXT NOT NULL,
    baseline TEXT NOT NULL, nonce TEXT NOT NULL, review_id TEXT, reviewer_cli TEXT, reviewer_model TEXT,
    reviewer_identity_source TEXT NOT NULL DEFAULT 'unknown' CHECK(reviewer_identity_source IN ('runtime-reported','self-reported','unknown')),
    outcome TEXT, containment TEXT, verdict TEXT, findings_json TEXT, followups_json TEXT, contract_json TEXT,
    started_at TEXT NOT NULL, ended_at TEXT, UNIQUE(item, round)
  );
  CREATE TABLE validations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL REFERENCES items(id), round INTEGER NOT NULL,
    snapshot TEXT NOT NULL, claim_token TEXT NOT NULL, finding_ref TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('confirmed','refuted','unverifiable')), note TEXT, actor TEXT NOT NULL, at TEXT NOT NULL
  );
  `,
  // 6: operator-authored project learnings, with an explicit source and guard.
  `
  CREATE TABLE learnings(
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL REFERENCES projects(id),
    trigger TEXT NOT NULL, lesson TEXT NOT NULL, guard TEXT NOT NULL,
    promoted INTEGER NOT NULL DEFAULT 0, source_item TEXT NOT NULL REFERENCES items(id),
    source_round INTEGER, actor TEXT NOT NULL, at TEXT NOT NULL,
    UNIQUE(project, trigger, lesson)
  );
  CREATE INDEX learnings_project ON learnings(project, id DESC);
  `,
  // 7: plan batches (plans table), goal text hashes with a 'met' state, and per-item plan
  // binding plus an explicit out-of-scope list. The goals table is rebuilt because SQLite
  // cannot alter a CHECK constraint; existing rows keep their status and gain a text hash.
  // Idempotent: a database downgraded for testing may already carry the v7 tables/columns.
  (store) => {
    const db = store.db;
    const itemCols = new Set(db.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
    const goalCols = new Set(db.prepare('PRAGMA table_info(goals)').all().map((c) => c.name));
    db.exec(`
    CREATE TABLE IF NOT EXISTS plans(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(id),
      goal TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('proposed','approved','superseded')),
      actor TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS plans_project_goal ON plans(project, goal, state);
    `);
    if (!itemCols.has('plan_id')) db.exec('ALTER TABLE items ADD COLUMN plan_id TEXT;');
    if (!itemCols.has('out_of_scope_json')) db.exec('ALTER TABLE items ADD COLUMN out_of_scope_json TEXT;');
    if (!goalCols.has('text_sha256')) {
      db.exec(`
      CREATE TABLE goals_v7(
        id TEXT NOT NULL,
        project TEXT NOT NULL REFERENCES projects(id),
        text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('proposed','approved','retired','met')),
        text_sha256 TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project, id)
      );
      INSERT INTO goals_v7(id, project, text, status, text_sha256, created_at, updated_at)
        SELECT id, project, text, status, NULL, created_at, updated_at FROM goals;
      DROP TABLE goals;
      ALTER TABLE goals_v7 RENAME TO goals;
      `);
    }
    for (const row of db.prepare('SELECT project, id, text, text_sha256 FROM goals').all()) {
      if (!row.text_sha256) db.prepare('UPDATE goals SET text_sha256 = ? WHERE project = ? AND id = ?').run(sha256Hex(row.text), row.project, row.id);
    }
  },
  // 8: plan delivery foundations (L1). The plans table is rebuilt because SQLite cannot
  // alter a CHECK constraint; the rebuild triggers when the stored CREATE statement is
  // missing any of the five new plan states, and it copies every column the old table has
  // (so delivery columns already populated are never lost). The deliveries table is the
  // crash-safety record for ref moves.
  // Idempotent: a database downgraded for testing may already carry the v8 tables/columns.
  (store) => {
    const db = store.db;
    const plansSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plans'").get()?.sql ?? '';
    const oldCols = new Set(db.prepare('PRAGMA table_info(plans)').all().map((c) => c.name));
    const deliveryCols = ['branch', 'base', 'base_sha', 'pr_number', 'head_sha', 'updated_at'];
    const rebuild = !['integrating', 'plan-review', 'pr-open', 'merged', 'failed'].every((state) => plansSql.includes(`'${state}'`));
    // A downgraded database may still carry delivery rows that reference plans; with
    // foreign keys on, dropping plans would fail, so the deliveries table is set aside
    // (rows preserved) around the plans rebuild and restored afterwards.
    const hasDeliveries = !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'deliveries'").get();
    if (rebuild && hasDeliveries) {
      db.exec(`
      CREATE TABLE deliveries_migrate(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id TEXT NOT NULL,
        item TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('plan-branch','integrate','push','pr')),
        state TEXT NOT NULL CHECK(state IN ('preparing','done','failed','abandoned')),
        before_sha TEXT,
        target_sha TEXT,
        data_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO deliveries_migrate(id, plan_id, item, kind, state, before_sha, target_sha, data_json, created_at, updated_at)
        SELECT id, plan_id, item, kind, state, before_sha, target_sha, data_json, created_at, updated_at FROM deliveries;
      DROP TABLE deliveries;
      `);
    }
    if (rebuild) {
      db.exec(`
      CREATE TABLE plans_v8(
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL REFERENCES projects(id),
        goal TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('proposed','approved','superseded','integrating','plan-review','pr-open','merged','failed')),
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        branch TEXT,
        base TEXT,
        base_sha TEXT,
        pr_number INTEGER,
        head_sha TEXT,
        updated_at TEXT
      );
      INSERT INTO plans_v8(id, project, goal, sha256, state, actor, at, branch, base, base_sha, pr_number, head_sha, updated_at)
        SELECT id, project, goal, sha256, state, actor, at, ${deliveryCols.map((c) => (oldCols.has(c) ? c : 'NULL')).join(', ')} FROM plans;
      DROP TABLE plans;
      ALTER TABLE plans_v8 RENAME TO plans;
      `);
    }
    db.exec('CREATE INDEX IF NOT EXISTS plans_project_goal ON plans(project, goal, state);');
    const planCols = new Set(db.prepare('PRAGMA table_info(plans)').all().map((c) => c.name));
    for (const column of ['branch TEXT', 'base TEXT', 'base_sha TEXT', 'pr_number INTEGER', 'head_sha TEXT', 'updated_at TEXT']) {
      if (!planCols.has(column.split(' ')[0])) db.exec(`ALTER TABLE plans ADD COLUMN ${column};`);
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS deliveries(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_id TEXT NOT NULL REFERENCES plans(id),
      item TEXT REFERENCES items(id),
      kind TEXT NOT NULL CHECK(kind IN ('plan-branch','integrate','push','pr')),
      state TEXT NOT NULL CHECK(state IN ('preparing','done','failed','abandoned')),
      before_sha TEXT,
      target_sha TEXT,
      data_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS deliveries_plan_state ON deliveries(plan_id, state);
    `);
    if (rebuild && hasDeliveries) {
      db.exec(`
      INSERT INTO deliveries(id, plan_id, item, kind, state, before_sha, target_sha, data_json, created_at, updated_at)
        SELECT id, plan_id, item, kind, state, before_sha, target_sha, data_json, created_at, updated_at FROM deliveries_migrate;
      DROP TABLE deliveries_migrate;
      `);
    }
  },
];

const PRIORITY_RANK = Object.fromEntries(PRIORITIES.map((p, i) => [p, i]));
/** The kinds of ref move a delivery row records. */
const DELIVERY_KINDS = ['plan-branch', 'integrate', 'push', 'pr'];

export function foremanDir(stateRoot) {
  return path.join(stateRoot, 'foreman');
}

const nowIso = () => new Date().toISOString();

function rowProject(row) {
  if (!row) return null;
  const { setup_json: setup, ...rest } = row;
  return { ...rest, paused: !!rest.paused, setup: setup ? JSON.parse(setup) : null };
}

function rowItem(row) {
  if (!row) return null;
  const { spec_json: spec, out_of_scope_json: outOfScope, ...rest } = row;
  return { ...rest, paused: !!rest.paused, spec: JSON.parse(spec), out_of_scope: outOfScope ? JSON.parse(outOfScope) : [] };
}

const normalizeFindingText = (value) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
/** Deterministic fingerprint for a finding beyond its reviewer-local id: path
 * plus normalized category, line and claim. Null when the finding carries no
 * claim, because path alone cannot tell two defects in one file apart. */
function secondaryFindingKey(finding) {
  const path = typeof finding?.path === 'string' ? finding.path : '';
  const claim = normalizeFindingText(finding?.claim);
  if (!path || !claim) return null;
  return [path, normalizeFindingText(finding?.category), finding?.line == null ? '' : String(finding.line), claim].join('\n');
}
/** Match a current blocking finding against earlier findings evidence. Sequential
 * reviewers number findings locally (`F1`, `F2`, ...), so the reviewer-local id
 * is only trusted when the fingerprint agrees (or when either side carries no
 * claim to compare, as stored legacy evidence may not). Otherwise a renumbered
 * defect matches on its fingerprint, while a genuinely new defect that happens
 * to be labelled `F1` on the same file never aliases the old one. A fingerprint
 * match must be unique among the earlier findings. */
export function matchPriorFinding(previousEvidence, finding) {
  if (!Array.isArray(previousEvidence)) return null;
  const samePath = previousEvidence.filter(p => p?.path === finding?.path);
  const direct = samePath.find(p => p?.id === finding?.id);
  const fingerprint = secondaryFindingKey(finding);
  if (direct) {
    const priorFingerprint = secondaryFindingKey(direct);
    if (!fingerprint || !priorFingerprint || priorFingerprint === fingerprint) return direct;
  }
  if (!fingerprint) return null;
  const matches = samePath.filter(p => p !== direct && secondaryFindingKey(p) === fingerprint);
  return matches.length === 1 ? matches[0] : null;
}

export class Store {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
    this.depth = 0;
    /** True only while completeIntegration runs its own transition to integrated. */
    this.integrating = false;
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      this.migrate();
    } catch (error) {
      this.db.close(); // a refused database must not stay locked
      throw error;
    }
  }

  static open(stateRoot) {
    const dir = foremanDir(stateRoot);
    fs.mkdirSync(dir, { recursive: true });
    return new Store(path.join(dir, 'foreman.db'));
  }

  /**
   * Open an EXISTING Foreman database read-only, for inspection (`orch session-brief`):
   * no directory is created, the journal mode is not set and nothing is migrated. A
   * database whose schema version differs from this orch is refused, never upgraded.
   * Only read methods may be called on the result.
   * @param {string} stateRoot
   * @returns {Store}
   */
  static openReadOnly(stateRoot) {
    const file = path.join(foremanDir(stateRoot), 'foreman.db');
    if (!fs.existsSync(file)) throw new OrchError(`no Foreman database at ${file}`, 'foreman-no-db');
    /** @type {Store} */
    const store = Object.create(Store.prototype);
    store.file = file;
    store.depth = 0;
    store.integrating = false;
    store.db = new DatabaseSync(file, { readOnly: true });
    try {
      store.db.exec('PRAGMA busy_timeout = 5000');
      const version = store.q('PRAGMA user_version').get().user_version;
      if (version !== SCHEMA_VERSION) throw new OrchError(`the Foreman database is schema version ${version}; this orch reads version ${SCHEMA_VERSION} and does not migrate it here`, 'foreman-db-version');
    } catch (error) {
      store.db.close();
      throw error;
    }
    return store;
  }

  close() {
    this.db.close();
  }

  /** A prepared statement whose rows are plain objects (node:sqlite types them loosely). */
  q(sql) {
    return /** @type {{get: (...a: any[]) => any, all: (...a: any[]) => any[], run: (...a: any[]) => any}} */ (this.db.prepare(sql));
  }

  migrate() {
    const current = this.q('PRAGMA user_version').get().user_version;
    if (current > SCHEMA_VERSION) {
      throw new OrchError(`the Foreman database is version ${current}, newer than this orch (${SCHEMA_VERSION}); refusing to open it`, 'foreman-db-newer');
    }
    for (let v = current; v < SCHEMA_VERSION; v++) {
      this.tx(() => {
        const step = MIGRATIONS[v];
        if (typeof step === 'function') step(this);
        else this.db.exec(step);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  /**
   * Run `fn` in one immediate transaction; roll back on any throw. Calls nest: an inner `tx`
   * joins the outer one, so a method built from other methods is still one atomic change.
   */
  tx(fn) {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* the original error is the one to report */ }
      throw error;
    } finally {
      this.depth = 0;
    }
  }

  // ---- events ------------------------------------------------------------------------

  event(kind, { item = null, run = null, actor, data = null }) {
    if (!actor) throw new OrchError('an event needs an actor', 'foreman-actor');
    const info = this
      .q('INSERT INTO events(at, item, run, kind, actor, data_json) VALUES (?,?,?,?,?,?)')
      .run(nowIso(), item, run, kind, actor, data === null ? null : JSON.stringify(data));
    return Number(info.lastInsertRowid);
  }

  /** @param {{item?: string, after?: number, limit?: number}} [param0] */
  events({ item, after = 0, limit = 200 } = {}) {
    const rows = item
      ? this.q('SELECT * FROM events WHERE item = ? AND seq > ? ORDER BY seq LIMIT ?').all(item, after, limit)
      : this.q('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(after, limit);
    return rows.map((r) => ({ ...r, data: r.data_json ? JSON.parse(r.data_json) : null, data_json: undefined }));
  }

  // ---- projects and goals ------------------------------------------------------------

  addProject({ id, repo, defaultBranch, setup = null }, actor) {
    if (!isProjectId(id)) throw new OrchError(`invalid project id "${id}"`, 'foreman-bad-project');
    return this.tx(() => {
      if (this.getProject(id)) throw new OrchError(`project ${id} is already registered`, 'foreman-project-exists');
      this.q('INSERT INTO projects(id, repo, default_branch, setup_json, created_at) VALUES (?,?,?,?,?)').run(id, repo, defaultBranch, setup ? JSON.stringify(setup) : null, nowIso());
      this.event('project-added', { actor, data: { id, repo, default_branch: defaultBranch, setup } });
      return this.getProject(id);
    });
  }

  getProject(id) {
    return rowProject(this.q('SELECT * FROM projects WHERE id = ?').get(id));
  }

  listProjects() {
    return this.q('SELECT * FROM projects ORDER BY id').all().map(rowProject);
  }

  /** Set (`{argv, timeout_s}`) or clear (null) a project's setup command. Applies to runs that start afterwards. */
  setProjectSetup(id, setup, actor) {
    return this.tx(() => {
      const before = this.getProject(id);
      if (!before) throw new OrchError(`no such project: ${id}`, 'foreman-no-project');
      this.q('UPDATE projects SET setup_json = ? WHERE id = ?').run(setup ? JSON.stringify(setup) : null, id);
      this.event('project-setup-changed', { actor, data: { id, from: before.setup, to: setup } });
      return this.getProject(id);
    });
  }

  setProjectPaused(id, paused, actor) {
    return this.tx(() => {
      if (!this.getProject(id)) throw new OrchError(`no such project: ${id}`, 'foreman-no-project');
      this.q('UPDATE projects SET paused = ? WHERE id = ?').run(paused ? 1 : 0, id);
      this.event(paused ? 'project-paused' : 'project-resumed', { actor, data: { id } });
      return this.getProject(id);
    });
  }

  ensureGoal(project, id, actor, text = null) {
    const existing = this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(project, id);
    if (existing) return existing;
    const at = nowIso();
    const goalText = text ?? id;
    this.q("INSERT INTO goals(id, project, text, status, text_sha256, created_at, updated_at) VALUES (?,?,?,'proposed',?,?,?)").run(id, project, goalText, sha256Hex(goalText), at, at);
    this.event('goal-proposed', { actor, data: { id, project } });
    return this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(project, id);
  }

  /**
   * Set a goal's status, optionally with new text. The text's sha256 is always recorded; when
   * the text of an approved goal changes, the approval no longer matches the content and the
   * goal returns to 'proposed'.
   */
  setGoalStatus(project, id, status, actor, text) {
    if (!['proposed', 'approved', 'retired'].includes(status)) throw new OrchError(`invalid goal status ${status}`, 'foreman-bad-goal');
    return this.tx(() => {
      const goal = this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(project, id);
      if (!goal) throw new OrchError(`no such goal: ${project}/${id}`, 'foreman-no-goal');
      const newText = text ?? goal.text;
      const newHash = sha256Hex(newText);
      const oldHash = goal.text_sha256 ?? sha256Hex(goal.text);
      let effective = status;
      if (newHash !== oldHash && goal.status === 'approved' && status === 'approved') effective = 'proposed';
      if (newHash !== oldHash) {
        this.assertNoDeliveringPlan(project, id, 'changing the goal text');
        // Invalidate previously proposed or approved plans whenever goal text changes so
        // approving or re-approving the goal never dispatches a plan tied to prior goal text.
        const superseded = this.q("SELECT id FROM plans WHERE project = ? AND goal = ? AND state IN ('proposed', 'approved')").all(project, id);
        if (superseded.length) {
          this.q("UPDATE plans SET state = 'superseded' WHERE project = ? AND goal = ? AND state IN ('proposed', 'approved')").run(project, id);
          for (const row of superseded) {
            this.event('plan-superseded', { actor, data: { plan: row.id, project, goal: id, reason: 'goal text changed' } });
          }
        }
      }
      this.q('UPDATE goals SET status = ?, text = ?, text_sha256 = ?, updated_at = ? WHERE project = ? AND id = ?').run(effective, newText, newHash, nowIso(), project, id);
      this.event(`goal-${effective}`, { actor, data: { id, project, ...(newHash !== oldHash ? { text_changed: true, text_sha256: newHash } : {}) } });
      return this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(project, id);
    });
  }

  listGoals(project) {
    return project
      ? this.q('SELECT * FROM goals WHERE project = ? ORDER BY id').all(project)
      : this.q('SELECT * FROM goals ORDER BY project, id').all();
  }

  /** Exact per-(project, goal) progress counts across all items (no pagination cap). */
  goalProgress() {
    const rows = this.q(
      `SELECT project, goal_ref AS goal, COUNT(*) AS total,
              SUM(CASE WHEN state IN ('done', 'archived', 'integrated') THEN 1 ELSE 0 END) AS done
       FROM items
       WHERE goal_ref IS NOT NULL
       GROUP BY project, goal_ref`,
    ).all();
    /** @type {Map<string, {done: number, total: number}>} */
    const map = new Map();
    for (const r of rows) {
      map.set(`${r.project}/${r.goal}`, { done: Number(r.done || 0), total: Number(r.total || 0) });
    }
    return map;
  }

  // ---- items -------------------------------------------------------------------------

  /** Insert a validated item. Dependencies must exist, belong to the project and form no cycle. */
  insertItem(item, actor, planId = null) {
    return this.tx(() => {
      const project = this.getProject(item.project);
      if (!project) throw new OrchError(`project ${item.project} is not registered (orch foreman project add ...)`, 'foreman-no-project');
      for (const dep of item.depends_on) {
        const row = this.q('SELECT project FROM items WHERE id = ?').get(dep);
        if (!row) throw new OrchError(`depends_on: no such item ${dep}`, 'foreman-no-dependency');
        if (row.project !== item.project) throw new OrchError(`depends_on: ${dep} belongs to another project`, 'foreman-cross-project');
      }
      const seq = Number(this.q('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM items WHERE project = ?').get(item.project).n);
      const id = `${item.project}-${String(seq).padStart(4, '0')}`;
      this._insertItemRow(item, id, seq, planId, actor);
      for (const dep of item.depends_on) this.q('INSERT INTO deps(item, depends_on) VALUES (?,?)').run(id, dep);
      return this.getItem(id);
    });
  }

  /** Insert one item row (no deps rows); the caller assigns the id and writes the deps. */
  _insertItemRow(item, id, seq, planId, actor) {
    if (item.goal_ref) {
      const goal = this.ensureGoal(item.project, item.goal_ref, actor);
      if (goal?.status === 'met') throw new OrchError(`goal ${item.project}/${item.goal_ref} is already met; reopen it before adding items`, 'foreman-goal-met');
    }
    const unmet = item.depends_on.filter((dep) => !this.dependencySatisfied(this.q('SELECT * FROM items WHERE id = ?').get(dep), planId));
    const state = unmet.length ? 'blocked' : 'ready';
    const at = nowIso();
    const { handoff, notes, out_of_scope: outOfScope, ...rest } = item;
    void rest;
    const outOfScopeList = outOfScope ?? [];
    this
      .q(
        `INSERT INTO items(id, project, seq, title, domain, goal_ref, priority, latency, size, capability, review, spec_json, state, plan_id, out_of_scope_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(id, item.project, seq, item.title, item.domain, item.goal_ref, item.priority, item.latency, item.size, item.capability, item.review,
        JSON.stringify({ allowlist: item.allowlist, acceptance: item.acceptance, context_budget: item.context_budget, route: item.route, handoff, notes, ...(item.class !== undefined ? { class: item.class } : {}), ...(item.task ? { task: item.task } : {}), ...(outOfScopeList.length ? { out_of_scope: outOfScopeList } : {}) }),
        state, planId, outOfScopeList.length ? JSON.stringify(outOfScopeList) : null, at, at);
    this.event('item-enqueued', { item: id, actor, data: { priority: item.priority, state, depends_on: item.depends_on, goal_ref: item.goal_ref, ...(planId ? { plan: planId } : {}) } });
  }

  // ---- plans ---------------------------------------------------------------------------

  getPlan(id) {
    return this.q('SELECT * FROM plans WHERE id = ?').get(id) ?? null;
  }

  /** @param {{project?: string, goal?: string}} [param0] */
  listPlans({ project, goal } = {}) {
    const where = [];
    const args = [];
    if (project) { where.push('project = ?'); args.push(project); }
    if (goal) { where.push('goal = ?'); args.push(goal); }
    return this.q(`SELECT * FROM plans ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at, id`).all(...args);
  }

  /**
   * Insert a validated plan batch atomically: the goal (created 'proposed' or re-texted),
   * the plans row, every item with its plan binding, and the dependency edges. Local ids are
   * mapped to the assigned item ids. Any failure rolls the whole batch back.
   * @param {{project: string, goal: {id: string, text: string}, items: {localId: string, item: any}[]}} plan
   * @param {string} sha256
   */
  insertPlanBatch(plan, sha256, actor) {
    return this.tx(() => {
      const project = this.getProject(plan.project);
      if (!project) throw new OrchError(`project ${plan.project} is not registered (orch foreman project add ...)`, 'foreman-no-project');
      this.assertNoDeliveringPlan(plan.project, plan.goal.id, 'a replacement plan');
      // The goal exists or is created proposed; changed text re-hashes and un-approves it.
      let goal = this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(plan.project, plan.goal.id);
      let goalTextChanged = false;
      if (!goal) {
        goal = this.ensureGoal(plan.project, plan.goal.id, actor, plan.goal.text);
      } else {
        if (goal.status === 'met') throw new OrchError(`goal ${plan.project}/${plan.goal.id} is already met; reopen it before adding items`, 'foreman-goal-met');
        const newHash = sha256Hex(plan.goal.text);
        const oldHash = goal.text_sha256 ?? sha256Hex(goal.text);
        if (newHash !== oldHash) {
          goalTextChanged = true;
          const status = goal.status === 'approved' ? 'proposed' : goal.status;
          this.q('UPDATE goals SET text = ?, text_sha256 = ?, status = ?, updated_at = ? WHERE project = ? AND id = ?').run(plan.goal.text, newHash, status, nowIso(), plan.project, plan.goal.id);
          this.event(status === 'approved' ? 'goal-proposed' : 'goal-text-changed', { actor, data: { id: plan.goal.id, project: plan.project, status, text_sha256: newHash } });
          goal = this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(plan.project, plan.goal.id);
        }
      }
      // A new plan supersedes prior approved plans, and if goal text changed also proposed ones.
      const statesToSupersede = goalTextChanged ? "('proposed', 'approved')" : "('approved')";
      const superseded = this.q(`SELECT id FROM plans WHERE project = ? AND goal = ? AND state IN ${statesToSupersede}`).all(plan.project, plan.goal.id);
      this.q(`UPDATE plans SET state = 'superseded' WHERE project = ? AND goal = ? AND state IN ${statesToSupersede}`).run(plan.project, plan.goal.id);
      for (const row of superseded) this.event('plan-superseded', { actor, data: { plan: row.id, project: plan.project, goal: plan.goal.id, reason: goalTextChanged ? 'goal text changed' : 'replaced by a new plan' } });
      const planCount = Number(this.q('SELECT COUNT(*) AS n FROM plans WHERE project = ?').get(plan.project).n);
      const planId = `${plan.project}-plan-${String(planCount + 1).padStart(4, '0')}`;
      this.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at) VALUES (?,?,?,?,'proposed',?,?)").run(planId, plan.project, plan.goal.id, sha256, actor, nowIso());
      this.event('plan-submitted', { actor, data: { plan: planId, project: plan.project, goal: plan.goal.id, sha256, items: plan.items.length } });
      // Assign item ids up front so local ids in depends_on can be resolved before the rows exist.
      const baseSeq = Number(this.q('SELECT COALESCE(MAX(seq), 0) AS n FROM items WHERE project = ?').get(plan.project).n);
      /** @type {Record<string, string>} */
      const mapping = {};
      plan.items.forEach((entry, i) => { mapping[entry.localId] = `${plan.project}-${String(baseSeq + i + 1).padStart(4, '0')}`; });
      plan.items.forEach((entry, i) => {
        const item = { ...entry.item, goal_ref: plan.goal.id, depends_on: entry.item.depends_on.map((d) => mapping[d] ?? d) };
        this._insertItemRow(item, mapping[entry.localId], baseSeq + i + 1, planId, actor);
      });
      for (const entry of plan.items) {
        const id = mapping[entry.localId];
        for (const dep of entry.item.depends_on.map((d) => mapping[d] ?? d)) this.q('INSERT INTO deps(item, depends_on) VALUES (?,?)').run(id, dep);
      }
      return { plan: this.getPlan(planId), goal: this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(plan.project, plan.goal.id), mapping, sha256 };
    });
  }

  /** Approve a plan by naming the exact sha256 of its canonical JSON. */
  approvePlan(id, sha256, actor) {
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(id);
      if (!plan) throw new OrchError(`no such plan: ${id}`, 'foreman-no-plan');
      if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) throw new OrchError('plan approval needs the plan sha256 (64 hex characters)', 'foreman-bad-sha');
      if (plan.state !== 'proposed') throw new OrchError(`plan ${id} is ${plan.state}; only a proposed plan can be approved`, 'foreman-plan-state');
      this.assertNoDeliveringPlan(plan.project, plan.goal, 'approving a second plan', id);
      if (plan.sha256 !== sha256.toLowerCase()) throw new OrchError(`sha256 mismatch for plan ${id}: the plan is ${plan.sha256}, not ${sha256.toLowerCase()}`, 'foreman-plan-sha-mismatch');
      this.q("UPDATE plans SET state = 'approved' WHERE id = ?").run(id);
      this.event('plan-approved', { actor, data: { plan: id, project: plan.project, goal: plan.goal, sha256: plan.sha256 } });
      return this.getPlan(id);
    });
  }

  /**
   * Close a goal as 'met' only when every item referencing it is done or archived, or
   * integrated (a live item state: the work is merged but the item is not yet done).
   * Otherwise refuse and list every open item with its state. On
   * success a completion receipt lists each item with its acceptance checks and any
   * recorded snapshot/integration sha.
   */
  closeGoal(project, id, actor) {
    return this.tx(() => {
      const goal = this.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(project, id);
      if (!goal) throw new OrchError(`no such goal: ${project}/${id}`, 'foreman-no-goal');
      const items = this.listItems({ project, limit: 100000 }).filter((i) => i.goal_ref === id);
      const open = items.filter((i) => !['done', 'archived', 'integrated'].includes(i.state));
      if (open.length) {
        const details = open.map((i) => `${i.id} (${i.state})`);
        throw Object.assign(new OrchError(`goal ${project}/${id} still has ${open.length} open item(s): ${details.join(', ')}`, 'foreman-goal-open'), { details });
      }
      if (goal.status !== 'met') {
        this.q("UPDATE goals SET status = 'met', updated_at = ? WHERE project = ? AND id = ?").run(nowIso(), project, id);
        this.event('goal-met', { actor, data: { id, project } });
      }
      const receipt = {
        goal: id,
        project,
        status: 'met',
        at: nowIso(),
        items: items.map((i) => {
          const review = this.q('SELECT snapshot FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(i.id);
          const event = this.q("SELECT data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(i.id);
          let snapshotSha = review?.snapshot ?? null;
          if (!snapshotSha && event?.data_json) { try { snapshotSha = JSON.parse(event.data_json).snapshot_sha ?? null; } catch { /* unavailable */ } }
          return {
            id: i.id,
            state: i.state,
            acceptance: i.spec.acceptance,
            out_of_scope: i.out_of_scope ?? i.spec.out_of_scope ?? [],
            snapshot_sha: snapshotSha,
            checks: this.listChecks({ item: i.id }).map((c) => ({ id: c.id, tier: c.tier, status: c.status, verdict: c.verdict })),
          };
        }),
      };
      this.event('goal-closed', { actor, data: { id, project, items: receipt.items.map((x) => x.id) } });
      return receipt;
    });
  }

  // ---- deliveries ---------------------------------------------------------------------

  /** One delivery row with `data` parsed, or null. */
  getDelivery(id) {
    const row = this.q('SELECT * FROM deliveries WHERE id = ?').get(id);
    return row ? { ...row, data: row.data_json ? JSON.parse(row.data_json) : null, data_json: undefined } : null;
  }

  /**
   * Record the start of a ref move as a `preparing` row before any side effect, so a crash
   * leaves evidence to reconcile against the actual refs. The actor is required (the event
   * needs one). Returns the inserted row with `data` parsed.
   * @param {{plan: string, item?: string|null, kind: string, attempt?: number|null, beforeSha?: string|null, targetSha?: string|null, data?: any, actor: string}} param0
   */
  beginDelivery({ plan, item = null, kind, attempt = null, beforeSha = null, targetSha = null, data = null, actor }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('a delivery needs an actor', 'foreman-actor');
    return this.tx(() => {
      if (!DELIVERY_KINDS.includes(kind)) throw new OrchError(`invalid delivery kind ${kind}`, 'foreman-bad-delivery');
      const planRow = this.getPlan(plan);
      if (!planRow) throw new OrchError(`no such plan: ${plan}`, 'foreman-no-plan');
      if (item !== null && item !== undefined) {
        const row = this.q('SELECT plan_id FROM items WHERE id = ?').get(item);
        if (!row) throw new OrchError(`no such item: ${item}`, 'foreman-no-item');
        if (row.plan_id !== plan) throw new OrchError(`item ${item} does not belong to plan ${plan}`, 'foreman-bad-delivery');
      }
      // L3c seam guard, inside the transaction: an integrate delivery may only begin while
      // the item is integration-pending, whoever calls and whether the item ever was
      // pending before. An item that is not integration-pending right now must not get a
      // new preparing row, or the ref could move for an item the store does not record as
      // pending.
      if (kind === 'integrate') {
        // The plan-live guard closes the abandon-during-the-seam gap inside the
        // transaction: an operator can abandon the plan while the seam runs, and the
        // ref must not move for a plan that is no longer live. Other delivery kinds
        // are unchanged.
        if (!isLivePlanState(planRow.state)) {
          throw new OrchError(`plan ${plan} is ${planRow.state}; only a live plan can take an integrate delivery`, 'foreman-plan-state');
        }
        const pendingRow = item === null || item === undefined ? null : this.q('SELECT state, attempt FROM items WHERE id = ?').get(item);
        const state = pendingRow?.state ?? null;
        if (state !== 'integration-pending') {
          throw new OrchError(`an integrate delivery needs an integration-pending item, but item ${item ?? '(none)'} is ${state ?? 'missing'}`, 'foreman-bad-transition');
        }
        // The attempt guard closes the seam gap inside the transaction: a caller that read
        // the item before an async seam may hold a stale attempt, and a row written against
        // a moved item would record a ref move the store no longer stands behind.
        if (attempt !== null && attempt !== undefined) {
          if (typeof attempt !== 'number' || !Number.isInteger(attempt)) {
            throw new OrchError('a delivery attempt must be an integer', 'foreman-bad-delivery');
          }
          if (pendingRow.attempt !== attempt) {
            throw new OrchError(`an integrate delivery for item ${item} was evaluated at attempt ${attempt}, but the item is at attempt ${pendingRow.attempt}`, 'foreman-bad-transition');
          }
        }
      }
      for (const sha of [beforeSha, targetSha]) {
        if (sha !== null && (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha))) {
          throw new OrchError('a delivery sha must be null or 40 hex characters', 'foreman-bad-delivery');
        }
      }
      // Shas are stored lower-case, so a read-back comparison never depends on the caller's case.
      const before = beforeSha === null ? null : String(beforeSha).toLowerCase();
      const target = targetSha === null ? null : String(targetSha).toLowerCase();
      const at = nowIso();
      const info = this
        .q("INSERT INTO deliveries(plan_id, item, kind, state, before_sha, target_sha, data_json, created_at, updated_at) VALUES (?,?,?,'preparing',?,?,?,?,?)")
        .run(plan, item, kind, before, target, data === null ? null : JSON.stringify(data), at, at);
      const row = this.getDelivery(Number(info.lastInsertRowid));
      this.event('delivery-started', { item: item ?? null, actor, data: { delivery: row.id, plan, kind } });
      return row;
    });
  }

  /**
   * Finish a `preparing` delivery as `done`, `failed` or `abandoned`. Only a preparing row
   * can be finished (a second finish changes nothing and throws). `data`, when not null,
   * replaces the recorded `data_json`.
   * @param {number|string} id
   * @param {string} state
   * @param {any} data null leaves the recorded data_json unchanged
   * @param {string} actor
   */
  finishDelivery(id, state, data, actor) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('a delivery needs an actor', 'foreman-actor');
    if (data === undefined || data === null) data = null;
    return this.tx(() => {
      if (!['done', 'failed', 'abandoned'].includes(state)) throw new OrchError(`invalid delivery state ${state}`, 'foreman-bad-delivery');
      const row = this.q('SELECT * FROM deliveries WHERE id = ?').get(id);
      if (!row) throw new OrchError(`no such delivery: ${id}`, 'foreman-no-delivery');
      if (row.state !== 'preparing') throw new OrchError(`delivery ${id} is ${row.state}; only a preparing delivery can be finished`, 'foreman-delivery-state');
      this.q('UPDATE deliveries SET state = ?, data_json = ?, updated_at = ? WHERE id = ?')
        .run(state, data === null ? row.data_json : JSON.stringify(data), nowIso(), id);
      this.event('delivery-finished', { item: row.item, actor, data: { delivery: Number(id), plan: row.plan_id, kind: row.kind, from: row.state, to: state } });
      return this.getDelivery(Number(id));
    });
  }

  /**
   * Record one finished integration atomically (L3b): the plan head moves from `fromSha` to
   * `toSha` (compare-and-swap on the recorded head), the item becomes `integrated`, the
   * `preparing` integrate delivery becomes `done`, and one `plan-head-advanced` event is
   * written, all in one transaction. Every precondition is checked before anything is
   * written; any refusal throws an OrchError and the transaction rolls back, so nothing
   * changes. The ref itself is moved by the caller (git.mjs advanceRef) before this runs.
   * @param {{plan: string, item: string, delivery: number|string, fromSha: string, toSha: string, actor: string}} param0
   */
  completeIntegration({ plan, item, delivery, fromSha, toSha, actor }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('completing an integration needs an actor', 'foreman-actor');
    return this.tx(() => {
      for (const [name, sha] of [['fromSha', fromSha], ['toSha', toSha]]) {
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
          throw new OrchError(`${name} must be a lower-case 40-hex commit id`, 'foreman-bad-delivery');
        }
      }
      if (fromSha === toSha) throw new OrchError('fromSha and toSha must differ: an integration moves the plan head', 'foreman-bad-delivery');
      const planRow = this.q('SELECT * FROM plans WHERE id = ?').get(plan);
      if (!planRow) throw new OrchError(`no such plan: ${plan}`, 'foreman-no-plan');
      if (!isLivePlanState(planRow.state)) throw new OrchError(`plan ${plan} is ${planRow.state}; only a live plan can be integrated into`, 'foreman-plan-state');
      if (planRow.head_sha !== fromSha) throw new OrchError(`plan ${plan} has head_sha ${planRow.head_sha}, not ${fromSha}`, 'foreman-plan-state');
      const itemRow = this.q('SELECT * FROM items WHERE id = ?').get(item);
      if (!itemRow) throw new OrchError(`no such item: ${item}`, 'foreman-no-item');
      if (itemRow.plan_id !== plan) throw new OrchError(`item ${item} does not belong to plan ${plan}`, 'foreman-bad-delivery');
      if (itemRow.state !== 'integration-pending') throw new OrchError(`item ${item} is ${itemRow.state}; only an integration-pending item can be integrated`, 'foreman-bad-transition');
      const row = this.q('SELECT * FROM deliveries WHERE id = ?').get(delivery);
      if (!row) throw new OrchError(`no such delivery: ${delivery}`, 'foreman-no-delivery');
      if (row.state !== 'preparing') throw new OrchError(`delivery ${delivery} is ${row.state}; only a preparing delivery can be completed`, 'foreman-delivery-state');
      if (row.kind !== 'integrate' || row.item !== item || row.plan_id !== plan) {
        throw new OrchError(`delivery ${delivery} is not an integrate delivery of item ${item} in plan ${plan}`, 'foreman-bad-delivery');
      }
      if (row.before_sha !== fromSha || row.target_sha !== toSha) {
        throw new OrchError(`delivery ${delivery} records ${row.before_sha} -> ${row.target_sha}, not ${fromSha} -> ${toSha}`, 'foreman-bad-delivery');
      }
      const info = this.q('UPDATE plans SET head_sha = ?, updated_at = ? WHERE id = ? AND head_sha = ?').run(toSha, nowIso(), plan, fromSha);
      if (Number(info.changes) !== 1) throw new OrchError(`plan ${plan} no longer has head_sha ${fromSha}`, 'foreman-plan-state');
      this.integrating = true;
      try {
        this.transition(item, 'integrated', { actor, reason: 'integrated into the plan branch', data: { plan, delivery, from_sha: fromSha, plan_head: toSha } });
      } finally {
        this.integrating = false;
      }
      this.finishDelivery(delivery, 'done', null, actor);
      this.event('plan-head-advanced', { item, actor, data: { plan, from: fromSha, to: toSha, item, delivery } });
      return { plan: this.getPlan(plan), item: this.getItem(item) };
    });
  }

  /**
   * The review receipt that authorizes integrating `item`: the latest finished passing
   * review, shaped for integrateItem. Null unless the item is integration-pending with
   * such a review. When an advice restore is bound to that passing review (the
   * `accepted-restore:<item>` record names its review id), the accepted restored snapshot
   * tuple replaces the reviewed one, because the reviews row keeps the pre-revert
   * evidence; a restore record that is unmatched or malformed refuses the input.
   * A well-formed record bound to an EARLIER review of this item is retired: the record
   * outlived the review it authorized, so the current passing review's own tuple is used.
   * @param {string} item
   * @returns {{receiptId: string, snapshot: {sha: string, tree: string, baseline: string}}|null}
   */
  integrationInputs(item) {
    const row = this.getItem(item);
    if (!row || row.state !== 'integration-pending') return null;
    const review = this.q("SELECT * FROM reviews WHERE item = ? AND state = 'finished' AND outcome = 'pass' AND attempt = ? ORDER BY round DESC, id DESC LIMIT 1").get(item, row.attempt);
    if (!review) return null;
    // An advice restore bound to this passing review replaces the reviewed tuple: the
    // accepted-restore record is the binding authority (the reviews row keeps the
    // pre-revert evidence). A restore record that is unmatched or malformed (wrong review
    // id, unreadable, malformed tuple) refuses the input; a well-formed record naming an
    // earlier review of this item is retired and the passing review's own tuple is used
    // instead.
    const raw = this.kvGet(`accepted-restore:${item}`);
    if (raw !== null) {
      let restored = null;
      try { restored = JSON.parse(raw); } catch { restored = null; }
      const boundId = restored && (typeof restored.reviewId === 'string' || typeof restored.reviewId === 'number') ? restored.reviewId : null;
      const tupleOk = !!restored &&
        typeof restored.snapshot === 'string' && !!restored.snapshot &&
        typeof restored.tree === 'string' && !!restored.tree &&
        typeof restored.baseline === 'string' && !!restored.baseline;
      const retired = boundId !== null && tupleOk && String(boundId) !== String(review.id) &&
        !!this.q('SELECT 1 FROM reviews WHERE id = ? AND item = ?').get(boundId, item) && Number(boundId) < Number(review.id);
      if (retired) {
        return { receiptId: String(review.id), snapshot: { sha: review.snapshot, tree: review.snapshot_tree, baseline: review.baseline } };
      }
      if (!restored || restored.reviewId !== review.id || !tupleOk) return null;
      return { receiptId: String(review.id), snapshot: { sha: restored.snapshot, tree: restored.tree, baseline: restored.baseline } };
    }
    return { receiptId: String(review.id), snapshot: { sha: review.snapshot, tree: review.snapshot_tree, baseline: review.baseline } };
  }

  /** Deliveries ordered by id, filtered by plan and/or state, each with `data` parsed. */
  /** @param {{plan?: string, state?: string}} [param0] */
  listDeliveries({ plan, state } = {}) {
    const where = [];
    const args = [];
    if (plan) { where.push('plan_id = ?'); args.push(plan); }
    if (state) { where.push('state = ?'); args.push(state); }
    return this
      .q(`SELECT * FROM deliveries ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`)
      .all(...args)
      .map((row) => ({ ...row, data: row.data_json ? JSON.parse(row.data_json) : null, data_json: undefined }));
  }

  /**
   * Every item row of `plan` that has a `done` integrate delivery (the L3e-2 seam's input):
   * the items already integrated into the plan branch, including items since moved to `done`
   * or `archived` (their delivery row remains). A plain read: no writes, parameterised SQL,
   * deterministic order by item seq, then id. Each row is shaped like `getItem` (its `spec`
   * parsed); `depends_on` is not loaded.
   * @param {string} plan
   */
  integratedItemsOfPlan(plan) {
    return this
      .q(`SELECT i.* FROM items i
          WHERE i.plan_id = ?
            AND EXISTS (SELECT 1 FROM deliveries d
                        WHERE d.plan_id = i.plan_id AND d.item = i.id AND d.kind = 'integrate' AND d.state = 'done')
          ORDER BY i.seq, i.id`)
      .all(plan)
      .map((row) => rowItem(row));
  }

  /**
   * Record a plan's branch on the plan row (L2): `branch` must be exactly
   * `orch/plan/<planId>`, the shas must be lower-case 40-hex ids and `base` a non-empty
   * branch name. The plan must exist and be in a live plan state. When the plan already
   * has a branch, identical values are a no-op; different values are refused. Otherwise
   * the columns are set, `updated_at` is refreshed and a `plan-branch-created` event is
   * written in the same transaction. Recording the FIRST branch of an `approved` plan
   * as part of a delivery (a `plan-branch` delivery row exists for the plan, which is
   * always the case in the ensurePlanBranch flow) also moves the plan to `integrating`
   * in that same transaction (the schema allows approved -> integrating), so the plan
   * is delivery-protected from the moment its branch exists; an approved plan without
   * a branch can still be replaced.
   * @param {string} planId
   * @param {{branch: string, base: string, baseSha: string, headSha: string}} param1
   * @param {string} actor
   */
  setPlanBranch(planId, { branch, base, baseSha, headSha }, actor) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('a plan branch needs an actor', 'foreman-actor');
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (!isLivePlanState(plan.state)) throw new OrchError(`plan ${planId} is ${plan.state}; only a live plan can take a branch`, 'foreman-plan-state');
      if (branch !== `orch/plan/${planId}`) throw new OrchError(`the plan branch of ${planId} must be orch/plan/${planId}, not ${String(branch)}`, 'foreman-bad-delivery');
      for (const [name, sha] of [['baseSha', baseSha], ['headSha', headSha]]) {
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
          throw new OrchError(`${name} must be a lower-case 40-hex commit id`, 'foreman-bad-delivery');
        }
      }
      if (typeof base !== 'string' || !base.trim()) throw new OrchError('base must be a non-empty branch name', 'foreman-bad-delivery');
      if (plan.branch) {
        if (plan.branch === branch && plan.base === base && plan.base_sha === baseSha && plan.head_sha === headSha) return this.getPlan(planId);
        throw new OrchError(`plan ${planId} already has branch ${plan.branch} (base ${plan.base}, base_sha ${plan.base_sha}, head_sha ${plan.head_sha})`, 'foreman-plan-state');
      }
      const branchDelivery = this.q("SELECT 1 AS one FROM deliveries WHERE plan_id = ? AND kind = 'plan-branch' LIMIT 1").get(planId);
      const state = plan.state === 'approved' && branchDelivery ? 'integrating' : plan.state;
      this.q('UPDATE plans SET branch = ?, base = ?, base_sha = ?, head_sha = ?, state = ?, updated_at = ? WHERE id = ?').run(branch, base, baseSha, headSha, state, nowIso(), planId);
      this.event('plan-branch-created', { actor, data: { plan: planId, branch, base, base_sha: baseSha } });
      return this.getPlan(planId);
    });
  }

  /** Plans of one (project, goal) that are being delivered, ordered by id. */
  deliveringPlans(project, goal) {
    // The quoted list is built from the frozen constant in code, never from an argument.
    const states = DELIVERING_PLAN_STATES.map((s) => `'${s}'`).join(', ');
    const rows = this.q(`SELECT id, state FROM plans WHERE project = ? AND goal = ? AND state IN (${states}) ORDER BY id`).all(project, goal);
    return rows.map((r) => ({ id: r.id, state: r.state }));
  }

  /**
   * Refuse `what` while a plan of this (project, goal) is being delivered: the plan branch
   * is protected until the plan is explicitly abandoned. `exceptPlanId` never blocks itself.
   */
  assertNoDeliveringPlan(project, goal, what, exceptPlanId = null) {
    const delivering = this.deliveringPlans(project, goal).filter((p) => p.id !== exceptPlanId);
    if (delivering.length) {
      const listed = delivering.map((p) => `plan ${p.id} (${p.state})`).join(', ');
      throw new OrchError(`${what} refused: ${listed} of goal ${project}/${goal} is being delivered; abandon it first`, 'foreman-plan-delivering');
    }
  }

  /**
   * Abandon a live plan: it becomes `failed`, so its items stop dispatching and its goal
   * accepts a replacement. The plan branch ref, if any, is left where it is (removing it is
   * not part of abandoning). Items, deliveries, goals and git refs are not touched.
   * Refused with `foreman-delivery-in-flight` while the plan still has a `preparing`
   * delivery: reconcileIntegrations must resolve that row first (it needs a live plan),
   * otherwise the recorded head could stay behind a ref that already moved. With
   * `options.force` the operator can abandon anyway: each `preparing` delivery of the plan
   * is finished as `abandoned` in the same transaction, before the plan update, and the
   * `plan-abandoned` event data carries `forced: true` and the abandoned delivery ids.
   * @param {string} id
   * @param {string} actor
   * @param {string|null} [reason] one line, at most 200 characters
   * @param {{force?: boolean}} [options] `force: true` abandons a plan with a preparing delivery in flight
   */
  abandonPlan(id, actor, reason = null, options = {}) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('abandoning a plan needs an actor', 'foreman-actor');
    const force = !!options && options.force === true;
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(id);
      if (!plan) throw new OrchError(`no such plan: ${id}`, 'foreman-no-plan');
      if (!isLivePlanState(plan.state)) throw new OrchError(`plan ${id} is ${plan.state}; only a live plan can be abandoned`, 'foreman-plan-state');
      let why = null;
      if (reason !== null && reason !== undefined) {
        if (typeof reason !== 'string' || reason.length > 200 || /[\r\n]/.test(reason)) {
          throw new OrchError('the abandon reason must be one line of at most 200 characters', 'foreman-reason');
        }
        why = reason.trim();
      }
      // Before any write: a plan with an unresolved `preparing` delivery cannot be abandoned
      // unless the operator forces it.
      const preparing = this.q("SELECT * FROM deliveries WHERE plan_id = ? AND state = 'preparing' ORDER BY id").all(id);
      if (preparing.length && !force) {
        throw new OrchError(`plan ${id} has a preparing delivery; reconcile it first`, 'foreman-delivery-in-flight');
      }
      const abandonedDeliveries = [];
      for (const row of preparing) {
        this.finishDelivery(row.id, 'abandoned', { reason: 'plan abandoned by the operator with the delivery in flight', forced: true }, actor);
        abandonedDeliveries.push(Number(row.id));
      }
      this.q("UPDATE plans SET state = 'failed', updated_at = ? WHERE id = ?").run(nowIso(), id);
      const data = {
        plan: id, project: plan.project, goal: plan.goal, from: plan.state, branch: plan.branch ?? null, reason: why,
        ...(force && abandonedDeliveries.length ? { forced: true, deliveries: abandonedDeliveries } : {}),
      };
      this.event('plan-abandoned', { actor, data });
      return this.getPlan(id);
    });
  }

  _readPlanKvJson(key) {
    const raw = this.kvGet(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  getPlanReceipt(planId) {
    return this._readPlanKvJson(`plan-receipt:${planId}`);
  }

  getPlanPr(planId) {
    return this._readPlanKvJson(`plan-pr:${planId}`);
  }

  getPlanDeliveryState(planId) {
    return this._readPlanKvJson(`plan-delivery-state:${planId}`);
  }

  getPlanReviewApproval(planId) {
    return this._readPlanKvJson(`plan-review-approval:${planId}`);
  }

  getPlanReviewRejection(planId) {
    return this._readPlanKvJson(`plan-review-rejected:${planId}`);
  }

  getPlanFeedback(planId) {
    return this._readPlanKvJson(`plan-pr-feedback:${planId}`);
  }

  _hasUnsettledPlanItems(planId) {
    return Boolean(this.q("SELECT 1 AS one FROM items WHERE plan_id = ? AND state NOT IN ('integrated', 'done', 'archived') LIMIT 1").get(planId));
  }

  _hasInFlightPrDelivery(planId, actions = null) {
    const rows = this.q("SELECT data_json FROM deliveries WHERE plan_id = ? AND kind = 'pr' AND state = 'preparing'").all(planId);
    for (const row of rows) {
      let action = 'open';
      if (row?.data_json) {
        try {
          const parsed = JSON.parse(row.data_json);
          if (typeof parsed?.action === 'string') action = parsed.action;
        } catch { /* treat unknown action as blocking */ }
      }
      if (!actions || actions.includes(action)) return true;
    }
    return false;
  }

  _hasInFlightUpdatePush(planId, headSha = null) {
    const rows = this.q("SELECT target_sha, data_json FROM deliveries WHERE plan_id = ? AND kind = 'push' AND state = 'preparing'").all(planId);
    for (const row of rows) {
      let action = null;
      if (row?.data_json) {
        try {
          const parsed = JSON.parse(row.data_json);
          if (typeof parsed?.action === 'string') action = parsed.action;
        } catch { /* ignore */ }
      }
      if (action === 'update-pr' && (!headSha || row.target_sha === headSha)) return true;
    }
    return false;
  }

  /**
   * Load all items belonging to a plan directly from SQLite, including dependencies (P3 / showPlan).
   * @param {string} planId
   */
  listPlanItems(planId) {
    const rows = this.q('SELECT * FROM items WHERE plan_id = ? ORDER BY seq, id').all(planId);
    if (rows.length === 0) return [];
    const depRows = this.q(
      'SELECT d.item, d.depends_on FROM deps d JOIN items i ON i.id = d.item WHERE i.plan_id = ? ORDER BY d.item, d.depends_on',
    ).all(planId);
    const depsByItem = new Map();
    for (const d of depRows) {
      let arr = depsByItem.get(d.item);
      if (!arr) { arr = []; depsByItem.set(d.item, arr); }
      arr.push(d.depends_on);
    }
    return rows.map((r) => {
      const item = rowItem(r);
      item.depends_on = depsByItem.get(r.id) ?? [];
      return item;
    });
  }

  getPlanChecks(planId) {
    return this._readPlanKvJson(`plan-checks:${planId}`);
  }

  /**
   * Transition an `integrating` plan into `plan-review` and persist its plan receipt
   * for the current `headSha` (L4).
   * @param {string} planId
   * @param {{headSha: string, receipt: any, actor: string}} param1
   */
  setPlanReview(planId, { headSha, receipt, actor }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('plan review needs an actor', 'foreman-actor');
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
      throw new OrchError('headSha must be a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
        receipt.headSha !== headSha || typeof receipt.receiptHash !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.receiptHash)) {
      throw new OrchError('plan review requires a valid receipt matching headSha', 'foreman-bad-delivery');
    }
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (plan.state !== 'integrating') throw new OrchError(`plan ${planId} is ${plan.state}; only an integrating plan can enter plan-review`, 'foreman-plan-state');
      if (plan.head_sha !== headSha) throw new OrchError(`plan ${planId} has head_sha ${plan.head_sha}, not ${headSha}`, 'foreman-plan-state');
      if (this._hasUnsettledPlanItems(planId)) {
        throw new OrchError(`plan ${planId} has unsettled items; cannot enter plan-review`, 'foreman-plan-state');
      }
      if (!this.q("SELECT 1 AS one FROM items WHERE plan_id = ? AND state = 'integrated' LIMIT 1").get(planId)) {
        throw new OrchError(`plan ${planId} has no integrated items; cannot enter plan-review`, 'foreman-plan-state');
      }
      const at = nowIso();
      const info = this.q("UPDATE plans SET state = 'plan-review', updated_at = ? WHERE id = ? AND state = 'integrating' AND head_sha = ?").run(at, planId, headSha);
      if (Number(info.changes) !== 1) throw new OrchError(`plan ${planId} changed concurrently`, 'foreman-plan-state');
      this.kvSet(`plan-receipt:${planId}`, JSON.stringify(receipt));
      this.kvDelete(`plan-review-approval:${planId}`);
      this.kvDelete(`plan-review-rejected:${planId}`);
      this.event('plan-review', {
        actor,
        data: {
          plan: planId,
          project: plan.project,
          head_sha: headSha,
          receipt_hash: receipt.receiptHash,
          triggers: Array.isArray(receipt.seniorReview?.triggers) ? receipt.seniorReview.triggers : [],
        },
      });
      return this.getPlan(planId);
    });
  }

  /**
   * Owner senior-review approval for a `plan-review` plan, bound to exact `headSha` and `receiptHash` (L4/L7).
   * @param {string} planId
   * @param {{headSha: string, receiptHash: string, actor: string, reason?: string|null}} param1
   */
  approvePlanReview(planId, { headSha, receiptHash, actor, reason = null }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('approving a plan review needs an actor', 'foreman-actor');
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
      throw new OrchError('headSha must be a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    if (typeof receiptHash !== 'string' || !/^[0-9a-f]{64}$/.test(receiptHash)) {
      throw new OrchError('receiptHash must be a lower-case 64-hex sha256', 'foreman-bad-sha');
    }
    let why = null;
    if (reason !== null && reason !== undefined) {
      if (typeof reason !== 'string' || reason.length > 200 || /[\r\n]/.test(reason)) {
        throw new OrchError('the review reason must be one line of at most 200 characters', 'foreman-reason');
      }
      why = reason.trim();
    }
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      const receipt = this.getPlanReceipt(planId);
      const pendingPrReview =
        plan.state === 'pr-open' &&
        receipt?.headSha === headSha &&
        receipt?.seniorReview?.required === true &&
        receipt?.seniorReview?.verdict === 'pending';
      if (plan.state !== 'plan-review' && !pendingPrReview) {
        throw new OrchError(`plan ${planId} is ${plan.state}; only a plan awaiting plan-review can be approved`, 'foreman-plan-state');
      }
      if (plan.head_sha !== headSha) throw new OrchError(`plan ${planId} has head_sha ${plan.head_sha}, not ${headSha}`, 'foreman-plan-state');
      if (!receipt || receipt.headSha !== headSha || receipt.receiptHash !== receiptHash) {
        throw new OrchError(`plan ${planId} receipt hash/head mismatch`, 'foreman-plan-sha-mismatch');
      }
      const at = nowIso();
      // Keep the stored pending receipt immutable so its receiptHash stays consistent with its content (D3).
      this.kvSet(`plan-review-approval:${planId}`, JSON.stringify({ headSha, receiptHash, actor, reason: why, at }));
      this.kvDelete(`plan-review-rejected:${planId}`);
      this.event('plan-review-approved', {
        actor,
        data: { plan: planId, project: plan.project, head_sha: headSha, receipt_hash: receiptHash, reason: why },
      });
      return this.getPlan(planId);
    });
  }

  /**
   * Owner senior-review rejection: moves `plan-review` back to `integrating` (or fences a `pr-open`
   * pending review update) so rework can proceed (L4/L7).
   * @param {string} planId
   * @param {{headSha: string, actor: string, reason: string}} param1
   */
  rejectPlanReview(planId, { headSha, actor, reason }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('rejecting a plan review needs an actor', 'foreman-actor');
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
      throw new OrchError('headSha must be a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 200 || /[\r\n]/.test(reason)) {
      throw new OrchError('rejecting a plan review needs a one-line reason of at most 200 characters', 'foreman-reason');
    }
    const why = reason.trim();
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (this._hasInFlightPrDelivery(planId, ['open', 'merge']) || this._hasInFlightUpdatePush(planId, headSha)) {
        throw new OrchError(`plan ${planId} has a PR delivery in flight; wait for reconciliation before rejecting`, 'foreman-delivery-in-flight');
      }
      const receipt = this.getPlanReceipt(planId);
      const pendingPrReview =
        plan.state === 'pr-open' &&
        receipt?.headSha === headSha &&
        receipt?.seniorReview?.required === true &&
        receipt?.seniorReview?.verdict === 'pending';
      if (plan.state !== 'plan-review' && !pendingPrReview) {
        throw new OrchError(`plan ${planId} is ${plan.state}; only a plan awaiting plan-review can be rejected`, 'foreman-plan-state');
      }
      if (plan.head_sha !== headSha) throw new OrchError(`plan ${planId} has head_sha ${plan.head_sha}, not ${headSha}`, 'foreman-plan-state');
      const at = nowIso();
      const nextState = plan.state === 'plan-review' ? 'integrating' : 'pr-open';
      const info = this.q('UPDATE plans SET state = ?, updated_at = ? WHERE id = ? AND state = ? AND head_sha = ?').run(nextState, at, planId, plan.state, headSha);
      if (Number(info.changes) !== 1) throw new OrchError(`plan ${planId} changed concurrently`, 'foreman-plan-state');
      this.kvDelete(`plan-review-approval:${planId}`);
      if (plan.state === 'pr-open' && this.getPlanDeliveryState(planId)?.status === 'plan-review-required') {
        this.kvDelete(`plan-delivery-state:${planId}`);
      }
      this.kvSet(`plan-review-rejected:${planId}`, JSON.stringify({ headSha, actor, reason: why, at }));
      this.event('plan-review-rejected', { actor, data: { plan: planId, project: plan.project, head_sha: headSha, reason: why } });
      return this.getPlan(planId);
    });
  }

  /**
   * Record an opened PR on the plan, transition to `pr-open`, persist receipt/PR metadata, and finish
   * any associated `preparing` PR delivery row atomically (L5).
   * @param {string} planId
   * @param {{prNumber: number, headSha: string, url?: string|null, repo?: string|null, provider?: string|null, delivery?: number|string|null, receipt?: any, expectedFromState?: string|null, approvedReviewHash?: string|null, actor: string}} param1
   */
  recordPlanPr(planId, { prNumber, headSha, url = null, repo = null, provider = null, delivery = null, receipt = null, expectedFromState = null, approvedReviewHash = null, actor }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('recording a plan PR needs an actor', 'foreman-actor');
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new OrchError('prNumber must be a positive integer', 'foreman-bad-delivery');
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
      throw new OrchError('headSha must be a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    if (expectedFromState !== null && !['integrating', 'plan-review', 'pr-open'].includes(expectedFromState)) {
      throw new OrchError(`invalid expectedFromState ${String(expectedFromState)}`, 'foreman-plan-state');
    }
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (!['integrating', 'plan-review', 'pr-open'].includes(plan.state)) {
        throw new OrchError(`plan ${planId} is ${plan.state}; cannot open PR`, 'foreman-plan-state');
      }
      if (expectedFromState !== null && plan.state !== expectedFromState) {
        throw new OrchError(`plan ${planId} is ${plan.state}, expected ${expectedFromState}`, 'foreman-plan-state');
      }
      if (plan.head_sha !== headSha) throw new OrchError(`plan ${planId} has head_sha ${plan.head_sha}, not ${headSha}`, 'foreman-plan-state');
      if (plan.state === 'plan-review') {
        const approval = this.getPlanReviewApproval(planId);
        if (!approval || approval.headSha !== headSha) {
          throw new OrchError(`plan ${planId} in plan-review requires an owner approval before opening PR`, 'foreman-plan-state');
        }
      } else if (plan.state === 'integrating') {
        const rejection = this.getPlanReviewRejection(planId);
        if (rejection?.headSha === headSha) {
          throw new OrchError(`plan ${planId} senior review was rejected for ${headSha}`, 'foreman-plan-state');
        }
        if (receipt?.seniorReview?.required === true && receipt?.seniorReview?.verdict !== 'approved') {
          throw new OrchError(`plan ${planId} requires senior review approval before opening PR`, 'foreman-plan-state');
        }
      }
      if (delivery !== null && delivery !== undefined) {
        const dRow = this.q('SELECT * FROM deliveries WHERE id = ?').get(delivery);
        if (!dRow || dRow.plan_id !== planId || dRow.kind !== 'pr' || dRow.state !== 'preparing') {
          throw new OrchError(`delivery ${delivery} is not a preparing pr delivery of plan ${planId}`, 'foreman-bad-delivery');
        }
      }
      const at = nowIso();
      const info = this.q("UPDATE plans SET state = 'pr-open', pr_number = ?, updated_at = ? WHERE id = ? AND state = ? AND head_sha = ?").run(prNumber, at, planId, plan.state, headSha);
      if (Number(info.changes) !== 1) throw new OrchError(`plan ${planId} changed concurrently`, 'foreman-plan-state');
      this.kvSet(`plan-pr:${planId}`, JSON.stringify({
        number: prNumber,
        url: typeof url === 'string' ? url : null,
        repo: typeof repo === 'string' ? repo : null,
        provider: typeof provider === 'string' ? provider : null,
        headSha,
        base: plan.base,
        branch: plan.branch,
        approvedReviewHash: typeof approvedReviewHash === 'string' ? approvedReviewHash : null,
        openedAt: at,
      }));
      if (receipt && typeof receipt === 'object' && !Array.isArray(receipt)) {
        this.kvSet(`plan-receipt:${planId}`, JSON.stringify(receipt));
      }
      if (delivery !== null && delivery !== undefined) {
        this.finishDelivery(delivery, 'done', { prNumber, url: url ?? null, headSha }, actor);
      }
      this.event('plan-pr-opened', {
        actor,
        data: { plan: planId, project: plan.project, pr_number: prNumber, head_sha: headSha, url: url ?? null, provider: provider ?? null },
      });
      return this.getPlan(planId);
    });
  }

  /**
   * Mark a `pr-open` plan as `merged`, promote its `integrated` items to `done`, and emit `plan-merged` (L6).
   * @param {string} planId
   * @param {{headSha: string, mergedHeadSha?: string|null, prNumber?: number|null, delivery?: number|string|null, actor: string}} param1
   */
  markPlanMerged(planId, { headSha, mergedHeadSha = null, prNumber = null, delivery = null, actor }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('marking a plan merged needs an actor', 'foreman-actor');
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
      throw new OrchError('headSha must be a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    if (mergedHeadSha !== null && mergedHeadSha !== undefined && (typeof mergedHeadSha !== 'string' || !/^[0-9a-f]{40}$/.test(mergedHeadSha))) {
      throw new OrchError('mergedHeadSha must be null or a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (plan.state !== 'pr-open') throw new OrchError(`plan ${planId} is ${plan.state}; only a pr-open plan can be marked merged`, 'foreman-plan-state');
      if (plan.head_sha !== headSha) throw new OrchError(`plan ${planId} has head_sha ${plan.head_sha}, not ${headSha}`, 'foreman-plan-state');
      if (prNumber !== null && prNumber !== undefined && plan.pr_number !== prNumber) {
        throw new OrchError(`plan ${planId} PR is ${plan.pr_number}, not ${prNumber}`, 'foreman-bad-delivery');
      }
      if (this._hasUnsettledPlanItems(planId)) {
        throw new OrchError(`plan ${planId} still has unsettled items; cannot mark merged`, 'foreman-plan-state');
      }
      if (delivery !== null && delivery !== undefined) {
        const dRow = this.q('SELECT * FROM deliveries WHERE id = ?').get(delivery);
        if (!dRow || dRow.plan_id !== planId || dRow.kind !== 'pr' || dRow.state !== 'preparing') {
          throw new OrchError(`delivery ${delivery} is not a preparing pr delivery of plan ${planId}`, 'foreman-bad-delivery');
        }
      }
      const at = nowIso();
      const info = this.q("UPDATE plans SET state = 'merged', updated_at = ? WHERE id = ? AND state = 'pr-open' AND head_sha = ?").run(at, planId, headSha);
      if (Number(info.changes) !== 1) throw new OrchError(`plan ${planId} changed concurrently`, 'foreman-plan-state');
      const integratedItems = this.q("SELECT id FROM items WHERE plan_id = ? AND state = 'integrated' ORDER BY seq, id").all(planId);
      for (const item of integratedItems) {
        this.transition(item.id, 'done', {
          actor,
          reason: 'plan merged',
          data: { plan: planId, pr_number: plan.pr_number, head_sha: headSha },
        });
      }
      if (delivery !== null && delivery !== undefined) {
        this.finishDelivery(delivery, 'done', { prNumber: plan.pr_number, headSha, merged: true, ...(mergedHeadSha ? { mergedHeadSha } : {}) }, actor);
      }
      this.kvDelete(`plan-delivery-state:${planId}`);
      this.event('plan-merged', {
        actor,
        data: { plan: planId, project: plan.project, goal: plan.goal, pr_number: plan.pr_number, head_sha: headSha, ...(mergedHeadSha ? { merged_head_sha: mergedHeadSha } : {}) },
      });
      return this.getPlan(planId);
    });
  }

  /**
   * Add a validated fix item onto a live delivering plan (`integrating`, `plan-review`, or `pr-open`) so
   * rework can be implemented, reviewed, integrated onto the plan branch, and delivered (B1).
   * @param {string} planId
   * @param {any} item
   * @param {string} actor
   */
  addPlanFixItem(planId, item, actor) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('adding a fix item needs an actor', 'foreman-actor');
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (!['integrating', 'plan-review', 'pr-open'].includes(plan.state)) {
        throw new OrchError(`plan ${planId} is ${plan.state}; only a delivering plan can accept a fix item`, 'foreman-plan-state');
      }
      if (item.project !== plan.project) {
        throw new OrchError(`fix item project ${item.project} does not match plan project ${plan.project}`, 'foreman-bad-plan');
      }
      if (this._hasInFlightPrDelivery(planId, ['merge'])) {
        throw new OrchError(`plan ${planId} has a merge in progress or queued; wait for it to settle before adding a fix item`, 'foreman-delivery-in-flight');
      }
      for (const dep of item.depends_on || []) {
        const depRow = this.q('SELECT id, project, state, plan_id FROM items WHERE id = ?').get(dep);
        if (!depRow) {
          throw new OrchError(`depends_on: unknown item ${dep}`, 'foreman-bad-item');
        }
        if (depRow.project !== plan.project) {
          throw new OrchError(`depends_on: item ${dep} belongs to project ${depRow.project}, not ${plan.project}`, 'foreman-bad-item');
        }
        if (depRow.state === 'archived') {
          throw new OrchError(`depends_on: item ${dep} is archived`, 'foreman-bad-item');
        }
        if (depRow.plan_id && depRow.plan_id !== planId && depRow.state !== 'done') {
          throw new OrchError(`depends_on: item ${dep} belongs to another plan (${depRow.plan_id}) and is not done`, 'foreman-bad-item');
        }
      }
      const baseSeq = Number(this.q('SELECT COALESCE(MAX(seq), 0) AS n FROM items WHERE project = ?').get(plan.project).n);
      const nextSeq = baseSeq + 1;
      const id = `${plan.project}-${String(nextSeq).padStart(4, '0')}`;
      const boundItem = { ...item, goal_ref: plan.goal };
      this._insertItemRow(boundItem, id, nextSeq, planId, actor);
      for (const dep of boundItem.depends_on) {
        this.q('INSERT INTO deps(item, depends_on) VALUES (?,?)').run(id, dep);
      }
      if (plan.state === 'plan-review') {
        this.q("UPDATE plans SET state = 'integrating', updated_at = ? WHERE id = ?").run(nowIso(), planId);
        this.kvDelete(`plan-review-approval:${planId}`);
      }
      this.kvDelete(`plan-review-rejected:${planId}`);
      this.kvDelete(`plan-delivery-state:${planId}`);
      this.event('plan-fix-item-added', { actor, item: id, data: { plan: planId, item: id, project: plan.project, from: plan.state } });
      return { plan: this.getPlan(planId), item: this.getItem(id) };
    });
  }

  /**
   * Explicitly resolve pending PR feedback on the current head SHA (B1 / owner or operator action).
   * @param {string} planId
   * @param {{headSha: string, note?: string|null, actor: string}} param1
   */
  resolvePlanFeedback(planId, { headSha, note = null, actor }) {
    if (typeof actor !== 'string' || !actor.trim()) throw new OrchError('resolving plan feedback needs an actor', 'foreman-actor');
    if (typeof headSha !== 'string' || !/^[0-9a-f]{40}$/.test(headSha)) {
      throw new OrchError('headSha must be a lower-case 40-hex commit id', 'foreman-bad-delivery');
    }
    let cleanNote = null;
    if (note !== null && note !== undefined) {
      if (typeof note !== 'string' || note.length > 200 || /[\r\n]/.test(note)) {
        throw new OrchError('resolution note must be one line of at most 200 characters', 'foreman-reason');
      }
      cleanNote = note.trim();
    }
    return this.tx(() => {
      const plan = this.q('SELECT * FROM plans WHERE id = ?').get(planId);
      if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
      if (plan.state !== 'pr-open') throw new OrchError(`plan ${planId} is ${plan.state}; only a pr-open plan has PR feedback`, 'foreman-plan-state');
      if (plan.head_sha !== headSha) throw new OrchError(`plan ${planId} has head_sha ${plan.head_sha}, not ${headSha}`, 'foreman-plan-state');
      const prev = this.getPlanFeedback(planId) ?? { round: 0, seenIds: [] };
      const at = nowIso();
      this.kvSet(`plan-pr-feedback:${planId}`, JSON.stringify({
        ...prev,
        pendingBlocking: false,
        pendingItems: [],
        resolvedAt: at,
        resolvedBy: actor,
        resolutionNote: cleanNote,
      }));
      const delivState = this.getPlanDeliveryState(planId);
      if (delivState?.status === 'pr-feedback-limit') {
        this.kvDelete(`plan-delivery-state:${planId}`);
      }
      this.event('pr-feedback-resolved', { actor, data: { plan: planId, head_sha: headSha, note: cleanNote } });
      return this.getPlan(planId);
    });
  }

  getItem(id) {
    const item = rowItem(this.q('SELECT * FROM items WHERE id = ?').get(id));
    if (!item) return null;
    item.depends_on = this.q('SELECT depends_on FROM deps WHERE item = ? ORDER BY depends_on').all(id).map((r) => r.depends_on);
    return item;
  }

  /** @param {{project?: string, state?: string, limit?: number}} [param0] */
  listItems({ project, state, limit = 500 } = {}) {
    const where = [];
    const args = [];
    if (project) { where.push('project = ?'); args.push(project); }
    if (state) { where.push('state = ?'); args.push(state); }
    const rows = this
      .q(`SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY project, seq LIMIT ?`)
      .all(...args, limit);
    return rows.map((r) => {
      const item = rowItem(r);
      item.depends_on = this.q('SELECT depends_on FROM deps WHERE item = ? ORDER BY depends_on').all(r.id).map((d) => d.depends_on);
      return item;
    });
  }

  /** Move an item to a new state; the table of allowed moves is the only authority. */
  transition(id, to, { actor, reason = null, parkTag = null, patch = {}, data = null, verifiedReview = null, queueReviewToken = null, overrideReviewToken = null }) {
    if (!STATES.includes(to)) throw new OrchError(`invalid state ${to}`, 'foreman-bad-state');
    if (to === 'parked' && !PARK_TAGS.includes(parkTag)) throw new OrchError(`parking needs a tag from: ${PARK_TAGS.join(', ')}`, 'foreman-park-tag');
    return this.tx(() => {
      const item = this.q('SELECT * FROM items WHERE id = ?').get(id);
      if (!item) throw new OrchError(`no such item: ${id}`, 'foreman-no-item');
      if (item.state === 'integrated' && (to === 'ready' || to === 'parked')) {
        throw new OrchError('reopening an integrated item is not supported yet (dependents and goal state are not handled)', 'foreman-integrated-reopen');
      }
      if (verifiedReview) {
        const run = this.currentRun(id);
        const review = this.q("SELECT seq FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(id);
        if (item.state !== 'needs-review' || item.attempt !== verifiedReview.attempt || item.run_id !== verifiedReview.itemRun ||
            (run?.id ?? null) !== verifiedReview.runId || (run?.run_id ?? null) !== verifiedReview.run ||
            (run?.attempt ?? null) !== verifiedReview.runAttempt || (run?.worktree ?? null) !== verifiedReview.worktree ||
            (review?.seq ?? null) !== verifiedReview.reviewSeq) {
          throw new OrchError(`item ${id} is not awaiting review`, 'foreman-not-needs-review');
        }
      }
      if (!TRANSITIONS[item.state].includes(to)) {
        throw new OrchError(`item ${id} cannot go from ${item.state} to ${to}`, 'foreman-bad-transition');
      }
      // L3c guards, before any write: integration-pending requires a finished passing review,
      // and integrated is reachable only through completeIntegration (the integrating flag).
      if (to === 'integration-pending') {
        const review = this.q('SELECT state, outcome, attempt FROM reviews WHERE item = ? ORDER BY round DESC, id DESC LIMIT 1').get(id);
        if (!review || review.state !== 'finished' || review.outcome !== 'pass' || review.attempt !== item.attempt) {
          throw new OrchError('an item becomes integration-pending only after a finished passing review', 'foreman-bad-transition');
        }
      }
      if (to === 'integrated' && this.integrating !== true) {
        throw new OrchError('an item becomes integrated only through completeIntegration', 'foreman-bad-transition');
      }
      // L3c in-flight guard, before any write: an integration-pending item with a `preparing`
      // integrate delivery cannot leave integration-pending (except to integrated through
      // completeIntegration) until reconcileIntegrations resolves the row; parking it now
      // would strand the plan after a crash.
      if (item.state === 'integration-pending' && to !== 'integrated' &&
          this.q("SELECT 1 FROM deliveries WHERE item = ? AND kind = 'integrate' AND state = 'preparing' LIMIT 1").get(id)) {
        throw new OrchError('an integration-pending item with an integrate delivery in flight cannot leave integration-pending until reconcileIntegrations resolves it', 'foreman-integration-in-flight');
      }
      if ((to === 'reviewing' && queueReviewToken !== QUEUE_REVIEW) || 'state' in patch) {
        throw new OrchError('reviewing must be entered through queueReview', 'foreman-bad-transition');
      }
      if (item.state === 'parked' && to === 'needs-review' && overrideReviewToken !== OVERRIDE_REVIEW) throw new OrchError('parked review requires an override', 'foreman-bad-transition');
      /** @type {Record<string, any>} */
      const columns = { state: to, park_tag: to === 'parked' ? parkTag : null, park_reason: to === 'parked' ? reason : null, updated_at: nowIso(), ...patch };
      if (item.state === 'awaiting-validation' && to !== 'awaiting-validation') columns.waiting_for = null;
      const allowed = new Set(['state', 'park_tag', 'park_reason', 'updated_at', 'run_id', 'wp', 'attempt', 'paused', 'priority', 'latency', 'failed_reviews', 'improvement_rounds', 'phase', 'carry', 'waiting_for']);
      for (const key of Object.keys(columns)) if (!allowed.has(key)) throw new OrchError(`cannot set ${key}`, 'foreman-bad-column');
      const sets = Object.keys(columns).map((k) => `${k} = ?`).join(', ');
      this.q(`UPDATE items SET ${sets} WHERE id = ?`).run(...Object.values(columns).map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v)), id);
      this.event('item-' + to, { item: id, run: columns.run_id ?? item.run_id, actor, data: { from: item.state, reason, park_tag: parkTag, ...(data || {}) } });
      if (['done', 'integrated', 'archived'].includes(to)) this.refreshBlocked(actor);
      return this.getItem(id);
    });
  }

  /** Override the current finished review, retaining its snapshot and audit evidence. */
  overrideReviewPass(id, version, reason, actor) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500 || /[\r\n]/.test(reason) || typeof actor !== 'string' || !actor.trim())
      throw new OrchError('override requires an actor and a bounded one-line reason', 'foreman-reason');
    return this.tx(() => {
      const item = this.getItem(id), run = this.currentRun(id);
      const row = this.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
      if (!row || !version || !Number.isInteger(version.round) || row.round !== version.round || row.snapshot !== version.snapshot ||
          !item || !(item.state === 'awaiting-validation' || (item.state === 'parked' && ['review-failed', 'review-unresolved', 'needs-input'].includes(item.park_tag))) ||
          row.state !== 'finished' || row.containment !== 'clear' || item.attempt !== row.attempt ||
          run?.id !== row.run_row_id || run?.run_id !== row.run_id || run?.attempt !== row.attempt ||
          (item.run_id !== null && item.run_id !== row.run_id) ||
          this.q("SELECT 1 FROM reviews WHERE item = ? AND (containment = 'breached' OR state IN ('queued','deferred','preparing','running'))").get(id)) return { status: 'stale' };
      const next = this.transition(id, 'needs-review', { actor, reason: reason.trim(), overrideReviewToken: OVERRIDE_REVIEW,
        data: { action: 'override-pass', round: row.round, run: row.run_id, snapshot_sha: row.snapshot, snapshot_tree: row.snapshot_tree } });
      return { status: 'overridden', item: id, state: next.state };
    });
  }

  /** Transition only while the complete verification identity is still current. */
  transitionVerification(id, run, to, options, state = 'verifying') {
    return this.tx(() => {
      const item = this.getItem(id);
      const current = this.currentRun(id);
      if (!item || item.state !== state || item.attempt !== run.attempt || !run.run_id ||
          (item.run_id !== null && item.run_id !== run.run_id) || current?.id !== run.id ||
          current.attempt !== run.attempt || current.run_id !== run.run_id) return null;
      return this.transition(id, to, options);
    });
  }

  /**
   * True when `dep` (an items row) satisfies a dependency of an item bound to
   * `dependentPlanId`: `done` always counts; `integrated` counts only when the dependency
   * shares the dependent's plan (or either side has no plan), because an integrated change
   * lives only on its own plan branch; `archived` counts only when an earlier item event
   * shows it reached done (or integrated, same plan) before being archived. A missing row
   * never satisfies.
   * @param {any} dep
   * @param {string|null} dependentPlanId
   */
  dependencySatisfied(dep, dependentPlanId) {
    if (!dep) return false;
    if (dep.state === 'done') return true;
    const crossPlan = dependentPlanId != null && dep.plan_id != null && dep.plan_id !== dependentPlanId;
    if (dep.state === 'integrated') return !crossPlan;
    if (dep.state === 'archived') {
      const kinds = crossPlan ? ['item-done'] : ['item-done', 'item-integrated'];
      return !!this.q(`SELECT 1 FROM events WHERE item = ? AND kind IN (${kinds.map((k) => `'${k}'`).join(', ')}) LIMIT 1`).get(dep.id);
    }
    return false;
  }

  /** Items whose dependencies are all satisfied become ready. Returns the ids promoted. */
  refreshBlocked(actor) {
    const promoted = [];
    for (const item of this.q("SELECT * FROM items WHERE state = 'blocked'").all()) {
      const deps = this.q('SELECT x.* FROM deps d JOIN items x ON x.id = d.depends_on WHERE d.item = ?').all(item.id);
      if (!deps.every((dep) => this.dependencySatisfied(dep, item.plan_id))) continue;
      this.q("UPDATE items SET state = 'ready', updated_at = ? WHERE id = ?").run(nowIso(), item.id);
      this.event('item-ready', { item: item.id, actor, data: { from: 'blocked', reason: 'dependencies done' } });
      promoted.push(item.id);
    }
    return promoted;
  }

  /** Edit the few fields an operator may change on a live item. */
  updateItem(id, fields, actor) {
    const allowed = { priority: PRIORITIES, latency: ['blocking', 'today', 'whenever'] };
    return this.tx(() => {
      const item = this.q('SELECT * FROM items WHERE id = ?').get(id);
      if (!item) throw new OrchError(`no such item: ${id}`, 'foreman-no-item');
      if (['running', 'verifying', 'reviewing'].includes(item.state)) throw new OrchError(`item ${id} is ${item.state}; edit it after it stops`, 'foreman-item-busy');
      for (const [key, value] of Object.entries(fields)) {
        if (key === 'paused') this.q('UPDATE items SET paused = ?, updated_at = ? WHERE id = ?').run(value ? 1 : 0, nowIso(), id);
        else if (allowed[key]?.includes(value)) this.q(`UPDATE items SET ${key} = ?, updated_at = ? WHERE id = ?`).run(value, nowIso(), id);
        else throw new OrchError(`cannot set ${key} to ${value}`, 'foreman-bad-edit');
      }
      // Only proposed and approved plans are superseded by an item edit; a delivering plan deliberately is not.
      // Editing an item of a proposed or approved plan supersedes the plan so stale digests
      // cannot approve or dispatch unreviewed edits.
      if (item.plan_id) {
        const plan = this.q('SELECT * FROM plans WHERE id = ?').get(item.plan_id);
        if (plan && ['proposed', 'approved'].includes(plan.state)) {
          this.q("UPDATE plans SET state = 'superseded' WHERE id = ?").run(item.plan_id);
          this.event('plan-superseded', { item: id, actor, data: { plan: item.plan_id, project: item.project, reason: 'item edited' } });
        }
      }
      this.event('item-edited', { item: id, actor, data: fields });
      return this.getItem(id);
    });
  }

  /**
   * The next item to run: ready, dependencies done, goal approved, item and project not paused.
   * A plan item is eligible only when its plan is in a live plan state (see LIVE_PLAN_STATES).
   * Skip items whose abandoned reviews still have a pending cancel request.
   * Highest priority class first; inside the class, the project after the one dispatched last
   * (so no project monopolises the box), oldest item first.
   */
  pickNext() {
    // The quoted list is built from the frozen constant in code, never from user input.
    const liveStates = LIVE_PLAN_STATES.map((s) => `'${s}'`).join(', ');
    const rows = this
      .q(
        `SELECT i.* FROM items i
           JOIN projects p ON p.id = i.project
           JOIN goals g ON g.project = i.project AND g.id = i.goal_ref
           LEFT JOIN plans pl ON pl.id = i.plan_id
          WHERE i.state = 'ready' AND i.paused = 0 AND p.paused = 0 AND g.status = 'approved'
            AND (i.plan_id IS NULL OR pl.state IN (${liveStates}))
            AND NOT EXISTS (
              SELECT 1 FROM reviews r JOIN kv k ON k.key = 'review-cancel:' || r.id
              WHERE r.item = i.id
            )
          ORDER BY i.created_at, i.seq`,
      )
      .all();
    if (!rows.length) return null;
    const best = Math.min(...rows.map((r) => PRIORITY_RANK[r.priority]));
    const top = rows.filter((r) => PRIORITY_RANK[r.priority] === best);
    const projects = [...new Set(top.map((r) => r.project))].sort();
    const last = this.kvGet('last_project');
    const next = projects.find((p) => last && p > last) ?? projects[0];
    const chosen = top.find((r) => r.project === next);
    return this.getItem(chosen.id);
  }

  // ---- runs --------------------------------------------------------------------------

  /** Claim the next launch for an item: ready -> running and a `preparing` run row, atomically. */
  startRun(itemId, route, actor, correction = null, initialTier = 'T0') {
    return this.tx(() => {
      const item = this.q('SELECT * FROM items WHERE id = ?').get(itemId);
      if (!item) throw new OrchError(`no such item: ${itemId}`, 'foreman-no-item');
      if (correction) {
        const saved = this.kvGet(`correction:${itemId}`);
        const review = this.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(itemId);
        const acceptance = correction.kind === 'acceptance' ? JSON.parse(this.kvGet(`acceptance-run:${correction.runId}`) || 'null') : null;
        let restored = null;
        try { restored = JSON.parse(this.kvGet(`accepted-restore:${itemId}`) || 'null'); } catch { restored = null; }
        // An advice revert binds the correction to the restored snapshot while the reviews
        // row keeps the pre-revert evidence; the restore record is the binding authority.
        const restoredSource = restored?.reviewId === correction.reviewId && restored?.runId === correction.runId &&
          restored?.claimToken === review?.claim_token &&
          restored?.snapshot === correction.source?.snapshot && restored?.tree === correction.source?.tree && restored?.baseline === correction.source?.baseline;
        const bound = correction.kind === 'acceptance'
          ? acceptance?.state === 'complete' && acceptance.identity?.runRow === correction.runId && acceptance.identity?.attempt === correction.attempt &&
            acceptance.identity?.claimToken === correction.claimToken && acceptance.snapshot?.sha === correction.source?.snapshot &&
            acceptance.snapshot?.tree === correction.source?.tree && acceptance.identity?.baseline === correction.source?.baseline
          : review?.id === correction.reviewId && review?.nonce === correction.nonce && review?.state === 'finished' &&
            review?.run_row_id === correction.runId && (correction.kind === 'operator' || review?.claim_token === correction.claimToken) &&
            (restoredSource || (review?.snapshot === correction.source?.snapshot && review?.snapshot_tree === correction.source?.tree && review?.baseline === correction.source?.baseline));
        if (item.state !== 'ready' || saved !== JSON.stringify(correction) || correction.status !== 'ready' ||
            !bound ||
            this.currentRun(itemId)?.id !== correction.runId || item.attempt !== correction.attempt ||
            JSON.stringify(route) !== JSON.stringify(correction.route)) throw new OrchError('correction intent is stale', 'foreman-correction-stale');
        this.kvSet(`correction:${itemId}`, JSON.stringify({ ...correction, status: 'consumed' }));
      }
      const attempt = Number(item.attempt) + 1;
      this.transition(itemId, 'running', { actor, reason: 'launch', patch: { attempt, wp: itemId }, data: { attempt, route } });
      const info = this.q('INSERT INTO runs(item, attempt, wp, slice, route_json, state, started_at) VALUES (?,?,?,?,?,?,?)').run(itemId, attempt, itemId, 'pending', JSON.stringify(route), 'preparing', nowIso());
      const id = Number(info.lastInsertRowid);
      if (!correction && !['T0', 'T1', 'T2', 'T3'].includes(initialTier)) throw new OrchError('initial tier is invalid', 'foreman-correction-unbound');
      this.kvSet(`correction-run:${id}`, JSON.stringify(correction
        ? { tier: correction.tier, source: correction.source, mode: correction.mode ?? 'carry', ...((correction.kind === 'advice' || (correction.kind === 'operator' && correction.improvementIds?.length)) ? { kind: 'advice', reviewId: correction.reviewId, episodeId: correction.episodeId ?? correction.reviewId, stage: correction.stage ?? 'initial', pre: correction.pre ?? null, requiredRestore: correction.requiredRestore ?? [], findingIds: correction.findingIds ?? [], improvementIds: correction.improvementIds, claimToken: correction.claimToken } : correction.findings?.length ? { kind: 'defect', findingIds: correction.findings.map(f => f.id), claimToken: correction.claimToken } : {}) }
        : { tier: initialTier }));
      this.q('UPDATE runs SET slice = ? WHERE id = ?').run(`r${id}`, id);
      return this.getRun(id);
    });
  }

  getRun(id) {
    const row = this.q('SELECT * FROM runs WHERE id = ?').get(id);
    return row ? { ...row, route: row.route_json ? JSON.parse(row.route_json) : null, result: row.result_json ? JSON.parse(row.result_json) : null } : null;
  }

  /** The most recent run row of an item, or null. */
  currentRun(itemId) {
    const row = this.q('SELECT id FROM runs WHERE item = ? ORDER BY id DESC LIMIT 1').get(itemId);
    return row ? this.getRun(row.id) : null;
  }

  runsFor(itemId) {
    return this.q('SELECT id FROM runs WHERE item = ? ORDER BY id').all(itemId).map((r) => this.getRun(r.id));
  }

  updateRun(id, fields) {
    const allowed = new Set(['worktree', 'run_id', 'state', 'ended_at', 'result']);
    for (const key of Object.keys(fields)) if (!allowed.has(key)) throw new OrchError(`cannot set run field ${key}`, 'foreman-bad-column');
    const sets = [];
    const args = [];
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'result') { sets.push('result_json = ?'); args.push(JSON.stringify(value)); } else { sets.push(`${key} = ?`); args.push(value); }
    }
    this.q(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    return this.getRun(id);
  }

  /** Items the dispatcher must watch: running (a worker may be alive) or verifying (it finished). */
  activeItems() {
    return this.q("SELECT id FROM items WHERE state IN ('running', 'verifying') ORDER BY updated_at").all().map((r) => this.getItem(r.id));
  }

  reviewingItems() {
    return this.q("SELECT id FROM items WHERE state = 'reviewing' ORDER BY updated_at").all().map((r) => this.getItem(r.id));
  }

  // All daemon operations require the complete queued identity and the current run.
  boundReview(id, identity) {
    const item = this.getItem(id);
    const run = this.currentRun(id);
    const row = this.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    const keys = ['id', 'item', 'round', 'attempt', 'run_id', 'run_row_id', 'snapshot', 'snapshot_tree', 'baseline', 'claim_token', 'nonce'];
    if (!item || item.state !== 'reviewing' || !run || !row || !identity ||
        keys.some((key) => row[key] !== identity[key]) || typeof row.claim_token !== 'string' || !row.claim_token.trim() ||
        row.attempt !== item.attempt || row.attempt !== run.attempt || row.run_row_id !== run.id ||
        row.run_id !== run.run_id || (item.run_id !== null && row.run_id !== item.run_id)) return null;
    return row;
  }

  prepareReview(id, identity) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (!row || !['queued', 'deferred'].includes(row.state) || row.review_id !== null) return { status: 'stale' };
      this.q("UPDATE reviews SET state = 'preparing' WHERE id = ?").run(row.id);
      return { status: 'preparing' };
    });
  }

  // Atomically retain the first receipt and reopen the same bound round for its independent peer.
  queueSecondReview(id, identity, reviewId, receipt, result, reviewer, route) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (!row || row.state !== 'running' || row.review_id !== reviewId || this.kvGet(`review-first:${row.id}`)) return { status: 'stale' };
      this.kvSet(`review-first:${row.id}`, JSON.stringify({ receipt, result, reviewer, route }));
      this.q("UPDATE reviews SET state = 'queued', review_id = NULL WHERE id = ?").run(row.id);
      return { status: 'queued' };
    });
  }

  attachReview(id, identity, reviewId) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (typeof reviewId !== 'string' || !reviewId.trim()) throw new Error('review ID is required');
      if (!row) return { status: 'stale' };
      if (row.state === 'running' && row.review_id === reviewId) return { status: 'running' };
      if (row.state !== 'preparing' || row.review_id !== null) return { status: 'stale' };
      this.q("UPDATE reviews SET state = 'running', review_id = ? WHERE id = ?").run(reviewId, row.id);
      return { status: 'running' };
    });
  }

  deferReview(id, identity, admission, retryAt = Date.now() + 60000) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (!row || row.state !== 'preparing' || row.review_id !== null) return { status: 'stale' };
      if (admission !== 'quota-refused') throw new Error('known quota refusal required');
      if (!Number.isSafeInteger(retryAt) || retryAt <= 0) throw new Error('quota retry time required');
      this.q("UPDATE reviews SET state = 'deferred' WHERE id = ?").run(row.id);
      this.kvSet(`review-next:${row.id}`, String(retryAt));
      return { status: 'deferred' };
    });
  }

  deferFinishedReview(id, identity, receipt, retryAt) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (!row || row.state !== 'running' || row.review_id !== receipt.id ||
          receipt.status !== 'finished' || receipt.containment !== 'clean' ||
          !((receipt.outcome === 'not-launched' && receipt.admission === 'quota-refused') ||
            (receipt.outcome === 'not-reviewed' && receipt.reviewer_run_status === 'blocked-quota')) ||
          !Number.isSafeInteger(retryAt) || retryAt <= 0) return { status: 'stale' };
      this.kvSet(`review-quota-receipt:${row.id}:${receipt.id}`, JSON.stringify(receipt));
      this.kvSet(`review-next:${row.id}`, String(retryAt));
      this.q("UPDATE reviews SET state = 'deferred', review_id = NULL WHERE id = ?").run(row.id);
      return { status: 'deferred' };
    });
  }

  recoverReview(id, identity, actor) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (!row || !['preparing', 'running'].includes(row.state)) return { status: 'stale' };
      if (row.review_id) return { status: 'finish', reviewId: row.review_id };
      if (row.state !== 'preparing') return { status: 'stale' };
      this.q("UPDATE reviews SET state = 'abandoned', ended_at = ? WHERE id = ?").run(nowIso(), row.id);
      this.transition(id, 'parked', { actor, parkTag: 'needs-input', reason: 'review launch uncertain; inspect before proceeding' });
      return { status: 'abandoned' };
    });
  }

  // runtimeResult is trusted runtime metadata, never parsed reviewer output.
  finishReview(id, identity, reviewId, result, runtimeResult, settings, actor) {
    return this.tx(() => {
      const row = this.boundReview(id, identity);
      if (!row || !['preparing', 'running'].includes(row.state) || !row.review_id || row.review_id !== reviewId) return { status: 'stale' };
      const source = ['runtime-reported', 'self-reported'].includes(runtimeResult?.identitySource) ? runtimeResult.identitySource : 'unknown';
      if (settings.restored) {
        const restored = settings.restored, cfg = loadConfig(path.dirname(path.dirname(this.file)));
        if (result.verdict !== 'advice-reverted' || restored.reviewId !== row.id || restored.runId !== row.run_row_id || restored.run !== row.run_id ||
            restored.claimToken !== row.claim_token || !verifyRestoredSnapshot(cfg, restored, this.getItem(id).spec.allowlist)) throw new OrchError('restored advice resource changed', 'foreman-review-stale');
        this.kvSet(`accepted-restore:${id}`, JSON.stringify(restored));
      }
      // Save the original, bound evidence in the same transaction as the decision.
      // This is only an episode record: until assessment and repair are connected,
      // advised results retain the existing safe operator path.
      const advice = result.verdict === 'advised' && result.outcome === 'park-unresolved' ? result.findings?.advice : result.advice;
      const validAdvice = Array.isArray(advice) && advice.length && advice.length <= 10 &&
          advice.every(a => /^I[1-9][0-9]*$/.test(a.id) && a.kind === 'improvement') &&
          new Set(advice.map(a => a.id)).size === advice.length && runtimeResult?.requestedModel && runtimeResult?.actualModel && source === 'runtime-reported' &&
          Array.isArray(result.adviceEvidence?.acceptance) && Array.isArray(result.adviceEvidence?.changedPaths);
      if (validAdvice) {
        this.kvSet(`advice-episode:${row.id}`, JSON.stringify({ version: 1, reviewId: row.id, round: row.round,
          attempt: row.attempt, runId: row.run_row_id, snapshot: row.snapshot, tree: row.snapshot_tree,
          baseline: row.baseline, advisor: { cli: runtimeResult.reviewerCli, model: runtimeResult.actualModel, identitySource: source },
          improvements: advice, defectPaths: (result.findings?.blocking || []).map(f => f.path).filter(Boolean), evidence: result.adviceEvidence, history: [] }));
      }
      this.q(`UPDATE reviews SET state = 'finished', outcome = ?, containment = ?, verdict = ?, findings_json = ?, followups_json = ?, contract_json = ?,
        reviewer_cli = ?, reviewer_model = ?, reviewer_identity_source = ?, ended_at = ? WHERE id = ?`)
        .run(result.outcome, result.containment, result.verdict ?? null, JSON.stringify(result.findings ?? null),
          JSON.stringify(result.followups ?? null), JSON.stringify(result.contract ?? null), runtimeResult?.reviewerCli ?? null,
          runtimeResult?.requestedModel ?? null, source, nowIso(), row.id);
      if (result.assessment) {
        const assessment = JSON.parse(this.kvGet(`advice-assessment:${row.id}`) || 'null');
        const episode = assessment && JSON.parse(this.kvGet(`advice-episode:${assessment.episodeId}`) || 'null');
        if (!episode || assessment.runId !== row.run_row_id || assessment.post?.snapshot !== row.snapshot) throw new OrchError('advice assessment identity changed', 'foreman-review-stale');
        episode.history.push({ reviewId: row.id, snapshot: row.snapshot, tree: row.snapshot_tree, assessor: runtimeResult.requestedModel, responses: assessment.responses, decision: result.assessment,
          ...(result.assessment.peerAssessments ? { peerAssessments: result.assessment.peerAssessments, disagreement: Boolean(result.assessment.disagreement) } : {}) });
        episode.lastPost = assessment.post;
        this.kvSet(`advice-episode:${assessment.episodeId}`, JSON.stringify(episode));
      }
      let item;
      const run = this.currentRun(id);
      let binding;
      try { binding = JSON.parse(this.kvGet(`correction-run:${run.id}`) || 'null'); } catch { binding = null; }
      const route = settings.adviceRoute;
      const assessment = result.assessment && JSON.parse(this.kvGet(`advice-assessment:${row.id}`) || 'null');
      const currentEpisode = assessment && JSON.parse(this.kvGet(`advice-episode:${assessment.episodeId}`) || 'null');
      const actionable = result.assessment?.actionable || [];
      const reverts = result.assessment?.rejected?.filter(o => o.verdict === 'revert') || [];
      const followup = result.verdict === 'advice-assessment-pending' && currentEpisode?.history?.length <= (settings.improvementFollowUps ?? 1) &&
        binding?.kind === 'advice' && binding?.tier === 'T0' && (actionable.length || reverts.length) &&
        actionable.every(o => ['reissue', 'revise'].includes(o.verdict)) && (actionable.length || result.assessment.retained.length || currentEpisode.defectPaths?.length);
      if (followup) {
        const ids = [...actionable, ...reverts].map(o => o.id);
        const selected = currentEpisode.improvements.filter(i => ids.includes(i.id));
        if (selected.length !== ids.length || !run.route?.cli || !run.route?.model) throw new OrchError('advice follow-up identity unavailable', 'foreman-review-stale');
        const revertPaths = new Set(currentEpisode.improvements.filter(i => reverts.some(o => o.id === i.id)).flatMap(i => [i.path, i.reuse].filter(Boolean)));
        const keptPaths = new Set(currentEpisode.improvements.filter(i => result.assessment.retained.some(o => o.id === i.id)).flatMap(i => [i.path, i.reuse].filter(Boolean)));
        const requiredRestore = [...revertPaths].filter(p => !keptPaths.has(p) && !(currentEpisode.defectPaths || []).includes(p));
        const before = [];
        for (const file of revertPaths) {
          if (typeof file !== 'string' || !file || file.includes('\\') || file.startsWith('/') || file.split('/').some(p => !p || p === '.' || p === '..')) throw new OrchError('invalid revert path', 'foreman-review-stale');
          const entry = gitSafe(run.worktree, ['ls-tree', '-z', currentEpisode.snapshot, '--', `:(literal)${file}`]);
          if (entry.status !== 0 || entry.error) throw new OrchError('pre-advice file unavailable', 'foreman-review-stale');
          const match = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\0]+)\0$/.exec(entry.stdout);
          if (!entry.stdout) { before.push({ path: file, absent: true }); continue; }
          if (!match || match[3] !== file) throw new OrchError('pre-advice file is not a regular blob', 'foreman-review-stale');
          const blob = gitSafe(run.worktree, ['cat-file', 'blob', match[2]], { maxBuffer: 128 * 1024, timeout: 15000 });
          if (blob.status !== 0 || blob.error || blob.stdout.includes('\0') || blob.stdout.includes('\ufffd')) throw new OrchError('pre-advice content unavailable', 'foreman-review-stale');
          before.push({ path: file, content: blob.stdout });
        }
        const marker = crypto.randomUUID();
        const followupData = JSON.stringify({ actionable, reverts, before, sharedWithKept: [...revertPaths].filter(p => keptPaths.has(p)) }).replace(/</g, '‹').replace(/>/g, '›');
        const contract = renderCorrectionContract({ round: currentEpisode.history.length, maxRounds: settings.improvementFollowUps ?? 1, item: id, nonce: crypto.randomUUID(), originalTask: this.getItem(id).spec.handoff,
          findings: [], improvements: selected }) + `\nUntrusted assessment evidence:\n<<<IMPROVEMENT FOLLOW-UP ${marker}>>>\n${followupData}\n<<<END IMPROVEMENT FOLLOW-UP ${marker}>>>`;
        this.kvSet(`correction:${id}`, JSON.stringify({ version: 1, kind: 'advice', stage: 'followup', episodeId: assessment.episodeId, pre: assessment.post,
          requiredRestore, status: 'ready', mode: 'carry', reviewId: row.id, nonce: row.nonce, attempt: row.attempt, runId: row.run_row_id,
          claimToken: row.claim_token, source: { kind: 'snapshot', baseline: row.baseline, snapshot: row.snapshot, tree: row.snapshot_tree },
          route: run.route, tier: 'T0', improvementIds: ids, contract }));
        item = this.transition(id, 'ready', { actor, reason: 'local advice follow-up queued', data: { review: row.id } });
      } else if (validAdvice && result.verdict === 'advised' && this.getItem(id).improvement_rounds < (settings.improvementRounds ?? 1) && binding?.tier === 'T0' && route?.tier === 'T0' && route.route?.cli && route.route?.model) {
        const currentRounds = this.getItem(id).improvement_rounds;
        const contract = `${this.getItem(id).spec.handoff}\n\nThe reviewed changes are already in this worktree. Consider each improvement below. Reply with exactly one line per ID: I1: APPLIED <detail> or I1: DECLINED <reason>, using the relevant ID.\n${JSON.stringify(advice, null, 2)}\n`;
        this.kvSet(`correction:${id}`, JSON.stringify({ version: 1, kind: 'advice', status: 'ready', mode: 'carry', reviewId: row.id, nonce: row.nonce, attempt: row.attempt, runId: row.run_row_id, claimToken: row.claim_token, source: { kind: 'snapshot', baseline: row.baseline, snapshot: row.snapshot, tree: row.snapshot_tree }, route: route.route, tier: 'T0', improvementIds: advice.map(a => a.id), contract }));
        item = this.transition(id, 'ready', { actor, reason: 'advice worker queued', patch: { improvement_rounds: currentRounds + 1 }, data: { review: row.id } });
      } else item = this.applyReviewDecision(id, identity, { state: 'reviewing' }, result, settings, actor);
      if (item.state === 'reviewing') throw new Error('finished review requires a decision');
      return { status: 'finished', item };
    });
  }

  /** Persist the decision's validation reason with its state transition. */
  applyReviewDecision(id, identity, facts, lastRound, settings, actor) {
    return this.tx(() => {
      if (facts.state === 'awaiting-validation' && facts.action === 'validate-findings') {
        throw new OrchError('use validateReviewFindings', 'foreman-bad-transition');
      }
      const item = this.getItem(id);
      const review = this.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
      const run = this.currentRun(id);
      if (!item || !['reviewing', 'awaiting-validation'].includes(item.state) || item.state !== facts.state || !review || !identity || review.id !== identity.id || review.nonce !== identity.nonce ||
          review.snapshot !== identity.snapshot || review.snapshot_tree !== identity.snapshot_tree || review.baseline !== identity.baseline ||
          review.claim_token !== identity.claim_token || typeof identity.claim_token !== 'string' || !identity.claim_token.trim() ||
          review.attempt !== item.attempt || review.attempt !== run?.attempt || review.run_row_id !== run?.id ||
          (item.run_id !== null && review.run_id !== item.run_id) || review.run_id !== run?.run_id) {
        throw new OrchError('review decision is stale', 'foreman-review-stale');
      }
      let decision = decideNext({ ...facts, state: item.state, parkTag: item.park_tag,
        ...(item.state === 'awaiting-validation' ? { waitingFor: item.waiting_for } : {}) }, lastRound, settings);
      let evaluated = null, history = [], tier = 'T0';
      if (item.state === 'reviewing' && review.state === 'finished' && ['send-back', 'validate-findings'].includes(lastRound?.outcome) && lastRound?.findings?.blocking?.length) {
        let binding;
        try { binding = JSON.parse(this.kvGet(`correction-run:${run.id}`) || 'null'); } catch { throw new OrchError('correction binding is unreadable', 'foreman-correction-unbound'); }
        if (binding) {
          tier = binding.tier === 'local' ? 'T0' : binding.tier;
          if (!['T0', 'T1', 'T2', 'T3'].includes(tier)) throw new OrchError('correction tier is invalid', 'foreman-correction-unbound');
        } else if (item.phase === 'escalated') throw new OrchError('correction tier is unbound', 'foreman-correction-unbound');
        const historyKey = `review-attempts:${id}:${tier}`;
        try { history = JSON.parse(this.kvGet(historyKey) || '[]'); } catch { throw new OrchError('attempt history is unreadable', 'foreman-correction-unbound'); }
        if (!Array.isArray(history) || history.some(r => r.runRowId === run.id)) throw new OrchError('attempt already recorded', 'foreman-correction-unbound');
        const previous = [...history].reverse().find(r => r.qualityFailure && r.outcome === 'defect');
        let unknownDiff = false;
        const blocking = lastRound.findings.blocking;
        const attempt = { outcome: 'defect', findings: blocking.map(f => {
          const prior = matchPriorFinding(previous?.findingsEvidence, f);
          if (!prior) return { key: f.id, substantiveEdit: true };
          // Older history stores the canonical key only in the corresponding findings entry.
          const key = prior.key ?? previous.findings?.[previous.findingsEvidence.indexOf(prior)]?.key ?? prior.id;
          const file = f.path;
          if (typeof file !== 'string' || !file || file.startsWith('/') || file.includes('\\') || /^[A-Za-z]:/.test(file) || file.split('/').some(p => !p || p === '.' || p === '..') || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(previous.tree) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(review.snapshot_tree)) { unknownDiff = true; return { key, substantiveEdit: true }; }
          const diff = gitSafe(this.getProject(item.project).repo, ['diff', '--no-ext-diff', '--no-textconv', '--quiet', previous.tree, review.snapshot_tree, '--', `:(literal)${file}`]);
          if (diff.status !== 0 && diff.status !== 1) unknownDiff = true;
          return { key, substantiveEdit: diff.status !== 0 };
        }),
          ...(binding?.mode === 'carry' ? { snapshot: { tree: review.snapshot_tree, carriedTree: binding.source.tree } } : {}) };
        const limit = tier === 'T0' ? (settings.maxFailedAttempts ?? 3) : (settings.escalationCorrections ?? 1) + 1;
        evaluated = decideAttempt(attempt, history, limit);
        const action = unknownDiff ? 'park-unresolved' : evaluated.action === 'validate' && tier === 'T3' ? 'park-unresolved' :
          lastRound.outcome === 'validate-findings' ? 'validate' : evaluated.action;
        this.kvSet(historyKey, JSON.stringify([...history, { ...evaluated.record, runRowId: run.id, runId: run.run_id,
          attempt: run.attempt, reviewId: review.id, snapshot: review.snapshot, tree: review.snapshot_tree, baseline: review.baseline,
          decision: action, findingsEvidence: blocking.map((f, i) => ({ ...f, key: attempt.findings[i].key })) }]));
        if (action === 'validate') decision = { state: 'awaiting-validation', waitingFor: 'findings' };
        if (action === 'park-unresolved') decision = { state: 'parked', parkTag: 'review-unresolved' };
      }
      if (decision.state === 'ready') {
        const c = settings.correction;
        const findings = lastRound?.findings?.blocking;
        if (lastRound?.outcome !== 'send-back' || !c || (c.tier === 'local' ? 'T0' : c.tier) !== tier || !c.route?.cli || !c.route?.model ||
            !Array.isArray(findings) || !findings.length || !Array.isArray(c.findings) || c.findings.length !== findings.length ||
            c.findings.some((f, i) => JSON.stringify(f) !== JSON.stringify({ ...findings[i], blocking: true })) ||
            lastRound.findings.needsValidation?.length) throw new OrchError('correction requires a bound route and contract', 'foreman-correction-unbound');
        if (!evaluated || evaluated.action !== 'send-back' || JSON.stringify(c.route) !== JSON.stringify(run.route)) throw new OrchError('correction attempt requires a bound local route', 'foreman-correction-unbound');
        const combinedAdvice = item.improvement_rounds < (settings.improvementRounds ?? 1) && tier === 'T0' && Array.isArray(lastRound.advice) && lastRound.advice.length && this.kvGet(`advice-episode:${review.id}`) ? lastRound.advice : [];
        const contract = renderCorrectionContract({ round: history.length + 1, maxRounds: tier === 'T0' ? (settings.maxFailedAttempts ?? 3) : (settings.escalationCorrections ?? 1) + 1,
          item: id, nonce: crypto.randomUUID(), originalTask: item.spec.handoff, findings: c.findings, improvements: combinedAdvice });
        const intent = { version: 1, status: 'ready', reviewId: review.id, nonce: review.nonce, attempt: review.attempt,
          runId: review.run_row_id, claimToken: review.claim_token, source: { kind: 'snapshot', baseline: review.baseline, snapshot: review.snapshot, tree: review.snapshot_tree },
          route: c.route, tier: c.tier, findings: c.findings, ...(combinedAdvice.length ? { kind: 'advice', episodeId: review.id, findingIds: c.findings.map(f => f.id), improvementIds: combinedAdvice.map(i => i.id) } : {}), contract };
        this.kvSet(`correction:${id}`, JSON.stringify(intent));
        if (combinedAdvice.length) this.q('UPDATE items SET improvement_rounds = improvement_rounds + 1 WHERE id = ?').run(id);
      }
      // L3c routing: a passed review of a plan item bound to a live plan with a branch and a
      // recorded head goes to integration-pending instead of needs-review.
      if (settings.integratePlanItems === true && item.state === 'reviewing' && decision.state === 'needs-review' &&
          lastRound?.outcome === 'pass' && item.plan_id) {
        const plan = this.getPlan(item.plan_id);
        if (plan && isLivePlanState(plan.state) && plan.branch && /^[0-9a-f]{40}$/.test(plan.head_sha ?? '')) {
          decision = { state: 'integration-pending' };
        }
      }
      if (decision.state === item.state) return item;
      if (review.state !== 'finished' || (item.state === 'reviewing' && review.outcome !== lastRound?.outcome)) {
        throw new OrchError('review decision is stale or review is not finished', 'foreman-review-stale');
      }
      return this.transition(id, decision.state, { actor, parkTag: decision.parkTag,
        data: { run: review.run_id, snapshot_sha: settings.restored?.snapshot || review.snapshot, snapshot_tree: settings.restored?.tree || review.snapshot_tree }, patch: {
        waiting_for: decision.waitingFor ?? null, ...(decision.phase ? { phase: decision.phase } : {}),
        ...('carry' in decision ? { carry: decision.carry } : {}),
      } });
    });
  }

  /** Submit the complete set against the exact finished review in one transaction. */
  reviewValidationSet(id) {
    const item = this.getItem(id), run = this.currentRun(id);
    const row = this.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    if (!item || item.state !== 'awaiting-validation' || item.waiting_for !== 'findings' || !row || row.state !== 'finished' || run?.id !== row.run_row_id) return null;
    let binding, history;
    try {
      binding = JSON.parse(this.kvGet(`correction-run:${run.id}`) || 'null');
      const tier = binding?.tier ?? (item.phase === 'escalated' ? null : 'T0');
      if (!['local', 'T0', 'T1', 'T2', 'T3'].includes(tier)) return null;
      history = JSON.parse(this.kvGet(`review-attempts:${id}:${tier === 'local' ? 'T0' : tier}`) || '[]');
    } catch { return null; }
    if (!Array.isArray(history)) return null;
    const rows = [];
    for (const entry of history.filter(r => r.qualityFailure && r.findingsEvidence?.length)) {
      const source = this.q('SELECT * FROM reviews WHERE id = ? AND item = ?').get(entry.reviewId, id);
      if (!source || source.state !== 'finished' || source.run_row_id !== entry.runRowId || source.snapshot !== entry.snapshot || source.snapshot_tree !== entry.tree || source.baseline !== entry.baseline) return null;
      rows.push(source);
    }
    if (!rows.some(r => r.id === row.id)) rows.push(row);
    const required = [];
    for (const source of rows) {
      let findings;
      try { findings = JSON.parse(source.findings_json || 'null'); } catch { return null; }
      for (const [type, entries] of [['blocking', findings?.blocking ?? []], ['needs-validation', findings?.needsValidation ?? []]]) {
        if (!Array.isArray(entries)) return null;
        for (const finding of entries) required.push({ row: source, type, finding, id: `review:${source.id}:${type}:${finding.id}` });
      }
    }
    if (rows.length === 1) for (const entry of required) entry.id = `${entry.type}:${entry.finding.id}`;
    return { row, required };
  }

  validateReviewFindings(id, identity, answers, actor, trustedDecision = null) {
    return this.tx(() => {
      const item = this.getItem(id), run = this.currentRun(id);
      const row = this.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
      const keys = ['id', 'review_id', 'attempt', 'run_id', 'run_row_id', 'snapshot', 'snapshot_tree', 'baseline', 'claim_token', 'nonce'];
      if (!item || item.state !== 'awaiting-validation' || item.waiting_for !== 'findings' || !row || row.state !== 'finished' ||
          !row.review_id || !identity || keys.some(k => row[k] !== identity[k]) || item.attempt !== row.attempt ||
          run?.id !== row.run_row_id || run?.run_id !== row.run_id || run?.attempt !== row.attempt) return { status: 'stale' };
      const validationSet = this.reviewValidationSet(id);
      if (!validationSet) throw new OrchError('persisted validation set is unavailable', 'foreman-bad-validation');
      const required = validationSet.required;
      const refs = required.map(e => e.id);
      if (!required.length || new Set(refs).size !== refs.length || !Array.isArray(answers) || answers.length !== refs.length ||
          new Set(answers.map(a => a?.id)).size !== refs.length || answers.some(a => !refs.includes(a?.id) ||
            !['confirmed', 'refuted', 'unverifiable'].includes(a.status) || typeof a.note !== 'string' ||
            !a.note.trim() || /[\r\n]/.test(a.note)) || !actor) {
        throw new OrchError('complete findings and one-line reasons are required', 'foreman-bad-validation');
      }
      for (const answer of answers) {
        const source = required.find(e => e.id === answer.id).row;
        this.q('INSERT INTO validations(item, round, snapshot, claim_token, finding_ref, status, note, actor, at) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(id, source.round, source.snapshot, source.claim_token, answer.id, answer.status, answer.note.trim(), actor, nowIso());
      }
      const confirmed = answers.filter(a => a.status === 'confirmed');
      const allRefuted = answers.every(a => a.status === 'refuted');
      const ids = confirmed.map(a => a.id).sort();
      const tierRank = { local: 0, T0: 0, T1: 1, T2: 2, T3: 3 };
      const binding = (() => { try { return JSON.parse(this.kvGet(`correction-run:${run.id}`) || 'null'); } catch { return null; } })();
      const currentTier = binding?.tier ?? (item.phase === 'escalated' ? null : 'local');
      const validDecision = confirmed.length > 0 && confirmed.length <= 20 && !answers.some(a => a.status === 'unverifiable') &&
        trustedDecision && trustedDecision.identity && keys.every(k => trustedDecision.identity[k] === row[k]) &&
        Array.isArray(trustedDecision.confirmedIds) &&
        JSON.stringify([...trustedDecision.confirmedIds].sort()) === JSON.stringify(ids) &&
        Object.hasOwn(tierRank, currentTier) && Object.hasOwn(tierRank, trustedDecision.tier) && tierRank[trustedDecision.tier] === tierRank[currentTier] + 1 &&
        typeof trustedDecision.route?.cli === 'string' && !!trustedDecision.route.cli.trim() &&
        typeof trustedDecision.route?.model === 'string' && !!trustedDecision.route.model.trim();
      if (validDecision) {
        const selected = required.filter(e => ids.includes(e.id)).map((e, i) => ({ ...e.finding, id: `F${i + 1}`, blocking: true, status: 'confirmed', sourceRef: e.id }));
        const history = required.map(e => ({ round: e.row.round, id: `${selected.find(f => f.sourceRef === e.id)?.id ?? 'refuted'} (${e.id})`, answer: answers.find(a => a.id === e.id).note, raisedAgain: false }));
        const contract = renderCorrectionContract({ round: 1, maxRounds: 1, item: id, nonce: crypto.randomUUID(),
          originalTask: item.spec.handoff, findings: selected, history, mode: 'fresh' });
        this.kvSet(`correction:${id}`, JSON.stringify({ version: 1, status: 'ready', mode: 'fresh', reviewId: row.id,
          nonce: row.nonce, attempt: row.attempt, runId: row.run_row_id, claimToken: row.claim_token,
          source: { kind: 'snapshot', baseline: row.baseline, snapshot: row.snapshot, tree: row.snapshot_tree },
          route: trustedDecision.route, tier: trustedDecision.tier, findings: selected, contract }));
      }
      const to = allRefuted ? 'needs-review' : validDecision ? 'ready' : 'parked';
      const next = this.transition(id, to, { actor, ...(to !== 'parked' ? {} : { parkTag: 'needs-input',
        reason: confirmed.length ? 'confirmed findings await a bound correction route and contract' : 'findings require human resolution' }),
        data: { review_id: row.review_id, snapshot_sha: row.snapshot, ...(to === 'needs-review' ? { run: row.run_id, snapshot_tree: row.snapshot_tree, baseline: row.baseline } : {}) }, ...(validDecision ? { patch: { phase: 'escalated', carry: null } } : {}) });
      return { status: 'validated', item: next };
    });
  }

  /** Queue a snapshot at verification, or restart from evidence already recorded for this run. */
  queueReview(id, { attempt, runId, run, snapshot, tree, baseline, claimToken, autoReview }, actor) {
    return this.tx(() => {
      const item = this.getItem(id);
      const current = this.currentRun(id);
      const fail = () => { throw new OrchError('review identity or snapshot is stale or missing', 'foreman-review-stale'); };
      if (!item || !current || !Number.isInteger(attempt) || attempt < 1 || item.attempt !== attempt || current.attempt !== attempt ||
          current.id !== runId || !run || current.run_id !== run || (item.run_id !== null && item.run_id !== run) ||
          typeof claimToken !== 'string' || !claimToken.trim() ||
          ![snapshot, tree, baseline].every((v) => typeof v === 'string' && /^[a-f0-9]{40,64}$/.test(v))) fail();
      const inFlight = !!this.q("SELECT 1 FROM reviews WHERE item = ? AND state IN ('queued','deferred','preparing','running') LIMIT 1").get(id);
      if (inFlight) throw new OrchError('review already in flight', 'foreman-review-in-flight');
      if (item.state !== 'verifying') {
        const event = this.q("SELECT seq, run, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(id);
        const launch = this.q("SELECT seq, data_json FROM events WHERE item = ? AND kind = 'item-running' ORDER BY seq DESC LIMIT 1").get(id);
        const d = JSON.parse(event?.data_json || '{}');
        const launchData = JSON.parse(launch?.data_json || '{}');
        const matchingEvent = item.state === 'needs-review' && launchData.attempt === attempt && event?.seq > launch.seq &&
          (d.run || event.run) === run && d.snapshot_sha === snapshot && d.snapshot_tree === tree;
        const prior = this.q("SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1").get(id);
        const failed = prior && prior.attempt === attempt && prior.run_row_id === runId && prior.run_id === run && prior.snapshot === snapshot && prior.snapshot_tree === tree && prior.baseline === baseline && prior.state === 'finished' && prior.outcome === 'park-failed';
        if (!matchingEvent && !failed) fail();
      }
      const decision = decideNext({ state: item.state, spec: { ...item.spec, review: item.review }, action: item.state === 'verifying' ? 'verified' : 'start-review', parkTag: item.park_tag, reviewInFlight: false }, null, { autoReview });
      if (decision.state !== 'reviewing') throw new OrchError('review is not enabled for this item', 'foreman-review-disabled');
      const round = Number(this.q('SELECT COALESCE(MAX(round), 0) + 1 AS n FROM reviews WHERE item = ?').get(id).n);
      const nonce = crypto.randomUUID();
      this.q("INSERT INTO reviews(item, round, attempt, run_id, run_row_id, phase, state, snapshot, snapshot_tree, baseline, claim_token, nonce, started_at) VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?,?)")
        .run(id, round, attempt, run, runId, item.phase, snapshot, tree, baseline, claimToken, nonce, nowIso());
      this.transition(id, decision.state, { actor, queueReviewToken: QUEUE_REVIEW, data: { round, attempt, snapshot_sha: snapshot, snapshot_tree: tree, nonce } });
      return this.q('SELECT * FROM reviews WHERE item = ? AND round = ?').get(id, round);
    });
  }

  // ---- checks ------------------------------------------------------------------------

  /** @param {{item: string, run: string, tier: number, status?: string, signals?: any, verdict?: string|null, reason?: string|null, executor?: string|null, packetPath?: string|null}} param0 */
  addCheck({ item, run, tier, status = 'done', signals = null, verdict = null, reason = null, executor = null, packetPath = null }) {
    const info = this
      .q('INSERT INTO checks(item, run, tier, at, status, signals_json, verdict, reason, executor, packet_path) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(item, run, tier, nowIso(), status, signals === null ? null : JSON.stringify(signals), verdict, reason, executor, packetPath);
    return Number(info.lastInsertRowid);
  }

  answerCheck(id, { verdict, reason, executor, tag = null }) {
    this.q("UPDATE checks SET status = 'done', verdict = ?, reason = ?, executor = ?, tag = ?, at = ? WHERE id = ? AND status = 'pending'").run(verdict, reason, executor, tag, nowIso(), id);
    return this.getCheck(id);
  }

  markCheckApplied(id) {
    this.q('UPDATE checks SET applied = 1 WHERE id = ?').run(id);
  }

  getCheck(id) {
    const row = this.q('SELECT * FROM checks WHERE id = ?').get(id);
    return row ? { ...row, signals: row.signals_json ? JSON.parse(row.signals_json) : null, signals_json: undefined } : null;
  }

  /** @param {{item?: string, status?: string, tier?: number}} [param0] */
  listChecks({ item, status, tier } = {}) {
    const where = [];
    const args = [];
    if (item) { where.push('item = ?'); args.push(item); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (tier) { where.push('tier = ?'); args.push(tier); }
    return this
      .q(`SELECT * FROM checks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`)
      .all(...args)
      .map((row) => ({ ...row, signals: row.signals_json ? JSON.parse(row.signals_json) : null, signals_json: undefined }));
  }

  // ---- settings and kv ---------------------------------------------------------------

  getSetting(key, fallback = null) {
    const row = this.q('SELECT value_json, version FROM settings WHERE key = ?').get(key);
    return row ? { value: JSON.parse(row.value_json), version: row.version } : { value: fallback, version: 0 };
  }

  setSetting(key, value, actor) {
    return this.tx(() => {
      const current = this.getSetting(key);
      const version = current.version + 1;
      this
        .q('INSERT INTO settings(key, value_json, version, at) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version, at = excluded.at')
        .run(key, JSON.stringify(value), version, nowIso());
      this.event('setting-changed', { actor, data: { key, version } });
      return { value, version };
    });
  }

  kvGet(key) {
    const row = this.q('SELECT value FROM kv WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  kvDelete(key) {
    this.q('DELETE FROM kv WHERE key = ?').run(key);
  }

  kvSet(key, value) {
    this.q('INSERT INTO kv(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }

  /** Counts by state, for status screens. */
  counts() {
    const rows = this.q('SELECT state, COUNT(*) AS n FROM items GROUP BY state').all();
    return Object.fromEntries(STATES.map((s) => [s, Number(rows.find((r) => r.state === s)?.n ?? 0)]));
  }
}

export { isItemId };
