import { all, run } from '../db';
import { insertAndQueue, stamp, updateAndQueue } from './write';
import { CONVERTED_LEAD } from './lead-query';

/**
 * His own reminders.
 *
 * Kept apart from `tasks` on purpose: no manager screen, score or escalation
 * reads this table, and no location is recorded against it. It is sent to the
 * office only so that a new phone still has it.
 */
export type Todo = {
  id: string;
  title: string;
  dueDate: string | null;
  status: 'open' | 'done' | 'deleted';
  completedAt: number | null;
  syncState: string;
};

/** How long a ticked reminder stays on the list. */
const DONE_DAYS = 30;

export async function listTodos(now = Date.now()): Promise<Todo[]> {
  return all<Todo>(
    `SELECT * FROM todos
      WHERE status = 'open' OR (status = 'done' AND completedAt >= ?)
      ORDER BY status DESC, COALESCE(dueDate, '9999') ASC, clientCreatedAt DESC`,
    [now - DONE_DAYS * 86_400_000],
  );
}

export async function openTodoCount(): Promise<number> {
  return (await all(`SELECT id FROM todos WHERE status = 'open'`)).length;
}

export async function addTodo(title: string, dueDate: string | null): Promise<string> {
  const base = await stamp('todo');
  return insertAndQueue({
    table: 'todos',
    entityType: 'todo',
    row: { ...base, title: title.trim(), dueDate, status: 'open' },
    location: false,
  });
}

/**
 * Every change sends the whole reminder, so the office never needs to work out
 * which half of it moved, and a date cleared to nothing is said as nothing.
 */
async function change(todo: Todo, patch: Partial<Pick<Todo, 'title' | 'dueDate' | 'status' | 'completedAt'>>): Promise<void> {
  const next = { ...todo, ...patch };
  await updateAndQueue({
    table: 'todos',
    entityType: 'todo',
    id: todo.id,
    patch: { title: next.title, dueDate: next.dueDate, status: next.status, completedAt: next.completedAt },
    location: false,
  });
}

export async function setTodoDone(todo: Todo, done: boolean): Promise<void> {
  await change(todo, { status: done ? 'done' : 'open', completedAt: done ? Date.now() : null });
}

export async function editTodo(todo: Todo, title: string, dueDate: string | null): Promise<void> {
  await change(todo, { title: title.trim(), dueDate });
}

export async function deleteTodo(todo: Todo): Promise<void> {
  await change(todo, { status: 'deleted' });
}

/** Ticked long ago, or deleted and already heard by the office: off the phone. */
export async function sweepTodos(now = Date.now()): Promise<void> {
  await run(
    `DELETE FROM todos WHERE syncState = 'synced'
       AND (status = 'deleted' OR (status = 'done' AND completedAt < ?))`,
    [now - DONE_DAYS * 86_400_000],
  );
}

export type TodoShop = {
  id: string;
  name: string;
  city: string | null;
  phone: string | null;
  gpsLat: number | null;
  gpsLng: number | null;
  isLead: number;
};

/**
 * The shop behind each automatic to-do: enough to name it, ring it, navigate to
 * it, and to say whether it is a customer or still a lead.
 */
export async function todoShops(ids: string[]): Promise<Map<string, TodoShop>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const marks = wanted.map(() => '?').join(',');
  const isLead = `EXISTS (SELECT 1 FROM leads WHERE leads.id = customers.id AND leads.archived = 0 AND NOT ${CONVERTED_LEAD})`;
  const rows = await all<TodoShop>(
    `SELECT id, name, city, phone, gpsLat, gpsLng, ${isLead} AS isLead FROM customers WHERE id IN (${marks})`,
    wanted,
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  /* A lead raised on this phone may have no shop row yet. */
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length) {
    const leads = await all<TodoShop>(
      `SELECT id, COALESCE(company, name) AS name, city, mobile AS phone, NULL AS gpsLat, NULL AS gpsLng, 1 AS isLead
         FROM leads WHERE id IN (${missing.map(() => '?').join(',')})`,
      missing,
    );
    for (const l of leads) found.set(l.id, l);
  }
  return found;
}
