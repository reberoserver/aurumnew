/**
 * AURUM — Phase 2: External Client Task Creation, Budget Allocation & Admin Approval Engine
 *
 * Implements:
 * - Client Task Draft Creation, Editing, Budget Calculation & Prepaid Budget Reservation
 * - Controlled Server-Side State Machine:
 *   DRAFT -> FUNDED -> PENDING_APPROVAL -> APPROVED -> PUBLISHED -> IN_PROGRESS -> COMPLETED
 *   + REJECTED / CHANGES_REQUESTED / CANCELLED / SUSPENDED / EXPIRED
 * - Strict Ownership Isolation (ROLE_CLIENT owns only their own tasks)
 * - Strict Publication Invariants:
 *   1. Client must be ACTIVE and VERIFIED
 *   2. Full committed budget (reward_amount * max_assignments) must be verified & reserved
 *   3. Task must be approved by an authorized AURUM administrator
 *   4. Clients can NEVER self-approve or self-publish
 * - MariaDB/InnoDB Row-Level Locking (`SELECT ... FOR UPDATE`) with deadlock-free lock ordering
 *   (`client_funding_accounts` -> `tasks` -> `task_budgets`)
 * - Auditable `task_approval_events` history + `audit_logs` + notifications
 */

import express, { Request, Response, NextFunction } from 'express';
import { db, IDatabaseExecutor, generateId, logAudit, toSqlDateTime } from './db.ts';
import { applyClientFundingTransactionInTrx, AuthRequest } from './clientService.ts';
import { evaluateClientReferralQualificationOnTaskApprovalInTrx } from './referralService.ts';
import { requireAnyPermission, requirePermission, resolveUserRbacContext } from './rbacService.ts';
import { getFailClosedSecurityFlags } from './runtimeConfig.ts';
import {
  MARKET_CONFIG,
  MIN_TASK_REWARD_USD_CENTS,
  MAX_TASK_REWARD_USD_CENTS,
  MAX_TASK_TOTAL_BUDGET_USD_CENTS,
  assertOperationalCurrency,
  formatCurrency,
  isOperationalCurrency,
} from '../config/market.ts';

export type TaskFundingSourceType = 'COMPANY' | 'CLIENT';

export type ClientTaskStatus =
  | 'DRAFT'
  | 'FUNDED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'PUBLISHED'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CHANGES_REQUESTED'
  | 'CANCELLED'
  | 'SUSPENDED'
  | 'EXPIRED';

export type TaskFundingStatus =
  | 'UNFUNDED'
  | 'RESERVED'
  | 'PARTIALLY_SPENT'
  | 'FULLY_SPENT'
  | 'RELEASED'
  | 'REFUNDED';

export type TaskApprovalStatus =
  | 'DRAFT'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'CHANGES_REQUESTED'
  | 'SUSPENDED';

