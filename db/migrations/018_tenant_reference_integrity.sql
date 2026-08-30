-- RLS는 runtime role의 row visibility를 제한하지만, schema owner나 break-glass admin의
-- 직접 write까지 서로 다른 company row를 연결하지 못하게 하지는 않는다. 이 migration은
-- 모든 tenant-scoped FK를 company-qualified FK 또는 derived-table trigger로 승격한다.

DO $$
DECLARE
  violation_count BIGINT;
  violation_samples TEXT[];
BEGIN
  WITH violations AS (
    SELECT format('agents.department_id:%s->departments:%s', agent.id, agent.department_id) AS detail
    FROM public.agents AS agent
    JOIN public.departments AS department ON department.id = agent.department_id
      AND department.company_id IS DISTINCT FROM agent.company_id
    UNION ALL
    SELECT format('agents.manager_agent_id:%s->agents:%s', agent.id, agent.manager_agent_id)
    FROM public.agents AS agent
    JOIN public.agents AS manager ON manager.id = agent.manager_agent_id
      AND manager.company_id IS DISTINCT FROM agent.company_id
    UNION ALL
    SELECT format('tasks.owner_agent_id:%s->agents:%s', task.id, task.owner_agent_id)
    FROM public.tasks AS task
    JOIN public.agents AS agent ON agent.id = task.owner_agent_id
      AND agent.company_id IS DISTINCT FROM task.company_id
    UNION ALL
    SELECT format('wiki_pages.source_agent_id:%s->agents:%s', page.id, page.source_agent_id)
    FROM public.wiki_pages AS page
    JOIN public.agents AS agent ON agent.id = page.source_agent_id
      AND agent.company_id IS DISTINCT FROM page.company_id
    UNION ALL
    SELECT format('memory_proposals.source_agent_id:%s->agents:%s', proposal.id, proposal.source_agent_id)
    FROM public.memory_proposals AS proposal
    JOIN public.agents AS agent ON agent.id = proposal.source_agent_id
      AND agent.company_id IS DISTINCT FROM proposal.company_id
    UNION ALL
    SELECT format('memory_proposals.task_id:%s->tasks:%s', proposal.id, proposal.task_id)
    FROM public.memory_proposals AS proposal
    JOIN public.tasks AS task ON task.id = proposal.task_id
      AND task.company_id IS DISTINCT FROM proposal.company_id
    UNION ALL
    SELECT format('heartbeat_runs.agent_id:%s->agents:%s', run.id, run.agent_id)
    FROM public.heartbeat_runs AS run
    JOIN public.agents AS agent ON agent.id = run.agent_id
      AND agent.company_id IS DISTINCT FROM run.company_id
    UNION ALL
    SELECT format('heartbeat_runs.task_id:%s->tasks:%s', run.id, run.task_id)
    FROM public.heartbeat_runs AS run
    JOIN public.tasks AS task ON task.id = run.task_id
      AND task.company_id IS DISTINCT FROM run.company_id
    UNION ALL
    SELECT format('heartbeat_runs.issue_id:%s->issues:%s', run.id, run.issue_id)
    FROM public.heartbeat_runs AS run
    JOIN public.issues AS issue ON issue.id = run.issue_id
      AND issue.company_id IS DISTINCT FROM run.company_id
    UNION ALL
    SELECT format('approvals.task_id:%s->tasks:%s', approval.id, approval.task_id)
    FROM public.approvals AS approval
    JOIN public.tasks AS task ON task.id = approval.task_id
      AND task.company_id IS DISTINCT FROM approval.company_id
    UNION ALL
    SELECT format('approvals.requested_by_agent_id:%s->agents:%s', approval.id, approval.requested_by_agent_id)
    FROM public.approvals AS approval
    JOIN public.agents AS agent ON agent.id = approval.requested_by_agent_id
      AND agent.company_id IS DISTINCT FROM approval.company_id
    UNION ALL
    SELECT format('goals.parent_goal_id:%s->goals:%s', goal.id, goal.parent_goal_id)
    FROM public.goals AS goal
    JOIN public.goals AS parent_goal ON parent_goal.id = goal.parent_goal_id
      AND parent_goal.company_id IS DISTINCT FROM goal.company_id
    UNION ALL
    SELECT format('goals.owner_agent_id:%s->agents:%s', goal.id, goal.owner_agent_id)
    FROM public.goals AS goal
    JOIN public.agents AS agent ON agent.id = goal.owner_agent_id
      AND agent.company_id IS DISTINCT FROM goal.company_id
    UNION ALL
    SELECT format('projects.goal_id:%s->goals:%s', project.id, project.goal_id)
    FROM public.projects AS project
    JOIN public.goals AS goal ON goal.id = project.goal_id
      AND goal.company_id IS DISTINCT FROM project.company_id
    UNION ALL
    SELECT format('issues.project_id:%s->projects:%s', issue.id, issue.project_id)
    FROM public.issues AS issue
    JOIN public.projects AS project ON project.id = issue.project_id
      AND project.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('issues.goal_id:%s->goals:%s', issue.id, issue.goal_id)
    FROM public.issues AS issue
    JOIN public.goals AS goal ON goal.id = issue.goal_id
      AND goal.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('issues.parent_issue_id:%s->issues:%s', issue.id, issue.parent_issue_id)
    FROM public.issues AS issue
    JOIN public.issues AS parent_issue ON parent_issue.id = issue.parent_issue_id
      AND parent_issue.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('issues.assignee_agent_id:%s->agents:%s', issue.id, issue.assignee_agent_id)
    FROM public.issues AS issue
    JOIN public.agents AS agent ON agent.id = issue.assignee_agent_id
      AND agent.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('issues.review_source_verification_run_id:%s->issue_verification_runs:%s', issue.id, issue.review_source_verification_run_id)
    FROM public.issues AS issue
    JOIN public.issue_verification_runs AS verification_run ON verification_run.id = issue.review_source_verification_run_id
      AND verification_run.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('work_products.issue_id:%s->issues:%s', product.id, product.issue_id)
    FROM public.work_products AS product
    JOIN public.issues AS issue ON issue.id = product.issue_id
      AND issue.company_id IS DISTINCT FROM product.company_id
    UNION ALL
    SELECT format('work_products.produced_by_agent_id:%s->agents:%s', product.id, product.produced_by_agent_id)
    FROM public.work_products AS product
    JOIN public.agents AS agent ON agent.id = product.produced_by_agent_id
      AND agent.company_id IS DISTINCT FROM product.company_id
    UNION ALL
    SELECT format('activity_events.issue_id:%s->issues:%s', event.id, event.issue_id)
    FROM public.activity_events AS event
    JOIN public.issues AS issue ON issue.id = event.issue_id
      AND issue.company_id IS DISTINCT FROM event.company_id
    UNION ALL
    SELECT format('issue_verification_runs.issue_id:%s->issues:%s', verification_run.id, verification_run.issue_id)
    FROM public.issue_verification_runs AS verification_run
    JOIN public.issues AS issue ON issue.id = verification_run.issue_id
      AND issue.company_id IS DISTINCT FROM verification_run.company_id
    UNION ALL
    SELECT format('issue_verification_runs.heartbeat_run_id:%s->heartbeat_runs:%s', verification_run.id, verification_run.heartbeat_run_id)
    FROM public.issue_verification_runs AS verification_run
    JOIN public.heartbeat_runs AS run ON run.id = verification_run.heartbeat_run_id
      AND run.company_id IS DISTINCT FROM verification_run.company_id
    UNION ALL
    SELECT format('issue_verification_runs.actor_agent_id:%s->agents:%s', verification_run.id, verification_run.actor_agent_id)
    FROM public.issue_verification_runs AS verification_run
    JOIN public.agents AS agent ON agent.id = verification_run.actor_agent_id
      AND agent.company_id IS DISTINCT FROM verification_run.company_id
    UNION ALL
    SELECT format('agent_skill_assignments.skill_id:%s->skills:%s', assignment.agent_id, assignment.skill_id)
    FROM public.agent_skill_assignments AS assignment
    JOIN public.agents AS agent ON agent.id = assignment.agent_id
    JOIN public.skills AS skill ON skill.id = assignment.skill_id
      AND skill.company_id IS DISTINCT FROM agent.company_id
    UNION ALL
    SELECT format('task_checkpoints.agent_id:%s->agents:%s', checkpoint.id, checkpoint.agent_id)
    FROM public.task_checkpoints AS checkpoint
    JOIN public.tasks AS task ON task.id = checkpoint.task_id
    JOIN public.agents AS agent ON agent.id = checkpoint.agent_id
      AND agent.company_id IS DISTINCT FROM task.company_id
    UNION ALL
    SELECT format('task_checkpoints.run_id:%s->heartbeat_runs:%s', checkpoint.id, checkpoint.run_id)
    FROM public.task_checkpoints AS checkpoint
    JOIN public.tasks AS task ON task.id = checkpoint.task_id
    JOIN public.heartbeat_runs AS run ON run.id = checkpoint.run_id
      AND run.company_id IS DISTINCT FROM task.company_id
    UNION ALL
    SELECT format('agent_execution_locks.run_id:%s->heartbeat_runs:%s', lock.agent_id, lock.run_id)
    FROM public.agent_execution_locks AS lock
    JOIN public.agents AS agent ON agent.id = lock.agent_id
    JOIN public.heartbeat_runs AS run ON run.id = lock.run_id
      AND run.company_id IS DISTINCT FROM agent.company_id
    UNION ALL
    SELECT format('issue_dependencies.blocker_issue_id:%s->issues:%s', dependency.issue_id, dependency.blocker_issue_id)
    FROM public.issue_dependencies AS dependency
    JOIN public.issues AS issue ON issue.id = dependency.issue_id
    JOIN public.issues AS blocker_issue ON blocker_issue.id = dependency.blocker_issue_id
      AND blocker_issue.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('issue_checkpoints.agent_id:%s->agents:%s', checkpoint.id, checkpoint.agent_id)
    FROM public.issue_checkpoints AS checkpoint
    JOIN public.issues AS issue ON issue.id = checkpoint.issue_id
    JOIN public.agents AS agent ON agent.id = checkpoint.agent_id
      AND agent.company_id IS DISTINCT FROM issue.company_id
    UNION ALL
    SELECT format('issue_checkpoints.run_id:%s->heartbeat_runs:%s', checkpoint.id, checkpoint.run_id)
    FROM public.issue_checkpoints AS checkpoint
    JOIN public.issues AS issue ON issue.id = checkpoint.issue_id
    JOIN public.heartbeat_runs AS run ON run.id = checkpoint.run_id
      AND run.company_id IS DISTINCT FROM issue.company_id
  ), numbered AS (
    SELECT detail, row_number() OVER (ORDER BY detail) AS ordinal
    FROM violations
  )
  SELECT count(*), array_agg(detail ORDER BY detail) FILTER (WHERE ordinal <= 20)
  INTO violation_count, violation_samples
  FROM numbered;

  IF violation_count > 0 THEN
    RAISE EXCEPTION
      '018 tenant reference integrity preflight failed: % inconsistent relation(s). Repair the listed references explicitly before retrying. Examples: %',
      violation_count,
      array_to_string(violation_samples, ', ');
  END IF;
