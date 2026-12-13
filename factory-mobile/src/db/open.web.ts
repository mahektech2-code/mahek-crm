import type { SQLiteDatabase } from "expo-sqlite";

export type { SQLiteDatabase };
/** The browser preview keeps its localStorage: SQLite there needs a WebAssembly build for nothing. */
export const openDb = (_file: string): SQLiteDatabase | null => null;
