/** CI TIER: unit-pure. Exercises the real migration on an existing grant in SQLite. */
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { freshDb } from "./helpers/d1";

test("the attestation migration keeps the earlier grant and permission and adds nullable columns", () => {
  const directory = join(import.meta.dir, "../src/db/migrations");
  const migrations = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const migration = migrations.find((file) => file.endsWith("_collaborator_attestation.sql"));
  if (!migration) throw new Error("Collaborator attestation migration is missing");

  using db = freshDb(migrations.slice(0, migrations.indexOf(migration)));
  db.run(`INSERT INTO users (username, email, status, role)
            VALUES ('mig-owner', 'mig-owner@nemar.test', 'approved', 'member'),
                   ('mig-person', 'mig-person@nemar.test', 'approved', 'member')`);
  db.run(`INSERT INTO datasets (dataset_id, name, owner_user_id, status)
           SELECT 'nm050000', 'Migration fixture', id, 'active' FROM users WHERE username = 'mig-owner'`);
  db.run(`INSERT INTO dataset_collaborators (dataset_id, user_id, granted_by, access_type)
           SELECT d.id, u.id, d.owner_user_id, 'invited'
           FROM datasets d, users u WHERE u.username = 'mig-person' AND d.dataset_id = 'nm050000'`);
  db.run(`INSERT INTO user_s3_permissions (user_id, s3_prefix, permission)
           SELECT id, 'nm050000', 'read_write' FROM users WHERE username = 'mig-person'`);

  db.exec(readFileSync(join(directory, migration), "utf8"));

  expect(
    db.query("SELECT attested_at, attestation_version FROM dataset_collaborators").all(),
  ).toEqual([{ attested_at: null, attestation_version: null }]);
  expect(
    db.query("SELECT permission FROM user_s3_permissions WHERE s3_prefix = 'nm050000'").all(),
  ).toEqual([{ permission: "read_write" }]);
});
