import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";

export type { SQLiteDatabase };
export const openDb = (file: string): SQLiteDatabase | null => openDatabaseSync(file);
