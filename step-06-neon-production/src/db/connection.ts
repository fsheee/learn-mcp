export interface DatabaseBindings {
  HYPERDRIVE?: { connectionString: string };
  DATABASE_URL?: string;
}

export function resolveDatabaseConnectionString(env: DatabaseBindings): string {
  const connectionString = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('HYPERDRIVE binding or DATABASE_URL not set');
  }
  return connectionString;
}
