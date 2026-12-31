/** One line of JSON per event. Never log keys, tokens, names or addresses of people. */
export type Log = (level: 'info' | 'warn' | 'error', message: string, fields?: object) => void;

export const consoleLog: Log = (level, message, fields = {}) => {
  console[level](JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }));
};

export const errorText = (e: unknown) => (e instanceof Error ? (e.stack ?? e.message) : String(e));
