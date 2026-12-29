/**
 * The container token for the workflows service.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { WorkflowsService } from './service.ts'

/**
 * What `workflows()` returns, bound by `WorkflowsServiceProvider`.
 *
 * @example
 * app.make(WorkflowsServiceToken).register(InvoiceStatus)
 */
export const WorkflowsServiceToken: Token<WorkflowsService> = token<WorkflowsService>(
  'strutvane.workflows.service',
)
