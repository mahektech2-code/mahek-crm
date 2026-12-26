import "server-only";
import type { Tool } from "../tool";
import { customerOrders, customerStatementTool, findCustomers, getCustomerTool, orderStatus, outstandingTool } from "./customers";
import { ERP_TOOLS } from "./erp";
import { EXPLAIN_TOOLS } from "./explain";
import { HIRE_TOOLS } from "./hire";
import { HRMS_TOOLS } from "./hrms";
import { SALES_TOOLS } from "./sales";
import { SQL_TOOLS } from "./sql";
import { findProducts, myDay, myTasks, priceFor, reminders, searchDocsTool, stock, teamActivity, whoami } from "./work";
import {
  addContact,
  addReminder,
  addSalesNote,
  addTaskNoteTool,
  completeTask,
  createTaskTool,
  logCall,
  previewOrder,
  raiseComplaint,
  raiseOrder,
  recordPaymentPromise,
  updateContact,
  updateTaskTool,
} from "./writes";

/* ---------------------------------------------------------------------------
 * EVERY TOOL THE AI CONNECTOR OFFERS, in the order an assistant lists them.
 *
 * Adding one: write it beside its kind, over an existing read or action —
 * never a new rule — and add it here. `mcp-tools.test.ts` checks every tool
 * names its app, that every write runs through an action, and that nothing
 * here reads a table the connector must never share.
 * ------------------------------------------------------------------------- */

export const TOOLS: Tool[] = [
  whoami,
  findCustomers,
  getCustomerTool,
  customerStatementTool,
  outstandingTool,
  customerOrders,
  orderStatus,
  myDay,
  reminders,
  myTasks,
  findProducts,
  stock,
  priceFor,
  teamActivity,
  searchDocsTool,
  ...HRMS_TOOLS,
  ...HIRE_TOOLS,
  ...ERP_TOOLS,
  ...SALES_TOOLS,
  ...EXPLAIN_TOOLS,
  ...SQL_TOOLS,
  previewOrder,
  logCall,
  raiseOrder,
  addReminder,
  recordPaymentPromise,
  raiseComplaint,
  addSalesNote,
  addContact,
  updateContact,
  createTaskTool,
  updateTaskTool,
  completeTask,
  addTaskNoteTool,
];