END $$;

-- id 단독 기본 키는 tenant-aware FK 대상이 될 수 없다. 아래의 중복처럼 보이는 키는
-- 모든 직접 관계의 참조 계약에 company 소유권을 포함하기 위해 의도적으로 둔다.
ALTER TABLE public.agents
  ADD CONSTRAINT agents_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.departments
  ADD CONSTRAINT departments_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.tasks
  ADD CONSTRAINT tasks_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.goals
  ADD CONSTRAINT goals_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.projects
  ADD CONSTRAINT projects_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.issues
  ADD CONSTRAINT issues_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.heartbeat_runs
  ADD CONSTRAINT heartbeat_runs_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.skills
  ADD CONSTRAINT skills_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE public.issue_verification_runs
  ADD CONSTRAINT issue_verification_runs_company_id_id_key UNIQUE (company_id, id);

ALTER TABLE public.agents
  DROP CONSTRAINT IF EXISTS agents_department_id_fkey,
  DROP CONSTRAINT IF EXISTS agents_manager_agent_id_fkey,
  ADD CONSTRAINT agents_company_department_fkey
    FOREIGN KEY (company_id, department_id)
    REFERENCES public.departments (company_id, id)
    ON DELETE SET NULL (department_id),
  ADD CONSTRAINT agents_company_manager_fkey
    FOREIGN KEY (company_id, manager_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (manager_agent_id);

ALTER TABLE public.tasks
  DROP CONSTRAINT IF EXISTS tasks_owner_agent_id_fkey,
  ADD CONSTRAINT tasks_company_owner_agent_fkey
    FOREIGN KEY (company_id, owner_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (owner_agent_id);

ALTER TABLE public.wiki_pages
  DROP CONSTRAINT IF EXISTS wiki_pages_source_agent_id_fkey,
  ADD CONSTRAINT wiki_pages_company_source_agent_fkey
    FOREIGN KEY (company_id, source_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (source_agent_id);

ALTER TABLE public.memory_proposals
  DROP CONSTRAINT IF EXISTS memory_proposals_source_agent_id_fkey,
  DROP CONSTRAINT IF EXISTS memory_proposals_task_id_fkey,
  ADD CONSTRAINT memory_proposals_company_source_agent_fkey
    FOREIGN KEY (company_id, source_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE CASCADE,
  ADD CONSTRAINT memory_proposals_company_task_fkey
    FOREIGN KEY (company_id, task_id)
    REFERENCES public.tasks (company_id, id)
    ON DELETE SET NULL (task_id);

ALTER TABLE public.heartbeat_runs
  DROP CONSTRAINT IF EXISTS heartbeat_runs_agent_id_fkey,
  DROP CONSTRAINT IF EXISTS heartbeat_runs_task_id_fkey,
  DROP CONSTRAINT IF EXISTS heartbeat_runs_issue_id_fkey,
  ADD CONSTRAINT heartbeat_runs_company_agent_fkey
    FOREIGN KEY (company_id, agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE CASCADE,
  ADD CONSTRAINT heartbeat_runs_company_task_fkey
    FOREIGN KEY (company_id, task_id)
    REFERENCES public.tasks (company_id, id)
    ON DELETE SET NULL (task_id),
  ADD CONSTRAINT heartbeat_runs_company_issue_fkey
    FOREIGN KEY (company_id, issue_id)
    REFERENCES public.issues (company_id, id)
    ON DELETE SET NULL (issue_id);

ALTER TABLE public.approvals
  DROP CONSTRAINT IF EXISTS approvals_task_id_fkey,
  DROP CONSTRAINT IF EXISTS approvals_requested_by_agent_id_fkey,
  ADD CONSTRAINT approvals_company_task_fkey
    FOREIGN KEY (company_id, task_id)
    REFERENCES public.tasks (company_id, id)
    ON DELETE CASCADE,
  ADD CONSTRAINT approvals_company_requesting_agent_fkey
    FOREIGN KEY (company_id, requested_by_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (requested_by_agent_id);

ALTER TABLE public.goals
  DROP CONSTRAINT IF EXISTS goals_parent_goal_id_fkey,
  DROP CONSTRAINT IF EXISTS goals_owner_agent_id_fkey,
  ADD CONSTRAINT goals_company_parent_fkey
    FOREIGN KEY (company_id, parent_goal_id)
    REFERENCES public.goals (company_id, id)
    ON DELETE SET NULL (parent_goal_id),
  ADD CONSTRAINT goals_company_owner_agent_fkey
    FOREIGN KEY (company_id, owner_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (owner_agent_id);

ALTER TABLE public.projects
  DROP CONSTRAINT IF EXISTS projects_goal_id_fkey,
  ADD CONSTRAINT projects_company_goal_fkey
    FOREIGN KEY (company_id, goal_id)
    REFERENCES public.goals (company_id, id)
    ON DELETE SET NULL (goal_id);

ALTER TABLE public.issues
  DROP CONSTRAINT IF EXISTS issues_project_id_fkey,
  DROP CONSTRAINT IF EXISTS issues_goal_id_fkey,
  DROP CONSTRAINT IF EXISTS issues_parent_issue_id_fkey,
  DROP CONSTRAINT IF EXISTS issues_assignee_agent_id_fkey,
  DROP CONSTRAINT IF EXISTS issues_review_source_verification_run_fk,
  ADD CONSTRAINT issues_company_project_fkey
    FOREIGN KEY (company_id, project_id)
    REFERENCES public.projects (company_id, id)
    ON DELETE SET NULL (project_id),
  ADD CONSTRAINT issues_company_goal_fkey
    FOREIGN KEY (company_id, goal_id)
    REFERENCES public.goals (company_id, id)
    ON DELETE SET NULL (goal_id),
  ADD CONSTRAINT issues_company_parent_fkey
    FOREIGN KEY (company_id, parent_issue_id)
    REFERENCES public.issues (company_id, id)
    ON DELETE SET NULL (parent_issue_id),
  ADD CONSTRAINT issues_company_assignee_agent_fkey
    FOREIGN KEY (company_id, assignee_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (assignee_agent_id),
  -- 013의 schema contract를 보존하되 FK column을 tenant-qualified pair로 승격한다.
  ADD CONSTRAINT issues_review_source_verification_run_fk
    FOREIGN KEY (company_id, review_source_verification_run_id)
    REFERENCES public.issue_verification_runs (company_id, id)
    ON DELETE SET NULL (review_source_verification_run_id);

ALTER TABLE public.work_products
  DROP CONSTRAINT IF EXISTS work_products_issue_id_fkey,
  DROP CONSTRAINT IF EXISTS work_products_produced_by_agent_id_fkey,
  ADD CONSTRAINT work_products_company_issue_fkey
    FOREIGN KEY (company_id, issue_id)
    REFERENCES public.issues (company_id, id)
    ON DELETE CASCADE,
  ADD CONSTRAINT work_products_company_agent_fkey
    FOREIGN KEY (company_id, produced_by_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (produced_by_agent_id);

ALTER TABLE public.activity_events
  DROP CONSTRAINT IF EXISTS activity_events_issue_id_fkey,
  ADD CONSTRAINT activity_events_company_issue_fkey
    FOREIGN KEY (company_id, issue_id)
    REFERENCES public.issues (company_id, id)
    ON DELETE CASCADE;

ALTER TABLE public.issue_verification_runs
  DROP CONSTRAINT IF EXISTS issue_verification_runs_issue_id_fkey,
  DROP CONSTRAINT IF EXISTS issue_verification_runs_heartbeat_run_id_fkey,
  DROP CONSTRAINT IF EXISTS issue_verification_runs_actor_agent_id_fkey,
  ADD CONSTRAINT issue_verification_runs_company_issue_fkey
    FOREIGN KEY (company_id, issue_id)
    REFERENCES public.issues (company_id, id)
    ON DELETE CASCADE,
  ADD CONSTRAINT issue_verification_runs_company_heartbeat_fkey
    FOREIGN KEY (company_id, heartbeat_run_id)
    REFERENCES public.heartbeat_runs (company_id, id)
    ON DELETE SET NULL (heartbeat_run_id),
  ADD CONSTRAINT issue_verification_runs_company_actor_fkey
    FOREIGN KEY (company_id, actor_agent_id)
    REFERENCES public.agents (company_id, id)
    ON DELETE SET NULL (actor_agent_id);

-- company_id가 없는 테이블은 기존 API/worker payload 형태를 유지한다. 대신 trigger가
-- schema owner 권한으로 기준 엔터티와 각 참조의 회사를 비교해 RLS가 외부 회사를
-- 거짓 "not found"로 바꾸지 못하게 한다.
CREATE OR REPLACE FUNCTION public.r2studio_enforce_tenant_reference()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  anchor_company_id UUID;
  anchor_id UUID;
  anchor_id_text TEXT;
  reference_company_id UUID;
  reference_id UUID;
  reference_id_text TEXT;
  row_json JSONB;
  reference_index INTEGER;
BEGIN
  IF TG_NARGS < 4 OR (TG_NARGS - 2) % 2 <> 0 THEN
    RAISE EXCEPTION 'r2studio_enforce_tenant_reference trigger arguments are invalid for %', TG_TABLE_NAME;
  END IF;

  row_json := to_jsonb(NEW);
  anchor_id_text := row_json ->> TG_ARGV[1];
  IF anchor_id_text IS NULL THEN
    RETURN NEW;
  END IF;
  anchor_id := anchor_id_text::UUID;

  EXECUTE format('SELECT company_id FROM public.%I WHERE id = $1', TG_ARGV[0])
    INTO anchor_company_id
    USING anchor_id;
  -- 기존 FK는 기준 엔터티가 없을 때의 오류를 담당한다. 이 trigger는 두 row가 모두
  -- 존재할 때에만 같은 회사 불변 조건을 추가로 진단한다.
  IF anchor_company_id IS NULL THEN
    RETURN NEW;
  END IF;

  FOR reference_index IN 2..TG_NARGS - 1 BY 2 LOOP
    reference_id_text := row_json ->> TG_ARGV[reference_index + 1];
    IF reference_id_text IS NULL THEN
      CONTINUE;
    END IF;
    reference_id := reference_id_text::UUID;
    EXECUTE format('SELECT company_id FROM public.%I WHERE id = $1', TG_ARGV[reference_index])
      INTO reference_company_id
      USING reference_id;
    IF reference_company_id IS NULL THEN
      CONTINUE;
    END IF;
    IF reference_company_id IS DISTINCT FROM anchor_company_id THEN
      RAISE EXCEPTION
        'tenant reference mismatch on %.%: referenced % belongs to another company',
        TG_TABLE_NAME,
        TG_ARGV[reference_index + 1],
        TG_ARGV[reference_index]
        USING ERRCODE = '23503';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.r2studio_reject_company_reassignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'tenant ownership is immutable for public.%', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.r2studio_enforce_tenant_reference() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_reject_company_reassignment() FROM PUBLIC;

CREATE TRIGGER r2studio_agent_skill_tenant_reference
  BEFORE INSERT OR UPDATE OF agent_id, skill_id ON public.agent_skill_assignments
  FOR EACH ROW EXECUTE FUNCTION public.r2studio_enforce_tenant_reference(
    'agents', 'agent_id', 'skills', 'skill_id'
  );

CREATE TRIGGER r2studio_task_checkpoint_tenant_reference
  BEFORE INSERT OR UPDATE OF task_id, agent_id, run_id ON public.task_checkpoints
  FOR EACH ROW EXECUTE FUNCTION public.r2studio_enforce_tenant_reference(
    'tasks', 'task_id', 'agents', 'agent_id', 'heartbeat_runs', 'run_id'
  );

CREATE TRIGGER r2studio_agent_lock_tenant_reference
  BEFORE INSERT OR UPDATE OF agent_id, run_id ON public.agent_execution_locks
  FOR EACH ROW EXECUTE FUNCTION public.r2studio_enforce_tenant_reference(
    'agents', 'agent_id', 'heartbeat_runs', 'run_id'
  );

CREATE TRIGGER r2studio_issue_dependency_tenant_reference
  BEFORE INSERT OR UPDATE OF issue_id, blocker_issue_id ON public.issue_dependencies
  FOR EACH ROW EXECUTE FUNCTION public.r2studio_enforce_tenant_reference(
    'issues', 'issue_id', 'issues', 'blocker_issue_id'
  );

CREATE TRIGGER r2studio_issue_checkpoint_tenant_reference
  BEFORE INSERT OR UPDATE OF issue_id, agent_id, run_id ON public.issue_checkpoints
  FOR EACH ROW EXECUTE FUNCTION public.r2studio_enforce_tenant_reference(
    'issues', 'issue_id', 'agents', 'agent_id', 'heartbeat_runs', 'run_id'
  );

DO $$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'agents',
    'approvals',
    'audit_events',
    'departments',
    'goals',
    'heartbeat_runs',
    'issues',
    'memory_proposals',
    'projects',
    'skills',
    'tasks',
    'wiki_pages',
    'work_products',
    'activity_events',
    'issue_verification_runs'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER r2studio_company_id_immutable BEFORE UPDATE OF company_id ON public.%I FOR EACH ROW EXECUTE FUNCTION public.r2studio_reject_company_reassignment()',
      table_name
    );
  END LOOP;
END $$;