export interface PermittedAttachmentInput {
  id?: string;
  name: string;
  url: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface ClientTaskInput {
  categoryId: string;
  title: string;
  description: string;
  instructions: string;
  requiredQualifications?: string;
  countryEligibility?: string;
  rewardAmount: number;
  maxAssignments: number;
  estimatedMinutes?: number;
  deadlineHours?: number;
  submissionDeadline?: string | null;
  evidenceRequirements: string;
  attachments?: PermittedAttachmentInput[];
  currency?: string;
}

const MIN_ASSIGNMENTS = 1;
const MAX_ASSIGNMENTS = 50_000;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'application/pdf',
  'text/plain',
  'text/csv',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const FORBIDDEN_FILE_EXTENSIONS = /\.(exe|bat|cmd|sh|bash|php|phtml|js|mjs|cjs|ts|html|htm|svg|msi|dll|scr|vbs|jar|ps1)(\?.*)?$/i;

function sanitizeText(val: unknown, maxLen: number = 1000): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function calculateClientTaskBudget(
  rewardAmountInput: unknown,
  maxAssignmentsInput: unknown,
  currencyInput: unknown = MARKET_CONFIG.primaryCurrency
): {
  rewardAmount: number;
  maxAssignments: number;
  totalBudget: number;
  currency: 'USD';
} {
  const rewardAmount = Number(rewardAmountInput);
  const maxAssignments = Number(maxAssignmentsInput);
  const requestedCurrency = String(currencyInput || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  assertOperationalCurrency(requestedCurrency, 'client task budget');

  if (!Number.isSafeInteger(rewardAmount) || rewardAmount < MIN_TASK_REWARD_USD_CENTS || rewardAmount > MAX_TASK_REWARD_USD_CENTS) {
    throw Object.assign(
      new Error(
        `Reward per completed task must be between ${formatCurrency(MIN_TASK_REWARD_USD_CENTS, 'USD')} and ${formatCurrency(MAX_TASK_REWARD_USD_CENTS, 'USD')}.`
      ),
      { statusCode: 400 }
    );
  }
  if (!Number.isSafeInteger(maxAssignments) || maxAssignments < MIN_ASSIGNMENTS || maxAssignments > MAX_ASSIGNMENTS) {
    throw Object.assign(
      new Error(`Maximum participants must be an integer between ${MIN_ASSIGNMENTS} and ${MAX_ASSIGNMENTS.toLocaleString()}.`),
      { statusCode: 400 }
    );
  }

  const totalBudget = rewardAmount * maxAssignments;
  if (!Number.isSafeInteger(totalBudget) || totalBudget <= 0 || totalBudget > MAX_TASK_TOTAL_BUDGET_USD_CENTS) {
    throw Object.assign(
      new Error(`Computed total task budget exceeds the safe limit of ${formatCurrency(MAX_TASK_TOTAL_BUDGET_USD_CENTS, 'USD')}.`),
      { statusCode: 400 }
    );
  }

  return {
    rewardAmount,
    maxAssignments,
    totalBudget,
    currency: 'USD',
  };
}

export function validateAttachments(rawAttachments: unknown): PermittedAttachmentInput[] {
  if (rawAttachments === undefined || rawAttachments === null) return [];
  if (!Array.isArray(rawAttachments)) {
    throw Object.assign(new Error('Task attachments must be provided as an array.'), { statusCode: 400 });
  }
  if (rawAttachments.length > MAX_ATTACHMENTS) {
    throw Object.assign(new Error(`A maximum of ${MAX_ATTACHMENTS} permitted attachments is allowed per task.`), {
      statusCode: 400,
    });
  }

  return rawAttachments.map((item: any, idx: number) => {
    const name = sanitizeText(item?.name, 160);
    const url = sanitizeText(item?.url, 500);
    const mimeType = sanitizeText(item?.mimeType, 120).toLowerCase();
    const sizeBytes = item?.sizeBytes === undefined ? 0 : Number(item.sizeBytes);

    if (!name || !url || !mimeType) {
      throw Object.assign(new Error(`Attachment #${idx + 1} is missing name, url, or mimeType.`), { statusCode: 400 });
    }
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
      throw Object.assign(
        new Error(`Attachment '${name}' has non-permitted type '${mimeType}'. Permitted types: PDF, DOCX, XLSX, CSV, TXT, PNG, JPG, WEBP.`),
        { statusCode: 400 }
      );
    }
    if (FORBIDDEN_FILE_EXTENSIONS.test(name) || FORBIDDEN_FILE_EXTENSIONS.test(url)) {
      throw Object.assign(new Error(`Attachment '${name}' uses a prohibited executable or script file extension.`), {
        statusCode: 400,
      });
    }
    const isSafeHttps = /^https:\/\/[^\s<>"']+$/i.test(url);
    const isSafeLocalDev =
      !getFailClosedSecurityFlags(process.env).isProductionLike &&
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s<>"']*$/i.test(url);
    const isSafeRelativeUpload = /^\/uploads\/[a-zA-Z0-9._/-]+$/.test(url) && !url.includes('..');

    if (!isSafeHttps && !isSafeLocalDev && !isSafeRelativeUpload) {
      throw Object.assign(
        new Error(`Attachment '${name}' must use a valid https:// URL or safe /uploads/ path.`),
        { statusCode: 400 }
      );
    }
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) {
      throw Object.assign(
        new Error(`Attachment '${name}' exceeds the 10 MB size limit.`),
        { statusCode: 400 }
      );
    }

    return {
      id: sanitizeText(item?.id, 64) || generateId('attf'),
      name,
      url,
      mimeType,
      sizeBytes,
    };
  });
}

async function validateTaskFields(
  input: Partial<ClientTaskInput>,
  executor: IDatabaseExecutor,
  requireAllFields = true
) {
  const categoryId = sanitizeText(input.categoryId, 64);
  const title = sanitizeText(input.title, 200);
  const description = sanitizeText(input.description, 4000);
  const instructions = sanitizeText(input.instructions, 6000);
  const requiredQualifications = sanitizeText(
    input.requiredQualifications ?? 'Verified active AURUM member',
    1000
  );
  const countryEligibility = sanitizeText(input.countryEligibility ?? 'Democratic Republic of the Congo', 150) || 'Democratic Republic of the Congo';
  const evidenceRequirements = sanitizeText(input.evidenceRequirements, 2000);
  const estimatedMinutes = input.estimatedMinutes === undefined ? 20 : Number(input.estimatedMinutes);
  const deadlineHours = input.deadlineHours === undefined ? 48 : Number(input.deadlineHours);

  if (requireAllFields || input.categoryId !== undefined) {
    if (!categoryId) throw Object.assign(new Error('Task category is required.'), { statusCode: 400 });
    const category = await executor.queryOne<any>(
      'SELECT id, name, is_active FROM task_categories WHERE (id = ? OR code = ?) AND is_active = 1 LIMIT 1',
      [categoryId, categoryId]
    );
    if (!category) {
      throw Object.assign(new Error(`Invalid or inactive task category '${categoryId}'.`), { statusCode: 400 });
    }
    input.categoryId = category.id;
  }

  if (requireAllFields || input.title !== undefined) {
    if (title.length < 5) {
      throw Object.assign(new Error('Task title must be at least 5 characters.'), { statusCode: 400 });
    }
  }
  if (requireAllFields || input.description !== undefined) {
    if (description.length < 20) {
      throw Object.assign(new Error('Task description must be at least 20 characters.'), { statusCode: 400 });
    }
  }
  if (requireAllFields || input.instructions !== undefined) {
    if (instructions.length < 20) {
      throw Object.assign(new Error('Task instructions must be at least 20 characters.'), { statusCode: 400 });
    }
  }
  if (requireAllFields || input.evidenceRequirements !== undefined) {
    if (evidenceRequirements.length < 10) {
      throw Object.assign(new Error('Evidence requirements must be at least 10 characters.'), { statusCode: 400 });
    }
  }
  if (!Number.isSafeInteger(estimatedMinutes) || estimatedMinutes < 1 || estimatedMinutes > 1440) {
    throw Object.assign(new Error('Estimated completion time must be between 1 and 1,440 minutes.'), { statusCode: 400 });
  }
  if (!Number.isSafeInteger(deadlineHours) || deadlineHours < 1 || deadlineHours > 8760) {
    throw Object.assign(new Error('Assignment completion window must be between 1 and 8,760 hours.'), { statusCode: 400 });
  }

  let submissionDeadlineSql: string | null = null;
  if (input.submissionDeadline !== undefined && input.submissionDeadline !== null && input.submissionDeadline !== '') {
    const parsed = new Date(input.submissionDeadline);
    if (Number.isNaN(parsed.getTime())) {
      throw Object.assign(new Error('Invalid submission deadline timestamp.'), { statusCode: 400 });
    }
    if (parsed.getTime() <= Date.now() + 30 * 60 * 1000) {
      throw Object.assign(new Error('Submission deadline must be at least 30 minutes in the future.'), { statusCode: 400 });
    }
    submissionDeadlineSql = toSqlDateTime(parsed);
  } else if (requireAllFields) {
    submissionDeadlineSql = toSqlDateTime(new Date(Date.now() + deadlineHours * 3600 * 1000));
  }

  const attachments = input.attachments !== undefined ? validateAttachments(input.attachments) : undefined;

  return {
    categoryId: input.categoryId,
    title,
    description,
    instructions,
    requiredQualifications,
    countryEligibility,
    evidenceRequirements,
    estimatedMinutes,
    deadlineHours,
    submissionDeadlineSql,
    attachments,
  };
}

export function assertClientVerifiedAndActive(client: any): void {
  if (!client) {
    throw Object.assign(new Error('External client profile not found.'), { statusCode: 404 });
  }
  if (client.account_status !== 'ACTIVE' || client.verification_status !== 'VERIFIED') {
    throw Object.assign(
      new Error(
        `Action blocked: External client account must be ACTIVE and VERIFIED (current: ${client.account_status} / ${client.verification_status}).`
      ),
      { statusCode: 403 }
    );
  }
}

async function recordTaskApprovalEvent(
  trx: IDatabaseExecutor,
  params: {
    taskId: string;
    actorId: string | null;
    actorRole: string;
    eventType: string;
    previousStatus: string | null;
    newStatus: string;
    notes?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<string> {
  const id = generateId('tae');
  await trx.execute(
    `INSERT INTO task_approval_events (
      id, task_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      params.taskId,
      params.actorId,
      params.actorRole,
      params.eventType,
      params.previousStatus,
      params.newStatus,
      params.notes || null,
      JSON.stringify(params.metadata || {}),
      toSqlDateTime(),
    ]
  );
  return id;
}

function hydrateTaskRecord(row: any) {
  if (!row) return null;
  let attachments: PermittedAttachmentInput[] = [];
  if (row.attachments_json) {
    try {
      const parsed = typeof row.attachments_json === 'string' ? JSON.parse(row.attachments_json) : row.attachments_json;
      if (Array.isArray(parsed)) attachments = parsed;
    } catch {
      attachments = [];
    }
  }
  const rewardAmount = Number(row.reward_amount || 0);
  const maxAssignments = Number(row.max_assignments || 0);
  const totalBudget = Number(row.total_budget || rewardAmount * maxAssignments);
  const allocated = Number(row.budget_total_allocated ?? (row.funding_status === 'UNFUNDED' ? 0 : totalBudget));
  const disbursed = Number(row.budget_disbursed_amount || 0);
  const released = Number(row.budget_released_amount || 0);
  const refunded = Number(row.budget_refunded_amount || 0);
  const remainingBudget = Math.max(0, allocated - disbursed - released - refunded);

  return {
    ...row,
    reward_amount: rewardAmount,
    max_assignments: maxAssignments,
    total_budget: totalBudget,
    attachments,
    budget_summary: {
      total_allocated: allocated,
      reserved_amount: Number(row.budget_reserved_amount ?? remainingBudget),
      committed_amount: Number(row.budget_committed_amount || 0),
      disbursed_amount: disbursed,
      released_amount: released,
      refunded_amount: refunded,
      remaining_budget: remainingBudget,
    },
  };
}

// ----------------------------------------------------------------------------
// CORE TRANSACTIONAL CLIENT TASK OPERATIONS
// ----------------------------------------------------------------------------

export async function createClientDraftTask(
  clientId: string,
  actorUserId: string,
  input: ClientTaskInput
) {
  const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [clientId]);
  assertClientVerifiedAndActive(client);
  if (Number(client?.is_demo) === 1) {
    throw Object.assign(new Error('Demo client accounts are permanently disabled.'), { statusCode: 403 });
  }

  const fundingAccount = await db.queryOne<any>(
    'SELECT id, currency FROM client_funding_accounts WHERE client_id = ?',
    [client.id]
  );
  if (!fundingAccount) {
    throw Object.assign(new Error('Client prepaid funding account not found.'), { statusCode: 404 });
  }

  if (
    input.currency !== undefined &&
    input.currency !== null &&
    String(input.currency).trim() !== ''
  ) {
    assertOperationalCurrency(input.currency, 'client task creation');
  }
  const taskCurrency = String(fundingAccount.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  if (!isOperationalCurrency(taskCurrency)) {
    throw Object.assign(
      new Error(`Historical ${taskCurrency} client funding accounts are read-only and require documented migration to USD before creating new tasks.`),
      { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
    );
  }
  const budget = calculateClientTaskBudget(input.rewardAmount, input.maxAssignments, taskCurrency);
  const fields = await validateTaskFields(input, db, true);
  const taskId = generateId('ctsk');
  const nowSql = toSqlDateTime();

  await db.transaction(async (trx) => {
    await trx.execute(
      `INSERT INTO tasks (
        id, category_id, funding_source_type, funding_source_id, client_id, funding_account_id,
        title, description, instructions, required_qualifications, country_eligibility,
        reward_amount, currency, max_assignments, total_budget,
        funding_status, approval_status, estimated_minutes, deadline_hours, submission_deadline,
        evidence_requirements, attachments_json, status, created_by, created_at, updated_at
      )
      VALUES (?, ?, 'CLIENT', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNFUNDED', 'DRAFT', ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)`,
      [
        taskId,
        fields.categoryId,
        client.id,
        fundingAccount.id,
        fields.title,
        fields.description,
        fields.instructions,
        fields.requiredQualifications,
        fields.countryEligibility,
        budget.rewardAmount,
        taskCurrency,
        budget.maxAssignments,
        budget.totalBudget,
        fields.estimatedMinutes,
        fields.deadlineHours,
        fields.submissionDeadlineSql,
        fields.evidenceRequirements,
        JSON.stringify(fields.attachments || []),
        actorUserId,
        nowSql,
        nowSql,
      ]
    );

    await recordTaskApprovalEvent(trx, {
      taskId,
      actorId: actorUserId,
      actorRole: 'ROLE_CLIENT',
      eventType: 'CREATED_DRAFT',
      previousStatus: null,
      newStatus: 'DRAFT',
      notes: `Draft created (${budget.maxAssignments} slots × ${formatCurrency(budget.rewardAmount, taskCurrency)} = ${formatCurrency(budget.totalBudget, taskCurrency)} total budget).`,
      metadata: {
        clientId: client.id,
        currency: taskCurrency,
        rewardAmount: budget.rewardAmount,
        maxAssignments: budget.maxAssignments,
        totalBudget: budget.totalBudget,
      },
    });
  });

  await logAudit(actorUserId, 'CLIENT_TASK_DRAFT_CREATED', 'TASK', taskId, {
    clientId: client.id,
    title: fields.title,
    rewardAmount: budget.rewardAmount,
    maxAssignments: budget.maxAssignments,
    totalBudget: budget.totalBudget,
  });

  return getClientTaskDetail(client.id, taskId);
}

export async function updateClientTask(
  clientId: string,
  actorUserId: string,
  taskId: string,
  patch: Partial<ClientTaskInput>
) {
  let auditDetails: Record<string, unknown> = {};

  await db.transaction(async (trx) => {
    // Lock order: client_funding_accounts -> external_clients -> tasks -> task_budgets
    const account = await trx.queryOne<any>(
      'SELECT * FROM client_funding_accounts WHERE client_id = ? FOR UPDATE',
      [clientId]
    );
    const client = await trx.queryOne<any>('SELECT * FROM external_clients WHERE id = ? FOR UPDATE', [clientId]);
    assertClientVerifiedAndActive(client);

    const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [taskId]);
    if (!task) {
      throw Object.assign(new Error('Task not found.'), { statusCode: 404 });
    }
    if (task.funding_source_type !== 'CLIENT' || task.client_id !== clientId) {
      throw Object.assign(new Error('Forbidden: You do not own this task.'), { statusCode: 403 });
    }
    if (!['DRAFT', 'FUNDED', 'CHANGES_REQUESTED'].includes(task.status)) {
      throw Object.assign(
        new Error(`Task cannot be edited in '${task.status}' status. Only DRAFT, FUNDED, or CHANGES_REQUESTED tasks can be modified.`),
        { statusCode: 409 }
      );
    }

    if (
      patch.currency !== undefined &&
      patch.currency !== null &&
      String(patch.currency).trim() !== ''
    ) {
      assertOperationalCurrency(patch.currency, 'client task update');
    }
    const nextReward = patch.rewardAmount !== undefined ? Number(patch.rewardAmount) : Number(task.reward_amount);
    const nextMax = patch.maxAssignments !== undefined ? Number(patch.maxAssignments) : Number(task.max_assignments);
    const rawTaskCur = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const rawAcctCur = String(account?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    if (!isOperationalCurrency(rawTaskCur) || !isOperationalCurrency(rawAcctCur)) {
      throw Object.assign(
        new Error(
          `Legacy currency task/account (${rawTaskCur}/${rawAcctCur}) cannot be edited for USD operations. Historical records remain read-only.`
        ),
        { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
      );
    }
    const taskCurrency = MARKET_CONFIG.primaryCurrency;
    const budget = calculateClientTaskBudget(nextReward, nextMax, taskCurrency);

    const fields = await validateTaskFields(
      {
        categoryId: patch.categoryId ?? task.category_id,
        title: patch.title ?? task.title,
        description: patch.description ?? task.description,
        instructions: patch.instructions ?? task.instructions,
        requiredQualifications: patch.requiredQualifications ?? task.required_qualifications,
        countryEligibility: patch.countryEligibility ?? task.country_eligibility,
        evidenceRequirements: patch.evidenceRequirements ?? task.evidence_requirements,
        estimatedMinutes: patch.estimatedMinutes ?? task.estimated_minutes,
        deadlineHours: patch.deadlineHours ?? task.deadline_hours,
        submissionDeadline:
          patch.submissionDeadline !== undefined ? patch.submissionDeadline : task.submission_deadline,
        attachments: patch.attachments,
      },
      trx,
      false
    );

    const attachmentsStr =
      fields.attachments !== undefined
        ? JSON.stringify(fields.attachments)
        : typeof task.attachments_json === 'string'
        ? task.attachments_json
        : JSON.stringify(task.attachments_json || []);

    const oldBudget = Number(task.total_budget || Number(task.reward_amount) * Number(task.max_assignments));
    const delta = budget.totalBudget - oldBudget;
    const nowSql = toSqlDateTime();

    // If funds are already RESERVED, handle budget increase/decrease atomically!
    if (task.funding_status === 'RESERVED' && delta !== 0) {
      if (!account) {
        throw Object.assign(new Error('Client funding account not found.'), { statusCode: 404 });
      }
      const existingBudgetRow = await trx.queryOne<any>(
        'SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE',
        [task.id]
      );
      const disbursed = Number(existingBudgetRow?.disbursed_amount || 0);
      if (budget.totalBudget < disbursed) {
        throw Object.assign(
          new Error(`Updated budget (${formatCurrency(budget.totalBudget, taskCurrency)}) cannot be lower than already disbursed rewards (${formatCurrency(disbursed, taskCurrency)}).`),
          { statusCode: 400 }
        );
      }
      const editCycle = generateId('rev');
      if (delta > 0) {
        await applyClientFundingTransactionInTrx(trx, {
          clientId,
          transactionType: 'TASK_BUDGET_RESERVATION',
          amount: delta,
          currency: taskCurrency,
          transactionReference: `CTSK-TOPUP-${task.id.slice(-8)}-${editCycle}`,
          idempotencyKey: `TASK-TOPUP-${task.id}-${editCycle}`,
          actorId: actorUserId,
          reason: `Additional budget reserved after task edit (${formatCurrency(delta, taskCurrency)})`,
          metadata: { taskId: task.id, currency: taskCurrency, previousBudget: oldBudget, newBudget: budget.totalBudget, delta },
        });
      } else {
        const releaseAmt = Math.abs(delta);
        await applyClientFundingTransactionInTrx(trx, {
          clientId,
          transactionType: 'TASK_BUDGET_RELEASE',
          amount: releaseAmt,
          currency: taskCurrency,
          transactionReference: `CTSK-ADJREL-${task.id.slice(-8)}-${editCycle}`,
          idempotencyKey: `TASK-ADJREL-${task.id}-${editCycle}`,
          actorId: actorUserId,
          reason: `Excess reserved budget released after task edit (${formatCurrency(releaseAmt, taskCurrency)})`,
          metadata: { taskId: task.id, currency: taskCurrency, previousBudget: oldBudget, newBudget: budget.totalBudget, delta },
        });
      }

      if (existingBudgetRow) {
        await trx.execute(
          `UPDATE task_budgets
           SET total_allocated = ?, reserved_amount = ?, updated_at = ?
           WHERE task_id = ?`,
          [budget.totalBudget, budget.totalBudget - disbursed, nowSql, task.id]
        );
      }
    }

    await trx.execute(
      `UPDATE tasks
       SET category_id = ?,
           title = ?,
           description = ?,
           instructions = ?,
           required_qualifications = ?,
           country_eligibility = ?,
           reward_amount = ?,
           max_assignments = ?,
           total_budget = ?,
           estimated_minutes = ?,
           deadline_hours = ?,
           submission_deadline = ?,
           evidence_requirements = ?,
           attachments_json = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        fields.categoryId,
        fields.title,
        fields.description,
        fields.instructions,
        fields.requiredQualifications,
        fields.countryEligibility,
        budget.rewardAmount,
        budget.maxAssignments,
        budget.totalBudget,
        fields.estimatedMinutes,
        fields.deadlineHours,
        fields.submissionDeadlineSql,
        fields.evidenceRequirements,
        attachmentsStr,
        nowSql,
        task.id,
      ]
    );

    await recordTaskApprovalEvent(trx, {
      taskId: task.id,
      actorId: actorUserId,
      actorRole: 'ROLE_CLIENT',
      eventType: 'TASK_UPDATED',
      previousStatus: task.status,
      newStatus: task.status,
      notes: delta !== 0 && task.funding_status === 'RESERVED'
        ? `Task details updated with atomic budget adjustment (${delta >= 0 ? '+' : '-'}${formatCurrency(Math.abs(delta), taskCurrency)}).`
        : 'Task details updated by client.',
      metadata: { previousBudget: oldBudget, newBudget: budget.totalBudget, delta },
    });

    auditDetails = { taskId: task.id, clientId, previousBudget: oldBudget, newBudget: budget.totalBudget };
  });

  await logAudit(actorUserId, 'CLIENT_TASK_UPDATED', 'TASK', taskId, auditDetails);
  return getClientTaskDetail(clientId, taskId);
}

export async function reserveClientTaskBudget(
  clientId: string,
  actorUserId: string,
  taskId: string,
  idempotencyKey?: string
) {
  let idempotentReplay = false;
  let reservedAmount = 0;

  await db.transaction(async (trx) => {
    // Consistent lock order: client_funding_accounts -> external_clients -> tasks -> task_budgets
    await trx.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ? FOR UPDATE', [clientId]);
    const client = await trx.queryOne<any>('SELECT * FROM external_clients WHERE id = ? FOR UPDATE', [clientId]);
    assertClientVerifiedAndActive(client);

    const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [taskId]);
    if (!task) {
      throw Object.assign(new Error('Task not found.'), { statusCode: 404 });
    }
    if (task.funding_source_type !== 'CLIENT' || task.client_id !== clientId) {
      throw Object.assign(new Error('Forbidden: You do not own this task.'), { statusCode: 403 });
    }

    const totalBudget = Number(task.reward_amount) * Number(task.max_assignments);
    reservedAmount = totalBudget;

    if (task.funding_status === 'RESERVED') {
      // Idempotent guard: never double-reserve an already-funded task
      idempotentReplay = true;
      return;
    }

    if (task.status !== 'DRAFT' || task.funding_status !== 'UNFUNDED') {
      throw Object.assign(
        new Error(`Budget can only be allocated to UNFUNDED DRAFT tasks (current: ${task.status} / ${task.funding_status}).`),
        { statusCode: 409 }
      );
    }

    const taskCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    assertOperationalCurrency(taskCurrency, 'client task budget reservation');
    const txIdemKey = idempotencyKey || `TRES-${task.id}`;
    const fundingRes = await applyClientFundingTransactionInTrx(trx, {
      clientId,
      transactionType: 'TASK_BUDGET_RESERVATION',
      amount: totalBudget,
      currency: taskCurrency,
      transactionReference: `CTSK-RES-${task.id.slice(-10)}`,
      idempotencyKey: txIdemKey,
      actorId: actorUserId,
      reason: `Prepaid budget reserved for client task: ${task.title}`,
      metadata: {
        taskId: task.id,
        title: task.title,
        currency: taskCurrency,
        rewardAmount: Number(task.reward_amount),
        maxAssignments: Number(task.max_assignments),
        totalBudget,
      },
    });

    idempotentReplay = fundingRes.idempotentReplay;
    const nowSql = toSqlDateTime();

    const existingBudget = await trx.queryOne<any>('SELECT id FROM task_budgets WHERE task_id = ? FOR UPDATE', [task.id]);
    if (existingBudget) {
      await trx.execute(
        `UPDATE task_budgets
         SET funding_source_type = 'CLIENT',
             client_id = ?,
             funding_account_id = ?,
             total_allocated = ?,
             reserved_amount = ?,
             released_amount = 0,
             currency = ?,
             updated_at = ?
         WHERE task_id = ?`,
        [clientId, fundingRes.fundingAccount.id, totalBudget, totalBudget, taskCurrency, nowSql, task.id]
      );
    } else {
      await trx.execute(
        `INSERT INTO task_budgets (
          id, task_id, funding_source_type, client_id, funding_account_id,
          total_allocated, reserved_amount, committed_amount, disbursed_amount, released_amount, refunded_amount,
          currency, created_at, updated_at
        )
        VALUES (?, ?, 'CLIENT', ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
        [generateId('bgt'), task.id, clientId, fundingRes.fundingAccount.id, totalBudget, totalBudget, taskCurrency, nowSql, nowSql]
      );
    }

    await trx.execute(
      `UPDATE tasks
       SET status = 'FUNDED',
           funding_status = 'RESERVED',
           total_budget = ?,
           funding_account_id = ?,
           updated_at = ?
       WHERE id = ?`,
      [totalBudget, fundingRes.fundingAccount.id, nowSql, task.id]
    );

    await recordTaskApprovalEvent(trx, {
      taskId: task.id,
      actorId: actorUserId,
      actorRole: 'ROLE_CLIENT',
      eventType: 'BUDGET_RESERVED',
      previousStatus: task.status,
      newStatus: 'FUNDED',
      notes: `Full committed budget (${formatCurrency(totalBudget, taskCurrency)}) reserved from verified client prepaid balance.`,
      metadata: {
        totalBudget,
        currency: taskCurrency,
        fundingTransactionId: fundingRes.transaction?.id,
      },
    });
  });

  if (!idempotentReplay) {
    await logAudit(actorUserId, 'CLIENT_TASK_BUDGET_RESERVED', 'TASK', taskId, {
      clientId,
      reservedAmount,
    });
  }

  const detail = await getClientTaskDetail(clientId, taskId);
  return { ...detail, idempotentReplay };
}

export async function submitClientTaskForApproval(
  clientId: string,
  actorUserId: string,
  taskId: string,
  options?: { autoReserve?: boolean; idempotencyKey?: string }
) {
  let previousStatus = '';
  let alreadyPending = false;

  await db.transaction(async (trx) => {
    await trx.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ? FOR UPDATE', [clientId]);
    const client = await trx.queryOne<any>('SELECT * FROM external_clients WHERE id = ? FOR UPDATE', [clientId]);
    assertClientVerifiedAndActive(client);

    const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [taskId]);
    if (!task) {
      throw Object.assign(new Error('Task not found.'), { statusCode: 404 });
    }
    if (task.funding_source_type !== 'CLIENT' || task.client_id !== clientId) {
      throw Object.assign(new Error('Forbidden: You do not own this task.'), { statusCode: 403 });
    }
    if (task.status === 'PENDING_APPROVAL') {
      alreadyPending = true;
      return;
    }
    if (!['DRAFT', 'FUNDED', 'CHANGES_REQUESTED'].includes(task.status)) {
      throw Object.assign(
        new Error(`Task cannot be submitted for approval from '${task.status}' status.`),
        { statusCode: 409 }
      );
    }

    previousStatus = task.status;
    const totalBudget = Number(task.reward_amount) * Number(task.max_assignments);
    const nowSql = toSqlDateTime();
    let fundingAccountId = task.funding_account_id;

    if (task.funding_status === 'UNFUNDED') {
      if (!options?.autoReserve) {
        throw Object.assign(
          new Error('Task budget must be reserved from your prepaid funding account before submitting for approval.'),
          { statusCode: 400 }
        );
      }

      const taskCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      assertOperationalCurrency(taskCurrency, 'client task submission budget reservation');
      const fundingRes = await applyClientFundingTransactionInTrx(trx, {
        clientId,
        transactionType: 'TASK_BUDGET_RESERVATION',
        amount: totalBudget,
        currency: taskCurrency,
        transactionReference: `CTSK-RES-${task.id.slice(-10)}`,
        idempotencyKey: options.idempotencyKey || `TRES-${task.id}`,
        actorId: actorUserId,
        reason: `Prepaid budget reserved on submission for task: ${task.title}`,
        metadata: { taskId: task.id, currency: taskCurrency, totalBudget },
      });

      fundingAccountId = fundingRes.fundingAccount.id;
      const existingBudget = await trx.queryOne<any>('SELECT id FROM task_budgets WHERE task_id = ? FOR UPDATE', [task.id]);
      if (existingBudget) {
        await trx.execute(
          `UPDATE task_budgets
           SET funding_source_type = 'CLIENT',
               client_id = ?,
               funding_account_id = ?,
               total_allocated = ?,
               reserved_amount = ?,
               released_amount = 0,
               currency = ?,
               updated_at = ?
           WHERE task_id = ?`,
          [clientId, fundingAccountId, totalBudget, totalBudget, taskCurrency, nowSql, task.id]
        );
      } else {
        await trx.execute(
          `INSERT INTO task_budgets (
            id, task_id, funding_source_type, client_id, funding_account_id,
            total_allocated, reserved_amount, committed_amount, disbursed_amount, released_amount, refunded_amount,
            currency, created_at, updated_at
          )
          VALUES (?, ?, 'CLIENT', ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?)`,
          [generateId('bgt'), task.id, clientId, fundingAccountId, totalBudget, totalBudget, taskCurrency, nowSql, nowSql]
        );
      }
    } else if (task.funding_status !== 'RESERVED') {
      throw Object.assign(
        new Error(`Task funding status '${task.funding_status}' is not eligible for approval submission.`),
        { statusCode: 400 }
      );
    }

    const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE', [task.id]);
    if (!budgetRow || Number(budgetRow.total_allocated) !== totalBudget) {
      throw Object.assign(
        new Error('Task budget allocation mismatch. Please re-verify reserved funds before submission.'),
        { statusCode: 400 }
      );
    }

    await trx.execute(
      `UPDATE tasks
       SET status = 'PENDING_APPROVAL',
           approval_status = 'PENDING_APPROVAL',
           funding_status = 'RESERVED',
           total_budget = ?,
           funding_account_id = ?,
           submitted_for_approval_at = ?,
           updated_at = ?
       WHERE id = ?`,
      [totalBudget, fundingAccountId, nowSql, nowSql, task.id]
    );

    const subCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    await recordTaskApprovalEvent(trx, {
      taskId: task.id,
      actorId: actorUserId,
      actorRole: 'ROLE_CLIENT',
      eventType: 'SUBMITTED_FOR_APPROVAL',
      previousStatus,
      newStatus: 'PENDING_APPROVAL',
      notes: `Submitted by ${client.business_name} for AURUM Administrator approval (${formatCurrency(totalBudget, subCurrency)} reserved).`,
      metadata: { totalBudget, currency: subCurrency },
    });

    // Notify admins cleanly
    const admins = await trx.queryAll<any>(
      "SELECT DISTINCT user_id FROM user_roles WHERE role_id IN ('ROLE_SUPER_ADMIN', 'ROLE_FINANCE_ADMIN')"
    );
    for (const adm of admins) {
      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Client Task Pending Approval', ?, 'INFO')`,
        [
          generateId('notif'),
          adm.user_id,
          `${client.business_name} submitted "${task.title}" (${formatCurrency(totalBudget, subCurrency)} funded) for review.`,
        ]
      );
    }
  });

  if (!alreadyPending) {
    await logAudit(actorUserId, 'CLIENT_TASK_SUBMITTED', 'TASK', taskId, {
      clientId,
      previousStatus,
    });
  }

  return getClientTaskDetail(clientId, taskId);
}

export async function cancelClientTask(
  clientId: string,
  actorUserId: string,
  taskId: string,
  reason?: string
) {
  const safeReason = sanitizeText(reason || 'Cancelled by client prior to completion', 500) || 'Cancelled by client';
  let releasedAmount = 0;
  let alreadyCancelled = false;

  await db.transaction(async (trx) => {
    await trx.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ? FOR UPDATE', [clientId]);
    const client = await trx.queryOne<any>('SELECT * FROM external_clients WHERE id = ? FOR UPDATE', [clientId]);
    if (!client) {
      throw Object.assign(new Error('External client not found.'), { statusCode: 404 });
    }

    const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [taskId]);
    if (!task) {
      throw Object.assign(new Error('Task not found.'), { statusCode: 404 });
    }
    if (task.funding_source_type !== 'CLIENT' || task.client_id !== clientId) {
      throw Object.assign(new Error('Forbidden: You do not own this task.'), { statusCode: 403 });
    }

    if (task.status === 'CANCELLED') {
      alreadyCancelled = true;
      return;
    }

    if (task.status === 'SUSPENDED') {
      throw Object.assign(
        new Error('Suspended tasks cannot be self-cancelled by the client while reserved funds are under administrator compliance review.'),
        { statusCode: 409 }
      );
    }

    if (client.account_status === 'SUSPENDED') {
      throw Object.assign(
        new Error('Client account is currently suspended. Contact AURUM compliance to resolve task cancellations.'),
        { statusCode: 403 }
      );
    }

    if (['COMPLETED', 'REJECTED', 'EXPIRED'].includes(task.status)) {
      throw Object.assign(new Error(`Task in '${task.status}' status cannot be cancelled.`), { statusCode: 409 });
    }

    const activeRow = await trx.queryOne<any>(
      `SELECT COUNT(*) AS cnt FROM task_assignments
       WHERE task_id = ? AND status IN ('ASSIGNED', 'IN_PROGRESS', 'SUBMITTED')`,
      [task.id]
    );
    if (Number(activeRow?.cnt || 0) > 0) {
      throw Object.assign(
        new Error(
          'Cannot self-cancel while member assignments are in progress or awaiting QA review. Contact AURUM admin to suspend further assignments first.'
        ),
        { statusCode: 409 }
      );
    }

    const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE', [task.id]);
    const nowSql = toSqlDateTime();
    let nextFundingStatus: TaskFundingStatus = task.funding_status;

    if (budgetRow && ['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status)) {
      const totalAllocated = Number(budgetRow.total_allocated || 0);
      const disbursed = Number(budgetRow.disbursed_amount || 0);
      const alreadyReleased = Number(budgetRow.released_amount || 0);
      const alreadyRefunded = Number(budgetRow.refunded_amount || 0);
      const unspentRemaining = Math.max(0, totalAllocated - disbursed - alreadyReleased - alreadyRefunded);

      const taskCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (unspentRemaining > 0) {
        await applyClientFundingTransactionInTrx(trx, {
          clientId,
          transactionType: 'TASK_BUDGET_RELEASE',
          amount: unspentRemaining,
          currency: taskCurrency,
          transactionReference: `CTSK-REL-CAN-${task.id.slice(-8)}`,
          idempotencyKey: `REL-CAN-${task.id}`,
          actorId: actorUserId,
          reason: `Unspent budget released on task cancellation (${formatCurrency(unspentRemaining, taskCurrency)}): ${safeReason}`,
          metadata: {
            taskId: task.id,
            currency: taskCurrency,
            totalAllocated,
            disbursedAmount: disbursed,
            unspentReleased: unspentRemaining,
          },
        });

        await trx.execute(
          `UPDATE task_budgets
           SET reserved_amount = 0,
               released_amount = ?,
               updated_at = ?
           WHERE task_id = ?`,
          [alreadyReleased + unspentRemaining, nowSql, task.id]
        );
        releasedAmount = unspentRemaining;
        nextFundingStatus = 'RELEASED';
      }
    }

    await trx.execute(
      `UPDATE tasks
       SET status = 'CANCELLED',
           funding_status = ?,
           cancelled_at = ?,
           review_notes = ?,
           updated_at = ?
       WHERE id = ?`,
      [nextFundingStatus, nowSql, safeReason, nowSql, task.id]
    );

    const cancelCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    await recordTaskApprovalEvent(trx, {
      taskId: task.id,
      actorId: actorUserId,
      actorRole: 'ROLE_CLIENT',
      eventType: 'CLIENT_CANCELLED',
      previousStatus: task.status,
      newStatus: 'CANCELLED',
      notes:
        releasedAmount > 0
          ? `Task cancelled by client. Released ${formatCurrency(releasedAmount, cancelCurrency)} unspent budget back to available balance. Reason: ${safeReason}`
          : `Task cancelled by client. Reason: ${safeReason}`,
      metadata: { releasedAmount },
    });
  });

  if (!alreadyCancelled) {
    await logAudit(actorUserId, 'CLIENT_TASK_CANCELLED', 'TASK', taskId, {
      clientId,
      releasedAmount,
      reason: safeReason,
    });
  }

  const detail = await getClientTaskDetail(clientId, taskId);
  return { ...detail, releasedAmount, alreadyCancelled };
}

// ----------------------------------------------------------------------------
// ADMIN APPROVAL, PUBLISH, REJECT, REQUEST CHANGES & SUSPENSION ENGINE
// ----------------------------------------------------------------------------

export type AdminTaskAction =
  | 'APPROVE'
  | 'PUBLISH'
  | 'REJECT'
  | 'REQUEST_CHANGES'
  | 'SUSPEND'
  | 'REACTIVATE'
  | 'CANCEL';

export async function adminReviewClientTask(
  adminUser: { id: string; roles: string[]; permissions?: string[] },
  taskId: string,
  action: AdminTaskAction,
  options?: { notes?: string; reason?: string; publishImmediately?: boolean }
) {
  let hasApprovePermission = Array.isArray(adminUser.permissions)
    ? adminUser.permissions.includes('client_tasks.approve')
    : false;
  if (!hasApprovePermission) {
    const rbacCtx = await resolveUserRbacContext(adminUser.id);
    hasApprovePermission = rbacCtx.permissionSet.has('client_tasks.approve');
  }
  if (!hasApprovePermission) {
    throw Object.assign(new Error('Forbidden: client_tasks.approve permission required to govern client tasks.'), { statusCode: 403 });
  }

  const notes = sanitizeText(options?.notes || '', 1500);
  const reason = sanitizeText(options?.reason || options?.notes || '', 1500);
  let auditDetails: Record<string, unknown> = {};
  let releasedAmount = 0;

  await db.transaction(async (trx) => {
    const taskPre = await trx.queryOne<any>('SELECT client_id, funding_source_type FROM tasks WHERE id = ?', [taskId]);
    if (!taskPre) {
      throw Object.assign(new Error('Client task not found.'), { statusCode: 404 });
    }
    if (taskPre.funding_source_type !== 'CLIENT' || !taskPre.client_id) {
      throw Object.assign(new Error('Task is not an external client task.'), { statusCode: 400 });
    }

    // Lock order: client_funding_accounts -> external_clients -> tasks -> task_budgets
    const account = await trx.queryOne<any>('SELECT id, currency FROM client_funding_accounts WHERE client_id = ? FOR UPDATE', [taskPre.client_id]);
    const client = await trx.queryOne<any>('SELECT * FROM external_clients WHERE id = ? FOR UPDATE', [taskPre.client_id]);
    const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [taskId]);
    const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE', [taskId]);

    if (!client || !task) {
      throw Object.assign(new Error('Client or task record missing.'), { statusCode: 404 });
    }
    if (client.user_id === adminUser.id) {
      throw Object.assign(new Error('Forbidden: Clients cannot approve or publish their own tasks.'), { statusCode: 403 });
    }

    const nowSql = toSqlDateTime();
    const totalBudget = Number(task.reward_amount) * Number(task.max_assignments);

    if (action === 'APPROVE') {
      const taskCur = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      const acctCur = String(account?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(taskCur) || !isOperationalCurrency(acctCur)) {
        throw Object.assign(
          new Error(
            `Legacy non-USD task/funding account (${taskCur}/${acctCur}) cannot be approved for live operations.`
          ),
          { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
        );
      }
      if (task.status !== 'PENDING_APPROVAL') {
        throw Object.assign(
          new Error(`Only PENDING_APPROVAL tasks can be approved (current: ${task.status}).`),
          { statusCode: 409 }
        );
      }
      assertClientVerifiedAndActive(client);

      if (
        task.funding_status !== 'RESERVED' ||
        !budgetRow ||
        Number(budgetRow.total_allocated) !== totalBudget ||
        Number(budgetRow.total_allocated) - Number(budgetRow.disbursed_amount || 0) <= 0
      ) {
        throw Object.assign(
          new Error('Publication invariant failed: Task does not have full verified reserved prepaid funding.'),
          { statusCode: 400 }
        );
      }

      const publishNow = options?.publishImmediately !== false;
      const nextStatus: ClientTaskStatus = publishNow ? 'PUBLISHED' : 'APPROVED';

      await trx.execute(
        `UPDATE tasks
         SET status = ?,
             approval_status = 'APPROVED',
             approved_by = ?,
             approved_at = ?,
             published_at = ?,
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          nextStatus,
          adminUser.id,
          nowSql,
          publishNow ? nowSql : null,
          notes || 'Approved by AURUM Administrator',
          nowSql,
          task.id,
        ]
      );

      const approvalEventId = await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: publishNow ? 'ADMIN_APPROVED_AND_PUBLISHED' : 'ADMIN_APPROVED',
        previousStatus: task.status,
        newStatus: nextStatus,
        notes: notes || (publishNow ? 'Approved and published to marketplace.' : 'Approved (awaiting publication).'),
        metadata: { totalBudget, publishImmediately: publishNow },
      });

      await evaluateClientReferralQualificationOnTaskApprovalInTrx(trx, {
        clientId: client.id,
        taskId: task.id,
        approvalEventId,
        adminUserId: adminUser.id,
        adminRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
      });

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, ?, ?, 'SUCCESS')`,
        [
          generateId('notif'),
          client.user_id,
          publishNow ? 'Task Approved & Published' : 'Task Approved',
          publishNow
            ? `Your task "${task.title}" has been approved and published to the AURUM marketplace.`
            : `Your task "${task.title}" has been approved by AURUM administration.`,
        ]
      );

      auditDetails = { taskId: task.id, clientId: client.id, action, nextStatus, totalBudget };
    } else if (action === 'PUBLISH') {
      const taskCur = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      const acctCur = String(account?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(taskCur) || !isOperationalCurrency(acctCur)) {
        throw Object.assign(
          new Error(
            `Legacy non-USD task/funding account (${taskCur}/${acctCur}) cannot be published to the USD marketplace.`
          ),
          { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
        );
      }
      if (task.status !== 'APPROVED' || task.approval_status !== 'APPROVED') {
        throw Object.assign(
          new Error(`Only APPROVED tasks can be published (current: ${task.status} / ${task.approval_status}).`),
          { statusCode: 409 }
        );
      }
      assertClientVerifiedAndActive(client);

      if (
        !['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status) ||
        !budgetRow ||
        Number(budgetRow.total_allocated) - Number(budgetRow.disbursed_amount || 0) <= 0
      ) {
        throw Object.assign(
          new Error('Publication invariant failed: Verified remaining reserved budget is required before publishing.'),
          { statusCode: 400 }
        );
      }

      await trx.execute(
        `UPDATE tasks
         SET status = 'PUBLISHED',
             published_at = ?,
             updated_at = ?
         WHERE id = ?`,
        [nowSql, nowSql, task.id]
      );

      await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: 'ADMIN_PUBLISHED',
        previousStatus: task.status,
        newStatus: 'PUBLISHED',
        notes: notes || 'Published to member marketplace.',
      });

      auditDetails = { taskId: task.id, clientId: client.id, action, nextStatus: 'PUBLISHED' };
    } else if (action === 'REQUEST_CHANGES') {
      if (!['PENDING_APPROVAL', 'APPROVED'].includes(task.status)) {
        throw Object.assign(
          new Error(`Corrections can only be requested on PENDING_APPROVAL or APPROVED tasks (current: ${task.status}).`),
          { statusCode: 409 }
        );
      }
      if (reason.length < 5) {
        throw Object.assign(new Error('Clear correction notes (minimum 5 characters) are required.'), { statusCode: 400 });
      }

      await trx.execute(
        `UPDATE tasks
         SET status = 'CHANGES_REQUESTED',
             approval_status = 'CHANGES_REQUESTED',
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [reason, nowSql, task.id]
      );

      await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: 'CHANGES_REQUESTED',
        previousStatus: task.status,
        newStatus: 'CHANGES_REQUESTED',
        notes: reason,
      });

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Task Corrections Requested', ?, 'WARNING')`,
        [
          generateId('notif'),
          client.user_id,
          `Admin requested corrections for "${task.title}": ${reason}`,
        ]
      );

      auditDetails = { taskId: task.id, clientId: client.id, action, notes: reason };
    } else if (action === 'REJECT') {
      if (!['PENDING_APPROVAL', 'APPROVED', 'FUNDED', 'CHANGES_REQUESTED'].includes(task.status)) {
        throw Object.assign(
          new Error(`Task cannot be rejected from '${task.status}' status.`),
          { statusCode: 409 }
        );
      }
      if (reason.length < 5) {
        throw Object.assign(new Error('A clear rejection reason (minimum 5 characters) is mandatory.'), { statusCode: 400 });
      }

      let nextFundingStatus: TaskFundingStatus = task.funding_status;
      if (budgetRow && ['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status)) {
        const totalAllocated = Number(budgetRow.total_allocated || 0);
        const disbursed = Number(budgetRow.disbursed_amount || 0);
        const alreadyReleased = Number(budgetRow.released_amount || 0);
        const alreadyRefunded = Number(budgetRow.refunded_amount || 0);
        const unspentRemaining = Math.max(0, totalAllocated - disbursed - alreadyReleased - alreadyRefunded);

        const rejCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        if (unspentRemaining > 0) {
          await applyClientFundingTransactionInTrx(trx, {
            clientId: client.id,
            transactionType: 'TASK_BUDGET_RELEASE',
            amount: unspentRemaining,
            currency: rejCurrency,
            transactionReference: `CTSK-REL-REJ-${task.id.slice(-8)}`,
            idempotencyKey: `REL-REJ-${task.id}`,
            actorId: adminUser.id,
            reason: `Reserved budget released on admin task rejection (${formatCurrency(unspentRemaining, rejCurrency)}): ${reason}`,
            metadata: {
              taskId: task.id,
              currency: rejCurrency,
              totalAllocated,
              disbursedAmount: disbursed,
              releasedAmount: unspentRemaining,
            },
          });

          await trx.execute(
            `UPDATE task_budgets
             SET reserved_amount = 0,
                 released_amount = ?,
                 updated_at = ?
             WHERE task_id = ?`,
            [alreadyReleased + unspentRemaining, nowSql, task.id]
          );
          releasedAmount = unspentRemaining;
          nextFundingStatus = 'RELEASED';
        }
      }

      await trx.execute(
        `UPDATE tasks
         SET status = 'REJECTED',
             approval_status = 'REJECTED',
             funding_status = ?,
             rejected_by = ?,
             rejected_at = ?,
             rejection_reason = ?,
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextFundingStatus, adminUser.id, nowSql, reason, reason, nowSql, task.id]
      );

      const rejCurr2 = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: 'ADMIN_REJECTED',
        previousStatus: task.status,
        newStatus: 'REJECTED',
        notes:
          releasedAmount > 0
            ? `Rejected by administrator (${formatCurrency(releasedAmount, rejCurr2)} released back to client available balance). Reason: ${reason}`
            : `Rejected by administrator. Reason: ${reason}`,
        metadata: { releasedAmount },
      });

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Task Submission Declined', ?, 'WARNING')`,
        [
          generateId('notif'),
          client.user_id,
          `Your task "${task.title}" was declined: ${reason}${
            releasedAmount > 0 ? `. ${formatCurrency(releasedAmount, rejCurr2)} has been released to your available balance.` : ''
          }`,
        ]
      );

      auditDetails = { taskId: task.id, clientId: client.id, action, reason, releasedAmount };
    } else if (action === 'SUSPEND') {
      if (!['PENDING_APPROVAL', 'APPROVED', 'PUBLISHED', 'IN_PROGRESS'].includes(task.status)) {
        throw Object.assign(new Error(`Task cannot be suspended from '${task.status}' status.`), { statusCode: 409 });
      }
      if (reason.length < 5) {
        throw Object.assign(new Error('A clear suspension reason (minimum 5 characters) is mandatory.'), { statusCode: 400 });
      }

      await trx.execute(
        `UPDATE tasks
         SET status = 'SUSPENDED',
             approval_status = 'SUSPENDED',
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [reason, nowSql, task.id]
      );

      await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: 'ADMIN_SUSPENDED',
        previousStatus: task.status,
        newStatus: 'SUSPENDED',
        notes: reason,
      });

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Client Task Suspended', ?, 'WARNING')`,
        [
          generateId('notif'),
          client.user_id,
          `Your task "${task.title}" has been suspended pending compliance review: ${reason}`,
        ]
      );

      auditDetails = { taskId: task.id, clientId: client.id, action, reason };
    } else if (action === 'REACTIVATE') {
      const taskCur = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      const acctCur = String(account?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(taskCur) || !isOperationalCurrency(acctCur)) {
        throw Object.assign(
          new Error(
            `Legacy non-USD task/funding account (${taskCur}/${acctCur}) cannot be reactivated for USD operations.`
          ),
          { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
        );
      }
      if (task.status !== 'SUSPENDED') {
        throw Object.assign(
          new Error(`Only SUSPENDED tasks can be reactivated (current: ${task.status}).`),
          { statusCode: 409 }
        );
      }
      assertClientVerifiedAndActive(client);

      if (
        !['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status) ||
        !budgetRow ||
        Number(budgetRow.total_allocated) -
          Number(budgetRow.disbursed_amount || 0) -
          Number(budgetRow.released_amount || 0) -
          Number(budgetRow.refunded_amount || 0) <=
          0
      ) {
        throw Object.assign(
          new Error('Reactivation blocked: Task does not have remaining verified reserved prepaid budget.'),
          { statusCode: 400 }
        );
      }

      let restoredStatus: ClientTaskStatus = 'PUBLISHED';
      let restoredApprovalStatus: TaskApprovalStatus = 'APPROVED';
      if (!task.approved_at) {
        restoredStatus = 'PENDING_APPROVAL';
        restoredApprovalStatus = 'PENDING_APPROVAL';
      } else if (!task.published_at) {
        restoredStatus = 'APPROVED';
        restoredApprovalStatus = 'APPROVED';
      } else {
        restoredStatus = Number(task.active_assignments_count || 0) > 0 ? 'IN_PROGRESS' : 'PUBLISHED';
        restoredApprovalStatus = 'APPROVED';
      }

      await trx.execute(
        `UPDATE tasks
         SET status = ?,
             approval_status = ?,
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [restoredStatus, restoredApprovalStatus, notes || 'Reactivated after administrator compliance review.', nowSql, task.id]
      );

      await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: 'ADMIN_REACTIVATED',
        previousStatus: 'SUSPENDED',
        newStatus: restoredStatus,
        notes: notes || `Task compliance clearance completed; restored to ${restoredStatus}.`,
      });

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Client Task Reactivated', ?, 'SUCCESS')`,
        [
          generateId('notif'),
          client.user_id,
          `Your task "${task.title}" has been reactivated (${restoredStatus}) following administrator review.`,
        ]
      );

      auditDetails = { taskId: task.id, clientId: client.id, action, nextStatus: restoredStatus, notes };
    } else if (action === 'CANCEL') {
      if (task.status === 'CANCELLED') {
        auditDetails = { taskId: task.id, clientId: client.id, action, idempotentReplay: true };
        return;
      }
      if (!['DRAFT', 'FUNDED', 'PENDING_APPROVAL', 'APPROVED', 'CHANGES_REQUESTED', 'PUBLISHED', 'IN_PROGRESS', 'SUSPENDED'].includes(task.status)) {
        throw Object.assign(
          new Error(`Task in '${task.status}' status cannot be cancelled by administrator.`),
          { statusCode: 409 }
        );
      }
      if (reason.length < 5) {
        throw Object.assign(new Error('A clear cancellation reason (minimum 5 characters) is mandatory.'), { statusCode: 400 });
      }

      const pendingSubRow = await trx.queryOne<any>(
        `SELECT COUNT(*) AS cnt FROM task_submissions
         WHERE task_id = ? AND status IN ('SUBMITTED', 'UNDER_REVIEW')`,
        [task.id]
      );
      if (Number(pendingSubRow?.cnt || 0) > 0) {
        throw Object.assign(
          new Error('Resolve pending submitted QA reviews before cancelling this task so member work is accounted for.'),
          { statusCode: 409 }
        );
      }

      await trx.execute(
        `UPDATE task_assignments
         SET status = 'EXPIRED'
         WHERE task_id = ? AND status IN ('ASSIGNED', 'IN_PROGRESS')`,
        [task.id]
      );

      let nextFundingStatus: TaskFundingStatus = task.funding_status;
      if (budgetRow && ['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status)) {
        const totalAllocated = Number(budgetRow.total_allocated || 0);
        const disbursed = Number(budgetRow.disbursed_amount || 0);
        const alreadyReleased = Number(budgetRow.released_amount || 0);
        const alreadyRefunded = Number(budgetRow.refunded_amount || 0);
        const unspentRemaining = Math.max(0, totalAllocated - disbursed - alreadyReleased - alreadyRefunded);

        const canCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        if (unspentRemaining > 0) {
          const relRes = await applyClientFundingTransactionInTrx(trx, {
            clientId: client.id,
            transactionType: 'TASK_BUDGET_RELEASE',
            amount: unspentRemaining,
            currency: canCurrency,
            transactionReference: `CTSK-REL-CAN-${task.id.slice(-8)}`,
            idempotencyKey: `REL-CAN-${task.id}`,
            actorId: adminUser.id,
            reason: `Admin task cancellation released unspent budget (${formatCurrency(unspentRemaining, canCurrency)}): ${reason}`,
            metadata: {
              taskId: task.id,
              currency: canCurrency,
              totalAllocated,
              disbursedAmount: disbursed,
              unspentReleased: unspentRemaining,
              cancelledByAdmin: adminUser.id,
            },
          });

          if (!relRes.idempotentReplay) {
            await trx.execute(
              `UPDATE task_budgets
               SET reserved_amount = 0,
                   committed_amount = 0,
                   released_amount = ?,
                   updated_at = ?
               WHERE task_id = ?`,
              [alreadyReleased + unspentRemaining, nowSql, task.id]
            );
            releasedAmount = unspentRemaining;
          }
          nextFundingStatus = 'RELEASED';
        }
      } else if (budgetRow) {
        await trx.execute(
          `UPDATE task_budgets SET committed_amount = 0, updated_at = ? WHERE task_id = ?`,
          [nowSql, task.id]
        );
      }

      await trx.execute(
        `UPDATE tasks
         SET status = 'CANCELLED',
             funding_status = ?,
             active_assignments_count = 0,
             cancelled_at = ?,
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextFundingStatus, nowSql, reason, nowSql, task.id]
      );

      const canCurr2 = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      await recordTaskApprovalEvent(trx, {
        taskId: task.id,
        actorId: adminUser.id,
        actorRole: adminUser.roles[0] || 'ROLE_SUPER_ADMIN',
        eventType: 'ADMIN_CANCELLED',
        previousStatus: task.status,
        newStatus: 'CANCELLED',
        notes:
          releasedAmount > 0
            ? `Cancelled by administrator (${formatCurrency(releasedAmount, canCurr2)} unspent budget released back to client available balance). Reason: ${reason}`
            : `Cancelled by administrator. Reason: ${reason}`,
        metadata: { releasedAmount },
      });

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Client Task Cancelled by Administrator', ?, 'WARNING')`,
        [
          generateId('notif'),
          client.user_id,
          `Your task "${task.title}" was cancelled by administration: ${reason}${
            releasedAmount > 0 ? `. ${formatCurrency(releasedAmount, canCurr2)} unspent budget was released to your available balance.` : ''
          }`,
        ]
      );

      auditDetails = { taskId: task.id, clientId: client.id, action, reason, releasedAmount };
    } else {
      throw Object.assign(new Error(`Unsupported admin action '${action}'.`), { statusCode: 400 });
    }
  });

  await logAudit(adminUser.id, `ADMIN_CLIENT_TASK_${action}`, 'TASK', taskId, auditDetails);
  const updated = await getAdminClientTaskDetail(taskId);
  return { ...updated, releasedAmount };
}

// ----------------------------------------------------------------------------
// QUERY HELPERS (CLIENT PORTAL & ADMIN APPROVAL CENTRE)
// ----------------------------------------------------------------------------

export async function getClientTasksOverview(clientId: string, statusFilter?: string) {
  let sql = `
    SELECT t.*,
           c.name AS category_name, c.code AS category_code, c.icon AS category_icon,
           b.total_allocated AS budget_total_allocated,
           b.reserved_amount AS budget_reserved_amount,
           b.committed_amount AS budget_committed_amount,
           b.disbursed_amount AS budget_disbursed_amount,
           b.released_amount AS budget_released_amount,
           b.refunded_amount AS budget_refunded_amount
    FROM tasks t
    JOIN task_categories c ON t.category_id = c.id
    LEFT JOIN task_budgets b ON t.id = b.task_id
    WHERE t.funding_source_type = 'CLIENT' AND t.client_id = ?
  `;
  const params: any[] = [clientId];

  if (statusFilter && statusFilter !== 'ALL') {
    if (statusFilter === 'REJECTED_OR_CHANGES') {
      sql += " AND t.status IN ('REJECTED', 'CHANGES_REQUESTED', 'SUSPENDED')";
    } else if (statusFilter === 'ACTIVE_PUBLISHED') {
      sql += " AND t.status IN ('APPROVED', 'PUBLISHED', 'IN_PROGRESS')";
    } else {
      sql += ' AND t.status = ?';
      params.push(statusFilter);
    }
  }

  sql += ' ORDER BY t.created_at DESC';
  const rows = await db.queryAll<any>(sql, params);
  const tasks = rows.map(hydrateTaskRecord);

  const fundingAccount = await db.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ?', [clientId]);

  const summary = {
    totalTasks: tasks.length,
    draftCount: tasks.filter((t) => t.status === 'DRAFT').length,
    fundedCount: tasks.filter((t) => t.status === 'FUNDED').length,
    pendingApprovalCount: tasks.filter((t) => t.status === 'PENDING_APPROVAL').length,
    approvedPublishedCount: tasks.filter((t) => ['APPROVED', 'PUBLISHED', 'IN_PROGRESS'].includes(t.status)).length,
    changesOrRejectedCount: tasks.filter((t) => ['CHANGES_REQUESTED', 'REJECTED', 'SUSPENDED'].includes(t.status)).length,
    completedCount: tasks.filter((t) => t.status === 'COMPLETED').length,
    cancelledCount: tasks.filter((t) => t.status === 'CANCELLED').length,
    totalCommittedBudgetRwf: tasks
      .filter((t) => ['RESERVED', 'PARTIALLY_SPENT', 'FULLY_SPENT'].includes(t.funding_status))
      .reduce((acc, t) => acc + Number(t.budget_summary.total_allocated || 0), 0),
    totalDisbursedRwf: tasks.reduce((acc, t) => acc + Number(t.budget_summary.disbursed_amount || 0), 0),
    totalRemainingReservedRwf: tasks.reduce((acc, t) => acc + Number(t.budget_summary.remaining_budget || 0), 0),
  };

  return { tasks, summary, fundingAccount };
}

export async function getClientTaskDetail(clientId: string, taskId: string) {
  const row = await db.queryOne<any>(
    `SELECT t.*,
            c.name AS category_name, c.code AS category_code, c.icon AS category_icon,
            b.total_allocated AS budget_total_allocated,
            b.reserved_amount AS budget_reserved_amount,
            b.committed_amount AS budget_committed_amount,
            b.disbursed_amount AS budget_disbursed_amount,
            b.released_amount AS budget_released_amount,
            b.refunded_amount AS budget_refunded_amount
     FROM tasks t
     JOIN task_categories c ON t.category_id = c.id
     LEFT JOIN task_budgets b ON t.id = b.task_id
     WHERE t.id = ? AND t.funding_source_type = 'CLIENT'`,
    [taskId]
  );

  if (!row) {
    throw Object.assign(new Error('Client task not found.'), { statusCode: 404 });
  }
  if (row.client_id !== clientId) {
    throw Object.assign(new Error('Forbidden: Task belongs to another external client.'), { statusCode: 403 });
  }

  const events = await db.queryAll<any>(
    `SELECT e.*, u.email AS actor_email
     FROM task_approval_events e
     LEFT JOIN users u ON e.actor_id = u.id
     WHERE e.task_id = ?
     ORDER BY e.created_at DESC`,
    [taskId]
  );

  return {
    task: hydrateTaskRecord(row),
    events,
  };
}

export async function getAdminClientTasks(statusFilter?: string) {
  let sql = `
    SELECT t.*,
           c.name AS category_name, c.code AS category_code,
           ec.business_name AS client_business_name,
           ec.email AS client_email,
           ec.account_status AS client_account_status,
           ec.verification_status AS client_verification_status,
           cfa.available_balance AS client_available_balance,
           cfa.reserved_task_budget AS client_reserved_task_budget,
           b.total_allocated AS budget_total_allocated,
           b.reserved_amount AS budget_reserved_amount,
           b.committed_amount AS budget_committed_amount,
           b.disbursed_amount AS budget_disbursed_amount,
           b.released_amount AS budget_released_amount,
           b.refunded_amount AS budget_refunded_amount
    FROM tasks t
    JOIN task_categories c ON t.category_id = c.id
    JOIN external_clients ec ON t.client_id = ec.id
    LEFT JOIN client_funding_accounts cfa ON ec.id = cfa.client_id
    LEFT JOIN task_budgets b ON t.id = b.task_id
    WHERE t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0 AND COALESCE(ec.is_demo, 0) = 0
  `;
  const params: any[] = [];

  if (statusFilter && statusFilter !== 'ALL') {
    if (statusFilter === 'ACTIVE') {
      sql += " AND t.status IN ('PUBLISHED', 'IN_PROGRESS')";
    } else {
      sql += ' AND t.status = ?';
      params.push(statusFilter);
    }
  }

  sql += ' ORDER BY CASE WHEN t.status = \'PENDING_APPROVAL\' THEN 0 ELSE 1 END, t.created_at DESC';
  const rows = await db.queryAll<any>(sql, params);
  const allClientRows =
    statusFilter && statusFilter !== 'ALL'
      ? await db.queryAll<any>(
          `SELECT t.status, t.approval_status, t.funding_status, t.total_budget,
                  b.total_allocated, b.disbursed_amount, b.released_amount, b.refunded_amount
           FROM tasks t
           JOIN external_clients ec ON t.client_id = ec.id
           LEFT JOIN task_budgets b ON t.id = b.task_id
           WHERE t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0 AND COALESCE(ec.is_demo, 0) = 0`
        )
      : rows;

  const clientFundingTotals = await db.queryOne<any>(
    `SELECT COALESCE(SUM(cfa.reserved_task_budget), 0) AS total_reserved
     FROM client_funding_accounts cfa
     JOIN external_clients ec ON cfa.client_id = ec.id
     WHERE COALESCE(ec.is_demo, 0) = 0
       AND COALESCE(cfa.currency, 'USD') = 'USD'`
  );

  const stats = {
    operationalCurrency: MARKET_CONFIG.primaryCurrency,
    totalClientTasks: allClientRows.length,
    pendingApprovals: allClientRows.filter((r) => r.status === 'PENDING_APPROVAL').length,
    approved: allClientRows.filter((r) => r.approval_status === 'APPROVED').length,
    rejected: allClientRows.filter((r) => r.status === 'REJECTED').length,
    changesRequested: allClientRows.filter((r) => r.status === 'CHANGES_REQUESTED').length,
    activeClientTasks: allClientRows.filter((r) => ['PUBLISHED', 'IN_PROGRESS'].includes(r.status)).length,
    suspendedTasks: allClientRows.filter((r) => r.status === 'SUSPENDED').length,
    totalReservedClientFundingRwf: Number(clientFundingTotals?.total_reserved || 0),
  };

  return {
    operationalCurrency: MARKET_CONFIG.primaryCurrency,
    tasks: rows.map(hydrateTaskRecord),
    stats,
  };
}

export async function getAdminClientTaskDetail(taskId: string) {
  const row = await db.queryOne<any>(
    `SELECT t.*,
            c.name AS category_name, c.code AS category_code,
            ec.business_name AS client_business_name,
            ec.contact_person AS client_contact_person,
            ec.email AS client_email,
            ec.phone_number AS client_phone_number,
            ec.country AS client_country,
            ec.account_status AS client_account_status,
            ec.verification_status AS client_verification_status,
            cfa.available_balance AS client_available_balance,
            cfa.reserved_task_budget AS client_reserved_task_budget,
            cfa.spent_task_budget AS client_spent_task_budget,
            b.total_allocated AS budget_total_allocated,
            b.reserved_amount AS budget_reserved_amount,
            b.committed_amount AS budget_committed_amount,
            b.disbursed_amount AS budget_disbursed_amount,
            b.released_amount AS budget_released_amount,
            b.refunded_amount AS budget_refunded_amount
     FROM tasks t
     JOIN task_categories c ON t.category_id = c.id
     JOIN external_clients ec ON t.client_id = ec.id
     LEFT JOIN client_funding_accounts cfa ON ec.id = cfa.client_id
     LEFT JOIN task_budgets b ON t.id = b.task_id
     WHERE t.id = ? AND t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0`,
    [taskId]
  );

  if (!row) {
    throw Object.assign(new Error('Client task not found.'), { statusCode: 404 });
  }

  const [events, clientFundingTransactions] = await Promise.all([
    db.queryAll<any>(
      `SELECT e.*, u.email AS actor_email
       FROM task_approval_events e
       LEFT JOIN users u ON e.actor_id = u.id
       WHERE e.task_id = ?
       ORDER BY e.created_at DESC`,
      [taskId]
    ),
    db.queryAll<any>(
      `SELECT * FROM client_funding_transactions
       WHERE client_id = ? AND metadata_json LIKE ?
       ORDER BY created_at DESC LIMIT 20`,
      [row.client_id, `%${taskId}%`]
    ),
  ]);

  return {
    task: hydrateTaskRecord(row),
    events,
    fundingTransactions: clientFundingTransactions,
  };
}

// ----------------------------------------------------------------------------
// EXPRESS ROUTER FOR PHASE 2 CLIENT TASK CREATION & ADMIN APPROVAL CENTRE
// ----------------------------------------------------------------------------

interface ClientTaskRouterDeps {
  requireAuth: (req: AuthRequest, res: Response, next: NextFunction) => any;
  requireRole: (roles: string[]) => (req: AuthRequest, res: Response, next: NextFunction) => any;
}

export function createClientTaskRouter(deps: ClientTaskRouterDeps): express.Router {
  const router = express.Router();
  const { requireAuth, requireRole } = deps;

  const requireClientRole = async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (req.user.isDemo) {
      return res.status(403).json({ error: 'Demo accounts are permanently disabled.' });
    }
    if (req.user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'User account is not active.' });
    }
    const ctx = await resolveUserRbacContext(req.user.id);
    req.user.roles = ctx.activeRoleIds;
    req.user.permissions = ctx.permissions;
    req.user.department = ctx.department;

    if (!ctx.activeRoleIds.includes('ROLE_CLIENT') || !ctx.permissionSet.has('client.tasks')) {
      await logAudit(
        req.user.id,
        'RBAC_ACCESS_DENIED',
        'ENDPOINT',
        req.originalUrl,
        {
          code: 'RBAC_PERMISSION_DENIED',
          requiredPermissions: ['client.tasks'],
          roles: ctx.activeRoleIds,
          method: req.method,
        },
        req.ip || '127.0.0.1'
      ).catch(() => {});
      return res.status(403).json({
        error: 'Forbidden. Database-resolved client.tasks permission and active ROLE_CLIENT required.',
        code: 'RBAC_PERMISSION_DENIED',
      });
    }
    const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE user_id = ? LIMIT 1', [req.user.id]);
    if (!client) {
      return res.status(404).json({ error: 'External client profile not found.' });
    }
    if (Number(client.is_demo) === 1) {
      return res.status(403).json({ error: 'Demo client accounts are permanently disabled.' });
    }
    (req as any).clientRecord = client;
    next();
  };

  // --- CLIENT TASK ENDPOINTS ---

  router.post(
    '/clients/me/tasks/calculate-budget',
    requireAuth,
    requireClientRole,
    async (req: AuthRequest, res: Response) => {
      try {
        const client = (req as any).clientRecord;
        assertClientVerifiedAndActive(client);
        const acc = await db.queryOne<any>('SELECT available_balance, currency FROM client_funding_accounts WHERE client_id = ?', [
          client.id,
        ]);
        if (
          req.body?.currency !== undefined &&
          req.body?.currency !== null &&
          String(req.body.currency).trim() !== ''
        ) {
          assertOperationalCurrency(req.body.currency, 'client task budget calculation');
        }
        const acctCurrency = String(acc?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        if (!isOperationalCurrency(acctCurrency)) {
          return res.status(409).json({
            error: `Historical ${acctCurrency} funding accounts are read-only and require documented migration to USD before creating new tasks.`,
            code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          });
        }
        const calc = calculateClientTaskBudget(req.body?.rewardAmount, req.body?.maxAssignments, acctCurrency);
        const availableBalance = Number(acc?.available_balance || 0);
        res.json({
          ...calc,
          availableBalance,
          hasSufficientBalance: availableBalance >= calc.totalBudget,
          shortfall: Math.max(0, calc.totalBudget - availableBalance),
        });
      } catch (err: any) {
        res.status(err.statusCode || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
    }
  );

  router.get('/clients/me/tasks', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    try {
      const client = (req as any).clientRecord;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const data = await getClientTasksOverview(client.id, status);
      res.json(data);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/clients/me/tasks/:id', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    try {
      const client = (req as any).clientRecord;
      const data = await getClientTaskDetail(client.id, req.params.id);
      res.json(data);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post('/clients/me/tasks', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    try {
      const client = (req as any).clientRecord;
      const result = await createClientDraftTask(client.id, req.user.id, req.body);
      res.status(201).json({
        success: true,
        ...result,
        message: 'Task draft created. Reserve prepaid budget and submit for AURUM admin approval.',
      });
    } catch (err: any) {
      res.status(err.statusCode || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
  });

  router.patch('/clients/me/tasks/:id', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    try {
      const client = (req as any).clientRecord;
      const result = await updateClientTask(client.id, req.user.id, req.params.id, req.body);
      res.json({
        success: true,
        ...result,
        message: 'Task updated successfully.',
      });
    } catch (err: any) {
      res.status(err.statusCode || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
  });

  router.post(
    '/clients/me/tasks/:id/allocate-funding',
    requireAuth,
    requireClientRole,
    async (req: AuthRequest, res: Response) => {
      try {
        const client = (req as any).clientRecord;
        const idempotencyKey =
          sanitizeText(req.headers['idempotency-key'] || req.body?.idempotencyKey, 120) || undefined;
        const result = await reserveClientTaskBudget(client.id, req.user.id, req.params.id, idempotencyKey);
        res.json({
          success: true,
          ...result,
          message: result.idempotentReplay
            ? 'Task budget was already reserved.'
            : 'Prepaid budget verified and reserved for this task.',
        });
      } catch (err: any) {
        res.status(err.statusCode || 400).json({ error: err.message });
      }
    }
  );

  router.post(
    '/clients/me/tasks/:id/submit',
    requireAuth,
    requireClientRole,
    async (req: AuthRequest, res: Response) => {
      try {
        const client = (req as any).clientRecord;
        const idempotencyKey =
          sanitizeText(req.headers['idempotency-key'] || req.body?.idempotencyKey, 120) || undefined;
        const result = await submitClientTaskForApproval(client.id, req.user.id, req.params.id, {
          autoReserve: Boolean(req.body?.autoReserve),
          idempotencyKey,
        });
        res.json({
          success: true,
          ...result,
          message: 'Task submitted for AURUM administrator approval.',
        });
      } catch (err: any) {
        res.status(err.statusCode || 400).json({ error: err.message });
      }
    }
  );

  router.post(
    '/clients/me/tasks/:id/cancel',
    requireAuth,
    requireClientRole,
    async (req: AuthRequest, res: Response) => {
      try {
        const client = (req as any).clientRecord;
        const result = await cancelClientTask(client.id, req.user.id, req.params.id, req.body?.reason);
        res.json({
          success: true,
          ...result,
          message:
            result.releasedAmount > 0
              ? `Task cancelled and ${formatCurrency(result.releasedAmount, result.task?.currency || 'USD')} unspent budget released to available balance.`
              : 'Task cancelled successfully.',
        });
      } catch (err: any) {
        res.status(err.statusCode || 400).json({ error: err.message });
      }
    }
  );

  // --- ADMIN CLIENT TASK APPROVAL CENTRE ENDPOINTS ---

  router.get(
    '/admin/client-tasks',
    requireAnyPermission(['client_tasks.view', 'client_tasks.approve', 'tasks.view']),
    async (req: Request, res: Response) => {
      try {
        const status = typeof req.query.status === 'string' ? req.query.status : undefined;
        const data = await getAdminClientTasks(status);
        res.json(data);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  router.get(
    '/admin/client-tasks/:id',
    requireAnyPermission(['client_tasks.view', 'client_tasks.approve', 'tasks.view']),
    async (req: Request, res: Response) => {
      try {
        const data = await getAdminClientTaskDetail(req.params.id);
        res.json(data);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  router.post(
    '/admin/client-tasks/:id/decision',
    requirePermission('client_tasks.approve'),
    async (req: AuthRequest, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot decide live external client tasks.' });
      }
      try {
        const action = String(req.body?.action || '').trim().toUpperCase() as AdminTaskAction;
        const result = await adminReviewClientTask(
          { id: req.user.id, roles: req.user.roles || [] },
          req.params.id,
          action,
          {
            notes: req.body?.notes,
            reason: req.body?.reason,
            publishImmediately: req.body?.publishImmediately,
          }
        );
        res.json({
          success: true,
          ...result,
          message: `Client task action '${action}' processed successfully.`,
        });
      } catch (err: any) {
        res.status(err.statusCode || 400).json({ error: err.message });
      }
    }
  );

  const actionAliases: Array<{ path: string; action: AdminTaskAction }> = [
    { path: '/admin/client-tasks/:id/approve', action: 'APPROVE' },
    { path: '/admin/client-tasks/:id/publish', action: 'PUBLISH' },
    { path: '/admin/client-tasks/:id/reject', action: 'REJECT' },
    { path: '/admin/client-tasks/:id/request-changes', action: 'REQUEST_CHANGES' },
    { path: '/admin/client-tasks/:id/suspend', action: 'SUSPEND' },
    { path: '/admin/client-tasks/:id/reactivate', action: 'REACTIVATE' },
    { path: '/admin/client-tasks/:id/cancel', action: 'CANCEL' },
  ];

  for (const alias of actionAliases) {
    router.post(
      alias.path,
      requirePermission('client_tasks.approve'),
      async (req: AuthRequest, res: Response) => {
        if (req.user?.isDemo) {
          return res.status(403).json({ error: 'Demo administrator accounts cannot decide live external client tasks.' });
        }
        try {
          const result = await adminReviewClientTask(
            { id: req.user.id, roles: req.user.roles || [] },
            req.params.id,
            alias.action,
            {
              notes: req.body?.notes,
              reason: req.body?.reason,
              publishImmediately: req.body?.publishImmediately,
            }
          );
          res.json({
            success: true,
            ...result,
            message: `Client task action '${alias.action}' processed successfully.`,
          });
        } catch (err: any) {
          res.status(err.statusCode || 400).json({ error: err.message });
        }
      }
    );
  }

  return router;
}
