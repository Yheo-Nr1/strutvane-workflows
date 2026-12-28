/**
 * `workflows()`: the current app's workflows service, like Laravel's facades.
 *
 * @module
 */
import { app } from '@strutvane/framework'
import { WorkflowsError } from './errors.ts'
import type { WorkflowsService } from './service.ts'
import { WorkflowsServiceToken } from './tokens.ts'

/**
 * The workflows service of the running app.
 *
 * @throws WorkflowsError `workflows_not_installed` when the provider isn't listed
 * @example
 * workflows().register(InvoiceStatus, ExpenseApproval)
 * await workflows().start(ExpenseApproval, { expenseId: 42 })
 */
export function workflows(): WorkflowsService {
  const container = app().container
  if (!container.has(WorkflowsServiceToken)) throw new WorkflowsError('workflows_not_installed')
  return container.make(WorkflowsServiceToken)
}
