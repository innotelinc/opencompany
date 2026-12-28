-- Plan runs used to insert a new project row every time they ran. Keep one
-- project per company and normalized name: move the work of the duplicate rows
-- to the row with the most tasks (then deliverables, then oldest), delete the
-- duplicates, and enforce the rule with a unique index.

-- The old plan name carried the former product brand. It is the same project.
UPDATE projects
SET name = trim(substr(name, 1, length(name) - length(' (OpenCompany)')))
WHERE lower(name) LIKE '% (opencompany)'
  AND length(name) > length(' (opencompany)');

CREATE TEMP TABLE _project_dedupe AS
SELECT id AS duplicate_id, keeper_id
FROM (
  SELECT p.id,
         FIRST_VALUE(p.id) OVER (
           PARTITION BY p.company_id, lower(trim(p.name))
           ORDER BY (SELECT count(*) FROM tasks t WHERE t.project_id = p.id) DESC,
                    (SELECT count(*) FROM deliverables d WHERE d.project_id = p.id) DESC,
                    p.created_at ASC,
                    p.id ASC
         ) AS keeper_id
  FROM projects p
)
WHERE id <> keeper_id;

UPDATE tasks
SET project_id = (SELECT keeper_id FROM _project_dedupe WHERE duplicate_id = tasks.project_id)
WHERE project_id IN (SELECT duplicate_id FROM _project_dedupe);

UPDATE deliverables
SET project_id = (SELECT keeper_id FROM _project_dedupe WHERE duplicate_id = deliverables.project_id)
WHERE project_id IN (SELECT duplicate_id FROM _project_dedupe);

UPDATE decisions
SET project_id = (SELECT keeper_id FROM _project_dedupe WHERE duplicate_id = decisions.project_id)
WHERE project_id IN (SELECT duplicate_id FROM _project_dedupe);

UPDATE activity_events
SET project_id = (SELECT keeper_id FROM _project_dedupe WHERE duplicate_id = activity_events.project_id)
WHERE project_id IN (SELECT duplicate_id FROM _project_dedupe);

DELETE FROM projects WHERE id IN (SELECT duplicate_id FROM _project_dedupe);
DROP TABLE _project_dedupe;

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_company_name
  ON projects(company_id, lower(trim(name)));
