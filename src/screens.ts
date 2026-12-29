/**
 * The admin screens (RFC-0041 §8), registered through the framework's screen registry
 * (RFC-0016). No UI code ships: `@strutvane/ui` renders the descriptors.
 *
 * - `workflows.approvals` (permission `workflows.approvals.view`): the signed-in actor's approvals
 *   (tabs Pending / Decided).
 * - `workflows.runs` (permission `workflows.runs.view`): runs, with status and workflow filters and
 *   the event log in the detail.
 *
 * Each needs its permission from the app's `PermissionProvider` (denied when none is bound), and
 * every endpoint checks access again itself. Deciding from the admin needs a row action, which
 * table-timeline v1 lacks (RFC-0041 §11 gap 1): until then the descriptions point to the API.
 *
 * @module
 */
import type { ScreenRegistration, ScreenText } from '@strutvane/framework/contracts'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './http/query.ts'

/** The package name, also the screens' namespace. */
export const PACKAGE_NAME = '@strutvane/workflows'

const t = (key: string, fallback: string): ScreenText => ({ key: `workflows.${key}`, fallback })

/**
 * The screens for an API mounted at `path`.
 *
 * @example
 * for (const screen of screens('/api/_workflows')) registry.for(PACKAGE_NAME).add(screen)
 */
export function screens(path: string): readonly ScreenRegistration[] {
  const list = {
    cursorParam: 'cursor',
    limitParam: 'limit',
    pageSize: { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
  }
  return [
    {
      audience: 'any',
      permission: 'workflows.approvals.view',
      screen: {
        id: 'workflows.approvals',
        type: 'table-timeline',
        typeVersion: 1,
        path: '/workflows/approvals',
        title: t('approvals.title', 'Approvals'),
        description: t(
          'approvals.description',
          `Requests waiting for your decision. Decide with POST ${path}/approvals/{id}/approve or /reject.`,
        ),
        nav: { group: t('nav.group', 'Workflows'), icon: 'check-circle', order: 10 },
        list: { endpoint: `${path}/approvals`, ...list, order: 'newest-first' },
        rowKey: 'id',
        timeField: 'createdAt',
        columns: [
          { key: 'title', label: t('approvals.column.title', 'Request'), format: 'text' },
          { key: 'status', label: t('approvals.column.status', 'Status'), format: 'badge' },
          {
            key: 'requestedBy',
            label: t('approvals.column.requestedBy', 'Requested by'),
            format: 'id',
          },
          {
            key: 'deadlineAt',
            label: t('approvals.column.deadline', 'Deadline'),
            format: 'datetime',
          },
        ],
        filters: [
          {
            kind: 'enum',
            param: 'status',
            label: t('approvals.filter.status', 'Status'),
            options: [
              { value: 'pending', label: t('approvals.status.pending', 'Pending') },
              { value: 'decided', label: t('approvals.status.decided', 'Decided') },
              { value: 'all', label: t('approvals.status.all', 'All') },
            ],
          },
        ],
        tabs: [
          {
            id: 'pending',
            label: t('approvals.tab.pending', 'Pending'),
            filters: { status: 'pending' },
          },
          {
            id: 'decided',
            label: t('approvals.tab.decided', 'Decided'),
            filters: { status: 'decided' },
          },
        ],
        detail: {
          endpoint: `${path}/approvals/{id}`,
          fields: [
            { key: 'title', label: t('approvals.field.title', 'Request'), format: 'text' },
            { key: 'status', label: t('approvals.field.status', 'Status'), format: 'badge' },
            {
              key: 'requestedBy',
              label: t('approvals.field.requestedBy', 'Requested by'),
              format: 'id',
            },
            {
              key: 'deadlineAt',
              label: t('approvals.field.deadline', 'Deadline'),
              format: 'datetime',
            },
            {
              key: 'escalatedAt',
              label: t('approvals.field.escalated', 'Escalated'),
              format: 'datetime',
            },
            { key: 'decidedBy', label: t('approvals.field.decidedBy', 'Decided by'), format: 'id' },
            {
              key: 'decidedAt',
              label: t('approvals.field.decidedAt', 'Decided'),
              format: 'datetime',
            },
            { key: 'comment', label: t('approvals.field.comment', 'Comment'), format: 'text' },
          ],
        },
      },
    },
    {
      audience: 'any',
      permission: 'workflows.runs.view',
      screen: {
        id: 'workflows.runs',
        type: 'table-timeline',
        typeVersion: 1,
        path: '/workflows/runs',
        title: t('runs.title', 'Workflow runs'),
        description: t('runs.description', 'Durable workflow runs and their event logs.'),
        nav: { group: t('nav.group', 'Workflows'), icon: 'workflow', order: 20 },
        list: { endpoint: `${path}/runs`, ...list, order: 'newest-first' },
        rowKey: 'id',
        timeField: 'createdAt',
        columns: [
          { key: 'workflow', label: t('runs.column.workflow', 'Workflow'), format: 'text' },
          { key: 'status', label: t('runs.column.status', 'Status'), format: 'badge' },
          { key: 'step', label: t('runs.column.step', 'Step'), format: 'code' },
          { key: 'errorCode', label: t('runs.column.error', 'Error'), format: 'code' },
        ],
        filters: [
          {
            kind: 'enum',
            param: 'status',
            label: t('runs.filter.status', 'Status'),
            options: [
              'running',
              'sleeping',
              'waiting',
              'completed',
              'failed',
              'cancelled',
              'rejected',
              'stalled',
            ].map((value) => ({
              value,
              label: t(`runs.status.${value}`, value),
            })),
          },
          {
            kind: 'text',
            param: 'workflow',
            label: t('runs.filter.workflow', 'Workflow'),
            maxLength: 63,
          },
        ],
        detail: {
          endpoint: `${path}/runs/{id}`,
          fields: [
            { key: 'workflow', label: t('runs.field.workflow', 'Workflow'), format: 'text' },
            { key: 'version', label: t('runs.field.version', 'Version'), format: 'number' },
            { key: 'status', label: t('runs.field.status', 'Status'), format: 'badge' },
            { key: 'step', label: t('runs.field.step', 'Step'), format: 'code' },
            { key: 'waitingFor', label: t('runs.field.waitingFor', 'Waiting for'), format: 'code' },
            { key: 'wakeAt', label: t('runs.field.wakeAt', 'Next look'), format: 'datetime' },
            { key: 'errorCode', label: t('runs.field.error', 'Error'), format: 'code' },
            { key: 'events', label: t('runs.field.events', 'Event log'), format: 'json' },
          ],
        },
      },
    },
  ]
}
